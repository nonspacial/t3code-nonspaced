import type { HeavyRun, HeavyRunProgram, HeavyRunQueueStatus } from "@t3tools/contracts/heavyRun";
import type { HostedProgramGpuMemoryPart } from "@t3tools/contracts/hostedProgram";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import type * as GpuMemory from "../hostedProgram/gpuMemory.ts";
import * as HeavyRunHost from "./HeavyRunHost.ts";
import {
  HeavyRunClaims,
  HeavyRunState,
  isBusy,
  jobKeyOf,
  type LearnedJob,
  type ProgramPeaks,
  type ProgramRow,
  type RunRow,
  seedKeyOf,
} from "./heavyRunState.ts";

export class HeavyRunStateError extends Schema.TaggedError<HeavyRunStateError>()(
  "HeavyRunStateError",
  { stateDir: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `The heavy-run queue could not use its state folder ${this.stateDir}.`;
  }
}

export class HeavyRunStopError extends Schema.TaggedError<HeavyRunStopError>()(
  "HeavyRunStopError",
  { id: Schema.String },
) {
  override get message(): string {
    return `Could not stop heavy run ${this.id}: its owner is gone and systemd did not stop its scope.`;
  }
}

export interface HeavyRunSettings {
  /** Shared by every T3 home and the CLI on the machine. */
  readonly stateDir: string;
  readonly floorBytes?: number | undefined;
  readonly unmeasuredBytes?: number | undefined;
  readonly agingLimit?: Duration.Input | undefined;
}

export interface HeavyRunRequest {
  /** The caller's id for the run, so it can name the run before the queue answers. */
  readonly id?: string | undefined;
  /** The thread or label the run is for; with the script file, it keys learned budgets. */
  readonly holder: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly env?: Record<string, string> | undefined;
  /** Overrides the learned or unmeasured budget. */
  readonly budgetBytes?: number | undefined;
  /** Shown as the run's job instead of its script or executable; budgets are still learned by script. */
  readonly label?: string | undefined;
  /** Takes the run's stdout and stderr, which otherwise share this process's. */
  readonly onOutput?: ((chunk: Uint8Array) => Effect.Effect<void>) | undefined;
  /**
   * Asked once the run is admitted, with the budget and time it was admitted on, just before it
   * starts: a reason not to start, such as the caller's access having changed while it waited,
   * cancels it instead.
   */
  readonly mayStart?:
    | ((admitted: {
        readonly budgetBytes: number;
        readonly startedAt: number;
        /** What its budget is learned under: kept, a swept run's peak can still be learned. */
        readonly jobKey: string | null;
      }) => Effect.Effect<string | undefined>)
    | undefined;
  /**
   * Where the run writes its output and, once it ends, its exit code. Such a run outlives this
   * process: interrupting the request leaves a started run going, for `adopt` to finish. Only
   * where scopes are on; without them the run is this process's child.
   */
  readonly detached?: HeavyRunHost.RunFiles | undefined;
  /**
   * Told each time the most the run has held rises by a step worth keeping, so whoever adopts
   * it after a restart resumes from that, not from what it holds by then.
   */
  readonly onPeak?: ((bytes: number) => Effect.Effect<void>) | undefined;
}

export type HeavyRunProgress =
  | {
      readonly type: "waiting";
      readonly id: string;
      /**
       * `aging`: an older run has waited past the aging limit and goes first. `gpuMemory`: a
       * program's open has the memory but its GPU hasn't, as `detail` says.
       */
      readonly reason: "memory" | "aging" | "gpuMemory";
      /** On a unified machine, with what an open's GPU need takes of RAM. */
      readonly budgetBytes: number;
      /** Free memory above the floor, less what runs and programs not read yet are budgeted. */
      readonly spareBytes: number;
      readonly floorBytes: number;
      readonly holders: ReadonlyArray<HeavyRun>;
      /** Hosted programs, which hold memory too and are never stopped for it. */
      readonly programs: ReadonlyArray<HeavyRunProgram>;
      /** A unified machine: what a program holds of the GPU is RAM too. */
      readonly unified?: boolean | undefined;
      readonly ahead: HeavyRun | undefined;
      readonly detail?: string | undefined;
    }
  | {
      readonly type: "started";
      readonly id: string;
      readonly budgetBytes: number;
      readonly waitedMs: number;
      /** False where the queue is off and the command runs directly. */
      readonly measured: boolean;
      /** Run directly inside another heavy run, whose budget covers it. */
      readonly inside?: boolean | undefined;
    }
  | {
      readonly type: "finished";
      readonly id: string;
      readonly exitCode: number;
      readonly waitedMs: number;
      readonly ranMs: number;
      readonly budgetBytes: number;
      readonly peakBytes: number | undefined;
      readonly cancelled: boolean;
      /** Why the run log couldn't record the run; the run's result stands. */
      readonly unrecorded?: string | undefined;
    }
  | {
      readonly type: "cancelled";
      readonly id: string;
      readonly waitedMs: number;
      readonly unrecorded?: string | undefined;
      /** Set when `mayStart` refused the run. */
      readonly refused?: string | undefined;
    };

/** What the caller kept of a run, to record it should its row be gone before it is adopted. */
export interface AdoptedRunFacts {
  readonly holder: string;
  readonly job: string;
  readonly askedAt: number;
  readonly startedAt: number | undefined;
  readonly budgetBytes: number;
  /** What a run's budget is learned under, as `mayStart` gave it. */
  readonly jobKey?: string | null | undefined;
}

export interface SeededJob {
  readonly holder: string;
  /**
   * The script's absolute path, or the file name of a script run by its path (`./chain.sh`),
   * which then budgets a script of that name in any folder until one is measured.
   */
  readonly script: string;
  readonly peakBytes: number;
  readonly durationMs: number;
}

/** A hosted program as a holder of memory: its budget, under the profile it learns for. */
export interface ProgramHoldInput {
  /** The program's instance id; an open admitted under it hands its place on to its hold. */
  readonly id: string;
  /** The threads using it. */
  readonly holder: string;
  /** The program, and its file when it has one. */
  readonly program: string;
  readonly profile: string;
  readonly budgetBytes: number;
  readonly gpuBudgetBytes?: number | undefined;
}

/**
 * What a program's open needs of the GPU, and the most one card has room for below 90% of it, as
 * read from the hardware just before the decision; `room` undefined where no card can be read.
 */
export interface GpuNeed {
  readonly budgetBytes: number;
  readonly room: number | undefined;
}

/** A person's open, reserved at once, or why it doesn't fit and who holds what it needs. */
export type ProgramReservation =
  | { readonly reserved: true }
  | {
      readonly reserved: false;
      readonly short: "memory" | "gpuMemory";
      readonly holders: ReadonlyArray<HeavyRun>;
      readonly programs: ReadonlyArray<HeavyRunProgram>;
      /** As on a waiting open. */
      readonly unified: boolean;
    };

/** A running hosted program's place in the queue, which heavy runs wait for. */
export interface ProgramHold {
  /**
   * What it uses now and who shares it; the queue keeps its largest use as the profile's peak
   * when it ends. Written to the shared file only on a change worth it. Without `gpuUsedBytes`,
   * its GPU use is unknown until a reading comes, while the peak keeps what readings showed.
   */
  readonly report: (sample: {
    readonly holder?: string | undefined;
    readonly process?: HeavyRunHost.ProcessRef | undefined;
    readonly usedBytes?: number | undefined;
    readonly gpuUsedBytes?: number | undefined;
  }) => Effect.Effect<void>;
}

/** Marks a program's open waiting in `runs`, which learns no budget and ages ahead of nothing. */
const PROGRAM_WAIT_KEY = "\u001fprogram open";

/** One queue for the whole machine that admits heavy commands by memory, not by count. */
export class HeavyRunQueue extends Context.Service<
  HeavyRunQueue,
  {
    /** Waits for memory, runs the command in its own scope, and ends with `finished` or `cancelled`. */
    readonly request: (
      input: HeavyRunRequest,
    ) => Stream.Stream<HeavyRunProgress, HeavyRunStateError | HeavyRunHost.HeavyRunLaunchError>;
    readonly status: Effect.Effect<HeavyRunQueueStatus, HeavyRunStateError>;
    /**
     * Cancels a waiting or running run from any home. False when it isn't queued, or with
     * `waitingOnly`, once it has been admitted.
     */
    readonly cancel: (
      id: string,
      options?: { readonly waitingOnly?: boolean },
    ) => Effect.Effect<boolean, HeavyRunStateError | HeavyRunStopError>;
    /**
     * Gives a job a peak measured outside the queue. False when the queue already has a
     * budget for the job, so seeding twice changes nothing and its own measurements win.
     */
    readonly seed: (job: SeededJob) => Effect.Effect<boolean, HeavyRunStateError>;
    /**
     * Takes over a detached run whose owner died, such as this home's server before a restart,
     * and follows it as `request` would have: empty when the run is no longer queued.
     */
    readonly adopt: (input: {
      readonly id: string;
      /**
       * Read once the run's scope is empty: its exit code, and when it ended, which can be well
       * before its adoption.
       */
      readonly exit: Effect.Effect<
        { readonly code: number; readonly endedAt?: number | undefined },
        HeavyRunHost.HeavyRunLaunchError
      >;
      /**
       * Records the run, once, when another home swept its row after it ended. Without these,
       * a run no longer queued is left unrecorded.
       */
      readonly facts?: AdoptedRunFacts | undefined;
      /**
       * The most its earlier owner saw it hold, as `onPeak` gave it. Without it the run's peak
       * is not learned: what is left to see may be far below what it held.
       */
      readonly peakBytes?: number | undefined;
      /**
       * `peakBytes` was first seen by an earlier adopter, partway through the run: it is
       * reported, never learned.
       */
      readonly partialPeak?: boolean | undefined;
      readonly onPeak?: ((bytes: number) => Effect.Effect<void>) | undefined;
      /** The output file it writes, kept to its last part as `request` keeps it. */
      readonly output?: string | undefined;
    }) => Stream.Stream<HeavyRunProgress, HeavyRunStateError | HeavyRunHost.HeavyRunLaunchError>;
    /** The machine's queue folder, shared by every home. */
    readonly stateDir: string;
    /**
     * Takes a detached run for this process to follow: a new one before anything of it is
     * written, or one whose owner died, true only for the one caller that took it. The claim
     * beside the queue changes in one step from an owner read to be dead, row or no row, and
     * holds until released. A write that fails means it isn't this process's.
     */
    readonly claim: (id: string) => Effect.Effect<boolean>;
    /** Lets go of a run this process claimed, once its thread has heard. */
    readonly release: (id: string) => Effect.Effect<void>;
    /**
     * Counts a running hosted program until the scope closes, then learns its profile's peaks.
     * The queue never stops it: heavy runs wait for it instead.
     */
    readonly holdProgram: (
      input: ProgramHoldInput,
    ) => Effect.Effect<ProgramHold, HeavyRunStateError, Scope.Scope>;
    /**
     * An agent's open of a program, waiting in the queue as a run does, and, with `gpu`, for room
     * on a GPU. The GPU's room is read before each decision; what programs reserved of it is
     * counted inside it, so two opens never both take the same room. Admitted, its place is kept under its id
     * until the scope closes, or for as long as the program's own hold under that id has it.
     */
    readonly admitProgram: (
      input: ProgramHoldInput & { readonly gpu?: Effect.Effect<GpuNeed> | undefined },
      onWaiting: (event: Extract<HeavyRunProgress, { type: "waiting" }>) => Effect.Effect<void>,
    ) => Effect.Effect<"admitted" | "cancelled", HeavyRunStateError, Scope.Scope>;
    /**
     * A person's open, never queued: reserved in the same step that finds it fits, beside what
     * runs and programs hold, until its program's hold takes the place over or `unreserveProgram`.
     */
    readonly reserveProgram: (
      input: ProgramHoldInput & { readonly gpu: Effect.Effect<GpuNeed> },
    ) => Effect.Effect<ProgramReservation, HeavyRunStateError>;
    /** Lets go of a reservation nothing took over; one a program's hold has is kept. */
    readonly unreserveProgram: (id: string) => Effect.Effect<void, HeavyRunStateError>;
    /** A profile's learned peaks; empty until one of its programs has run. */
    readonly programPeaks: (profile: string) => Effect.Effect<ProgramPeaks, HeavyRunStateError>;
    /**
     * Running runs' cgroups, relative to the cgroup root, with who holds each: read from the
     * queue alone, without the liveness checks `status` makes. Empty without scopes. Null for a
     * launched run whose cgroup isn't saved yet; one still unsaved after a grace period is left
     * out, as its owner died before saving it.
     */
    readonly runningGroups: Effect.Effect<
      ReadonlyArray<{ readonly holder: string; readonly controlGroup: string | null }>,
      HeavyRunStateError
    >;
  }
