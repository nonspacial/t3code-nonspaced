import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  resolveSelfInvocation,
  type SelfInvocation,
  selfInvocationArgs,
} from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as BlenderDetection from "../blend/BlenderDetection.ts";
import * as ServerSettings from "../serverSettings.ts";
import { HEAVY_RUN_SLICE } from "./HeavyRunHost.ts";

const quoteShell = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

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
    "# Written by T3 Code: queues background Blender runs (-b) through `t3 heavy-run`.",
    `blender=${quoteShell(input.blender)}`,
    `t3=${quoteShell(input.t3.command)}`,
    "queue=",
    'for arg in "$@"; do',
    "  case $arg in",
    "    --) break ;;",
    "    -b | --background) queue=1; break ;;",
    "  esac",
    "done",
    // Inside a heavy run, Blender is already in that run's budget.
    "case $(cat /proc/self/cgroup 2>/dev/null) in",
    `  */${HEAVY_RUN_SLICE}/*) queue= ;;`,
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

/** Keeps the shim in the agents' command folder in step with the Blender the server detects. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) !== "linux") return;
    const dir = yield* (yield* AgentScope).agentBin;
    if (dir === undefined) return;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const detection = yield* BlenderDetection.BlenderDetection;
    const settings = yield* ServerSettings.ServerSettingsService;
    const t3 = yield* resolveSelfInvocation();
    const shimPath = path.join(dir, "blender");

    const update = Effect.gen(function* () {
      const blender = yield* detection.find;
      // A server started from an agent's shell could otherwise detect its own shim.
      if (blender === null || path.dirname(blender.path) === dir) {
        yield* fs.remove(shimPath, { force: true });
        return;
      }
      yield* fs.makeDirectory(dir, { recursive: true });
      // Renamed into place, so a shell never runs a half-written shim.
      const written = `${shimPath}.${process.pid}`;
      yield* fs.writeFileString(written, renderBlenderShim({ blender: blender.path, t3 }));
      yield* fs.chmod(written, 0o755);
      yield* fs.rename(written, shimPath);
    }).pipe(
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
