// oxlint-disable effecttsgo/node-builtin-import -- the test packs a compressed .blend with Node's zstd, makes .blend files with a real Blender, and talks to its stand-in through named pipes.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeZlib from "node:zlib";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  BLEND_LARGE_FILE_BYTES,
  type BlendConversionStatus,
  EventId,
  ProjectId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as AssetSigner from "../assets/AssetSigner.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as BlendConversion from "./BlendConversion.ts";
import { BLENDER_SHIM_MARKER } from "./BlenderDetection.ts";
import { blendCacheDir } from "./blendCache.ts";
import * as BlendFileWatcher from "./BlendFileWatcher.ts";
import * as BlenderDetection from "./BlenderDetection.ts";

/** The cache entry a ready status's signed URL names. */
const cacheFileNameOf = (relativeUrl: string): string =>
  JSON.parse(Buffer.from(relativeUrl.split("/")[3]!.split(".")[0]!, "base64url").toString())
    .fileName;

/**
 * A stand-in for Blender, run as T3 runs Blender: it logs its arguments to `runs`, then does
 * what the test says, `$out` being the GLB to write. Named pipes, held open at both ends without
 * blocking until the test ends, carry "started" and "release", so no wait outlives the test.
 */
const standIn = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const dir = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-blender-stand-in-" }),
  );
  const at = (name: string) => NodePath.join(dir, name);
  for (const pipe of ["started", "release", "stopped"]) {
    NodeChildProcess.execFileSync("mkfifo", [at(pipe)]);
  }
  const { O_RDONLY, O_WRONLY, O_NONBLOCK } = NodeFS.constants;
  /** Each line the stand-in writes to `pipe`, as it arrives. */
  const nextLine = (pipe: string) =>
    Effect.acquireRelease(
      Effect.gen(function* () {
        const heard = yield* Queue.unbounded<void>();
        const socket = new NodeNet.Socket({
          fd: NodeFS.openSync(at(pipe), O_RDONLY | O_NONBLOCK),
          readable: true,
          writable: false,
        });
        // Our own writer, so the read end never sees the end of the pipe between runs.
        const held = NodeFS.openSync(at(pipe), O_WRONLY | O_NONBLOCK);
        socket.on("data", (chunk: Buffer) => {
          for (const byte of chunk) if (byte === 0x0a) Queue.offerUnsafe(heard, undefined);
        });
        return { heard, socket, held };
      }),
      ({ socket, held }) =>
        Effect.sync(() => {
          socket.destroy();
          NodeFS.closeSync(held);
        }),
    ).pipe(Effect.map(({ heard }) => Queue.take(heard)));
  const started = yield* nextLine("started");
  const stopped = yield* nextLine("stopped");
  // A reader held open lets the write end open at once. Closing the write end ends any wait.
  const release = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const held = NodeFS.openSync(at("release"), O_RDONLY | O_NONBLOCK);
      return { held, write: NodeFS.openSync(at("release"), O_WRONLY | O_NONBLOCK) };
    }),
    ({ held, write }) =>
      Effect.sync(() => {
        NodeFS.closeSync(write);
        NodeFS.closeSync(held);
      }),
  );
  let scripts = 0;
  return {
    script: (body: string, version = "5.3.0") =>
      Effect.sync(() => {
        const file = at(`blender-${++scripts}`);
        NodeFS.writeFileSync(
          file,
          [
            "#!/bin/sh",
            `if [ "$1" = --version ]; then echo "Blender ${version}"; exit 0; fi`,
            `C='${dir}'`,
            "for arg; do out=$arg; done",
            'echo "$*" >> "$C/runs"',
            body,
            "",
          ].join("\n"),
          { mode: 0o755 },
        );
        return file;
      }),
    /** Where no Blender is. */
    missing: at("missing"),
    /** A run has started. */
    started,
    /** A run was stopped before it was released. */
    stopped,
    /** Releases one run waiting to be. */
    release: Effect.sync(() => void NodeFS.writeSync(release.write, "\n")),
    runs: Effect.sync(() =>
      NodeFS.existsSync(at("runs"))
        ? NodeFS.readFileSync(at("runs"), "utf8").trim().split("\n")
        : [],
    ),
    dir,
  };
});

/** Writes a small GLB where Blender would, as a finished export does. */
const WRITE_GLB = 'printf 0123456789 > "$out"';
const SAY_STARTED = 'echo > "$C/started"';
const WAIT_FOR_RELEASE = 'read -r _ < "$C/release"';