>()("t3/heavyRun/HeavyRunQueue") {}

const GiB = 1024 ** 3;
const AGING_LIMIT = "20 minutes";
// Other homes can't signal this process, so waits re-check on a timer.
const POLL_INTERVAL = "2 seconds";
// A scope's counters vanish when its last process exits, so the peak is read while it runs.
const SAMPLE_INTERVAL = "1 second";
// A rise in a run's peak worth passing on: a twentieth of it, or 256 MB, whichever is less.
const PEAK_STEP = 0.05;
const PEAK_STEP_BYTES = 256 * 1024 ** 2;
// How long a write waits for another process's lock on the shared files before failing, and
// how often it tries again: the wait sleeps, so the event loop goes on meanwhile.
const BUSY_DEADLINE = "5 seconds";
const BUSY_RETRY = "10 millis";
// A run's cgroup is saved within a sample of its launch; one unsaved past this lost its owner.
const UNSAVED_GROUP_GRACE_MS = 30_000;

/** A change in a held amount worth passing on: a twentieth of it, or 256 MB, whichever is less. */
export const worthReporting = (now: number, before: number) =>
  now !== before && Math.abs(now - before) >= Math.min(before * PEAK_STEP, PEAK_STEP_BYTES);
// A detached run's output file past this is cut to its last part: a run that prints without end
// must not fill the disk.
const OUTPUT_CAP_BYTES = 64 * 1024 ** 2;
const OUTPUT_KEPT_BYTES = 1024 ** 2;
// The run log only grows, and a run is recorded as it ends: its last part holds any recent one.
const LOG_TAIL_BYTES = 1024 ** 2;

/** A run log line, as `record` writes it: what a swept run's adopter needs of one. */
const LoggedRun = Schema.Struct({
  id: Schema.String,
  waitedMs: Schema.Number,
  ranMs: Schema.NullOr(Schema.Number),
  budgetBytes: Schema.Number,
  peakBytes: Schema.NullOr(Schema.Number),
  outcome: Schema.Literals(["finished", "cancelled"]),
});
const decodeLoggedRun = Schema.decodeUnknownOption(Schema.fromJsonString(LoggedRun));
// A start recheck that hangs would hold the run's reservation, so it fails closed.
const MAY_START_LIMIT = "30 seconds";
const MAY_START_TIMEOUT = "T3 could not recheck whether this run may start.";
// Names in a waiting summary for an agent: the CLI's --who can be any length.
const BRIEF_HOLDERS = 3;
const BRIEF_NAME_LENGTH = 60;

/** Opening waits or asks once a card, or what a GPU may borrow, would pass this share of it. */
export const GPU_SHARE = 0.9;

/** 5% of the machine's memory; 10% where the desktop draws from the same pool as the GPU. */
const defaultFloorBytes = (totalBytes: number, unified: GpuMemory.UnifiedGpus | undefined) =>
  Math.round(totalBytes * (unified === undefined ? 0.05 : 0.1));

/** The most room below `share` of one of `parts`; nothing where no size and use are known. */
const roomiest = (parts: ReadonlyArray<HostedProgramGpuMemoryPart | undefined>, share: number) => {
  const rooms = parts.flatMap((part) =>
    part?.usedBytes === undefined
      ? []
      : [Math.max(0, Math.floor(part.totalBytes * share) - part.usedBytes)],
  );
  return rooms.length === 0 ? undefined : Math.max(...rooms);
};

/**
 * A unified machine's room for GPU memory: all that is free of a reservation, and below 90% of
 * the RAM the driver lets it borrow.
 * A driver prefers a reservation only when it is at least as large as what it may borrow, so
 * without that limit it isn't counted.
 */
const unifiedRoom = (gpus: GpuMemory.UnifiedGpus) => ({
  reserved:
    roomiest(
      gpus
        .filter(
          ({ reserved, borrowable }) =>
            borrowable !== undefined && (reserved?.totalBytes ?? 0) >= borrowable.totalBytes,
        )
        .map((gpu) => gpu.reserved),
      1,
    ) ?? 0,
  borrowable: roomiest(
    gpus.map((gpu) => gpu.borrowable),
    GPU_SHARE,
  ),
});

const baseName = (file: string) => file.split(/[\\/]/).pop() ?? file;

// The names BlenderDetection finds, and the launchers official builds ship beside them.
const BLENDER = /^(blender(-\d+(\.\d+)*|-launcher|-softwaregl)?(\.exe)?|org\.blender\.Blender)$/i;
const INTERPRETER = /^(python[\d.]*|node|nodejs|bash|sh|zsh|dash|ruby|perl|wine|wine64)$/i;

/**
 * The file a run's budget is learned for: Blender's `--python` file, else the `.blend` it
 * renders with no Python, or a file straight after the interpreter. An option before the file
 * might take it as its value (`bash -O extglob x.sh`), so such runs and inline code stay
 * unmeasured. See `executableScriptOf` for `./chain.sh`.
 */
export function scriptOf(command: string, args: ReadonlyArray<string>): string | undefined {
  const executable = baseName(command);
  if (BLENDER.test(executable)) {
    // Blender hands everything after `--` to the script, as the shim does.
    const end = args.indexOf("--");
    const options = end === -1 ? args : args.slice(0, end);
    const flag = options.findIndex((arg) => arg === "--python" || arg === "-P");
    if (flag !== -1) return options[flag + 1];
    if (options.some((arg) => arg.startsWith("--python"))) return undefined;
    return options.find((arg) => !arg.startsWith("-") && /\.blend$/i.test(arg));
  }
  if (!INTERPRETER.test(executable)) return undefined;
  const first = args[0];
  return first === undefined || first.startsWith("-") ? undefined : first;
}

const MEMORY_UNITS: Record<string, number> = {
  "": 1024 ** 3,
  K: 1024,
  M: 1024 ** 2,
  G: 1024 ** 3,
  T: 1024 ** 4,
};

/** `13G`, `13GB`, `500M`, `1.5T`, `1048576B`; a bare number is GB. */
export function parseMemorySize(text: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)\s*(?:([KMGT])(?:i?B)?|(B))?$/i.exec(text.trim());
  if (match === null) return undefined;
  const unit = match[3] === undefined ? MEMORY_UNITS[(match[2] ?? "").toUpperCase()]! : 1;
  const bytes = Math.round(Number(match[1]) * unit);
  return bytes > 0 ? bytes : undefined;
}

/**
 * The file name of a program run by its path, such as `./chain.sh`, that may be a script: the
 * queue learns it by its path once its first line is a `#!`. A program found on PATH, Blender
 * or an interpreter says nothing about the job.
 */
export function executableScriptOf(command: string): string | undefined {
  if (!/[\\/]/.test(command)) return undefined;
  const name = baseName(command);
  return BLENDER.test(name) || INTERPRETER.test(name) ? undefined : name;
}

/** What a run's job is shown as: its label, else its script's or executable's name. */
export const jobNameOf = (input: Pick<HeavyRunRequest, "label" | "command" | "args">) =>
  input.label ?? baseName(scriptOf(input.command, input.args) ?? input.command);

/** `13.2 GB`, or `614 MB` under a gigabyte, so a small run never reads as 0.0 GB. */
export const formatSize = (bytes: number) =>
  bytes < GiB ? `${Math.round(bytes / 1024 ** 2)} MB` : `${(bytes / GiB).toFixed(1)} GB`;
const minutes = (ms: number) => Math.max(0, Math.round(ms / 60_000));

