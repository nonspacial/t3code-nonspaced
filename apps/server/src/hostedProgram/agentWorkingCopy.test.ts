// oxlint-disable effecttsgo/node-builtin-import -- fixtures write real .blend stand-ins into a temp workspace.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, expect, it } from "@effect/vitest";
import { CommandId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";

import * as HostedBlenderHost from "../../testkit/HostedBlenderHost.ts";
import { layerHostedProgramServices } from "../../testkit/HostedProgramServices.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { startAgentWorkingCopy } from "./agentWorkingCopy.ts";
import * as HostedProgram from "./HostedProgram.ts";
import { workingCopyName } from "./workingCopies.ts";

/** T3's own threads, projects and settings, which each case's hosted Blender runs over. */
const support = McpToolkitSupport.makeMcpTestBaseLayer({
  prefix: "t3-wip-",
  name: "agent-working-copy",
  settings: { hostedBlenderEnabled: true },
});

let threads = 0;

/**
 * What `blender_start` answers once it has copied and opened, with no agent session holding the
 * thread's hosted Blender MCP and a helper that exits at once: that the agent can't reach it,
 * in whichever words fit how far the launch got when it asked.
 */
const NO_ACCESS = /^\S+ is open|^T3 lost its connection to the hosted Blender/;

/**
 * A thread whose workspace is a temp folder, and the real hosted Blender service on a host whose
 * helper never starts Blender, wired as the server wires it.
 */
const workspace = Effect.fnUntraced(function* (
  options: {
    /** The files every part sees, the service's copy included, such as a drive with no links. */
    readonly fileSystem?: (base: FileSystem.FileSystem) => FileSystem.FileSystem;
    /** Copies an earlier run of the thread's Blender kept, written before the service starts. */
    readonly kept?: (stateDir: string, threadId: ThreadId) => void;
  } = {},
) {
  const base = yield* Effect.context<Layer.Success<typeof support>>();
  const hostDir = yield* HostedBlenderHost.tempDir("t3-wip-host-");
  const root = yield* HostedBlenderHost.tempDir("t3-wip-");
  const host = HostedBlenderHost.makeFakeBlenderHost(hostDir);
  // Named so its working copies are `<name>.wip-3c4d5e6f.blend`.
  const threadId = ThreadId.make(`thread-${++threads}-1a2b3c4d5e6f`);
  yield* Context.get(base, Orchestrator.OrchestratorV2).dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create-${threadId}`),
    threadId,
    projectId: ProjectId.make("project-wip"),
    title: "Hero pass",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-cheap" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: root,
    createdBy: "user",
    creationSource: "web",
  });
  const stateDir = NodePath.join(hostDir, "t3");
  options.kept?.(NodePath.join(stateDir, "userdata", "hosted-programs", "blender"), threadId);
  const files = (options.fileSystem ?? ((same) => same))(Context.get(base, FileSystem.FileSystem));
  const hosted = yield* Layer.build(
    layerHostedProgramServices.pipe(
      Layer.provideMerge(ServerConfig.layerTest(root, stateDir)),
      // The fake host: its Blender on PATH, and the helper where a build would point.
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.succeed(HostProcess.Environment, {
            PATH: host.bin,
            T3CODE_HIDDEN_DISPLAY_PATH: host.helper,
          }),
          Layer.succeed(HostProcess.HomeDirectory, host.dir),
          Layer.succeed(FileSystem.FileSystem, files),
          McpProviderSessions.layer,
        ),
      ),
      Layer.provide(Layer.succeedContext(base)),
    ),
  );
  const service = Context.get(hosted, HostedProgram.HostedProgram);
  const context = Context.add(Context.merge(base, hosted), FileSystem.FileSystem, files);
  const start = (path: string) =>
    startAgentWorkingCopy({ threadId, path }).pipe(Effect.provideContext(context));
  /** The thread's master, as the pane's Master side shows it now. */
  const master = Stream.runHead(service.masterState(threadId)).pipe(Effect.map(Option.getOrThrow));
  /** The thread's Blender as it is now. */
  const state = Stream.runHead(service.threadState(threadId)).pipe(Effect.map(Option.getOrThrow));
  return {
    root,
    threadId,
    start,
    state,
    master,
    /** `blender_start`, answered once it has copied and opened: the agent has no access. */
    startWithoutAccess: (path: string) =>
      start(path).pipe(
        Effect.flip,
        Effect.tap((error) => Effect.sync(() => expect(error.reason).toMatch(NO_ACCESS))),
        // Each launch ends at once, as the helper's does here, before the next one.
        Effect.andThen(
          service.threadState(threadId).pipe(
            Stream.filter((now) => now.status !== "starting" && now.status !== "running"),
            Stream.runHead,
          ),
        ),
      ),
    /** Nothing is starting in the thread's Blender, and nothing was ever launched in it. */
    openedNothing: Effect.gen(function* () {
      expect(["starting", "running"]).not.toContain((yield* state).status);
      expect(host.launches()).toEqual([]);
    }),
    /** The files the thread's Blender was launched with, in order, relative to the workspace. */
    opened: () =>
      host.launches().map((args) => {
        const file = args.split(" ").find((arg) => /\.blend$/i.test(arg));
        return file === undefined ? undefined : NodePath.relative(root, file);
      }),
    /** Whether each launch asked Blender to restore the copy it kept. */
    restored: () => host.launches().map((args) => args.split(" ").includes("--t3-recover")),
  };
});

const writeMaster = (root: string, relative: string, body = "master") => {
  const file = NodePath.join(root, relative);
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, body);
  return file;
};

/** A copy of `relativePath` an earlier run kept for the thread, as T3 records it. */
const keptCopy =
  (relativePath: string, record: { readonly reloaded?: true }) =>
  (hostedDir: string, threadId: ThreadId) => {
    const key = `workspace:${relativePath}`;
    const folder = NodePath.join(
      hostedDir,
      "recovery",
      Buffer.from(threadId).toString("base64url"),
      NodeCrypto.createHash("sha256").update(key).digest("hex"),
    );
    NodeFS.mkdirSync(folder, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(folder, "session.blend"), "unsaved work");
    NodeFS.writeFileSync(
      NodePath.join(folder, "record.json"),
      JSON.stringify({
        threadId,
        file: { kind: "workspace", relativePath },
        kind: "closed",
        recovery: true,
        keptAt: 1,
        ...record,
      }),
    );
  };

// Live services: each launch runs the helper as a real process.
it.layer(support, { excludeTestServices: true })("startAgentWorkingCopy", (it) => {
  it.effect(
    "B13: opens the file as on disk past a copy a reload kept, leaving the copy for the person",
    () =>
      Effect.gen(function* () {
        const copy = "hero.wip-3c4d5e6f.blend";
        const start = Effect.fnUntraced(function* (reloaded: boolean) {
          const thread = yield* workspace({
            kept: keptCopy(copy, reloaded ? { reloaded: true } : {}),
          });
          writeMaster(thread.root, "hero.blend");
          writeMaster(thread.root, copy, "agent edits");
          yield* thread.startWithoutAccess("hero.blend");
          return { opened: thread.opened(), restored: thread.restored() };
        });
        // The work a reload kept is older than the file on disk, so the agent gets the file.
        assert.deepEqual(yield* start(true), { opened: [copy], restored: [false] });
        // Its own quit without saving keeps work only it can get back, which it gets.
        assert.deepEqual(yield* start(false), { opened: [copy], restored: [true] });
      }).pipe(Effect.scoped),
  );

  it.effect("copies the master beside itself and opens the copy in the thread's Blender", () =>
    Effect.gen(function* () {
      const thread = yield* workspace();
      writeMaster(thread.root, "models/hero.blend");
      const ended = yield* thread.startWithoutAccess("models/hero.blend");
      const copy = NodePath.join(thread.root, "models", "hero.wip-3c4d5e6f.blend");
      assert.equal(NodeFS.readFileSync(copy, "utf8"), "master");
      // Always Blender's, whatever program the thread knew its master by.
      assert.deepEqual(thread.opened(), ["models/hero.wip-3c4d5e6f.blend"]);
      expect(Option.getOrThrow(ended)).toMatchObject({
        copyTargets: [{ profile: "blender", relativePath: "models/hero.wip-3c4d5e6f.blend" }],
      });
      // N8: the copy's master is the thread's master from now on, so the pane can switch to it.
      expect(yield* thread.master).toMatchObject({
        status: "notOpen",
        relativePath: "models/hero.blend",
      });
      // Named after the master and the thread, which is how a hold or delete knows it is T3's own.
      expect(workingCopyName("Hero Final.BLEND", thread.threadId)).toBe(
        "Hero Final.wip-3c4d5e6f.blend",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the thread's earlier working copy, and takes an absolute path", () =>
    Effect.gen(function* () {
      const thread = yield* workspace();
      const master = writeMaster(thread.root, "hero.blend", "new master");
      const copy = writeMaster(thread.root, "hero.wip-3c4d5e6f.blend", "agent edits");
      yield* thread.startWithoutAccess(master);
      assert.equal(NodeFS.readFileSync(copy, "utf8"), "agent edits");

      // The agent names the copy itself: opened, not made again.
      yield* thread.startWithoutAccess("hero.wip-3c4d5e6f.blend");
      assert.equal(NodeFS.readFileSync(copy, "utf8"), "agent edits", "the copy named directly");

      // No room to stage another copy beside the master: the existing one still reopens.
      NodeFS.chmodSync(thread.root, 0o555);
      yield* Effect.addFinalizer(() => Effect.sync(() => NodeFS.chmodSync(thread.root, 0o755)));
      yield* thread.startWithoutAccess("hero.blend");
      assert.deepEqual(thread.opened(), [
        "hero.wip-3c4d5e6f.blend",
        "hero.wip-3c4d5e6f.blend",
        "hero.wip-3c4d5e6f.blend",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { path: "/etc/hero.blend", reason: "workspace" },
    { path: "../outside.blend", reason: "workspace" },
    { path: "notes.txt", reason: ".blend" },
    { path: "missing.blend", reason: "not found" },
    // Another thread's held working copy, which an agent listing the workspace can see.
    { path: ".t3/held-working-copies/copy-id/copy.blend", reason: "Settings › Hosted programs" },
  ])("refuses $path", ({ path, reason }) =>
    Effect.gen(function* () {
      const thread = yield* workspace();
      writeMaster(thread.root, "notes.txt");
      const held = writeMaster(thread.root, ".t3/held-working-copies/copy-id/copy.blend", "held");
      const error = yield* Effect.flip(thread.start(path));
      expect(error.reason).toContain(reason);
      expect(NodeFS.readdirSync(NodePath.dirname(held))).toEqual(["copy.blend"]);
      yield* thread.openedNothing;
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    {
      kind: "a symlink in the working copy's place",
      make: (root: string) => {
        const master = writeMaster(root, "hero.blend");
        NodeFS.symlinkSync(master, NodePath.join(root, "hero.wip-3c4d5e6f.blend"));
        return { path: "hero.blend", master };
      },
    },
    {
      kind: "a hard link in the working copy's place",
      make: (root: string) => {
        const master = writeMaster(root, "hero.blend");
        NodeFS.linkSync(master, NodePath.join(root, "hero.wip-3c4d5e6f.blend"));
        return { path: "hero.blend", master };
      },
    },
    {
      kind: "a working copy named directly that is a hard link to it",
      make: (root: string) => {
        const master = writeMaster(root, "hero.blend");
        NodeFS.linkSync(master, NodePath.join(root, "hero.wip-3c4d5e6f.blend"));
        return { path: "hero.wip-3c4d5e6f.blend", master };
      },
    },
    {
      kind: "a direct working copy whatever the extension's case",
      make: (root: string) => {
        const master = writeMaster(root, "Hero.BLEND");
        NodeFS.linkSync(master, NodePath.join(root, "Hero.wip-3c4d5e6f.blend"));
        return { path: "Hero.wip-3c4d5e6f.blend", master };
      },
    },
    {
      kind: "a direct working copy whose master can't be found",
      make: (root: string) => {
        writeMaster(root, "hero.wip-3c4d5e6f.blend");
        return { path: "hero.wip-3c4d5e6f.blend", master: null };
      },
    },
    {
      kind: "a folder by the master's name",
      make: (root: string) => {
        NodeFS.mkdirSync(NodePath.join(root, "hero.BLEND"));
        writeMaster(root, "hero.wip-3c4d5e6f.blend");
        return { path: "hero.wip-3c4d5e6f.blend", master: null };
      },
    },
  ])("never opens the master through $kind", ({ make }) =>
    Effect.gen(function* () {
      const thread = yield* workspace();
      const { path, master } = make(thread.root);
      const error = yield* Effect.flip(thread.start(path));
      expect(error.reason).toContain("not a separate copy");
      yield* thread.openedNothing;
      if (master !== null) assert.equal(NodeFS.readFileSync(master, "utf8"), "master");
    }).pipe(Effect.scoped),
  );

  it.effect("makes the working copy on a drive with no hard links, and reuses it after", () =>
    Effect.gen(function* () {
      // exFAT, FAT32 and many SMB mounts refuse every hard link.
      const thread = yield* workspace({
        fileSystem: (base) => ({
          ...base,
          link: (from: string) =>
            Effect.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "FileSystem",
                method: "link",
                pathOrDescriptor: from,
                syscall: "link",
                cause: Object.assign(new Error("EPERM"), { code: "EPERM" }),
              }),
            ),
        }),
      });
      writeMaster(thread.root, "hero.blend");
      yield* thread.startWithoutAccess("hero.blend");
      const copy = NodePath.join(thread.root, "hero.wip-3c4d5e6f.blend");
      assert.equal(NodeFS.readFileSync(copy, "utf8"), "master");
      NodeFS.writeFileSync(copy, "agent edits");
      yield* thread.startWithoutAccess("hero.blend");
      assert.equal(NodeFS.readFileSync(copy, "utf8"), "agent edits");
      assert.deepEqual(NodeFS.readdirSync(thread.root).toSorted(), [
        "hero.blend",
        "hero.wip-3c4d5e6f.blend",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("makes one copy when two starts race, and replaces nothing", () =>
    Effect.gen(function* () {
      const thread = yield* workspace();
      writeMaster(thread.root, "hero.blend");
      const answers = yield* Effect.all(
        Array.from({ length: 4 }, () => thread.start("hero.blend").pipe(Effect.flip)),
        { concurrency: "unbounded" },
      );
      // Every start got as far as the open; none was refused a copy another one made.
      for (const answer of answers) expect(answer.reason).toMatch(NO_ACCESS);
      assert.deepEqual(NodeFS.readdirSync(thread.root).toSorted(), [
        "hero.blend",
        "hero.wip-3c4d5e6f.blend",
      ]);
    }).pipe(Effect.scoped),
  );
});
