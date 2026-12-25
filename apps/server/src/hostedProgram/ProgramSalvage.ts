import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type HostedBlenderRole } from "@t3tools/contracts/hostedBlender";
import { BLENDER_PROFILE_ID, type HostedProgramProfile } from "@t3tools/contracts/hostedProgram";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";

import { BLENDER_HOOK } from "./blenderHook.ts";
import { BLENDER_PROFILE } from "./blenderProfile.ts";
import {
  AUTHORIZED_RESTORES,
  decodeLaunchRecord,
  restoresOf,
  type Staging,
  stagingOf,
} from "./launchRecords.ts";
import {
  cleanupOf,
  copyKeyOf,
  decodeRunFacts,
  type EndFile,
  type KeptFile,
  type RunFacts,
  type Unsaved,
} from "./Recovery.ts";

const RELEASED_FINISH_TIMEOUT = Duration.hours(2);
const RELEASED_CHECK_INTERVAL = Duration.seconds(5);
// A helper asked to stop gives Blender 5 seconds before killing it.
const LEFTOVER_STOP_TIMEOUT = Duration.seconds(7);

/** How startup signals a leftover launch's processes; tests stand in for what the kernel does. */
const LeftoverSignal = Context.Reference<(pid: number, signal: NodeJS.Signals) => void>(
  "t3/hostedProgram/LeftoverSignal",
  {
    defaultValue: () => (pid, signal) => {
      try {
        process.kill(pid, signal);
      } catch {
        // Already gone.
      }
    },
  },
);

/**
 * How long a Blender released at shutdown may take to finish its copy before the next start
 * counts it as stuck and stops it; tests shorten it.
 */
const ReleasedFinishTimeout = Context.Reference<Duration.Input>(
  "t3/hostedProgram/ReleasedFinishTimeout",
  { defaultValue: () => RELEASED_FINISH_TIMEOUT },
);

/**
 * A program a leftover launch names that this server can't name now (a profile since removed):
 * its card comes back as its own, with no file of its own that T3 knows to keep.
 */
const unnamedProgram = (id: string): HostedProgramProfile => {
  const { hook: _hook, mcp: _mcp, agent: _agent, ...base } = BLENDER_PROFILE;
  return { ...base, id, name: id, origin: "user", recovery: { files: [], note: "" } };
};

/** A run's end, live or salvaged, as its cleanup keeps or forgets its copy. */
export interface EndedRun {
  readonly threadId: ThreadId;
  readonly profile: HostedProgramProfile;
  readonly endFile: EndFile;
  readonly tmpDir: string;
  /**
   * The copy its last save retires; any other, kept since, outlives that save. `any` for facts
   * from before saves named one.
   */
  readonly retires: number | null | "any";
  readonly master?: string | undefined;
}

/** What salvage needs from the service whose recovery copies it keeps. */
export interface SalvageHost {
  readonly rootDir: string;
  readonly legacyRootDir: string;
  readonly copyId: (threadId: string, key: string) => string;
  readonly profileNamed: (id: string) => HostedProgramProfile | null;
  readonly applyCleanup: (
    run: EndedRun,
    cleanup: ReturnType<typeof cleanupOf>,
  ) => Effect.Effect<void, PlatformError.PlatformError>;
  /** The one rule for a run's own temp folder, as a live run's end applies it. */
  readonly settleProgramTemp: (
    run: {
      readonly owner: string;
      readonly profile: string;
      readonly file: KeptFile;
      readonly launch: string;
    },
    folder: string,
    left: "nothing" | { readonly kind: "closed" | "crashed"; readonly clean: Unsaved },
  ) => Effect.Effect<boolean, PlatformError.PlatformError>;
  /** Keeps work a launch staged before reloading or restoring over it. */
  readonly keepStagedLeft: (input: {
    readonly owner: ThreadId;
    readonly role: HostedBlenderRole;
    readonly workspaceRoot: string;
    readonly tmpDir: string;
    readonly staging: Staging;
  }) => Effect.Effect<void, PlatformError.PlatformError>;
  readonly publishNow: () => Effect.Effect<void>;
  /** Asks for another pass over the working copies. */
  readonly sweepRequests: Queue.Queue<void>;
}