/** `12.3 s` under a minute, else `4.2 min`. */
export const preciseDuration = (ms: number) =>
  ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${(ms / 60_000).toFixed(1)} min`;

/** `3.0 GB of a 4.0 GB budget`, or the peak alone when the budget isn't known. */
export const describePeak = (peakBytes: number, budgetBytes: number | undefined) =>
  budgetBytes === undefined
    ? formatSize(peakBytes)
    : `${formatSize(peakBytes)} of a ${formatSize(budgetBytes)} budget`;

/** A finished run's times and measured peak, as the CLI and the `heavy_run` tool show them. */
export const describeFinished = (event: Extract<HeavyRunProgress, { type: "finished" }>) => ({
  waited: preciseDuration(event.waitedMs),
  ran: preciseDuration(event.ranMs),
  peak:
    event.peakBytes === undefined ? undefined : describePeak(event.peakBytes, event.budgetBytes),
});

/**
 * A running run: who, how much, and roughly until when. A waiting one: what it needs.
 * `precise` gives elapsed time to a tenth, for a person watching the queue.
 */
export function describeRun(
  run: HeavyRun,
  nowMs: number,
  options?: { readonly precise?: boolean },
): string {
  const elapsedMs = Math.max(0, nowMs - Date.parse(run.since));
  const elapsed = options?.precise ? preciseDuration(elapsedMs) : `${minutes(elapsedMs)} min`;
  if (run.state === "waiting") {
    return `${run.holder} (${run.job}) needs ${formatSize(run.budgetBytes)}, waiting ${elapsed}`;
  }
  const leftMs = run.expectedEnd === undefined ? undefined : Date.parse(run.expectedEnd) - nowMs;
  const left =
    leftMs === undefined
      ? ""
      : leftMs <= 0
        ? ", past its expected end"
        : `, about ${Math.max(1, minutes(leftMs))} min left`;
  const use =
    run.usedBytes === undefined
      ? `is counted at its ${formatSize(run.budgetBytes)} budget until its use is read`
      : `uses ${formatSize(run.usedBytes)}`;
  return `${run.holder} (${run.job}) ${use}, running ${elapsed}${left}`;
}

const clip = (name: string) =>
  name.length <= BRIEF_NAME_LENGTH ? name : `${name.slice(0, BRIEF_NAME_LENGTH - 1)}…`;
/** A run's holder and job clipped for an agent's context: a CLI `--who` can be any length. */
export const briefly = (run: HeavyRun): HeavyRun => ({
  ...run,
  holder: clip(run.holder),
  job: clip(run.job),
});

/** A hosted program holding memory: who, what, and how much now, or its budget until read. */
export function describeProgram(program: HeavyRunProgram, nowMs: number): string {
  const elapsed = minutes(nowMs - Date.parse(program.since));
  const use =
    program.usedBytes === undefined
      ? `is a hosted program counted at its ${formatSize(program.budgetBytes)} budget until its use is read`
      : `is a hosted program using ${formatSize(program.usedBytes)}`;
  const gpu =
    program.gpuUsedBytes === undefined ? "" : `, ${formatSize(program.gpuUsedBytes)} of GPU memory`;
  return `${program.holder} (${program.program}) ${use}${gpu}, open ${elapsed} min`;
}

const briefProgram = (program: HeavyRunProgram): HeavyRunProgram => ({
  ...program,
  holder: clip(program.holder),
  program: clip(program.program),
});

/**
 * Who holds the memory, how much, and roughly until when. `brief`, for an agent's context,
 * names the first few holders with clipped names and counts the rest.
 */
function describeHolders(
  holders: ReadonlyArray<HeavyRun>,
  nowMs: number,
  options?: { readonly brief?: boolean; readonly programs?: ReadonlyArray<HeavyRunProgram> },
): string {
  const programs = options?.programs ?? [];
  if (holders.length === 0 && programs.length === 0) return "no heavy run is running";
  const all = [
    ...holders.map((run) => (brief: boolean) => describeRun(brief ? briefly(run) : run, nowMs)),
    ...programs.map(
      (program) => (brief: boolean) =>
        describeProgram(brief ? briefProgram(program) : program, nowMs),
    ),
  ];
  if (options?.brief !== true) return all.map((describe) => describe(false)).join("; ");
  const shown = all.slice(0, BRIEF_HOLDERS).map((describe) => describe(true));
  const more = all.length - BRIEF_HOLDERS;
  return [...shown, ...(more > 0 ? [`and ${more} more`] : [])].join("; ");
}

export function describeWaiting(
  event: Extract<HeavyRunProgress, { type: "waiting" }>,
  nowMs: number,
  options?: { readonly brief?: boolean },
): string {
  const ahead =
    event.ahead === undefined || options?.brief !== true ? event.ahead : briefly(event.ahead);
  const why =
    event.reason === "aging" && ahead !== undefined
      ? `${ahead.holder} (${ahead.job}) has waited ${minutes(nowMs - Date.parse(ahead.since))} min and goes first`
      : event.reason === "gpuMemory" && event.detail !== undefined
        ? event.detail
        : `needs ${formatSize(event.budgetBytes)}, and ${formatSize(event.spareBytes)} is spare above the ${formatSize(event.floorBytes)} floor`;
  const programs =
    event.unified === true
      ? event.programs.map((program) => ({
          ...program,
          budgetBytes: program.budgetBytes + (program.gpuBudgetBytes ?? 0),
        }))
      : event.programs;
  return `Waiting: ${why}. Holding the memory: ${describeHolders(event.holders, nowMs, {
    ...options,
    programs,
  })}.`;
}

const unitOf = (id: string) => `t3-heavy-run-${id}.scope`;

/**
 * A failed run counts only when it held more than the peak its budget rested on, borrowed or
 * imported included, as one that ran out of memory does: quick crashes must not push a real
 * peak out of the recent ones, nor stand in for a borrowed one.
 */
const learnRun = (state: HeavyRunState, jobKey: string, job: LearnedJob, exitCode: number) => {
  if (exitCode !== 0 && job.peak <= (state.basisPeak(jobKey) ?? 0)) return;
  state.learn(jobKey, job);
};

/** The queue's folders and files are its user's alone: they name every thread's jobs. */
export const OWNER_ONLY_FOLDER = 0o700;
export const OWNER_ONLY_FILE = 0o600;

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

interface RunFacts {
  readonly alive: boolean;
  /** A waiting run whose owner is stopped (Ctrl-Z) can't start, so it doesn't hold others back. */
  readonly stopped: boolean;
  readonly memory: HeavyRunHost.RunMemory;
}

interface Facts {
  readonly available: number;
  readonly unified: GpuMemory.UnifiedGpus | undefined;
  readonly byId: ReadonlyMap<string, RunFacts>;
  /** Hosted programs read, and those whose process, or server before it is known, still lives. */
  readonly seenPrograms: ReadonlySet<string>;
  readonly livePrograms: ReadonlySet<string>;
  /**
   * Programs read before the machine was: only their use is in the machine's reading. One whose
   * first sample lands later is still charged its whole budget, of memory and of the GPU.
   */
  readonly readPrograms: ReadonlySet<string>;
}

const make = Effect.fn("HeavyRunQueue.make")(function* (settings: HeavyRunSettings) {
  const host = yield* HeavyRunHost.HeavyRunHost;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const { stateDir } = settings;
  const floorOf = (unified: GpuMemory.UnifiedGpus | undefined) =>
    settings.floorBytes ?? defaultFloorBytes(host.totalMemory, unified);
  const unmeasured = settings.unmeasuredBytes ?? Math.round(host.totalMemory / 2);
  const agingMs = Duration.toMillis(Duration.fromInputUnsafe(settings.agingLimit ?? AGING_LIMIT));
  const stateError = (cause: unknown) => new HeavyRunStateError({ stateDir, cause });
  // A busy body's transaction was rolled back and it runs again whole, so a body changes
  // nothing but the file.
  const retryWhileBusy = <A>(body: () => A) =>
    Effect.try({ try: body, catch: stateError }).pipe(
      Effect.retry({
        while: (error) => isBusy(error.cause),
        schedule: Schedule.spaced(BUSY_RETRY).pipe(Schedule.upTo({ duration: BUSY_DEADLINE })),
      }),
    );
  const logFile = path.join(stateDir, "runs.jsonl");

  // Without scopes nothing is queued, so a folder this process can't write (a sandbox) must not
  // stop the run: only its record needs it.
  if (host.scopes) {
    yield* fileSystem
      .makeDirectory(stateDir, { recursive: true, mode: OWNER_ONLY_FOLDER })
      .pipe(Effect.mapError(stateError));
  }
  const queueFile = path.join(stateDir, "queue.sqlite");
  const state = host.scopes
    ? yield* Effect.acquireRelease(
        retryWhileBusy(() => HeavyRunState.open(queueFile)),
        (opened) => Effect.sync(() => opened.close()),
      )
    : undefined;
  const claimsFile = path.join(stateDir, "claims.sqlite");
  const openClaims = retryWhileBusy(() => HeavyRunClaims.open(claimsFile));
  // Journals are every server's of the home, scopes or not, so who reports a run is decided
  // here for all of them. Without scopes, a claims file that can't be opened claims nothing.
  const claims: HeavyRunClaims | undefined = yield* Effect.acquireRelease(
    host.scopes
      ? openClaims
      : fileSystem.makeDirectory(stateDir, { recursive: true, mode: OWNER_ONLY_FOLDER }).pipe(
          Effect.ignore,
          Effect.andThen(openClaims),
          Effect.orElseSucceed(() => undefined),
        ),
    (opened) => Effect.sync(() => opened?.close()),
  );
  // A folder an older T3 made is tightened where it can be, with or without scopes: one this
  // user doesn't own, or a sandbox can't reach, is left be.
  yield* Effect.forEach(
    [
      [stateDir, OWNER_ONLY_FOLDER],
      [queueFile, OWNER_ONLY_FILE],
      [claimsFile, OWNER_ONLY_FILE],
      [logFile, OWNER_ONLY_FILE],
    ] as const,
    ([file, mode]) => fileSystem.chmod(file, mode).pipe(Effect.ignore),
  );
  const workingDirectory = yield* HostProcess.WorkingDirectory;
  const startsWithShebang = (file: string) =>
    fileSystem.stat(file).pipe(
      // Opening a FIFO or device to read would block or take its data.
      Effect.filterOrFail((info) => info.type === "File"),
      Effect.andThen(fileSystem.open(file)),
      Effect.flatMap((handle) => handle.readAlloc(2)),
      Effect.map((head) => Option.isSome(head) && head.value[0] === 0x23 && head.value[1] === 0x21),
      Effect.scoped,
      // A program that can't be read can't be told to be a script: it runs unmeasured.
      Effect.orElseSucceed(() => false),
    );
  /**
   * The script a run's budget is learned for, by its path, as its job key names it; null for
   * none. `seedName` is the file name an imported stopgap peak may know a `./chain.sh` by.
   */
  const learnedScriptOf = Effect.fnUntraced(function* (input: HeavyRunRequest) {
    const cwd = input.cwd ?? workingDirectory;
    // As spelled, the kernel follows a symlinked folder before its "..", as the shell does.
    const spelled = (file: string) => (path.isAbsolute(file) ? file : `${cwd}${path.sep}${file}`);
    // Every spelling of one file is one job, such as ~/Projects through a symlinked drive.
    const realFile = (file: string) =>
      fileSystem.realPath(spelled(file)).pipe(Effect.orElseSucceed(() => path.resolve(cwd, file)));
    const script = scriptOf(input.command, input.args);
    if (script !== undefined) return { path: yield* realFile(script), seedName: undefined };
    const named = executableScriptOf(input.command);
    if (named === undefined) return null;
    return (yield* startsWithShebang(spelled(input.command)))
      ? { path: yield* realFile(input.command), seedName: named }
      : null;
  });
  const use = <A>(body: (state: HeavyRunState) => A) =>
    state === undefined
      ? Effect.die("The heavy-run queue is off on this machine.")
      : retryWhileBusy(() => body(state));

  // Liveness and memory are read before the lock is taken, so the lock never waits on I/O.
  // A run that appears after this read counts as alive and unread, at its whole budget.
  const observe = Effect.fn("HeavyRunQueue.observe")(function* () {
    const rows = yield* use((state) => state.runs());
    // Before MemAvailable and the GPU, in its callers too: see `readPrograms`.
    const programs = yield* use((state) => state.programs());
    // An owner that died before saving its run's cgroup leaves the scope findable by name.
    const groups = yield* Effect.forEach(rows, (row) =>
      row.controlGroup !== null || row.state !== "running"
        ? Effect.succeed(row.controlGroup ?? undefined)
        : host.findScope(unitOf(row.id)),
    );
    const runMemory = yield* Effect.forEach(groups, (group) =>
      group === undefined ? Effect.succeed<HeavyRunHost.RunMemory>({}) : host.readMemory(group),
    );
    const available = yield* host.availableMemory;
    const unified = yield* host.unifiedGpus;
    const livePrograms = new Set<string>();
    for (const program of programs) {
      const alive = yield* host.isAlive(
        program.pid === null
          ? { pid: program.ownerPid, startTime: program.ownerStart }
          : { pid: program.pid, startTime: program.pidStart ?? "" },
      );
      if (alive) livePrograms.add(program.id);
    }
    const byId = new Map<string, RunFacts>();
    for (const [index, row] of rows.entries()) {
      const memory = runMemory[index] ?? {};
      // A running run outlives its owner (a restarted server), and its children outlive the
      // command (a suite's background Blenders), so it counts until its scope is empty.
      const alive =
        memory.populated === true ||
        (yield* host.isAlive(
          row.runPid === null
            ? { pid: row.ownerPid, startTime: row.ownerStart }
            : { pid: row.runPid, startTime: row.runStart ?? "" },
        ));
      const stopped =
        row.state === "waiting" &&
        (yield* host.isStopped({ pid: row.ownerPid, startTime: row.ownerStart }));
      byId.set(row.id, { alive, stopped, memory });
    }
    const seenPrograms = new Set(programs.map((program) => program.id));
    // Every sample reads memory, so a program with a memory reading has been read.
    const readPrograms = new Set(
      programs.filter((program) => program.used !== null).map((program) => program.id),
    );
    return { available, unified, byId, seenPrograms, livePrograms, readPrograms } satisfies Facts;
  });

  const sweep = (state: HeavyRunState, facts: Facts) =>
    state.runs().filter((row) => {
      if (facts.byId.get(row.id)?.alive !== false) return true;
      state.delete(row.id);
      return false;
    });

  /** Live hosted programs; one whose process ended with no server left to say so is dropped. */
  const sweepPrograms = (state: HeavyRunState, facts: Facts) =>
    state.programs().filter((row) => {
      // Held since this read: counted, at its whole budget until it is read.
      if (facts.livePrograms.has(row.id) || !facts.seenPrograms.has(row.id)) return true;
      state.releaseProgram(row.id);
      return false;
    });

  const toProgram = (row: ProgramRow): HeavyRunProgram => ({
    id: row.id,
    holder: row.holder,
    program: row.program,
    budgetBytes: row.budget,
    ...(row.used === null ? {} : { usedBytes: row.used }),
    ...(row.gpuBudget === null ? {} : { gpuBudgetBytes: row.gpuBudget }),
    ...(row.gpuUsed === null ? {} : { gpuUsedBytes: row.gpuUsed }),
    since: iso(row.startedAt),
  });

  const toHeavyRun = (state: HeavyRunState, row: RunRow, facts: Facts): HeavyRun => {
    const memory = facts.byId.get(row.id)?.memory ?? {};
    const durationMs =
      row.startedAt === null || row.jobKey === null
        ? undefined
        : state.learned(row.jobKey)?.durationMs;
    return {
      id: row.id,
      holder: row.holder,
      job: row.job,
      state: row.state,
      budgetBytes: row.budget,
      // What it holds that the kernel can't reclaim, as its budget is learned: not file cache.
      ...(row.state === "running" && memory.unreclaimable !== undefined
        ? { usedBytes: memory.unreclaimable }
        : {}),
      ...(row.state === "running" && memory.gpuShared !== undefined
        ? { gpuSharedBytes: memory.gpuShared }
        : {}),
      ...(row.state === "running" && memory.peak !== undefined ? { peakBytes: memory.peak } : {}),
      since: iso(row.startedAt ?? row.askedAt),
      ...(row.startedAt !== null && durationMs !== undefined
        ? { expectedEnd: iso(row.startedAt + durationMs) }
        : {}),
    };
  };

  /**
   * Whether a need fits now beside running runs and hosted programs, without asking for it.
   * What they use is already off free memory and the GPU's room, and what they may grow into
   * later is not held back. One not read yet counts at its budget, so two decisions back to back
   * can't both take the room it is about to fill.
   */
  const spareFor = (state: HeavyRunState, facts: Facts, rows: ReadonlyArray<RunRow>) => {
    const floor = floorOf(facts.unified);
    const running = rows.filter((row) => row.state === "running");
    const programs = sweepPrograms(state, facts);
    const readAtSnapshot = (row: ProgramRow) => row.used !== null && facts.readPrograms.has(row.id);
    const unreadMemory =
      running.reduce(
        (total, row) =>
          total + (facts.byId.get(row.id)?.memory.unreclaimable === undefined ? row.budget : 0),
        0,
      ) + programs.reduce((total, row) => total + (readAtSnapshot(row) ? 0 : row.budget), 0);
    // A program's card isn't known, so its unread budget counts against the roomiest card's room.
    // Once read, the card's reading holds its use, even when its own GPU reading turns unknown.
    const gpuHolders = programs.filter((row) => (row.gpuBudget ?? 0) > 0 || (row.gpuUsed ?? 0) > 0);
    const gpuUnread = gpuHolders.reduce(
      (total, row) => total + (readAtSnapshot(row) ? 0 : (row.gpuBudget ?? 0)),
      0,
    );
    // A run's GPU use is read on a unified machine alone, so none counts against a card.
    const gpuHeld =
      gpuHolders.length > 0 ||
      running.some((row) => (facts.byId.get(row.id)?.memory.gpuShared ?? 0) > 0);
    const room = facts.unified === undefined ? undefined : unifiedRoom(facts.unified);
    /** On a unified machine, the RAM that `gpuBytes` and what is unread take past a reservation. */
    const overflow = (gpuBytes: number) =>
      room === undefined ? 0 : Math.max(0, gpuUnread + gpuBytes - room.reserved);
    /** The part of that an open with this need adds. */
    const overflowOf = (gpu: GpuNeed | undefined) => overflow(gpu?.budgetBytes ?? 0) - overflow(0);
    const spareBytes = facts.available - unreadMemory - overflow(0) - floor;
    return {
      running,
      programs,
      floorBytes: floor,
      spareBytes: Math.max(0, spareBytes),
      overflowOf,
      /** A program unread at the snapshot has a reading now: fresh readings may find room. */
      readSince: programs.some((row) => row.used !== null && !readAtSnapshot(row)),
      // With nothing of T3's holding memory, waiting would free none: a job larger than free
      // memory still runs.
      fits: (needed: number) =>
        (running.length === 0 && programs.length === 0) || needed <= spareBytes,
      /** Why the GPU has no room for `gpu`, or nothing; as for memory, none of T3's on it fits. */
      gpuShort: (gpu: GpuNeed | undefined) => {
        if (gpu === undefined || gpu.budgetBytes === 0 || !gpuHeld) return undefined;
        const limit = room === undefined ? gpu.room : room.borrowable;
        if (limit === undefined) return undefined;
        const needed = room === undefined ? gpu.budgetBytes : overflowOf(gpu);
        const spare = Math.max(0, limit - (room === undefined ? gpuUnread : overflow(0)));
        return needed <= spare
          ? undefined
          : `needs ${formatSize(needed)} of GPU memory, and ${formatSize(spare)} is spare below 90% of ${room === undefined ? "a GPU" : "the memory the GPU may borrow"}`;
      },
    };
  };

  // A program's open waits behind none by its age, and never gets ahead of others by it: one
  // waiting only for its GPU must not hold back runs that need memory alone.
  const isProgramWait = (row: RunRow) => row.jobKey === PROGRAM_WAIT_KEY;

  const decide = (
    state: HeavyRunState,
    id: string,
    budgetOf: (state: HeavyRunState) => number,
    facts: Facts,
    now: number,
    /** How an admitted request takes its place: a run starts running, a program is held. */
    admit: (state: HeavyRunState, now: number) => void = (state, now) => state.admit(id, now),
    /** What a program's open needs of the GPU; heavy runs need none. */
    gpu?: GpuNeed,
  ) => {
    const rows = sweep(state, facts);
    const mine = rows.find((row) => row.id === id);
    if (mine === undefined || mine.cancelled === 1) return { type: "cancelled" } as const;
    const { running, programs, floorBytes, spareBytes, overflowOf, fits, gpuShort } = spareFor(
      state,
      facts,
      rows,
    );
    // A run that finished while this one waited may have taught the job a new budget.
    const budget = budgetOf(state) + overflowOf(gpu);
    if (budget !== mine.budget) state.setBudget(id, budget);
    const aged = rows.find(
      (row) =>
        row.state === "waiting" &&
        !isProgramWait(row) &&
        now - row.askedAt > agingMs &&
        facts.byId.get(row.id)?.stopped !== true,
    );
    // Age orders heavy runs among themselves; a program's open that fits opens.
    const ahead = aged !== undefined && aged.id !== id && !isProgramWait(mine) ? aged : undefined;
    const roomy = ahead === undefined && fits(budget);
    const gpuBlocked = roomy ? gpuShort(gpu) : undefined;
    if (roomy && gpuBlocked === undefined) {
      admit(state, now);
      return { type: "admitted", budget } as const;
    }
    return {
      type: "waiting",
      budget,
      reason: ahead !== undefined ? "aging" : roomy ? "gpuMemory" : "memory",
      ...(roomy ? { detail: gpuBlocked } : {}),
      spareBytes,
      floorBytes,
      unified: facts.unified !== undefined,
      holders: running.map((row) => toHeavyRun(state, row, facts)),
      programs: programs.map(toProgram),
      ahead: ahead === undefined ? undefined : toHeavyRun(state, ahead, facts),
    } as const;
  };

  const record = (entry: {
    readonly id: string;
    readonly holder: string;
    readonly job: string;
    readonly askedAt: number;
    readonly waitedMs: number;
    readonly ranMs: number | null;
    readonly budgetBytes: number;
    readonly peakBytes: number | null;
    readonly exitCode: number | null;
    readonly outcome: "finished" | "cancelled";
  }) =>
    fileSystem.makeDirectory(stateDir, { recursive: true, mode: OWNER_ONLY_FOLDER }).pipe(
      Effect.andThen(
        fileSystem.writeFileString(
          logFile,
          `${JSON.stringify({
            id: entry.id,
            holder: entry.holder,
            job: entry.job,
            askedAt: iso(entry.askedAt),
            waitedMs: entry.waitedMs,
            ranMs: entry.ranMs,
            budgetBytes: entry.budgetBytes,
            peakBytes: entry.peakBytes,
            exitCode: entry.exitCode,
            outcome: entry.outcome,
          })}\n`,
          { flag: "a", mode: OWNER_ONLY_FILE },
        ),
      ),
      // The record is history, not the run's result: losing it never costs the exit code. The
      // caller says why, on its own stream, as the run's output may be another program's input.
      Effect.as(undefined),
      Effect.catch((cause) =>
        Effect.succeed(`could not record run ${entry.id} in ${logFile}: ${cause.message}`),
      ),
    );

  /**
   * Bookkeeping once a run has launched: it never fails or reruns the run. Its scope is still
   * found by its unit's name.
   */
  const afterLaunch = (what: string, write: Effect.Effect<void, HeavyRunStateError>) =>
    write.pipe(
      Effect.catch((error) =>
        Effect.logWarning(`The heavy-run queue could not ${what}; the run goes on.`, error),
      ),
    );

  const localCancels = new Map<string, Deferred.Deferred<void>>();
  const newRunId = random
    .uuidV4()
    .pipe(Effect.map((uuid) => uuid.replaceAll("-", "").slice(0, 12)));

  const runDirectly = Effect.fn("HeavyRunQueue.runDirectly")(function* (
    input: HeavyRunRequest,
    id: string,
    emit: (event: HeavyRunProgress) => Effect.Effect<unknown>,
  ) {
    // Inside another heavy run: it stays in that run's scope, counted and recorded there, and
    // never waits behind that run's own reservation.
    const inside = host.insideHeavyRun;
    const budgetBytes = input.budgetBytes ?? unmeasured;
    const startedAt = yield* Clock.currentTimeMillis;
    const launched = yield* host.launch({ unit: unitOf(id), ...input, inPlace: inside });
    // Without scopes no other process can see the run, so only this one can cancel it.
    const localCancel = yield* Deferred.make<void>();
    localCancels.set(id, localCancel);
    yield* Effect.addFinalizer(() => Effect.sync(() => localCancels.delete(id)));
    yield* emit({ type: "started", id, budgetBytes, waitedMs: 0, measured: false, inside });
    let cancelled = false;
    const stopped = Deferred.await(localCancel).pipe(
      Effect.andThen(() => {
        cancelled = true;
        return launched.stop.pipe(Effect.andThen(launched.exitCode));
      }),
    );
    const exitCode = yield* Effect.raceFirst(launched.exitCode, stopped);
    const ranMs = (yield* Clock.currentTimeMillis) - startedAt;
    const unrecorded = inside
      ? undefined
      : yield* record({
          id,
          holder: input.holder,
          job: jobNameOf(input),
          askedAt: startedAt,
          waitedMs: 0,
          ranMs,
          budgetBytes,
          peakBytes: null,
          exitCode,
          outcome: cancelled ? "cancelled" : "finished",
        });
    yield* emit({
      type: "finished",
      id,
      exitCode,
      waitedMs: 0,
      ranMs,
      budgetBytes,
      peakBytes: undefined,
      cancelled,
      unrecorded,
    });
  });

  const runQueued = Effect.fn("HeavyRunQueue.request")(function* (
    input: HeavyRunRequest,
    id: string,
    emit: (event: HeavyRunProgress) => Effect.Effect<unknown>,
  ) {
    const job = jobNameOf(input);
    const script = yield* learnedScriptOf(input);
    const jobKey = script === null ? null : jobKeyOf(input.holder, script.path);
    const askedAt = yield* Clock.currentTimeMillis;
    const budgetOf = (state: HeavyRunState) => {
      if (input.budgetBytes !== undefined) return input.budgetBytes;
      // A holder new to a job borrows the largest peak any other holder measured for its file,
      // and only then a stopgap peak: for its path, then for a script of its name.
      const peak =
        script === null
          ? undefined
          : (state.learned(jobKeyOf(input.holder, script.path))?.peak ??
            state.largestPeakOf(script.path) ??
            state.largestSeedPeakOf(script.path) ??
            (script.seedName === undefined ? undefined : state.largestSeedPeakOf(script.seedName)));
      return peak ?? unmeasured;
    };
    let budgetBytes = yield* use(budgetOf);
    const localCancel = yield* Deferred.make<void>();
    let phase: "waiting" | "running" | "done" = "waiting";
    let startedAt = askedAt;

    yield* Effect.acquireRelease(
      use((state) =>
        state.transaction(() =>
          state.insert({
            id,
            holder: input.holder,
            job,
            jobKey,
            state: "waiting",
            budget: budgetBytes,
            askedAt,
            startedAt: null,
            ownerPid: host.self.pid,
            ownerStart: host.self.startTime,
            runPid: null,
            runStart: null,
            controlGroup: null,
            cancelled: 0,
          }),
        ),
      ).pipe(Effect.tap(() => Effect.sync(() => localCancels.set(id, localCancel)))),
      // Interrupted before it finished: the caller went away, which cancels the run, unless it
      // is detached and already going, which leaves it to finish for `adopt`.
      () =>
        Effect.gen(function* () {
          localCancels.delete(id);
          if (phase === "done" || (phase === "running" && input.detached !== undefined)) return;
          const now = yield* Clock.currentTimeMillis;
          yield* use((state) => state.transaction(() => state.delete(id)));
          yield* record({
            id,
            holder: input.holder,
            job,
            askedAt,
            waitedMs: (phase === "waiting" ? now : startedAt) - askedAt,
            ranMs: phase === "running" ? now - startedAt : null,
            budgetBytes,
            peakBytes: null,
            exitCode: null,
            outcome: "cancelled",
          });
        }).pipe(Effect.ignore),
    );

    let lastWaiting = "";
    while (true) {
      const facts = yield* observe();
      const now = yield* Clock.currentTimeMillis;
      const decision = yield* use((state) =>
        state.transaction(() => decide(state, id, budgetOf, facts, now)),
      );
      if (decision.type === "cancelled") {
        phase = "done";
        yield* use((state) => state.transaction(() => state.delete(id)));
        const unrecorded = yield* record({
          id,
          holder: input.holder,
          job,
          askedAt,
          waitedMs: now - askedAt,
          ranMs: null,
          budgetBytes,
          peakBytes: null,
          exitCode: null,
          outcome: "cancelled",
        });
        yield* emit({ type: "cancelled", id, waitedMs: now - askedAt, unrecorded });
        return;
      }
      if (decision.type === "admitted") {
        budgetBytes = decision.budget;
        startedAt = now;
        break;
      }
      budgetBytes = decision.budget;
      const shown = [
        decision.reason,
        decision.ahead?.id,
        ...decision.holders.map((run) => run.id),
        ...decision.programs.map((program) => program.id),
      ].join(" ");
      if (shown !== lastWaiting) {
        lastWaiting = shown;
        const { budget: _, ...waiting } = decision;
        yield* emit({ ...waiting, id, budgetBytes });
      }
      yield* Deferred.await(localCancel).pipe(Effect.timeoutOption(POLL_INTERVAL));
    }

    const refused =
      input.mayStart === undefined
        ? undefined
        : yield* input.mayStart({ budgetBytes, startedAt, jobKey }).pipe(
            Effect.timeoutOption(MAY_START_LIMIT),
            Effect.map((answer) => (answer._tag === "Some" ? answer.value : MAY_START_TIMEOUT)),
          );
    // A cancel that came while the recheck ran still stops the run before it starts.
    const cancelledMeanwhile =
      (yield* Deferred.isDone(localCancel)) ||
      (yield* use((state) => state.cancelled(id))) !== false;
    if (refused !== undefined || cancelledMeanwhile) {
      phase = "done";
      yield* use((state) => state.transaction(() => state.delete(id)));
      const unrecorded = yield* record({
        id,
        holder: input.holder,
        job,
        askedAt,
        waitedMs: startedAt - askedAt,
        ranMs: null,
        budgetBytes,
        peakBytes: null,
        exitCode: null,
        outcome: "cancelled",
      });
      yield* emit({ type: "cancelled", id, waitedMs: startedAt - askedAt, refused, unrecorded });
      return;
    }

    let processSaved = false;
    // One step: an interrupt during the launch finds a started run, left going if detached and
    // stopped if not, never a running one taken for a waiting one and removed from the queue.
    const launched = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const started = yield* host.launch({ unit: unitOf(id), ...input, files: input.detached });
        // Only a run that started is left going: one whose launch failed is cancelled and removed.
        phase = "running";
        // Registered after the launch, so it stops the whole scope before the spawner's own release.
        yield* Effect.addFinalizer(() =>
          phase === "done" || input.detached !== undefined ? Effect.void : started.stop,
        );
        yield* afterLaunch(
          "save its process",
          use((state) =>
            state.transaction(() =>
              state.setRunProcess(id, started.process.pid, started.process.startTime),
            ),
          ).pipe(
            Effect.andThen(
              Effect.sync(() => {
                processSaved = true;
              }),
            ),
          ),
        );
        return started;
      }),
    );
    yield* emit({
      type: "started",
      id,
      budgetBytes,
      waitedMs: startedAt - askedAt,
      measured: true,
    });
    yield* supervise(
      {
        id,
        holder: input.holder,
        job,
        jobKey,
        askedAt,
        startedAt,
        budgetBytes,
        localCancel,
        launched,
        processSaved,
        onDone: () => {
          phase = "done";
        },
        learns: true,
        onPeak: input.onPeak,
        output: input.detached?.output,
      },
      emit,
    );
  });

  /** Follows a started run until its scope is empty, then records it and learns its peak. */
  const supervise = Effect.fn("HeavyRunQueue.supervise")(function* (
    run: {
      readonly id: string;
      readonly holder: string;
      readonly job: string;
      readonly jobKey: string | null;
      readonly askedAt: number;
      readonly startedAt: number;
      readonly budgetBytes: number;
      readonly localCancel: Deferred.Deferred<void>;
      readonly launched: HeavyRunHost.LaunchedRun;
      /** False when its process is not yet in its row: the samples write it until it is. */
      readonly processSaved: boolean;
      readonly onDone: () => void;
      /** When it ended, if not now: a run that ended before it was adopted. */
      readonly endedAt?: () => number | undefined;
      /** The most an earlier owner saw it hold. */
      readonly peakSoFar?: number | undefined;
      /** False for a run adopted without its earlier peak: it is recorded, not learned from. */
      readonly learns: boolean;
      readonly onPeak?: ((bytes: number) => Effect.Effect<void>) | undefined;
      /** A detached run's output file. */
      readonly output?: string | undefined;
    },
    emit: (event: HeavyRunProgress) => Effect.Effect<unknown>,
  ) {
    const { id, jobKey, startedAt, localCancel, launched } = run;
    // What the run itself held: memory.peak also counts file cache the kernel reclaims, so a
    // job that writes 1 GB of files would otherwise learn a 1 GB budget.
    let unreclaimablePeak = run.peakSoFar ?? 0;
    let passedOn = unreclaimablePeak;
    // Only for a run no sample caught holding anything, such as one that ended within a second.
    let peak = 0;
    let populated = false;
    let controlGroup: string | undefined;
    // A write that failed, as when another home holds the file's lock, is tried again each sample.
    let processSaved = run.processSaved;
    let groupSaved = false;
    const saved = (write: Effect.Effect<void, HeavyRunStateError>) =>
      write.pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
    // The run appends to its output, so cutting the file in place leaves its next write at the
    // new end. What it writes between the read and the cut is lost, as is all but the tail.
    const output = run.output;
    const capOutput =
      output === undefined
        ? Effect.void
        : Effect.scoped(
            Effect.gen(function* () {
              const file = yield* fileSystem.open(output, { flag: "r+" });
              const { size } = yield* file.stat;
              if (size <= BigInt(OUTPUT_CAP_BYTES)) return;
              yield* file.seek(size - BigInt(OUTPUT_KEPT_BYTES), "start");
              const tail = yield* file.readAlloc(OUTPUT_KEPT_BYTES);
              if (Option.isNone(tail)) return;
              yield* file.seek(0n, "start");
              yield* file.writeAll(tail.value);
              yield* file.truncate(tail.value.byteLength);
            }),
          ).pipe(Effect.ignore);
    // On its own schedule: the file work never holds up a sample of the run's memory.
    yield* capOutput.pipe(
      Effect.andThen(Effect.sleep(SAMPLE_INTERVAL)),
      Effect.forever,
      Effect.forkScoped,
    );
    const sample = Effect.gen(function* () {
      if (!processSaved) {
        const { pid, startTime } = launched.process;
        processSaved = yield* saved(
          use((state) => state.transaction(() => state.setRunProcess(id, pid, startTime))),
        );
      }
      if (controlGroup === undefined) controlGroup = yield* launched.controlGroup;
      if (controlGroup === undefined) return;
      if (!groupSaved) {
        const found = controlGroup;
        groupSaved = yield* saved(
          use((state) => state.transaction(() => state.setControlGroup(id, found))),
        );
      }
      const memory = yield* host.readMemory(controlGroup);
      unreclaimablePeak = Math.max(unreclaimablePeak, memory.unreclaimable ?? 0);
      peak = Math.max(peak, memory.peak ?? 0, memory.current ?? 0);
      populated = memory.populated === true;
      const rise = unreclaimablePeak - passedOn;
      if (
        run.onPeak !== undefined &&
        rise > 0 &&
        rise >= Math.min(passedOn * PEAK_STEP, PEAK_STEP_BYTES)
      ) {
        passedOn = unreclaimablePeak;
        yield* run.onPeak(passedOn);
      }
    }).pipe(Effect.ignore);

    let cancelled = false;
    const watch = Effect.gen(function* () {
      while (true) {
        yield* sample;
        const flagged = yield* use((state) => state.cancelled(id)).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        if (flagged === true || (yield* Deferred.isDone(localCancel))) {
          cancelled = true;
          // Again each interval until the run is gone: a stop can fail, or miss a late child.
          return yield* launched.stop.pipe(
            Effect.andThen(Effect.sleep(SAMPLE_INTERVAL)),
            Effect.forever,
          );
        }
        yield* Deferred.await(localCancel).pipe(Effect.timeoutOption(SAMPLE_INTERVAL));
      }
    });
    const exitCode = yield* Effect.raceFirst(launched.exitCode, watch);
    yield* sample;
    // The command can return while children it started keep running in its scope, still
    // holding memory, so the run keeps its reservation until the scope is empty.
    const emptied = Effect.gen(function* () {
      while (populated) {
        yield* Effect.sleep(SAMPLE_INTERVAL);
        yield* sample;
      }
    });
    if (populated) yield* Effect.raceFirst(emptied, watch);

    const endedAt = run.endedAt?.() ?? (yield* Clock.currentTimeMillis);
    const ranMs = Math.max(0, endedAt - startedAt);
    const measured = unreclaimablePeak > 0 ? unreclaimablePeak : peak;
    const peakBytes = measured > 0 ? measured : undefined;
    run.onDone();
    // A row left behind is swept once its scope is empty.
    yield* afterLaunch(
      "end its row and learn its peak",
      use((state) =>
        state.transaction(() => {
          state.delete(id);
          if (jobKey !== null && !cancelled && peakBytes !== undefined && run.learns) {
            learnRun(state, jobKey, { peak: peakBytes, durationMs: ranMs }, exitCode);
          }
        }),
      ),
    );
    const unrecorded = yield* record({
      id,
      holder: run.holder,
      job: run.job,
      askedAt: run.askedAt,
      waitedMs: startedAt - run.askedAt,
      ranMs,
      budgetBytes: run.budgetBytes,
      peakBytes: peakBytes ?? null,
      exitCode,
      outcome: cancelled ? "cancelled" : "finished",
    });
    yield* emit({
      type: "finished",
      id,
      exitCode,
      waitedMs: startedAt - run.askedAt,
      ranMs,
      budgetBytes: run.budgetBytes,
      peakBytes,
      cancelled,
      unrecorded,
    });
  });

  /**
   * A run whose row went before it was adopted: another home's read swept it once it ended. It
   * is recorded from what its caller kept, unless the log has it already, as when this home
   * recorded it and stopped before telling its thread.
   */
  const recordSwept = Effect.fn("HeavyRunQueue.recordSwept")(function* (
    id: string,
    facts: AdoptedRunFacts,
    exit: Parameters<HeavyRunQueue["Service"]["adopt"]>[0]["exit"],
    /** The most its owner saw it hold, kept by the caller: no one is left to see more. */
    peakBytes: number | undefined,
    partialPeak: boolean,
  ) {
    const logged = yield* Effect.scoped(
      Effect.gen(function* () {
        const file = yield* fileSystem.open(logFile);
        const { size } = yield* file.stat;
        yield* file.seek(
          size > BigInt(LOG_TAIL_BYTES) ? size - BigInt(LOG_TAIL_BYTES) : 0n,
          "start",
        );
        const tail = yield* file.readAlloc(LOG_TAIL_BYTES);
        if (Option.isNone(tail)) return undefined;
        // Ids are the queue's own hex, written by `record` as its first field.
        const line = new TextDecoder()
          .decode(tail.value)
          .split("\n")
          .findLast((entry) => entry.startsWith(`{"id":"${id}",`));
        return line === undefined ? undefined : Option.getOrUndefined(decodeLoggedRun(line));
      }),
    ).pipe(Effect.orElseSucceed(() => undefined));
    // Recorded already, such as by a home that cancelled it while its own was down.
    if (logged !== undefined) return logged;
    const ended = yield* exit.pipe(Effect.option);
    const now = yield* Clock.currentTimeMillis;
    const { startedAt } = facts;
    const ranMs =
      startedAt === undefined || Option.isNone(ended)
        ? null
        : Math.max(0, (ended.value.endedAt ?? now) - startedAt);
    // Learned as a run's own end would learn it, and once: a second adopter finds it logged.
    const { jobKey } = facts;
    if (
      jobKey !== undefined &&
      jobKey !== null &&
      peakBytes !== undefined &&
      !partialPeak &&
      Option.isSome(ended)
    ) {
      yield* use((state) =>
        state.transaction(() =>
          learnRun(state, jobKey, { peak: peakBytes, durationMs: ranMs ?? 0 }, ended.value.code),
        ),
      ).pipe(Effect.ignore);
    }
    yield* record({
      id,
      holder: facts.holder,
      job: facts.job,
      askedAt: facts.askedAt,
      waitedMs: Math.max(0, (startedAt ?? now) - facts.askedAt),
      ranMs,
      budgetBytes: facts.budgetBytes,
      peakBytes: peakBytes ?? null,
      exitCode: Option.isSome(ended) ? ended.value.code : null,
      outcome: Option.isSome(ended) ? "finished" : "cancelled",
    });
    return undefined;
  });

  const adoptRun = Effect.fn("HeavyRunQueue.adopt")(function* (
    input: Parameters<HeavyRunQueue["Service"]["adopt"]>[0],
    emit: (event: HeavyRunProgress) => Effect.Effect<unknown>,
  ) {
    const { id } = input;
    const row = yield* use((state) => state.run(id));
    if (row === undefined) {
      if (input.facts === undefined) return;
      const logged = yield* recordSwept(
        id,
        input.facts,
        input.exit,
        input.peakBytes,
        input.partialPeak === true,
      );
      // Cancelled while this home was down: its follower says so, not that it finished.
      if (logged?.outcome === "cancelled") {
        const ended = yield* input.exit.pipe(Effect.option);
        yield* emit(
          Option.isNone(ended)
            ? { type: "cancelled", id, waitedMs: logged.waitedMs }
            : {
                type: "finished",
                id,
                exitCode: ended.value.code,
                waitedMs: logged.waitedMs,
                ranMs: logged.ranMs ?? 0,
                budgetBytes: logged.budgetBytes,
                peakBytes: logged.peakBytes ?? input.peakBytes,
                cancelled: true,
              },
        );
      }
      return;
    }
    const now = yield* Clock.currentTimeMillis;
    if (row.state === "waiting") {
      // Its owner died while it waited; nobody is left to start it.
      yield* use((state) => state.transaction(() => state.delete(id)));
      const unrecorded = yield* record({
        id,
        holder: row.holder,
        job: row.job,
        askedAt: row.askedAt,
        waitedMs: now - row.askedAt,
        ranMs: null,
        budgetBytes: row.budget,
        peakBytes: null,
        exitCode: null,
        outcome: "cancelled",
      });
      yield* emit({ type: "cancelled", id, waitedMs: now - row.askedAt, unrecorded });
      return;
    }
    const localCancel = yield* Deferred.make<void>();
    localCancels.set(id, localCancel);
    yield* Effect.addFinalizer(() => Effect.sync(() => localCancels.delete(id)));
    const unit = unitOf(id);
    const controlGroup =
      row.controlGroup === null ? host.findScope(unit) : Effect.succeed(row.controlGroup);
    const runProcess =
      row.runPid === null ? undefined : { pid: row.runPid, startTime: row.runStart ?? "" };
    let endedAt: number | undefined;
    // Gone without an exit code, such as a run its owner admitted but died before starting:
    // it holds no memory, so it stops counting before its follower is told.
    const retire = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      yield* use((state) => state.transaction(() => state.delete(id)));
      yield* record({
        id,
        holder: row.holder,
        job: row.job,
        askedAt: row.askedAt,
        waitedMs: (row.startedAt ?? now) - row.askedAt,
        ranMs: null,
        budgetBytes: row.budget,
        peakBytes: null,
        exitCode: null,
        outcome: "cancelled",
      });
    }).pipe(Effect.ignore);
    // Not this process's child: the run has ended once its scope is empty and its process gone.
    // A scope systemd can't name in time is not taken for an empty one.
    const exitCode = Effect.gen(function* () {
      let seenGoing = false;
      while (true) {
        const group = yield* controlGroup;
        const memory = group === undefined ? {} : yield* host.readMemory(group);
        const going =
          memory.populated === true ||
          (runProcess !== undefined && (yield* host.isAlive(runProcess)));
        if (!going) {
          const exit = yield* input.exit.pipe(Effect.tapError(() => retire));
          // One seen running ended when it was seen to; one already over, when its file says.
          endedAt = seenGoing ? undefined : exit.endedAt;
          return exit.code;
        }
        seenGoing = true;
        yield* Effect.sleep(SAMPLE_INTERVAL);
      }
    });
    yield* supervise(
      {
        id,
        holder: row.holder,
        job: row.job,
        jobKey: row.jobKey,
        askedAt: row.askedAt,
        startedAt: row.startedAt ?? row.askedAt,
        budgetBytes: row.budget,
        localCancel,
        launched: {
          process: { pid: row.runPid ?? 0, startTime: row.runStart ?? "" },
          controlGroup,
          exitCode,
          stop: host.stopScope(unit).pipe(Effect.asVoid),
        },
        processSaved: true,
        onDone: () => {},
        endedAt: () => endedAt,
        peakSoFar: input.peakBytes,
        learns: input.peakBytes !== undefined && input.partialPeak !== true,
        onPeak: input.onPeak,
        output: input.output,
      },
      emit,
    );
  });

  const adopt: HeavyRunQueue["Service"]["adopt"] = (input) =>
    Stream.callback<HeavyRunProgress, HeavyRunStateError | HeavyRunHost.HeavyRunLaunchError>(
      (queue) =>
        Effect.gen(function* () {
          if (host.scopes) yield* adoptRun(input, (event) => Queue.offer(queue, event));
          yield* Queue.end(queue);
        }),
    );

  const request: HeavyRunQueue["Service"]["request"] = (input) =>
    Stream.callback<HeavyRunProgress, HeavyRunStateError | HeavyRunHost.HeavyRunLaunchError>(
      (queue) =>
        Effect.gen(function* () {
          const id = input.id ?? (yield* newRunId);
          const emit = (event: HeavyRunProgress) => Queue.offer(queue, event);
          yield* host.scopes && !host.insideHeavyRun
            ? runQueued(input, id, emit)
            : runDirectly(input, id, emit);
          yield* Queue.end(queue);
        }),
    );

  const status: HeavyRunQueue["Service"]["status"] = Effect.gen(function* () {
    if (!host.scopes) {
      return {
        queueing: false,
        availableBytes: yield* host.availableMemory,
        floorBytes: floorOf(yield* host.unifiedGpus),
        running: [],
        waiting: [],
        programs: [],
      };
    }
    const facts = yield* observe();
    const { runs, programs } = yield* use((state) =>
      state.transaction(() => ({
        runs: sweep(state, facts).map((row) => toHeavyRun(state, row, facts)),
        programs: sweepPrograms(state, facts).map(toProgram),
      })),
    );
    return {
      queueing: true,
      availableBytes: facts.available,
      floorBytes: floorOf(facts.unified),
      running: runs.filter((run) => run.state === "running"),
      waiting: runs.filter((run) => run.state === "waiting"),
      programs,
    };
  }).pipe(Effect.withSpan("HeavyRunQueue.status"));

  const cancel: HeavyRunQueue["Service"]["cancel"] = Effect.fn("HeavyRunQueue.cancel")(
    function* (id, options) {
      if (!host.scopes) {
        const direct = localCancels.get(id);
        // Without scopes a run starts as soon as it is asked for.
        if (direct === undefined || options?.waitingOnly === true) return false;
        yield* Deferred.succeed(direct, undefined);
        return true;
      }
      const row = yield* use((state) =>
        state.transaction(() => {
          const found = state.run(id);
          if (found === undefined || (options?.waitingOnly === true && found.state !== "waiting")) {
            return undefined;
          }
          state.cancel(id);
          return found;
        }),
      );
      if (row === undefined) return false;
      const local = localCancels.get(id);
      if (local !== undefined) {
        yield* Deferred.succeed(local, undefined);
        return true;
      }
      // A live owner stops its run on its next check; nobody is left to stop an orphan's.
      if (yield* host.isAlive({ pid: row.ownerPid, startTime: row.ownerStart })) return true;
      if (row.state === "running" && !(yield* host.stopScope(unitOf(id)))) {
        return yield* new HeavyRunStopError({ id });
      }
      yield* use((state) => state.transaction(() => state.delete(id)));
      const now = yield* Clock.currentTimeMillis;
      yield* record({
        id,
        holder: row.holder,
        job: row.job,
        askedAt: row.askedAt,
        waitedMs: (row.startedAt ?? now) - row.askedAt,
        ranMs: row.startedAt === null ? null : now - row.startedAt,
        budgetBytes: row.budget,
        peakBytes: null,
        exitCode: null,
        outcome: "cancelled",
      });
      return true;
    },
  );

  const isSelf = (owner: HeavyRunHost.ProcessRef) =>
    owner.pid === host.self.pid && owner.startTime === host.self.startTime;
  /** Held by another process that still lives: nobody else's to take. */
  const heldByOther = (owner: HeavyRunHost.ProcessRef | undefined) =>
    owner === undefined || isSelf(owner) ? Effect.succeed(false) : host.isAlive(owner);

  const release: HeavyRunQueue["Service"]["release"] = (id) =>
    claims === undefined
      ? Effect.void
      : retryWhileBusy(() => claims.release(id, host.self)).pipe(Effect.ignore);

  const claim: HeavyRunQueue["Service"]["claim"] = Effect.fn("HeavyRunQueue.claim")(function* (id) {
    if (claims === undefined) return false;
    // The claims file decides, row or not, so a claim taken before a run's row exists, or kept
    // after it is gone, still holds. A row's owner is moved too, for whoever stops the run.
    const owner = yield* retryWhileBusy(() => claims.owner(id)).pipe(Effect.option);
    if (Option.isNone(owner)) return false;
    if (owner.value !== undefined && isSelf(owner.value)) return true;
    if (yield* heldByOther(owner.value)) return false;
    // Without scopes this process has no queue rows to read: the claim alone decides.
    const row =
      state === undefined
        ? Option.some(undefined)
        : yield* use((opened) => opened.run(id)).pipe(Effect.option);
    if (Option.isNone(row)) return false;
    const rowOwner =
      row.value === undefined
        ? undefined
        : { pid: row.value.ownerPid, startTime: row.value.ownerStart };
    // A row whose owner lives and took no claim, as an older build leaves it.
    if (yield* heldByOther(rowOwner)) return false;
    const took = yield* retryWhileBusy(() => claims.claim(id, owner.value, host.self)).pipe(
      Effect.orElseSucceed(() => false),
    );
    if (!took || rowOwner === undefined || isSelf(rowOwner)) return took;
    const moved = yield* use((opened) =>
      opened.transaction(() => opened.claimRun(id, rowOwner, host.self)),
    ).pipe(Effect.orElseSucceed(() => false));
    if (!moved) yield* release(id);
    return moved;
  });

  const seed: HeavyRunQueue["Service"]["seed"] = Effect.fn("HeavyRunQueue.seed")(function* (job) {
    // Keyed as a run of the same file would be.
    const script = path.isAbsolute(job.script)
      ? yield* fileSystem.realPath(job.script).pipe(Effect.orElseSucceed(() => job.script))
      : job.script;
    const seedKey = seedKeyOf(job.holder, script);
    return yield* use((state) =>
      state.transaction(() => {
        if (state.learned(seedKey) !== undefined) return false;
        // A path the queue measured itself keeps its own budget. A row under a file name alone
        // is an older import or an older build's measurement by name, which nothing borrows.
        if (path.isAbsolute(script) && state.learned(jobKeyOf(job.holder, script)) !== undefined) {
          return false;
        }
        state.learn(seedKey, { peak: job.peakBytes, durationMs: job.durationMs });
        return true;
      }),
    );
  });

  const programRowOf = (input: ProgramHoldInput, startedAt: number, held: 0 | 1): ProgramRow => ({
    id: input.id,
    holder: input.holder,
    program: input.program,
    profile: input.profile,
    budget: input.budgetBytes,
    gpuBudget: input.gpuBudgetBytes ?? null,
    used: null,
    gpuUsed: null,
    startedAt,
    ownerPid: host.self.pid,
    ownerStart: host.self.startTime,
    pid: null,
    pidStart: null,
    held,
  });

  /** An open's place before its program holds it: what it reserved of the GPU counts too. */
  const reservedRowOf = (input: ProgramHoldInput, gpu: GpuNeed | undefined, at: number) => ({
    ...programRowOf(input, at, 0),
    gpuBudget: gpu?.budgetBytes ?? input.gpuBudgetBytes ?? null,
  });

  const holdProgram: HeavyRunQueue["Service"]["holdProgram"] = Effect.fn(
    "HeavyRunQueue.holdProgram",
  )(function* (input) {
    // Without scopes nothing is queued, so nothing waits for it either.
    if (state === undefined) return { report: () => Effect.void };
    const startedAt = yield* Clock.currentTimeMillis;
    let peak = 0;
    // Null until a GPU reading comes: a program the GPU can't be read for learns no GPU peak.
    let gpuPeak: number | null = null;
    let written = {
      holder: input.holder,
      used: 0,
      gpuUsed: null as number | null,
      pid: null as number | null,
    };
    // Takes over the place an admitted open under the same id kept, in one write: no gap. It
    // keeps the name it waited under, so a working copy is never listed as its master's file.
    let row = programRowOf(input, startedAt, 1);
    yield* Effect.acquireRelease(
      use((opened) =>
        opened.transaction(() => {
          const waited = opened.programs().find((program) => program.id === input.id);
          row = { ...row, program: waited?.program ?? row.program };
          opened.holdProgram(row);
        }),
      ),
      () =>
        use((opened) =>
          opened.transaction(() => {
            opened.releaseProgram(input.id);
            if (peak > 0) opened.learnProgram(input.profile, peak, gpuPeak);
          }),
        ).pipe(
          Effect.catch((error) =>
            Effect.logWarning("The heavy-run queue could not release a hosted program", error),
          ),
        ),
    );
    const report: ProgramHold["report"] = (sample) =>
      Effect.suspend(() => {
        peak = Math.max(peak, sample.usedBytes ?? 0);
        if (sample.gpuUsedBytes !== undefined) {
          gpuPeak = Math.max(gpuPeak ?? 0, sample.gpuUsedBytes);
        }
        row = {
          ...row,
          holder: sample.holder ?? row.holder,
          used: sample.usedBytes ?? row.used,
          // Unknown is null, never the last reading; admission goes by the card's reading then.
          gpuUsed: sample.gpuUsedBytes ?? null,
          pid: sample.process?.pid ?? row.pid,
          pidStart: sample.process?.startTime ?? row.pidStart,
        };
        // Every server and the CLI reads this file: a few bytes either way aren't worth a write.
        if (
          row.holder === written.holder &&
          row.pid === written.pid &&
          !worthReporting(row.used ?? 0, written.used) &&
          (row.gpuUsed === null || written.gpuUsed === null
            ? row.gpuUsed === written.gpuUsed
            : !worthReporting(row.gpuUsed, written.gpuUsed))
        ) {
          return Effect.void;
        }
        written = {
          holder: row.holder,
          used: row.used ?? 0,
          gpuUsed: row.gpuUsed,
          pid: row.pid,
        };
        const update = {
          holder: row.holder,
          used: row.used,
          gpuUsed: row.gpuUsed,
          pid: row.pid,
          pidStart: row.pidStart,
        };
        return use((opened) =>
          opened.transaction(() => opened.updateProgram(input.id, update)),
        ).pipe(
          Effect.catch((error) =>
            Effect.logWarning("The heavy-run queue could not update a hosted program", error),
          ),
        );
      });
    return { report };
  });

  const admitProgram: HeavyRunQueue["Service"]["admitProgram"] = Effect.fn(
    "HeavyRunQueue.admitProgram",
  )(function* (input, onWaiting) {
    if (state === undefined) return "admitted" as const;
    const { id } = input;
    const askedAt = yield* Clock.currentTimeMillis;
    const localCancel = yield* Deferred.make<void>();
    let admitted = false;
    yield* Effect.acquireRelease(
      use((opened) =>
        opened.transaction(() =>
          opened.insert({
            id,
            holder: input.holder,
            job: input.program,
            jobKey: PROGRAM_WAIT_KEY,
            state: "waiting",
            budget: input.budgetBytes,
            askedAt,
            startedAt: null,
            ownerPid: host.self.pid,
            ownerStart: host.self.startTime,
            runPid: null,
            runStart: null,
            controlGroup: null,
            cancelled: 0,
          }),
        ),
      ).pipe(Effect.tap(() => Effect.sync(() => localCancels.set(id, localCancel)))),
      () =>
        Effect.sync(() => localCancels.delete(id)).pipe(
          Effect.andThen(
            use((opened) =>
              opened.transaction(() =>
                admitted ? opened.releaseAdmission(id) : opened.delete(id),
              ),
            ),
          ),
          Effect.ignore,
        ),
    );
    let lastWaiting = "";
    while (true) {
      // Hardware first, outside the lock; what programs reserved of it is counted inside.
      const facts = yield* observe();
      const gpu = input.gpu === undefined ? undefined : yield* input.gpu;
      const now = yield* Clock.currentTimeMillis;
      const decision = yield* use((opened) =>
        opened.transaction(() =>
          decide(
            opened,
            id,
            () => input.budgetBytes,
            facts,
            now,
            (held, at) => {
              held.delete(id);
              held.holdProgram(reservedRowOf(input, gpu, at));
            },
            gpu,
          ),
        ),
      );
      if (decision.type === "cancelled") return "cancelled" as const;
      if (decision.type === "admitted") {
        admitted = true;
        return "admitted" as const;
      }
      const shown = [
        decision.reason,
        decision.detail,
        decision.ahead?.id,
        ...decision.holders.map((run) => run.id),
        ...decision.programs.map((program) => program.id),
      ].join(" ");
      if (shown !== lastWaiting) {
        lastWaiting = shown;
        const { budget, ...waiting } = decision;
        yield* onWaiting({ ...waiting, id, budgetBytes: budget });
      }
      if (yield* Deferred.isDone(localCancel)) return "cancelled" as const;
      yield* Deferred.await(localCancel).pipe(Effect.timeoutOption(POLL_INTERVAL));
    }
  });

  const reserveProgram: HeavyRunQueue["Service"]["reserveProgram"] = Effect.fn(
    "HeavyRunQueue.reserveProgram",
  )(function* (input) {
    if (state === undefined) return { reserved: true } as const;
    // A person's refusal is final, so one charged a budget its holder has since read is decided
    // again, once, on fresh readings. An agent's open recovers on its next poll instead.
    for (let attempt = 0; ; attempt++) {
      const facts = yield* observe();
      const gpu = yield* input.gpu;
      const now = yield* Clock.currentTimeMillis;
      const reservation = yield* use((opened) =>
        opened.transaction((): ProgramReservation | "again" => {
          const spare = spareFor(opened, facts, sweep(opened, facts));
          const short = !spare.fits(input.budgetBytes + spare.overflowOf(gpu))
            ? "memory"
            : spare.gpuShort(gpu) !== undefined
              ? "gpuMemory"
              : undefined;
          if (short === undefined) {
            opened.holdProgram(reservedRowOf(input, gpu, now));
            return { reserved: true };
          }
          if (attempt === 0 && spare.readSince) return "again";
          return {
            reserved: false,
            short,
            holders: spare.running.map((row) => toHeavyRun(opened, row, facts)),
            programs: spare.programs.map(toProgram),
            unified: facts.unified !== undefined,
          };
        }),
      );
      if (reservation !== "again") return reservation;
    }
  });

  const unreserveProgram: HeavyRunQueue["Service"]["unreserveProgram"] = (id) =>
    state === undefined
      ? Effect.void
      : use((opened) => opened.transaction(() => opened.releaseAdmission(id)));

  const programPeaks: HeavyRunQueue["Service"]["programPeaks"] = (profile) =>
    state === undefined ? Effect.succeed({}) : use((opened) => opened.programPeaks(profile));

  const runningGroups: HeavyRunQueue["Service"]["runningGroups"] =
    state === undefined
      ? Effect.succeed([])
      : Effect.flatMap(Clock.currentTimeMillis, (now) =>
          use((opened) =>
            opened
              .runs()
              .flatMap((row) =>
                row.state === "running" &&
                (row.controlGroup !== null ||
                  now - (row.startedAt ?? row.askedAt) < UNSAVED_GROUP_GRACE_MS)
                  ? [{ holder: row.holder, controlGroup: row.controlGroup }]
                  : [],
              ),
          ),
        );

  return HeavyRunQueue.of({
    request,
    status,
    cancel,
    seed,
    adopt,
    stateDir,
    claim,
    release,
    holdProgram,
    admitProgram,
    reserveProgram,
    unreserveProgram,
    programPeaks,
    runningGroups,
  });
});

export const layer = (settings: HeavyRunSettings) => Layer.effect(HeavyRunQueue, make(settings));

/**
 * One folder per user, whichever T3 home or shell asks. It ignores XDG_STATE_HOME, which a
 * service and a desktop app may see differently, so their queues can't split.
 */
const machineStateDir = Effect.gen(function* () {
  const environment = yield* HostProcess.Environment;
  const override = environment.T3CODE_HEAVY_RUN_DIR?.trim();
  if (override !== undefined && override.length > 0) return override;
  const path = yield* Path.Path;
  return path.join(yield* HostProcess.HomeDirectory, ".local", "state", "t3code", "heavy-runs");
});

export const layerMachine = Layer.unwrap(
  machineStateDir.pipe(Effect.map((stateDir) => layer({ stateDir }))),
);
