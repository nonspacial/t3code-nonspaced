import * as NodeOS from "node:os";

import { agentScopeCommand } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath, resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as GpuMemory from "../hostedProgram/gpuMemory.ts";
import { agentSliceMemoryLimits } from "../process/agentScope.ts";

/** A process, told apart from a later one that reuses its pid. */
export interface ProcessRef {
  readonly pid: number;
  readonly startTime: string;
}

export interface RunMemory {
  readonly current?: number | undefined;
  readonly peak?: number | undefined;
  /**
   * Use the kernel can't reclaim (anon + shmem). `current` also holds file cache, which
   * MemAvailable already counts as free.
   */
  readonly unreclaimable?: number | undefined;
  /** The part of it that is GPU buffers, on a unified machine; absent where it can't be read. */
  readonly gpuShared?: number | undefined;
  /** False once no process is left in the scope, even if the command's children outlived it. */
  readonly populated?: boolean | undefined;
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

/** Files a detached run writes, so whoever follows it later can read how it went. */
export interface RunFiles {
  readonly output: string;
  /** Holds the exit code once the command has ended, as a shell reports it. */
  readonly exit: string;
}

// Appends the command's output to a file (so the queue can cut it in place) and leaves its exit
// code in another, both owner-only. A subshell keeps an `exec` from replacing the wrapper, which
// ignores the stop's SIGTERM, so a stopped run still leaves its exit code (143); the files' own
// subshells keep the caller's umask for the command.
const DETACHED_WRAPPER =
  'trap : TERM; (umask 077 && : >>"$T3_HEAVY_RUN_OUTPUT"); ("$@") >>"$T3_HEAVY_RUN_OUTPUT" 2>&1 </dev/null; code=$?; (umask 077 && printf "%s\\n" "$code" >"$T3_HEAVY_RUN_EXIT.part") && mv -f "$T3_HEAVY_RUN_EXIT.part" "$T3_HEAVY_RUN_EXIT"; exit "$code"';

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
    /** This process runs inside a heavy run, whose budget already covers what it starts. */
    readonly insideHeavyRun: boolean;
    readonly totalMemory: number;
    readonly availableMemory: Effect.Effect<number>;
    /** On a unified machine, its GPUs' reserved and borrowable memory now; nothing on any other. */
    readonly unifiedGpus: Effect.Effect<GpuMemory.UnifiedGpus | undefined>;
    readonly self: ProcessRef;
    readonly isAlive: (process: ProcessRef) => Effect.Effect<boolean>;
    /** Stopped by a signal or a tracer, such as a shell's Ctrl-Z: alive, but not going on. */
    readonly isStopped: (process: ProcessRef) => Effect.Effect<boolean>;
    readonly readMemory: (controlGroup: string) => Effect.Effect<RunMemory>;
    /** Stops a run's scope from any process, such as one whose owner died. False when it failed. */
    readonly stopScope: (unit: string) => Effect.Effect<boolean>;
    /** A loaded scope's cgroup, found by its unit name. */
    readonly findScope: (unit: string) => Effect.Effect<string | undefined>;
    /**
     * Starts the command in its own scope named `unit` when scopes are on, with this process's
     * stdio, or with its stdout and stderr handed to `onOutput` and no stdin.
     */
    readonly launch: (input: {
      readonly unit: string;
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly cwd?: string | undefined;
      readonly env?: Record<string, string> | undefined;
      readonly onOutput?: ((chunk: Uint8Array) => Effect.Effect<void>) | undefined;
      /**
       * Detaches the run from this process instead: its output and exit code go to these files,
       * and closing the scope leaves it running. Only with scopes, which hold it apart.
       */
      readonly files?: RunFiles | undefined;
      /** In this process's own scope, as for a run inside another heavy run, counted there. */
      readonly inPlace?: boolean | undefined;
    }) => Effect.Effect<LaunchedRun, HeavyRunLaunchError, Scope.Scope>;
  }
>()("t3/heavyRun/HeavyRunHost") {}

// Under app-t3code.slice beside the agents, outside any server's own slice, so a server
// restart leaves runs alone.
export const HEAVY_RUN_SLICE = "app-t3code-heavy.slice";
// Tests name a slice of their own. Only a process in the slice in use is inside a heavy run, so a
// test suite that itself runs as a heavy run still queues its own runs.
export const SLICE_OVERRIDE = "T3CODE_HEAVY_RUN_SLICE";
const SCOPE_OPTIONS = ["--collect", "--property=TimeoutStopSec=10s"];
const OUTPUT_GRACE = "2 seconds";