/**
 * What a stopped server left: its launches' processes, stopped or (released at shutdown) waited
 * for, then the recovery copies they hold kept and their folders removed.
 */
export const makeSalvage = Effect.fn("ProgramSalvage.make")(function* (host: SalvageHost) {
  const {
    rootDir,
    legacyRootDir,
    copyId,
    profileNamed,
    applyCleanup,
    settleProgramTemp,
    keepStagedLeft,
    publishNow,
    sweepRequests,
  } = host;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serviceScope = yield* Effect.scope;
  const signalProcess = yield* LeftoverSignal;
  const releasedFinishTimeout = yield* ReleasedFinishTimeout;

  // Only a helper running in this launch folder, with the folder in its arguments, is ours.
  const leftoverHelperAlive = (pid: number, launchDir: string) =>
    Effect.all([
      fileSystem.readLink(`/proc/${pid}/cwd`),
      fileSystem.readFileString(`/proc/${pid}/cmdline`),
      fileSystem.realPath(launchDir),
    ]).pipe(
      Effect.map(
        ([cwd, cmdline, real]) =>
          cwd === real && cmdline.split("\0").some((arg) => arg === launchDir || arg === real),
      ),
      Effect.orElseSucceed(() => false),
    );

  // /proc/<pid>/stat is "pid (comm) state ppid pgrp ..."; comm may hold spaces and parens.
  const processGroupOf = (pid: string) =>
    fileSystem.readFileString(`/proc/${pid}/stat`).pipe(
      Effect.map((stat) => {
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        return fields[0] === "Z" ? null : Number(fields[2]);
      }),
      Effect.orElseSucceed(() => null),
    );

  /**
   * The live processes of a leftover launch: the helper, and the members of its process group
   * (it leads one) whose arguments name the launch folder, as Blender's and labwc's do.
   */
  const leftoverProcesses = Effect.fnUntraced(function* (helperPid: number, launchDir: string) {
    const real = yield* fileSystem.realPath(launchDir).pipe(Effect.orElseSucceed(() => launchDir));
    const pids = (yield* fileSystem
      .readDirectory("/proc")
      .pipe(Effect.orElseSucceed(() => []))).filter((entry) => /^\d+$/.test(entry));
    const members = yield* Effect.forEach(pids, (pid) =>
      Effect.gen(function* () {
        if ((yield* processGroupOf(pid)) !== helperPid) return null;
        const cmdline = yield* fileSystem
          .readFileString(`/proc/${pid}/cmdline`)
          .pipe(Effect.orElseSucceed(() => ""));
        return cmdline.includes(launchDir) || cmdline.includes(real) ? Number(pid) : null;
      }),
    );
    const live = members.filter((pid) => pid !== null);
    // Not its group's leader, the helper is still ours when it runs in the folder.
    if (!live.includes(helperPid) && (yield* leftoverHelperAlive(helperPid, launchDir))) {
      live.push(helperPid);
    }
    return live;
  });

  const leftoverGone = (helperPid: number, launchDir: string, timeout: Duration.Input) =>
    leftoverProcesses(helperPid, launchDir).pipe(
      Effect.repeat({
        while: (left) => left.length > 0,
        schedule: Schedule.spaced("500 millis"),
      }),
      Effect.timeoutOption(timeout),
    );

  // /proc/<pid>/stat field 22: when the process started, which a process reusing the pid lacks.
  const startedAt = (pid: number) =>
    fileSystem.readFileString(`/proc/${pid}/stat`).pipe(
      Effect.map((stat) => {
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        return fields[0] === "Z" ? null : (fields[19] ?? null);
      }),
      Effect.orElseSucceed(() => null),
    );

  /**
   * Waits, for hours if need be, for a released launch to exit. Between walks of /proc it reads
   * only its live processes' own entries, every few seconds, and walks again once one of them is
   * gone or no longer the process it was.
   */
  const releasedGone = Effect.fn("HostedProgram.releasedGone")(function* (
    helperPid: number,
    launchDir: string,
  ) {
    for (;;) {
      const live = yield* leftoverProcesses(helperPid, launchDir);
      if (live.length === 0) return;
      const started = yield* Effect.forEach(live, startedAt);
      yield* Effect.forEach(live, startedAt).pipe(
        Effect.repeat({
          while: (now) => now.every((start, index) => start !== null && start === started[index]),
          schedule: Schedule.spaced(RELEASED_CHECK_INTERVAL),
        }),
      );
    }
  });

  // A helper from a server that died stops Blender itself once asked. Whatever of its launch
  // outlasts the grace is killed. True once nothing of it is running, so its files can be
  // collected; a launch still running after that (Blender stuck in the kernel) is left alone.
  const stopLeftover = Effect.fnUntraced(function* (helperPid: number, launchDir: string) {
    const gone = (timeout: Duration.Input) => leftoverGone(helperPid, launchDir, timeout);
    const running = yield* leftoverProcesses(helperPid, launchDir);
    if (running.length === 0) return true;
    const asked = running.includes(helperPid) ? [helperPid] : running;
    yield* Effect.sync(() => asked.forEach((pid) => signalProcess(pid, "SIGTERM")));
    if (Option.isSome(yield* gone(LEFTOVER_STOP_TIMEOUT))) return true;
    const left = yield* leftoverProcesses(helperPid, launchDir);
    yield* Effect.sync(() => left.forEach((pid) => signalProcess(pid, "SIGKILL")));
    return Option.isSome(yield* gone(Duration.seconds(1)));
  });

  /** Keeps what a launch a stopped server left behind holds, then removes it. */
  const salvage = Effect.fn("HostedProgram.salvage")(
    function* (launchDir: string) {
      // A record or folder that can't be read fails the salvage, so the launch stays.
      const notFound = (error: PlatformError.PlatformError) => error.reason._tag === "NotFound";
      const listed = (dir: string) =>
        fileSystem
          .readDirectory(dir)
          .pipe(Effect.catchIf(notFound, () => Effect.succeed<ReadonlyArray<string>>([])));
      const text = yield* fileSystem.readFileString(path.join(launchDir, "launch.json")).pipe(
        Effect.asSome,
        Effect.catchIf(notFound, () => Effect.succeedNone),
      );
      const launch = Option.flatMap(text, decodeLaunchRecord);
      if (
        Option.isNone(launch) &&
        (Option.isSome(text) || (yield* listed(path.join(launchDir, "tmp"))).length > 0)
      ) {
        return yield* Effect.logWarning(
          "kept a hosted program's launch folder whose record can't be read",
          { launchDir },
        );
      }
      if (Option.isSome(launch)) {
        const read = (name: string) =>
          fileSystem
            .readFileString(path.join(launchDir, name))
            .pipe(Effect.orElseSucceed(() => ""));
        const { threadId, relativePath } = launch.value;
        // Without facts, the file it launched with, and nothing known to be saved.
        const facts: RunFacts = Option.getOrElse(decodeRunFacts(yield* read("run.json")), () => ({
          restore: "none" as const,
          endFile: { file: { kind: "workspace" as const, relativePath }, path: null, since: 0 },
          saved: false,
          clean: false,
        }));
        // T3 was closing it, or it stopped with the server: a crash, for all T3 knows.
        const outcome = yield* read("outcome");
        const discarded = outcome === "released" && facts.discarded === true;
        const ending = discarded
          ? "stopped"
          : outcome === "closing" || outcome === "released"
            ? "closed"
            : "crashed";
        // A launch from before reloads staged nothing; another program's only what its hook
        // stages, as that program's.
        const { role, workspaceRoot } = launch.value;
        const staging: Staging | null =
          launch.value.profile === undefined
            ? stagingOf(BLENDER_PROFILE, BLENDER_HOOK)
            : launch.value.stagedExtensions === undefined
              ? null
              : {
                  profile: launch.value.profile,
                  extensions: launch.value.stagedExtensions,
                  legacyNotes: false,
                  reloads: launch.value.reloads === true,
                  restores: restoresOf(yield* read(AUTHORIZED_RESTORES)),
                };
        if (role !== undefined && workspaceRoot !== undefined && staging !== null) {
          yield* keepStagedLeft({
            owner: threadId,
            role,
            workspaceRoot,
            tmpDir: path.join(launchDir, "tmp"),
            staging,
          });
        }
        const master =
          role === "master" && workspaceRoot !== undefined
            ? yield* fileSystem
                .realPath(path.join(workspaceRoot, relativePath))
                .pipe(Effect.orElseSucceed(() => path.join(workspaceRoot, relativePath)))
            : undefined;
        // Its own program's rules keep its copy, as they were when it launched: a launch from
        // before names none, and is Blender's.
        const named = launch.value.profile;
        const rules = launch.value.recovery;
        const current =
          named === undefined ? BLENDER_PROFILE : (profileNamed(named) ?? unnamedProgram(named));
        const profile =
          rules === undefined
            ? current
            : {
                ...current,
                project: { ...current.project, extensions: rules.extensions },
                recovery: { ...current.recovery, files: rules.files },
              };
        yield* applyCleanup(
          {
            threadId,
            profile,
            endFile: facts.endFile,
            tmpDir: path.join(launchDir, "tmp"),
            retires: facts.retires === undefined ? "any" : facts.retires,
            master,
          },
          cleanupOf({ ...facts, discarded, ending }),
        );
        const folder = launch.value.programTemp;
        if (folder !== undefined) {
          yield* settleProgramTemp(
            { owner: threadId, profile: profile.id, file: facts.endFile.file, launch: launchDir },
            folder,
            discarded
              ? "nothing"
              : { kind: ending === "crashed" ? "crashed" : "closed", clean: facts.clean },
          );
        }
        // Another program's launch from before its rules were recorded may hold an autosave
        // today's rules miss: while its folder holds anything, it stays.
        if (named !== undefined && rules === undefined) {
          const tmpLeft = yield* listed(path.join(launchDir, "tmp"));
          if (tmpLeft.length > 0) {
            return yield* Effect.logWarning(
              "kept a hosted program's launch folder whose recovery rules are unknown",
              { launchDir },
            );
          }
        }
      }
      yield* fileSystem.remove(launchDir, { recursive: true, force: true });
    },
    // A launch that can't be salvaged stays for the next start to try again.
    Effect.catch((cause) => Effect.logWarning("couldn't salvage a hosted Blender", { cause })),
  );

  /**
   * Launches released at shutdown that still run, by their folder: the copy each will keep, and
   * the file it has open, by its real path, which no hosted Blender may open meanwhile.
   */
  const releasedLaunches = new Map<
    string,
    {
      readonly copy: string | null;
      readonly file: string | null;
      readonly programTemp: string | null;
    }
  >();

  /** The copy a leftover launch's salvage keeps: whose, and of which file. */
  const leftoverCopyId = Effect.fnUntraced(function* (launchDir: string) {
    const read = (name: string) =>
      fileSystem.readFileString(path.join(launchDir, name)).pipe(Effect.orElseSucceed(() => ""));
    const launch = decodeLaunchRecord(yield* read("launch.json"));
    if (Option.isNone(launch)) return null;
    const facts = decodeRunFacts(yield* read("run.json"));
    const file: KeptFile = Option.isSome(facts)
      ? facts.value.endFile.file
      : { kind: "workspace", relativePath: launch.value.relativePath };
    return copyId(
      launch.value.threadId,
      copyKeyOf(launch.value.profile ?? BLENDER_PROFILE_ID, file),
    );
  });

  /** The file a leftover launch has open, by its real path: its run's last word, or its launch's. */
  const leftoverFile = Effect.fnUntraced(function* (launchDir: string) {
    const read = (name: string) =>
      fileSystem.readFileString(path.join(launchDir, name)).pipe(Effect.orElseSucceed(() => ""));
    const launch = decodeLaunchRecord(yield* read("launch.json"));
    const facts = decodeRunFacts(yield* read("run.json"));
    const file = Option.isSome(facts)
      ? facts.value.endFile.path
      : Option.isSome(launch) && launch.value.workspaceRoot !== undefined
        ? path.join(launch.value.workspaceRoot, launch.value.relativePath)
        : null;
    if (file === null) return null;
    return yield* fileSystem.realPath(file).pipe(Effect.orElseSucceed(() => file));
  });

  /** A Blender released at shutdown is still writing this copy: reopening it now is refused. */
  const releasedHolds = (owner: ThreadId, key: string) =>
    [...releasedLaunches.values()].some((launch) => launch.copy === copyId(owner, key));

  /**
   * A Blender released at shutdown is never signalled while it may still be writing: its salvage
   * waits for it to exit, beside the service. One still running past the bound is stuck, and is
   * stopped then; salvage keeps what it left either way.
   */
  const finishReleased = Effect.fnUntraced(function* (helperPid: number, launchDir: string) {
    releasedLaunches.set(launchDir, {
      copy: yield* leftoverCopyId(launchDir),
      file: yield* leftoverFile(launchDir),
      programTemp:
        Option.getOrUndefined(
          decodeLaunchRecord(
            yield* fileSystem
              .readFileString(path.join(launchDir, "launch.json"))
              .pipe(Effect.orElseSucceed(() => "")),
          ),
        )?.programTemp ?? null,
    });
    yield* Effect.gen(function* () {
      const gone = yield* releasedGone(helperPid, launchDir).pipe(
        Effect.timeoutOption(releasedFinishTimeout),
      );
      if (Option.isNone(gone)) {
        yield* Effect.logWarning(
          "a hosted Blender released at shutdown never finished; stopping it",
          {
            launchDir,
          },
        );
        // Still running even so: its file stays claimed, and the next start tries again.
        if (!(yield* stopLeftover(helperPid, launchDir))) {
          return yield* Effect.logWarning(
            "a hosted Blender released at shutdown outlived being stopped",
            {
              launchDir,
            },
          );
        }
      }
      yield* salvage(launchDir);
      yield* publishNow();
      releasedLaunches.delete(launchDir);
      // Its file is free now, to hold if its thread finished meanwhile.
      yield* Queue.offer(sweepRequests, undefined);
    }).pipe(
      Effect.onInterrupt(() => Effect.sync(() => releasedLaunches.delete(launchDir))),
      Effect.forkIn(serviceScope),
    );
  });

  // The launch folders of Blenders a stopped server didn't finish ending. Stopping them can take
  // seconds, so it runs beside the service; whatever reads or changes copies waits for it.
  const salvageLeftovers = Effect.gen(function* () {
    // Every profile's folder, and the one builds before hosted programs used for Blender's.
    const programsDir = path.dirname(rootDir);
    const profileRoots = (yield* fileSystem
      .readDirectory(programsDir)
      .pipe(Effect.orElseSucceed(() => []))).map((profile) => path.join(programsDir, profile));
    const leftovers = (yield* Effect.forEach(
      [...new Set([...profileRoots, legacyRootDir])],
      (root) =>
        fileSystem.readDirectory(path.join(root, "launches")).pipe(
          Effect.map((entries) => entries.map((entry) => path.join(root, "launches", entry))),
          Effect.orElseSucceed(() => []),
        ),
    )).flat();
    // Every leftover's Blender is stopped at once, so several cost one grace period.
    const quiet = yield* Effect.forEach(
      leftovers,
      (launchDir) =>
        Effect.gen(function* () {
          const helperPid = yield* fileSystem
            .readFileString(path.join(launchDir, "launch.json"))
            .pipe(
              Effect.map((text) => Option.getOrUndefined(decodeLaunchRecord(text))?.helperPid),
              Effect.orElseSucceed(() => undefined),
            );
          if (helperPid === undefined) return true;
          const released =
            (yield* fileSystem
              .readFileString(path.join(launchDir, "outcome"))
              .pipe(Effect.orElseSucceed(() => ""))) === "released";
          if (released && (yield* leftoverProcesses(helperPid, launchDir)).length > 0) {
            yield* finishReleased(helperPid, launchDir);
            return "released" as const;
          }
          return yield* stopLeftover(helperPid, launchDir);
        }),
      { concurrency: "unbounded" },
    );
    for (const [index, launchDir] of leftovers.entries()) {
      if (quiet[index] === "released") continue;
      if (quiet[index]) {
        yield* salvage(launchDir);
      } else {
        // Its copy may still be being written; the next start tries again.
        yield* Effect.logWarning("a hosted Blender from before outlived being stopped", {
          launchDir,
        });
      }
    }
  });

  return {
    leftoverProcesses,
    releasedGone,
    stopLeftover,
    salvage,
    releasedLaunches,
    releasedHolds,
    salvageLeftovers,
  };
});