/** A watcher the test drives: it hears each watch begin and says when files may have changed. */
const makeWatcher = Effect.gen(function* () {
  const opened = yield* Queue.unbounded<ReadonlyArray<string>>();
  const closed = yield* Queue.unbounded<ReadonlyArray<string>>();
  let current: Queue.Queue<void, Cause.Done> | null = null;
  const watcher = BlendFileWatcher.BlendFileWatcher.of({
    changes: (files) =>
      Stream.callback<void>((events) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            current = events;
            Queue.offerUnsafe(events, undefined);
            Queue.offerUnsafe(opened, files);
          }),
          () =>
            Effect.sync(() => {
              current = null;
              Queue.offerUnsafe(closed, files);
            }),
        ),
      ),
  });
  const signal = Effect.sync(() => current && Queue.offerUnsafe(current, undefined));
  return { watcher, opened, closed, signal };
});

/** Compares once when a watch begins and never hears of a change. */
const quietWatcher = BlendFileWatcher.BlendFileWatcher.of({
  changes: () => Stream.make(undefined).pipe(Stream.concat(Stream.never)),
});

const layerFor = (options: {
  /** The Blender set in Settings. */
  readonly blender: string;
  readonly watcher?: BlendFileWatcher.BlendFileWatcher["Service"];
  readonly cacheMaxBytes?: number;
}) =>
  BlendConversion.layerWith({ cacheMaxBytes: options.cacheMaxBytes ?? 1024 * 1024 }).pipe(
    Layer.provide(
      Layer.mergeAll(
        AssetSigner.layer.pipe(Layer.provide(ServerSecretStore.layer)),
        Layer.succeed(BlendFileWatcher.BlendFileWatcher, options.watcher ?? quietWatcher),
        BlenderDetection.layer,
        WorkspaceFileSystem.layer.pipe(
          Layer.provide(WorkspaceEntries.layer),
          Layer.provide(WorkspacePaths.layer),
        ),
      ),
    ),
    Layer.provideMerge(KnownWorkspaces.layer.pipe(Layer.provide(GitVcsDriver.layer))),
    Layer.provideMerge(ProjectStore.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        ServerSettings.layerTest({ blenderPath: options.blender }),
        ProcessRunner.layer,
        SqlitePersistence.layerMemory,
        Layer.succeed(HostProcess.Environment, {
          PATH: "/bin",
          T3CODE_HOME: "/t3",
          BLENDER_USER_CONFIG: "/desktop-blender",
        }),
      ),
    ),
    Layer.provideMerge(
      ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-blend-convert-" }),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const cacheDirectory = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  return blendCacheDir(yield* Path.Path, config.providerStatusCacheDir);
});

/** Makes `root` a project's folder, so the server converts files in it. */
const known = (root: string) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (store) =>
    store.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:blend"),
      aggregateKind: "project",
      aggregateId: ProjectId.make("project-blend"),
      occurredAt: "2026-01-01T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: ProjectId.make("project-blend"),
        title: "Project",
        workspaceRoot: root,
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    }),
  );

/** A folder with an assembly that links `parts.blend` in, beside it, and one outside it. */
const workspaceFiles = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-blend-workspace-" });
  const outside = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-blend-outside-" });
  const fixtures = path.join(import.meta.dirname, "fixtures");
  for (const [from, to] of [
    ["assembly-5.blend", "assembly.blend"],
    ["parts-5.blend", "parts-5.blend"],
    ["bracket-5.blend", "bracket.blend"],
    ["bracket-4.blend", "bracket-4.blend"],
  ] as const) {
    yield* fileSystem.copyFile(path.join(fixtures, from), path.join(root, to));
  }
  yield* fileSystem.copyFile(path.join(fixtures, "bracket-5.blend"), path.join(outside, "b.blend"));
  return { root, outside, path, fileSystem };
});

/** A project's folder, as `workspaceFiles` makes it. */
const workspace = Effect.tap(workspaceFiles, ({ root }) => known(root));

/** Runs one conversion to its end and returns everything it reported. */
const convertAll = (input: Parameters<BlendConversion.BlendConversion["Service"]["convert"]>[0]) =>
  Effect.gen(function* () {
    const conversion = yield* BlendConversion.BlendConversion;
    const seen: Array<BlendConversionStatus> = [];
    yield* conversion.convert(input, (progress) => Effect.sync(() => seen.push(progress)));
    return seen.map(({ status }) => status);
  });