/** /proc/<pid>/stat from field 3, the state, on: the command name before it may hold spaces. */
const statFields = (stat: string) => stat.slice(stat.lastIndexOf(")") + 2).split(" ");

/**
 * Field 22 of /proc/<pid>/stat, counted after the command name, which may hold spaces.
 * Undefined for a zombie: it has exited, though nobody has reaped it yet.
 */
const parseStartTime = (stat: string) => {
  const fields = statFields(stat);
  return fields[0] === "Z" || fields[0] === "X" ? undefined : fields[19];
};

/**
 * A Linux process's start time, which tells it apart from a later one that reuses its pid, as a
 * `ProcessRef` keeps it; undefined once it has exited.
 */
export const processStartTime = (pid: number) =>
  Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
    fileSystem.readFileString(`/proc/${pid}/stat`).pipe(
      Effect.map(parseStartTime),
      Effect.orElseSucceed(() => undefined),
    ),
  );

const parseMemAvailable = (meminfo: string) => {
  const kib = /^MemAvailable:\s+(\d+) kB$/m.exec(meminfo)?.[1];
  return kib === undefined ? undefined : Number(kib) * 1024;
};

const parseStat = (text: string, key: string) => {
  const value = new RegExp(`^${key} (\\d+)$`, "m").exec(text)?.[1];
  return value === undefined ? undefined : Number(value);
};

const parseCounter = (text: string) => {
  const value = Number(text.trim());
  return text.trim().length > 0 && Number.isSafeInteger(value) ? value : undefined;
};

/**
 * A run's memory, from its cgroup under `cgroupRoot`. On a unified machine its unreclaimable use
 * also holds the GPU buffers in system memory of every process in the cgroup and those under it,
 * which the kernel doesn't charge there; a GPU reading that can't be had leaves the cgroup's.
 */
export const readRunMemory = Effect.fn("HeavyRunHost.readRunMemory")(function* (
  cgroupRoot: string,
  controlGroup: string,
  gpus: Pick<GpuMemory.GpuMemory["Service"], "unified" | "unifiedProcesses">,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const group = path.join(cgroupRoot, controlGroup);
  const readFile = (file: string) =>
    fileSystem.readFileString(path.join(group, file)).pipe(Effect.orElseSucceed(() => undefined));
  const sharedGpuBytes = Effect.gen(function* () {
    const entries = yield* fileSystem
      .readDirectory(group, { recursive: true })
      .pipe(Effect.orElseSucceed(() => []));
    const procs = yield* Effect.forEach(
      entries.filter((entry) => path.basename(entry) === "cgroup.procs"),
      readFile,
    );
    const pids = procs.flatMap((text) =>
      (text ?? "").split("\n").flatMap((line) => (/^\d+$/.test(line) ? [Number(line)] : [])),
    );
    const shares = [...((yield* gpus.unifiedProcesses(pids))?.values() ?? [null])];
    return shares.includes(null)
      ? undefined
      : shares.reduce((sum, share) => sum + (share?.sharedBytes ?? 0), 0);
  });
  const stat = yield* readFile("memory.stat");
  const events = yield* readFile("cgroup.events");
  const current = yield* readFile("memory.current");
  const peak = yield* readFile("memory.peak");
  const anon = stat === undefined ? undefined : parseStat(stat, "anon");
  const shmem = stat === undefined ? undefined : parseStat(stat, "shmem");
  const populated = events === undefined ? undefined : parseStat(events, "populated");
  const charged = anon === undefined ? undefined : anon + (shmem ?? 0);
  const gpuShared =
    charged === undefined || (yield* gpus.unified) === undefined
      ? undefined
      : yield* sharedGpuBytes;
  return {
    current: current === undefined ? undefined : parseCounter(current),
    peak: peak === undefined ? undefined : parseCounter(peak),
    unreclaimable: charged === undefined ? undefined : charged + (gpuShared ?? 0),
    gpuShared,
    // A removed scope has no events file: nothing is left in it.
    populated: populated === undefined ? false : populated === 1,
  } satisfies RunMemory;
});

/**
 * A command started directly, outside any scope: on Windows a `.cmd` or `.bat` runs only
 * through cmd.exe, which spawning it by name doesn't do.
 */
export const directCommand = (
  command: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
) => resolveSpawnCommand(command, args, { env });

const withoutRunAsNode = ({ ELECTRON_RUN_AS_NODE: _runAsNode, ...env }: NodeJS.ProcessEnv) => env;

