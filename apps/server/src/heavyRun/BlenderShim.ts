import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  resolveSelfInvocation,
  type SelfInvocation,
  selfInvocationArgs,
} from "@t3tools/shared/nodeRuntime";
import { quoteShell } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as BlenderDetection from "../blend/BlenderDetection.ts";
import { HEAVY_RUN_SLICE, SLICE_OVERRIDE } from "./HeavyRunHost.ts";
import * as ServerSettings from "../serverSettings.ts";

/**
 * The `blender` agents' shells find first. A background run (`-b`, before any `--`) waits in
 * the machine's heavy-run queue with the agent's thread as holder; anything else is Blender.
 */
export const renderBlenderShim = (input: {
  /** The real Blender, by absolute path, so the shim never finds itself. */
  readonly blender: string;
  /** The running T3, whose `heavy-run` the shim calls. */
  readonly t3: SelfInvocation;
}) => {
  const heavyRun = selfInvocationArgs(input.t3, ["heavy-run", "--"]).map(quoteShell).join(" ");
  return [
    "#!/bin/sh",
    `${BlenderDetection.BLENDER_SHIM_MARKER} (-b) through \`t3 heavy-run\`.`,
    `blender=${quoteShell(input.blender)}`,
    `t3=${quoteShell(input.t3.command)}`,
    "queue=",
    'for arg in "$@"; do',
    "  case $arg in",
    "    --) break ;;",
    "    -b | --background) queue=1; break ;;",
    "  esac",
    "done",
    // Inside a heavy run, Blender is already in that run's budget: no CLI to start.
    "case $(cat /proc/self/cgroup 2>/dev/null) in",
    `  */"\${${SLICE_OVERRIDE}:-${HEAVY_RUN_SLICE}}"/*) queue= ;;`,
    "esac",
    '[ -n "$queue" ] || exec "$blender" "$@"',
    'if [ ! -x "$t3" ]; then',
    "  echo 'blender: T3 Code has moved or updated, so this background run cannot be queued. Restart T3 Code, or run it with `t3 heavy-run`.' >&2",
    "  exit 127",
    "fi",
    `ELECTRON_RUN_AS_NODE=1 exec "$t3" ${heavyRun} "$blender" "$@"`,
    "",
  ].join("\n");
};

/**
 * Writes the shim into `dir` for `blender`, or removes it when there is no Blender or the
 * detected one is the shim itself: a server started from an agent's shell can find it on PATH,
 * by any spelling of the folder.
 */
export const updateBlenderShim = Effect.fn("BlenderShim.update")(function* (input: {
  readonly dir: string;
  readonly blender: string | null;
  readonly t3: SelfInvocation;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const shimPath = path.join(input.dir, "blender");
  const realPath = (file: string) => fs.realPath(file).pipe(Effect.option);
  const shim = yield* realPath(shimPath);
  const found = input.blender === null ? Option.none<string>() : yield* realPath(input.blender);
  const isShim = Option.isSome(shim) && Option.isSome(found) && shim.value === found.value;
  if (input.blender === null || isShim) {
    yield* fs.remove(shimPath, { force: true });
    return;
  }
  yield* fs.makeDirectory(input.dir, { recursive: true });
  // Renamed into place, so a shell never runs a half-written shim.
  const written = `${shimPath}.${process.pid}`;
  yield* fs.writeFileString(written, renderBlenderShim({ blender: input.blender, t3: input.t3 }));
  yield* fs.chmod(written, 0o755);
  yield* fs.rename(written, shimPath);
});

/** The Blender a shim written by `renderBlenderShim` runs. */
const bakedBlender = (shim: string) => {
  const quoted = /^blender='(.*)'$/m.exec(shim)?.[1];
  return quoted === undefined ? null : quoted.replaceAll("'\\''", "'");
};

/**
 * Points a shim a previous T3 left at this T3, keeping its Blender while that still exists, so
 * agents launched before detection finishes never run a T3 that has moved or updated.
 */
export const refreshBlenderShim = Effect.fn("BlenderShim.refresh")(function* (input: {
  readonly dir: string;
  readonly t3: SelfInvocation;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const previous = yield* fs.readFileString(path.join(input.dir, "blender")).pipe(Effect.option);
  if (Option.isNone(previous)) return;
  const blender = bakedBlender(previous.value);
  const exists =
    blender !== null && (yield* fs.exists(blender).pipe(Effect.orElseSucceed(() => false)));
  yield* updateBlenderShim({ dir: input.dir, blender: exists ? blender : null, t3: input.t3 });
});

/** Keeps the shim in the agents' command folder in step with the Blender the server detects. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) !== "linux") return;
    const dir = yield* (yield* AgentScope).agentBin;
    if (dir === undefined) return;
    const detection = yield* BlenderDetection.BlenderDetection;
    const settings = yield* ServerSettings.ServerSettingsService;
    const t3 = yield* resolveSelfInvocation();
    const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();

    // Detection runs `blender --version` (about 0.3 s warm), too slow to hold up startup for.
    yield* refreshBlenderShim({ dir, t3 }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not refresh the blender shim for agents", { cause }),
      ),
    );
    const update = detection.find.pipe(
      Effect.flatMap((blender) => updateBlenderShim({ dir, blender: blender?.path ?? null, t3 })),
      Effect.provideContext(context),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not update the blender shim for agents", { cause }),
      ),
    );

    const changes = yield* settings.subscribeChanges;
    const current = yield* settings.getSettings.pipe(
      Effect.map((value) => value.blenderPath),
      Effect.orElseSucceed(() => ""),
    );
    yield* Stream.concat(
      Stream.succeed(current),
      changes.pipe(Stream.map((value) => value.blenderPath)),
    ).pipe(
      Stream.changes,
      Stream.runForEach(() => update),
      Effect.forkScoped,
    );
  }),
);