/** Starts a conversion whose progress arrives on a queue. */
const startConversion = (
  input: Parameters<BlendConversion.BlendConversion["Service"]["convert"]>[0],
  method: "convert" | "watch" = "convert",
) =>
  Effect.gen(function* () {
    const conversion = yield* BlendConversion.BlendConversion;
    const progress = yield* Queue.unbounded<BlendConversionStatus>();
    const fiber = yield* conversion[method](input, (value) =>
      Queue.offer(progress, value).pipe(Effect.asVoid),
    ).pipe(Effect.forkChild);
    return { progress, fiber };
  });

/** Runs `effect` against a server whose Blender is a stand-in that writes a GLB. */
const withGlbWriter = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  options: { readonly watcher?: BlendFileWatcher.BlendFileWatcher["Service"] } = {},
) =>
  Effect.gen(function* () {
    const blender = yield* standIn;
    const converts = yield* blender.script(WRITE_GLB);
    return yield* effect.pipe(Effect.provide(layerFor({ blender: converts, ...options })));
  }).pipe(Effect.provide(NodeServices.layer));

/** Moves a file's modification time on, as saving it does. */
const touchFile = (file: string, at: number) =>
  Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
    fileSystem.utimes(file, at / 1000, at / 1000),
  );

// it.effect, not it.live: time limits are reached by moving the TestClock, while the stand-in's
// processes run in real time and are waited on through its pipes, never by time.
describe("BlendConversion", () => {
  it.effect(
    "converts one file at a time; waiting files hear their place and can be cancelled",
    () =>
      Effect.gen(function* () {
        const blender = yield* standIn;
        // Each run says it started and waits to be released, telling the test if it's stopped first.
        const path = yield* blender.script(
          [
            SAY_STARTED,
            "trap 'kill $wait 2>/dev/null; echo > \"$C/stopped\"; exit 143' TERM",
            `${WAIT_FOR_RELEASE} & wait=$!`,
            "wait $wait",
            WRITE_GLB,
          ].join("\n"),
        );
        yield* Effect.gen(function* () {
          const { root } = yield* workspace;
          const a = yield* startConversion({ cwd: root, relativePath: "assembly.blend" });
          expect((yield* Queue.take(a.progress)).status).toBe("converting");
          yield* blender.started;
          const b = yield* startConversion({ cwd: root, relativePath: "bracket.blend" });
          expect(yield* Queue.take(b.progress)).toEqual({ status: "waiting", ahead: 1 });
          const c = yield* startConversion({ cwd: root, relativePath: "bracket-4.blend" });
          expect(yield* Queue.take(c.progress)).toEqual({ status: "waiting", ahead: 2 });
          // B hears the announcement C's arrival made, still one ahead.
          expect(yield* Queue.take(b.progress)).toEqual({ status: "waiting", ahead: 1 });

          yield* Fiber.interrupt(b.fiber);
          expect(yield* Queue.take(c.progress)).toEqual({ status: "waiting", ahead: 1 });
          yield* blender.release;
          expect((yield* Queue.take(a.progress)).status).toBe("ready");
          yield* Fiber.join(a.fiber);
          let next = yield* Queue.take(c.progress);
          while (next.status === "waiting") next = yield* Queue.take(c.progress);
          expect(next.status).toBe("converting");
          yield* blender.started;
          expect(yield* blender.runs).toHaveLength(2);

          // Cancelling a running conversion stops Blender.
          yield* Fiber.interrupt(c.fiber);
          yield* blender.stopped;
        }).pipe(Effect.provide(layerFor({ blender: path })));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("checks a waiting file again when its turn comes, and never converts a swap", () =>
    Effect.gen(function* () {
      const blender = yield* standIn;
      // Only the first run waits to be released, so a second one would be seen, not hang.
      const path = yield* blender.script(
        [`if [ ! -e "$C/waited" ]; then : > "$C/waited"; ${WAIT_FOR_RELEASE}; fi`, WRITE_GLB].join(
          "\n",
        ),
      );
      yield* Effect.gen(function* () {
        const { root, outside, path, fileSystem } = yield* workspace;
        const a = yield* startConversion({ cwd: root, relativePath: "assembly.blend" });
        expect((yield* Queue.take(a.progress)).status).toBe("converting");
        const b = yield* startConversion({ cwd: root, relativePath: "bracket.blend" });
        expect(yield* Queue.take(b.progress)).toEqual({ status: "waiting", ahead: 1 });
        // While it waits, the file becomes a link to one outside the workspace.
        yield* fileSystem.remove(path.join(root, "bracket.blend"));
        yield* fileSystem.symlink(path.join(outside, "b.blend"), path.join(root, "bracket.blend"));
        yield* blender.release;
        yield* Fiber.join(a.fiber);
        yield* Fiber.join(b.fiber);
        // Reads may follow a link out of the workspace now, but a conversion still never runs one.
        expect(yield* Queue.takeAll(b.progress)).toContainEqual({
          status: "unavailable",
          reason: "outsideWorkspace",
        });
        expect(yield* blender.runs).toHaveLength(1);
      }).pipe(Effect.provide(layerFor({ blender: path })));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports a slow, failed or impossible conversion", () =>
    Effect.gen(function* () {
      const { root, outside, path } = yield* workspaceFiles;
      const blender = yield* standIn;
      const input = { cwd: root, relativePath: "bracket.blend" };
      const lastStatus = (
        options: { readonly blender: string; readonly known?: boolean },
        value = input,
        meanwhile: Effect.Effect<void> = Effect.void,
      ) =>
        Effect.gen(function* () {
          if (options.known !== false) yield* known(root);
          const conversion = yield* BlendConversion.BlendConversion;
          const seen: Array<BlendConversionStatus> = [];
          const converting = yield* conversion
            .convert(value, (item) => Effect.sync(() => seen.push(item)))
            .pipe(Effect.forkChild);
          yield* meanwhile;
          yield* Fiber.join(converting);
          return seen.at(-1);
        }).pipe(Effect.provide(layerFor(options)));

      // A first conversion gets a minute: just inside it, it still finishes; at it, Blender stops.
      const firstTry = Duration.minutes(1);
      const releasable = yield* blender.script(
        [SAY_STARTED, WAIT_FOR_RELEASE, WRITE_GLB].join("\n"),
      );
      expect(
        yield* lastStatus(
          { blender: releasable },
          input,
          blender.started.pipe(
            Effect.andThen(TestClock.adjust(Duration.millis(Duration.toMillis(firstTry) - 1))),
            Effect.andThen(blender.release),
          ),
        ),
      ).toMatchObject({ status: "ready" });
      const hangs = yield* blender.script([SAY_STARTED, "exec sleep 600"].join("\n"));
      expect(
        yield* lastStatus(
          { blender: hangs },
          input,
          blender.started.pipe(Effect.andThen(TestClock.adjust(firstTry))),
        ),
      ).toEqual({ status: "slow" });
      const fails = yield* blender.script('echo "Error: no exporter" >&2; exit 1');
      expect(yield* lastStatus({ blender: fails })).toEqual({
        status: "failed",
        log: "Error: no exporter",
      });
      expect(yield* blender.runs).toHaveLength(3);

      // None of these runs Blender.
      const converts = yield* blender.script(WRITE_GLB);
      expect(yield* lastStatus({ blender: blender.missing })).toEqual({
        status: "unavailable",
        reason: "noBlender",
      });
      const older = yield* blender.script(WRITE_GLB, "4.5.3");
      expect(yield* lastStatus({ blender: older })).toEqual({
        status: "unavailable",
        reason: "newerBlender",
        blenderVersion: "4.5.3",
      });
      for (const [options, value] of [
        [{ blender: converts }, { cwd: root, relativePath: path.join(outside, "b.blend") }],
        [{ blender: converts, known: false }, input],
      ] as const) {
        expect(yield* lastStatus(options, value)).toEqual({
          status: "unavailable",
          reason: "outsideWorkspace",
        });
      }
      // Watching a file it can't convert reports that once and ends the watch.
      const watched: Array<BlendConversionStatus> = [];
      yield* Effect.gen(function* () {
        yield* known(root);
        const conversion = yield* BlendConversion.BlendConversion;
        yield* conversion.watch(input, (status) => Effect.sync(() => watched.push(status)));
      }).pipe(Effect.provide(layerFor({ blender: blender.missing })));
      expect(watched, "a watch of a file it can't convert").toEqual([
        { status: "unavailable", reason: "noBlender" },
      ]);
      expect(yield* blender.runs).toHaveLength(3);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps the cache under its size cap, evicting the least recently used first", () =>
    Effect.gen(function* () {
      const blender = yield* standIn;
      const converts = yield* blender.script(WRITE_GLB);
      yield* Effect.gen(function* () {
        yield* TestClock.setTime(Date.UTC(2030, 0, 1));
        const { root, fileSystem } = yield* workspace;
        const conversion = yield* BlendConversion.BlendConversion;
        const names: Record<string, string> = {};
        for (const relativePath of [
          "assembly.blend",
          "bracket.blend",
          "assembly.blend",
          "bracket-4.blend",
        ]) {
          yield* conversion.convert({ cwd: root, relativePath }, (progress) =>
            Effect.sync(() => {
              if (progress.status === "ready")
                names[relativePath] = cacheFileNameOf(progress.relativeUrl);
            }),
          );
        }
        // Each GLB is 10 bytes and the cap holds two: the assembly was used again, the bracket not.
        expect((yield* fileSystem.readDirectory(yield* cacheDirectory)).toSorted()).toEqual(
          [names["assembly.blend"], names["bracket-4.blend"]].toSorted(),
        );
      }).pipe(Effect.provide(layerFor({ blender: converts, cacheMaxBytes: 25 })));

      // P7: a GLB larger than the whole cap is never admitted, and every other entry is kept.
      // The assembly converts to 30 bytes, over the 25 the cache holds.
      const sized = yield* blender.script(
        'case "$*" in *assembly.blend*) printf %030d 0 > "$out";; *) ' + WRITE_GLB + ";; esac",
      );
      yield* Effect.gen(function* () {
        const { root, fileSystem } = yield* workspace;
        const conversion = yield* BlendConversion.BlendConversion;
        const statuses: Array<BlendConversionStatus> = [];
        for (const relativePath of ["bracket.blend", "assembly.blend"]) {
          yield* conversion.convert({ cwd: root, relativePath }, (progress) =>
            Effect.sync(() => void statuses.push(progress)),
          );
        }
        const kept = statuses.flatMap((status) =>
          status.status === "ready" ? [cacheFileNameOf(status.relativeUrl)] : [],
        );
        expect(kept, "only the export that fits is kept").toHaveLength(1);
        expect(statuses.at(-1), "the one past the cap fails").toMatchObject({ status: "failed" });
        // Only the bracket's entry, and no work folder left behind.
        expect(yield* fileSystem.readDirectory(yield* cacheDirectory)).toEqual(kept);
      }).pipe(Effect.provide(layerFor({ blender: sized, cacheMaxBytes: 25 })));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "while watched, converts again when the file or a file it links changes, until it is closed",
    () =>
      Effect.gen(function* () {
        const { watcher, opened, closed, signal } = yield* makeWatcher;
        const blender = yield* standIn;
        const converts = yield* blender.script(WRITE_GLB);
        yield* Effect.gen(function* () {
          const { root, path, fileSystem } = yield* workspace;
          const assembly = yield* fileSystem.realPath(path.join(root, "assembly.blend"));
          const parts = yield* fileSystem.realPath(path.join(root, "parts-5.blend"));
          const live = yield* startConversion(
            { cwd: root, relativePath: "assembly.blend" },
            "watch",
          );
          const statuses = (count: number) =>
            Effect.forEach(Array.from({ length: count }), () => Queue.take(live.progress));

          expect((yield* statuses(2)).map(({ status }) => status)).toEqual(["converting", "ready"]);
          expect(yield* Queue.take(opened)).toEqual([assembly, parts]);

          // Something else in the folder: nothing tracked changed, so nothing converts.
          yield* signal;
          yield* touchFile(assembly, Date.UTC(2031, 0, 1));
          yield* signal;
          expect((yield* Queue.take(closed)).length).toBe(2);
          expect(yield* statuses(2)).toEqual([
            expect.objectContaining({ status: "converting", changed: "assembly.blend" }),
            expect.objectContaining({ status: "ready", cached: false, changed: "assembly.blend" }),
          ]);

          yield* Queue.take(opened);
          yield* touchFile(parts, Date.UTC(2031, 0, 2));
          yield* signal;
          yield* Queue.take(closed);
          expect(yield* statuses(2)).toEqual([
            expect.objectContaining({ status: "converting", changed: "parts-5.blend" }),
            expect.objectContaining({ status: "ready", changed: "parts-5.blend" }),
          ]);
          expect(yield* blender.runs).toHaveLength(3);

          // Closing the preview ends the subscription, and with it the watch.
          yield* Queue.take(opened);
          yield* Fiber.interrupt(live.fiber);
          expect(yield* Queue.take(closed)).toEqual([assembly, parts]);
        }).pipe(Effect.provide(layerFor({ blender: converts, watcher })));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "converts a file replaced with one of the same size and time, never the cached one",
    () =>
      withGlbWriter(
        Effect.gen(function* () {
          const { root, path, fileSystem } = yield* workspace;
          const file = path.join(root, "bracket.blend");
          const at = Date.UTC(2031, 0, 1);
          yield* touchFile(file, at);
          const input = { cwd: root, relativePath: "bracket.blend" };
          expect(yield* convertAll(input)).toEqual(["converting", "ready"]);
          // A checkout writes another file in its place, with the same size and time.
          const replacement = path.join(root, "bracket.blend.new");
          yield* fileSystem.copyFile(file, replacement);
          yield* touchFile(replacement, at);
          yield* fileSystem.rename(replacement, file);
          expect(yield* convertAll(input)).toEqual(["converting", "ready"]);
          // A once-only conversion converts it, and hears of no change after.
          const once = yield* startConversion({ ...input, once: true }, "watch");
          expect((yield* Queue.take(once.progress)).status).toBe("ready");
          yield* Fiber.join(once.fiber);
        }),
      ),
  );

  it.effect(
    "converts a file saved past the size limit only when asked, judged by its size now",
    () =>
      withGlbWriter(
        Effect.gen(function* () {
          const { root, path, fileSystem } = yield* workspace;
          const byteLength = BLEND_LARGE_FILE_BYTES + 1;
          yield* fileSystem.truncate(path.join(root, "bracket.blend"), byteLength);
          const input = { cwd: root, relativePath: "bracket.blend" };
          const watched = yield* startConversion(input, "watch");
          expect(yield* Queue.take(watched.progress)).toEqual({ status: "large", byteLength });
          yield* Fiber.join(watched.fiber);
          expect(yield* convertAll(input)).toEqual(["converting", "ready"]);
        }),
      ),
  );

  it.effect(
    "converts a compressed file small on disk only when asked, once it inflates past the limit or may",
    () =>
      withGlbWriter(
        Effect.gen(function* () {
          const { root, path, fileSystem } = yield* workspace;
          const file = path.join(root, "bracket-4.blend");
          const bytes = NodeZlib.zstdDecompressSync(yield* fileSystem.readFile(file));
          // A block of zeros past the limit right after the header, which zstd packs small.
          const block = new Uint8Array(24);
          block.set(new TextEncoder().encode("DATA"));
          new DataView(block.buffer).setInt32(4, BLEND_LARGE_FILE_BYTES + 1, true);
          const zeros = Buffer.alloc(16 * 1024 * 1024);
          const packed = Buffer.concat(
            yield* Effect.promise(() =>
              NodeStream.Readable.from(
                (function* () {
                  yield Buffer.from(bytes.subarray(0, 12));
                  yield Buffer.from(block);
                  for (let left = BLEND_LARGE_FILE_BYTES + 1; left > 0; left -= zeros.byteLength) {
                    yield zeros.subarray(0, Math.min(left, zeros.byteLength));
                  }
                  yield Buffer.from(bytes.subarray(12));
                })(),
              )
                .pipe(NodeZlib.createZstdCompress())
                .toArray(),
            ),
          );
          expect(packed.byteLength).toBeLessThan(BLEND_LARGE_FILE_BYTES);
          yield* fileSystem.writeFile(file, packed);
          const input = { cwd: root, relativePath: "bracket-4.blend" };
          const watched = yield* startConversion(input, "watch");
          expect(yield* Queue.take(watched.progress)).toEqual({
            status: "large",
            byteLength: packed.byteLength,
          });
          yield* Fiber.join(watched.fiber);
          expect(yield* convertAll(input)).toEqual(["converting", "ready"]);

          // Read only as far as the details' memory budget, its size once inflated still unknown:
          // asked first as well. Five 16 MiB blocks the read keeps, past its 64 MiB.
          const kept = new Uint8Array(24 + 16 * 1024 * 1024);
          kept.set(new TextEncoder().encode("ID"));
          new DataView(kept.buffer).setInt32(4, 16 * 1024 * 1024, true);
          const unknown = NodeZlib.zstdCompressSync(
            Buffer.concat([
              bytes.subarray(0, 12),
              kept,
              kept,
              kept,
              kept,
              kept,
              bytes.subarray(12),
            ]),
          );
          yield* fileSystem.writeFile(path.join(root, "unknown.blend"), unknown);
          const unsized = { cwd: root, relativePath: "unknown.blend" };
          const asked = yield* startConversion(unsized, "watch");
          expect(yield* Queue.take(asked.progress)).toEqual({
            status: "large",
            byteLength: unknown.byteLength,
          });
          yield* Fiber.join(asked.fiber);
        }),
      ),
  );

  it.effect("never watches a linked library among the server's own files", () =>
    Effect.gen(function* () {
      const { watcher, opened } = yield* makeWatcher;
      yield* Effect.gen(function* () {
        const { root, path, fileSystem } = yield* workspace;
        const config = yield* ServerConfig.ServerConfig;
        yield* fileSystem.makeDirectory(config.secretsDir, { recursive: true });
        const secret = path.join(config.secretsDir, "parts-5.blend");
        yield* fileSystem.rename(path.join(root, "parts-5.blend"), secret);
        yield* fileSystem.symlink(secret, path.join(root, "parts-5.blend"));
        const assembly = yield* fileSystem.realPath(path.join(root, "assembly.blend"));
        const live = yield* startConversion({ cwd: root, relativePath: "assembly.blend" }, "watch");
        expect(yield* Queue.take(opened)).toEqual([assembly]);
        yield* Fiber.interrupt(live.fiber);
      }).pipe((effect) => withGlbWriter(effect, { watcher }));
    }),
  );
});

const blenderOnPath = (process.env.PATH ?? "")
  .split(NodePath.delimiter)
  .filter(Boolean)
  .map((dir) => NodePath.join(dir, "blender"))
  // An agent shell's PATH starts with T3's shim, which would queue `-b` behind the machine's heavy runs.
  .find(
    (candidate) =>
      NodeFS.existsSync(candidate) &&
      !(
        NodeFS.statSync(candidate).size <= 4096 &&
        NodeFS.readFileSync(candidate, "utf8").includes(BLENDER_SHIM_MARKER)
      ),
  );

/** Runs `script` in background Blender, which uses no GPU, with `bpy` imported. */
const inBlender = (script: string) =>
  NodeChildProcess.execFileSync(
    blenderOnPath!,
    [
      "--background",
      "--factory-startup",
      "--python-exit-code",
      "1",
      "--python-expr",
      `import bpy\n${script}`,
    ],
    // A sync call blocks the test's own timeout, so a stuck Blender would hang the whole run.
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 },
  );

/** The GLB's JSON chunk, read as glTF's binary container lays it out. */
const glbJson = (bytes: Buffer) => {
  expect(bytes.toString("latin1", 0, 4)).toBe("glTF");
  expect(bytes.readUInt32LE(4)).toBe(2);
  expect(bytes.readUInt32LE(8)).toBe(bytes.byteLength);
  const length = bytes.readUInt32LE(12);
  expect(bytes.toString("latin1", 16, 20)).toBe("JSON");
  return JSON.parse(bytes.toString("utf8", 20, 20 + length)) as {
    readonly asset: { readonly version: string };
    readonly nodes?: ReadonlyArray<{ readonly name?: string }>;
  };
};

describe.skipIf(blenderOnPath === undefined)("BlendConversion with a real Blender", () => {
  it.live(
    "converts a real .blend to a GLB with its scripts off, and again once a file it links is saved",
    () =>
      Effect.gen(function* () {
        const version = /Blender (\d+\.\d+\.\d+)/.exec(
          NodeChildProcess.execFileSync(blenderOnPath!, ["--version"], {
            encoding: "utf8",
            timeout: 60_000,
          }),
        )![1]!;
        // Blender, through a script that notes how its first run was started.
        const blender = yield* standIn;
        const noted = (name: string) => NodePath.join(blender.dir, name);
        const wrapper = yield* blender.script(
          [
            'if [ ! -e "$C/env" ]; then /usr/bin/env > "$C/env"; pwd > "$C/cwd"; printf "%s\\n" "$@" > "$C/args"; fi',
            `exec '${blenderOnPath}' "$@"`,
          ].join("\n"),
          version,
        );
        yield* Effect.gen(function* () {
          const { root, path, fileSystem } = yield* workspace;
          const parts = path.join(root, "parts.blend");
          const main = path.join(root, "main.blend");
          const marker = path.join(root, "script-ran");
          // Parts with a cube; main with a cube of its own, the parts' cube linked in, and a
          // script set to run whenever the file opens.
          inBlender(`
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.mesh.primitive_cube_add()
bpy.context.object.name = "Part"
bpy.ops.wm.save_as_mainfile(filepath=${JSON.stringify(parts)})
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.mesh.primitive_cube_add(location=(3, 0, 0))
bpy.context.object.name = "Own"
with bpy.data.libraries.load(${JSON.stringify(parts)}, link=True) as (source, linked):
    linked.objects = ["Part"]
for obj in linked.objects:
    bpy.context.scene.collection.objects.link(obj)
text = bpy.data.texts.new("autorun.py")
text.write("open(" + repr(${JSON.stringify(marker)}) + ", 'w').write('ran')")
text.use_module = True
bpy.ops.wm.save_as_mainfile(filepath=${JSON.stringify(main)})
`);
          const input = { cwd: root, relativePath: "main.blend" };
          const conversion = yield* BlendConversion.BlendConversion;
          const converted = Effect.gen(function* () {
            const seen: Array<BlendConversionStatus> = [];
            yield* conversion.convert(input, (status) => Effect.sync(() => seen.push(status)));
            return seen;
          });

          const first = yield* converted;
          expect(first.map(({ status }) => status)).toEqual(["converting", "ready"]);
          const ready = first[1]!;
          if (ready.status !== "ready") throw new Error("not ready");
          const glb = glbJson(
            NodeFS.readFileSync(
              path.join(yield* cacheDirectory, cacheFileNameOf(ready.relativeUrl)),
            ),
          );
          expect(glb.asset.version).toBe("2.0");
          expect(glb.nodes?.map((node) => node.name)).toEqual(
            expect.arrayContaining(["Own", "Part"]),
          );
          // Scripts in the file never ran: Blender was told so before it opened the file.
          expect(NodeFS.existsSync(marker)).toBe(false);
          const args = NodeFS.readFileSync(noted("args"), "utf8").trimEnd().split("\n");
          expect(args).toContain("--disable-autoexec");
          expect(args.indexOf("--disable-autoexec")).toBeLessThan(
            args.indexOf(yield* fileSystem.realPath(main)),
          );
          // Blender ran privately: only this environment, its temp files and settings in a work
          // folder of its own, never T3's variables, and the folder is gone once it is done.
          const cacheDir = yield* cacheDirectory;
          const env = Object.fromEntries(
            NodeFS.readFileSync(noted("env"), "utf8")
              .trimEnd()
              .split("\n")
              .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
          );
          expect(env, "only this environment").toMatchObject({
            PATH: "/bin",
            TMPDIR: expect.stringContaining(cacheDir),
            BLENDER_USER_CONFIG: expect.stringContaining(cacheDir),
          });
          expect(env.T3CODE_HOME, "no T3 variables").toBeUndefined();
          expect(env.HOME, "nothing else of the server's environment").toBeUndefined();
          expect(
            NodeFS.readFileSync(noted("cwd"), "utf8"),
            "its private folder, never the file's",
          ).toContain(cacheDir);
          expect(
            (yield* fileSystem.readDirectory(cacheDir)).filter((name) => name.startsWith(".")),
            "the work folder is gone",
          ).toEqual([]);

          expect(yield* converted).toEqual([
            expect.objectContaining({ status: "ready", cached: true }),
          ]);
          // Saving the linked file, as a person does in Blender, makes the next preview convert.
          inBlender(`
bpy.ops.wm.open_mainfile(filepath=${JSON.stringify(parts)})
bpy.data.objects["Part"].location.z = 2
bpy.ops.wm.save_mainfile()
`);
          expect((yield* converted).map(({ status }) => status)).toEqual(["converting", "ready"]);
          expect(yield* blender.runs).toHaveLength(2);
        }).pipe(Effect.provide(layerFor({ blender: wrapper })));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});
