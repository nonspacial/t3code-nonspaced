// @effect-diagnostics nodeBuiltinImport:off -- the process's own pid, signal numbers and RAM size come from the host.
import * as NodeOS from "node:os";

import { agentScopeCommand } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/** A process, told apart from a later one that reuses its pid. */
export interface ProcessRef {
  readonly pid: number;
  readonly startTime: string;
}

export interface RunMemory {
  readonly current?: number | undefined;
  readonly peak?: number | undefined;
}

export interface LaunchedRun {
  readonly process: ProcessRef;
  /** Where the run's memory is counted, once systemd has moved it into its scope. */
  readonly controlGroup: Effect.Effect<string | undefined>;
  /** Signal deaths come back as 128 plus the signal number, as a shell reports them. */
  readonly exitCode: Effect.Effect<number, HeavyRunLaunchError>;
  /** Stops the whole run, its children included. */
  readonly stop: Effect.Effect<void>;
}

export class HeavyRunLaunchError extends Schema.TaggedError<HeavyRunLaunchError>()(
  "HeavyRunLaunchError",
  { command: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not run ${this.command}.`;
  }
}

/** The machine the queue runs on: its memory, its processes, and how a run is started. */
export class HeavyRunHost extends Context.Service<
  HeavyRunHost,
  {
    /** False without systemd user scopes: runs can't be measured, so the queue lets them straight through. */
    readonly scopes: boolean;
    readonly totalMemory: number;
    readonly availableMemory: Effect.Effect<number>;
    readonly self: ProcessRef;
    readonly isAlive: (process: ProcessRef) => Effect.Effect<boolean>;
    readonly readMemory: (controlGroup: string) => Effect.Effect<RunMemory>;
    /** Starts the command in its own scope named `unit` when scopes are on, with this process's stdio. */
    readonly launch: (input: {
      readonly unit: string;
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly cwd?: string | undefined;
      readonly env?: Record<string, string> | undefined;
    }) => Effect.Effect<LaunchedRun, HeavyRunLaunchError, Scope.Scope>;
  }
>()("t3/heavyRun/HeavyRunHost") {}

// Under app-t3code.slice beside the agents, outside any server's own slice, so a server
// restart leaves runs alone.
const HEAVY_RUN_SLICE = "app-t3code-heavy.slice";
const SCOPE_OPTIONS = ["--collect", "--property=TimeoutStopSec=10s"];

/** Field 22 of /proc/<pid>/stat, counted after the command name, which may hold spaces. */
const parseStartTime = (stat: string) => stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];

const parseMemAvailable = (meminfo: string) => {
  const kib = /^MemAvailable:\s+(\d+) kB$/m.exec(meminfo)?.[1];
  return kib === undefined ? undefined : Number(kib) * 1024;
};

const parseCounter = (text: string) => {
  const value = Number(text.trim());
  return text.trim().length > 0 && Number.isSafeInteger(value) ? value : undefined;
};

const signalExitCode = (cause: unknown) => {
  const signal = /receipt of signal: '(\w+)'/.exec(String(cause))?.[1];
  const number =
    signal === undefined
      ? undefined
      : NodeOS.constants.signals[signal as keyof typeof NodeOS.constants.signals];
  return number === undefined ? undefined : 128 + number;
};

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const hostEnvironment = yield* HostProcess.Environment;
  const linux = platform === "linux";

  const readStartTime = (pid: number) =>
    linux
      ? fileSystem.readFileString(`/proc/${pid}/stat`).pipe(
          Effect.map(parseStartTime),
          Effect.orElseSucceed(() => undefined),
        )
      : Effect.succeed("");

  const exitCodeOf = (command: string, args: ReadonlyArray<string>) =>
    spawner
      .exitCode(
        ChildProcess.make(command, args, { stdin: "ignore", stdout: "ignore", stderr: "ignore" }),
      )
      .pipe(
        Effect.timeoutOption("10 seconds"),
        Effect.map((code) => (code._tag === "Some" ? Number(code.value) : undefined)),
        Effect.orElseSucceed(() => undefined),
      );

  const findSystemd = Effect.gen(function* () {
    const runtimeDir = hostEnvironment.XDG_RUNTIME_DIR;
    if (!linux || runtimeDir === undefined || runtimeDir.length === 0) return undefined;
    const resolve = (command: string) =>
      resolveCommandPath(command, { env: hostEnvironment }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.orElseSucceed(() => null),
      );
    const systemdRun = yield* resolve("systemd-run");
    const systemctl = yield* resolve("systemctl");
    if (systemdRun === null || systemctl === null) return undefined;
    const works = yield* exitCodeOf(systemdRun, [
      "--user",
      "--scope",
      "--quiet",
      `--slice=${HEAVY_RUN_SLICE}`,
      ...SCOPE_OPTIONS,
      "--",
      "true",
    ]);
    return works === 0 ? { systemdRun, systemctl, runtimeDir } : undefined;
  });
  const systemd = yield* findSystemd;

  const availableMemory = linux
    ? fileSystem.readFileString("/proc/meminfo").pipe(
        Effect.map((text) => parseMemAvailable(text) ?? NodeOS.freemem()),
        Effect.orElseSucceed(() => NodeOS.freemem()),
      )
    : Effect.sync(() => NodeOS.freemem());

  const isAlive = (process: ProcessRef) =>
    linux
      ? readStartTime(process.pid).pipe(Effect.map((start) => start === process.startTime))
      : Effect.sync(() => {
          try {
            globalThis.process.kill(process.pid, 0);
            return true;
          } catch (error) {
            return error instanceof Error && "code" in error && error.code === "EPERM";
          }
        });

  const readCounter = (controlGroup: string, file: string) =>
    fileSystem.readFileString(path.join("/sys/fs/cgroup", controlGroup, file)).pipe(
      Effect.map(parseCounter),
      Effect.orElseSucceed(() => undefined),
    );

  const launch: HeavyRunHost["Service"]["launch"] = Effect.fn("HeavyRunHost.launch")(
    function* (input) {
      const cwd = input.cwd ?? (yield* HostProcess.WorkingDirectory);
      const env = { ...hostEnvironment, ...input.env };
      const resolved =
        (yield* resolveCommandPath(input.command, { env }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.orElseSucceed(() => null),
        )) ?? input.command;
      // systemd-run does not search the caller's cwd, so anchor a relative path to it.
      const executable =
        path.isAbsolute(resolved) || !resolved.includes(path.sep)
          ? resolved
          : path.join(cwd, resolved);
      const launchCommand =
        systemd === undefined
          ? { command: executable, args: input.args }
          : agentScopeCommand({
              command: executable,
              args: input.args,
              scope: {
                systemdRun: systemd.systemdRun,
                runtimeDir: systemd.runtimeDir,
                slice: HEAVY_RUN_SLICE,
                unit: input.unit,
                options: SCOPE_OPTIONS,
              },
            });
      const handle = yield* spawner
        .spawn(
          ChildProcess.make(launchCommand.command, launchCommand.args, {
            cwd,
            env: input.env,
            extendEnv: true,
            stdin: "inherit",
            stdout: "inherit",
            stderr: "inherit",
            // The run stays in the caller's process group, so Ctrl-C reaches it as if run directly.
            detached: false,
          }),
        )
        .pipe(
          Effect.mapError((cause) => new HeavyRunLaunchError({ command: input.command, cause })),
        );
      const pid = Number(handle.pid);
      const ref: ProcessRef = { pid, startTime: (yield* readStartTime(pid)) ?? "" };
      const controlGroup =
        systemd === undefined
          ? Effect.undefined
          : fileSystem.readFileString(`/proc/${pid}/cgroup`).pipe(
              Effect.map((text) => {
                const group = /^0::(.+)$/m.exec(text)?.[1];
                return group?.endsWith(`/${input.unit}`) ? group : undefined;
              }),
              Effect.orElseSucceed(() => undefined),
            );
      const exitCode = handle.exitCode.pipe(
        Effect.map(Number),
        Effect.catch((cause) => {
          const code = signalExitCode(cause);
          return code === undefined
            ? Effect.fail(new HeavyRunLaunchError({ command: input.command, cause }))
            : Effect.succeed(code);
        }),
      );
      const stop =
        systemd === undefined
          ? handle.kill({ forceKillAfter: "10 seconds" }).pipe(Effect.ignore)
          : exitCodeOf(systemd.systemctl, ["--user", "stop", input.unit]).pipe(Effect.asVoid);
      return { process: ref, controlGroup, exitCode, stop } satisfies LaunchedRun;
    },
  );

  return HeavyRunHost.of({
    scopes: systemd !== undefined,
    totalMemory: NodeOS.totalmem(),
    availableMemory,
    self: {
      pid: globalThis.process.pid,
      startTime: (yield* readStartTime(globalThis.process.pid)) ?? "",
    },
    isAlive,
    readMemory: Effect.fn("HeavyRunHost.readMemory")(function* (controlGroup: string) {
      return {
        current: yield* readCounter(controlGroup, "memory.current"),
        peak: yield* readCounter(controlGroup, "memory.peak"),
      };
    }),
    launch,
  });
});

export const layer = Layer.effect(HeavyRunHost, make);