/** The texts of an error and the errors it wraps, as `cause` and `reason`. */
const causeTexts = (cause: unknown, depth = 0): ReadonlyArray<string> => {
  if (cause === null || typeof cause !== "object" || depth > 6) return [String(cause)];
  const message = Reflect.get(cause, "message");
  return [
    String(cause),
    ...(typeof message === "string" ? [message] : []),
    ...causeTexts(Reflect.get(cause, "cause"), depth + 1),
    ...causeTexts(Reflect.get(cause, "reason"), depth + 1),
  ];
};

/** The spawner reports a signal death only as text, deep in the error it wraps. */
const signalExitCode = (cause: unknown) => {
  const signal = causeTexts(cause)
    .map((text) => /receipt of signal: '(\w+)'/.exec(text)?.[1])
    .find((found) => found !== undefined);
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
  const gpus = yield* GpuMemory.GpuMemory;
  const platform = yield* HostProcess.Platform;
  const hostEnvironment = yield* HostProcess.Environment;
  const linux = platform === "linux";
  const slice = hostEnvironment[SLICE_OVERRIDE]?.trim() || HEAVY_RUN_SLICE;

  const readStartTime = (pid: number) =>
    linux
      ? processStartTime(pid).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem))
      : Effect.succeed("");

  // systemd-run reaches the user manager through D-Bus or the runtime dir; supply the
  // runtime dir when a service or sudo shell lacks it.
  const uid = linux ? globalThis.process.getuid?.() : undefined;
  const runtimeDir =
    hostEnvironment.XDG_RUNTIME_DIR || (uid === undefined ? undefined : `/run/user/${uid}`);
  const exitCodeOf = (
    command: string,
    args: ReadonlyArray<string>,
    deadline: Duration.Input = "10 seconds",
  ) =>
    spawner
      .exitCode(
        ChildProcess.make(command, args, {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          env: runtimeDir === undefined ? {} : { XDG_RUNTIME_DIR: runtimeDir },
          extendEnv: true,
        }),
      )
      .pipe(
        Effect.timeoutOption(deadline),
        Effect.map((code) => (code._tag === "Some" ? Number(code.value) : undefined)),
        Effect.orElseSucceed(() => undefined),
      );

  const findSystemd = Effect.gen(function* () {
    if (!linux || runtimeDir === undefined) return undefined;
    const resolve = (command: string) =>
      resolveCommandPath(command, { env: hostEnvironment }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.orElseSucceed(() => null),
      );
    const systemdRun = yield* resolve("systemd-run");
    const systemctl = yield* resolve("systemctl");
    if (systemdRun === null || systemctl === null) return undefined;
    const works = (options: ReadonlyArray<string>) =>
      exitCodeOf(systemdRun, [
        "--user",
        "--scope",
        "--quiet",
        `--slice=${slice}`,
        ...options,
        "--",
        "true",
      ]).pipe(Effect.map((code) => code === 0));
    // systemd 254+ expands `$VAR` in the command's arguments unless told not to; older
    // managers don't expand and don't know the option.
    const literal = [...SCOPE_OPTIONS, "--expand-environment=no"];
    if (yield* works(literal)) return { systemdRun, systemctl, runtimeDir, options: literal };
    if (yield* works(SCOPE_OPTIONS)) {
      return { systemdRun, systemctl, runtimeDir, options: SCOPE_OPTIONS };
    }
    return undefined;
  });
  const systemd = yield* findSystemd;

  // Heavy runs sit outside the agents' slice, and so outside its limits: one that runs away
  // is held to the same limits on its own, before it can push the machine out of memory.
  if (systemd !== undefined) {
    const hasSwap = yield* fileSystem.readFileString("/proc/meminfo").pipe(
      Effect.map((text) => /^SwapTotal:\s*0 kB$/m.exec(text) === null),
      Effect.orElseSucceed(() => true),
    );
    const limits = agentSliceMemoryLimits(NodeOS.totalmem(), hasSwap);
    // Each start of every home and CLI comes here: only a change reaches systemd.
    const shown = yield* spawner
      .string(
        ChildProcess.make(
          systemd.systemctl,
          ["--user", "show", slice, "--property=MemoryHigh,MemoryMax"],
          {
            stdin: "ignore",
            stderr: "ignore",
            env: { XDG_RUNTIME_DIR: systemd.runtimeDir },
            extendEnv: true,
          },
        ),
      )
      .pipe(
        Effect.timeoutOption("10 seconds"),
        Effect.map((text) => (text._tag === "Some" ? text.value : "")),
        Effect.orElseSucceed(() => ""),
      );
    const current = (key: string) => new RegExp(`^${key}=(.*)$`, "m").exec(shown)?.[1]?.trim();
    const set =
      current("MemoryHigh") === String(limits.high) && current("MemoryMax") === String(limits.max)
        ? 0
        : yield* exitCodeOf(systemd.systemctl, [
            "--user",
            "set-property",
            "--runtime",
            slice,
            `MemoryHigh=${limits.high}`,
            `MemoryMax=${limits.max}`,
          ]);
    if (set !== 0) {
      yield* Effect.logWarning("Could not set memory limits on the heavy-run slice", { slice });
    }
  }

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

  const isStopped = (process: ProcessRef) =>
    linux
      ? fileSystem.readFileString(`/proc/${process.pid}/stat`).pipe(
          Effect.map((stat) => {
            const fields = statFields(stat);
            return fields[19] === process.startTime && (fields[0] === "T" || fields[0] === "t");
          }),
          Effect.orElseSucceed(() => false),
        )
      : Effect.succeed(false);

  const scopeControlGroup = (systemctl: string, unit: string) =>
    spawner
      .string(
        ChildProcess.make(
          systemctl,
          ["--user", "show", "--property=ControlGroup", "--value", unit],
          {
            stdin: "ignore",
            stderr: "ignore",
            env: runtimeDir === undefined ? {} : { XDG_RUNTIME_DIR: runtimeDir },
            extendEnv: true,
          },
        ),
      )
      .pipe(
        Effect.timeoutOption("10 seconds"),
        Effect.map((shown) => {
          const group = shown._tag === "Some" ? shown.value.trim() : "";
          return group.endsWith(`/${unit}`) ? group : undefined;
        }),
        Effect.orElseSucceed(() => undefined),
      );

  const findScope: HeavyRunHost["Service"]["findScope"] = (unit) =>
    systemd === undefined ? Effect.undefined : scopeControlGroup(systemd.systemctl, unit);

  const stopScope: HeavyRunHost["Service"]["stopScope"] = Effect.fn("HeavyRunHost.stopScope")(
    function* (unit) {
      if (systemd === undefined) return false;
      // Well past TimeoutStopSec, so a run that ignores SIGTERM is still stopped by its SIGKILL.
      const stopped = yield* exitCodeOf(systemd.systemctl, ["--user", "stop", unit], "30 seconds");
      return stopped === 0;
    },
  );

  const launch: HeavyRunHost["Service"]["launch"] = Effect.fn("HeavyRunHost.launch")(
    function* (input) {
      const cwd = input.cwd ?? (yield* HostProcess.WorkingDirectory);
      const env = { ...hostEnvironment, ...input.env };
      // A relative or empty PATH entry is a folder under the run's cwd, as for a shell there;
      // a command spelled with a path is looked up as spelled.
      const delimiter = platform === "win32" ? ";" : ":";
      const lookupPath =
        env.PATH === undefined || input.command.includes(path.sep)
          ? env.PATH
          : env.PATH.split(delimiter)
              .map((entry) => (entry === "" ? cwd : path.resolve(cwd, entry)))
              .join(delimiter);
      const resolved =
        (yield* resolveCommandPath(input.command, { env: { ...env, PATH: lookupPath } }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.orElseSucceed(() => null),
        )) ?? input.command;
      // systemd-run does not search the caller's cwd, so anchor a relative path to it. Keep ".."
      // as spelled: collapsing it would skip a symlinked folder, as the shell wouldn't.
      const executable =
        path.isAbsolute(resolved) || !resolved.includes(path.sep)
          ? resolved
          : `${cwd}${path.sep}${resolved}`;
      const scope = input.inPlace === true ? undefined : systemd;
      const files = scope === undefined ? undefined : input.files;
      const command = files === undefined ? executable : "sh";
      const args =
        files === undefined
          ? input.args
          : ["-c", DETACHED_WRAPPER, "t3-heavy-run", executable, ...input.args];
      const launchCommand =
        scope === undefined
          ? yield* directCommand(command, args, env)
          : agentScopeCommand({
              command,
              args,
              scope: {
                systemdRun: scope.systemdRun,
                runtimeDir: scope.runtimeDir,
                slice,
                unit: input.unit,
                options: scope.options,
              },
            });
      const onOutput = files === undefined ? input.onOutput : undefined;
      const quiet = files !== undefined || onOutput !== undefined;
      const handle = yield* spawner
        .spawn(
          ChildProcess.make(launchCommand.command, launchCommand.args, {
            cwd,
            // Only a direct Windows batch launch asks the spawner for a shell; a scope's
            // `shell` names the interpreter already in its command.
            shell:
              "shell" in launchCommand && typeof launchCommand.shell === "boolean"
                ? launchCommand.shell
                : false,
            // The shim starts the CLI with ELECTRON_RUN_AS_NODE, which would make an Electron
            // app the run opens run as Node and exit.
            env: {
              ...withoutRunAsNode(env),
              ...(files === undefined
                ? {}
                : { T3_HEAVY_RUN_OUTPUT: files.output, T3_HEAVY_RUN_EXIT: files.exit }),
            },
            extendEnv: false,
            stdin: quiet ? "ignore" : "inherit",
            stdout: files !== undefined ? "ignore" : onOutput === undefined ? "inherit" : "pipe",
            stderr: files !== undefined ? "ignore" : onOutput === undefined ? "inherit" : "pipe",
            // The run stays in the caller's process group, so Ctrl-C reaches it as if run
            // directly; a detached one leads its own, as nothing of this process should stop it.
            detached: files !== undefined,
          }),
        )
        .pipe(
          Effect.mapError((cause) => new HeavyRunLaunchError({ command: input.command, cause })),
        );
      // No longer this scope's to stop: the queue stops it by its scope when cancelled.
      if (files !== undefined) {
        yield* handle.unref.pipe(
          Effect.asVoid,
          Effect.mapError((cause) => new HeavyRunLaunchError({ command: input.command, cause })),
        );
      }
      // Read for as long as anything in the run holds the pipes open; an unread pipe would stall it.
      const drained =
        onOutput === undefined
          ? undefined
          : yield* handle.all.pipe(Stream.runForEach(onOutput), Effect.ignore, Effect.forkScoped);
      const pid = Number(handle.pid);
      const ref: ProcessRef = { pid, startTime: (yield* readStartTime(pid)) ?? "" };
      const controlGroup =
        scope === undefined
          ? Effect.undefined
          : fileSystem.readFileString(`/proc/${pid}/cgroup`).pipe(
              Effect.map((text) => {
                const group = /^0::(.+)$/m.exec(text)?.[1];
                return group?.endsWith(`/${input.unit}`) ? group : undefined;
              }),
              Effect.orElseSucceed(() => undefined),
              // The command may already have exited, or been reused, leaving its children in
              // the scope: ask systemd for the scope by name.
              Effect.filterOrElse(
                (group): group is string => group !== undefined,
                () => findScope(input.unit),
              ),
            );
      const exitCode = handle.exitCode.pipe(
        Effect.map(Number),
        Effect.catch((cause) => {
          const code = signalExitCode(cause);
          return code === undefined
            ? Effect.fail(new HeavyRunLaunchError({ command: input.command, cause }))
            : Effect.succeed(code);
        }),
        // The last output lands just after the exit; a child that keeps the pipes open can't hold it up.
        Effect.tap(() =>
          drained === undefined
            ? Effect.void
            : Fiber.await(drained).pipe(Effect.timeoutOption(OUTPUT_GRACE)),
        ),
      );
      const stop =
        scope === undefined
          ? handle.kill({ forceKillAfter: "10 seconds" }).pipe(Effect.ignore)
          : stopScope(input.unit).pipe(Effect.asVoid);
      return { process: ref, controlGroup, exitCode, stop } satisfies LaunchedRun;
    },
  );

  // The check the blender shim made itself, here for the CLI and the tool alike.
  const ownGroup = linux
    ? yield* fileSystem.readFileString("/proc/self/cgroup").pipe(Effect.orElseSucceed(() => ""))
    : "";
  return HeavyRunHost.of({
    scopes: systemd !== undefined,
    insideHeavyRun: ownGroup.includes(`/${slice}/`),
    totalMemory: NodeOS.totalmem(),
    availableMemory,
    unifiedGpus: gpus.unified,
    self: {
      pid: globalThis.process.pid,
      startTime: (yield* readStartTime(globalThis.process.pid)) ?? "",
    },
    isAlive,
    isStopped,
    readMemory: Effect.fn("HeavyRunHost.readMemory")(function* (controlGroup: string) {
      return yield* readRunMemory("/sys/fs/cgroup", controlGroup, gpus).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
    }),
    stopScope,
    findScope,
    launch,
  });
});

// The same GPU reader as the server's, memoized by reference.
export const layer = Layer.effect(HeavyRunHost, make).pipe(Layer.provide(GpuMemory.layer));
