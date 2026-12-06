import type {
  HostedProgramGpu,
  HostedProgramMemoryReport,
  HostedProgramProfile,
  HeavyRunProgram,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";

import * as HeavyRunQueue from "../heavyRun/HeavyRunQueue.ts";
import * as GpuMemory from "./gpuMemory.ts";

/** What a program may grow to: learned from its profile's runs, else what the profile expects. */
export interface ProgramBudget {
  readonly memoryBytes: number;
  readonly gpuMemoryBytes: number;
  readonly measured: boolean;
}

export interface ProgramSample {
  readonly memoryBytes: number;
  readonly gpuMemoryBytes?: number | undefined;
}

export interface TrackedProgram {
  /** The program's instance id: its place in the queue. */
  readonly id: string;
  readonly profile: HostedProgramProfile;
  /** The program, and its file when it has one. */
  readonly program: string;
  /** The threads using it, read at each sample: a shared program is one holder naming them. */
  readonly holder: () => string;
  /** The root of its process tree (the hidden-display helper), once it has started. */
  readonly root: () => number | null;
  readonly onSample: (sample: ProgramSample) => Effect.Effect<void>;
}

/**
 * Hosted programs against the machine's memory and GPU memory: what each may grow to, whether
 * an open fits, an agent's open waiting in the heavy-run queue, and running programs counted as
 * holders. Nothing here stops a program for memory.
 */
export class ProgramBudgets extends Context.Service<
  ProgramBudgets,
  {
    readonly budgetOf: (profile: HostedProgramProfile) => Effect.Effect<ProgramBudget>;
    /** Who holds the memory or GPU memory a person's open needs; nothing when it fits. */
    readonly check: (
      profile: HostedProgramProfile,
    ) => Effect.Effect<ReadonlyArray<string> | undefined>;
    /**
     * An agent's open, waiting in the heavy-run queue; `onWaiting` is told each time who holds
     * the memory changes. Admitted, its place is kept until the scope closes.
     */
    readonly admit: (
      input: {
        readonly id: string;
        readonly profile: HostedProgramProfile;
        readonly program: string;
        readonly holder: string;
      },
      onWaiting: (text: string) => Effect.Effect<void>,
    ) => Effect.Effect<"admitted" | "cancelled", never, Scope.Scope>;
    /** What a waiting open waits for now; nothing once it isn't waiting. */
    readonly waiting: (id: string) => string | undefined;
    readonly cancel: (id: string) => Effect.Effect<boolean>;
    /** Counts a running program as a holder and samples its use until the scope closes. */
    readonly track: (program: TrackedProgram) => Effect.Effect<void, never, Scope.Scope>;
    readonly report: (
      profiles: ReadonlyArray<HostedProgramProfile>,
    ) => Effect.Effect<HostedProgramMemoryReport>;
  }
>()("t3/hostedBlender/ProgramBudgets") {}

const KiB = 1024;
// What an unmeasured program with no expected size is budgeted: a modest app, no GPU room.
const DEFAULT_MEMORY_BYTES = 2 * 1024 ** 3;
const LEARNED_MARGIN = 1.1;
// Opening waits or asks once the GPU would pass this share of its memory.
const GPU_SHARE = 0.9;
// Settings lists every program's use, so it is sampled whether or not anyone watches.
const SAMPLE_INTERVAL = Duration.seconds(5);
const MAX_TREE = 512;

/** Use the kernel can't reclaim, as the heavy-run queue learns budgets: not file cache. */
const unreclaimableOf = (status: string) => {
  const kib = (key: string) =>
    Number(new RegExp(`^${key}:\\s+(\\d+) kB$`, "m").exec(status)?.[1] ?? 0);
  return (kib("RssAnon") + kib("RssShmem")) * KiB;
};

const formatSize = HeavyRunQueue.formatSize;

export const make = Effect.fn("ProgramBudgets.make")(function* (settings: {
  readonly procRoot: string;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gpus = yield* GpuMemory.GpuMemory;
  const queue = yield* Effect.serviceOption(HeavyRunQueue.HeavyRunQueue);
  const { procRoot } = settings;
  const waitingTexts = new Map<string, string>();

  const logged = <A>(what: string, fallback: A) =>
    Effect.catch((error: unknown) =>
      Effect.logWarning(`hosted programs could not ${what}`, error).pipe(Effect.as(fallback)),
    );

  const budgetOf: ProgramBudgets["Service"]["budgetOf"] = Effect.fn("ProgramBudgets.budgetOf")(
    function* (profile) {
      const peaks = Option.isNone(queue)
        ? {}
        : yield* queue.value.programPeaks(profile.id).pipe(logged("read learned peaks", {}));
      const expected = profile.resources;
      const measured = peaks.peakBytes !== undefined;
      return {
        memoryBytes: measured
          ? Math.round(peaks.peakBytes! * LEARNED_MARGIN)
          : (expected?.expectedMemory ?? DEFAULT_MEMORY_BYTES),
        gpuMemoryBytes:
          peaks.gpuPeakBytes !== undefined
            ? Math.round(peaks.gpuPeakBytes * LEARNED_MARGIN)
            : measured
              ? 0
              : (expected?.expectedGpuMemory ?? 0),
        measured,
      };
    },
  );

  /**
   * Why `gpuBudget` doesn't fit on the readable discrete GPUs, beside what programs may still
   * take of them; nothing when it fits or no GPU can be read.
   */
  const gpuShortfall = (
    cards: ReadonlyArray<HostedProgramGpu>,
    programs: ReadonlyArray<HeavyRunProgram>,
    gpuBudget: number,
  ) => {
    const counted = cards.filter(
      (gpu) => !gpu.integrated && gpu.totalBytes !== undefined && gpu.usedBytes !== undefined,
    );
    if (counted.length === 0 || gpuBudget === 0) return undefined;
    const total = counted.reduce((sum, gpu) => sum + gpu.totalBytes!, 0);
    const used = counted.reduce((sum, gpu) => sum + gpu.usedBytes!, 0);
    const headroom = programs.reduce(
      (sum, program) =>
        sum + Math.max(0, (program.gpuBudgetBytes ?? 0) - (program.gpuUsedBytes ?? 0)),
      0,
    );
    const spare = Math.max(0, total * GPU_SHARE - used - headroom);
    return gpuBudget <= spare
      ? undefined
      : `needs ${formatSize(gpuBudget)}, and ${formatSize(spare)} is spare below 90% of the GPU`;
  };

  const check: ProgramBudgets["Service"]["check"] = Effect.fn("ProgramBudgets.check")(
    function* (profile) {
      if (Option.isNone(queue)) return undefined;
      const budget = yield* budgetOf(profile);
      const fit = yield* queue.value
        .fits({ budgetBytes: budget.memoryBytes })
        .pipe(logged("check memory", undefined));
      if (fit === undefined) return undefined;
      const now = yield* Clock.currentTimeMillis;
      const holders = [
        ...fit.holders.map((run) => HeavyRunQueue.describeRun(HeavyRunQueue.briefly(run), now)),
        ...fit.programs.map((program) => HeavyRunQueue.describeProgram(program, now)),
      ];
      const reading = yield* gpus.read([], { cardUse: true });
      const gpuShort = gpuShortfall(reading.gpus, fit.programs, budget.gpuMemoryBytes);
      if (fit.fits && gpuShort === undefined) return undefined;
      return [...holders, ...(gpuShort === undefined ? [] : [`GPU memory: ${gpuShort}`])];
    },
  );

  const admit: ProgramBudgets["Service"]["admit"] = Effect.fn("ProgramBudgets.admit")(
    function* (input, onWaiting) {
      if (Option.isNone(queue)) return "admitted" as const;
      const budget = yield* budgetOf(input.profile);
      const gpuFits = Effect.gen(function* () {
        const status = yield* queue.value.status.pipe(Effect.option);
        const reading = yield* gpus.read([], { cardUse: true });
        const programs = Option.isSome(status) ? (status.value.programs ?? []) : [];
        const short = gpuShortfall(reading.gpus, programs, budget.gpuMemoryBytes);
        return short === undefined ? undefined : `GPU memory: ${short}`;
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => waitingTexts.delete(input.id)));
      return yield* queue.value
        .admitProgram(
          {
            id: input.id,
            holder: input.holder,
            program: input.program,
            profile: input.profile.id,
            budgetBytes: budget.memoryBytes,
            gpuBudgetBytes: budget.gpuMemoryBytes,
            gpuFits,
          },
          (event) =>
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              const holders = HeavyRunQueue.describeHolders(event.holders, now, {
                brief: true,
                programs: event.programs,
              });
              const text =
                event.reason === "gpuMemory" && event.detail !== undefined
                  ? `waiting for memory: ${event.detail}; ${holders}`
                  : `waiting for memory: ${holders}`;
              waitingTexts.set(input.id, text);
              yield* onWaiting(text);
            }),
        )
        .pipe(
          Effect.ensuring(Effect.sync(() => waitingTexts.delete(input.id))),
          // A queue that can't be read never keeps a program from opening.
          logged("queue an open", "admitted" as const),
        );
    },
  );

  const cancel: ProgramBudgets["Service"]["cancel"] = (id) =>
    Option.isNone(queue)
      ? Effect.succeed(false)
      : queue.value.cancel(id, { waitingOnly: true }).pipe(logged("cancel an open", false));

  /** The tree under `root`, each process's children read from /proc, as far as it goes. */
  const treeOf = Effect.fnUntraced(function* (root: number) {
    const seen = new Set<number>();
    const pending = [root];
    while (pending.length > 0 && seen.size < MAX_TREE) {
      const pid = pending.pop()!;
      if (seen.has(pid)) continue;
      seen.add(pid);
      const tasks = yield* fileSystem
        .readDirectory(path.join(procRoot, String(pid), "task"))
        .pipe(Effect.orElseSucceed(() => []));
      for (const task of tasks) {
        const children = yield* fileSystem
          .readFileString(path.join(procRoot, String(pid), "task", task, "children"))
          .pipe(Effect.orElseSucceed(() => ""));
        for (const child of children.split(" ")) {
          if (/^\d+$/.test(child)) pending.push(Number(child));
        }
      }
    }
    return [...seen];
  });

  const startTimeOf = (pid: number) =>
    fileSystem.readFileString(path.join(procRoot, String(pid), "stat")).pipe(
      Effect.map((stat) => stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? ""),
      Effect.orElseSucceed(() => ""),
    );

  const track: ProgramBudgets["Service"]["track"] = Effect.fn("ProgramBudgets.track")(
    function* (program) {
      const budget = yield* budgetOf(program.profile);
      const hold = Option.isNone(queue)
        ? undefined
        : yield* queue.value
            .holdProgram({
              id: program.id,
              holder: program.holder(),
              program: program.program,
              profile: program.profile.id,
              budgetBytes: budget.memoryBytes,
              gpuBudgetBytes: budget.gpuMemoryBytes,
            })
            .pipe(logged("count a hosted program", undefined));
      let rootStart: { readonly pid: number; readonly startTime: string } | undefined;
      const sample = Effect.gen(function* () {
        const root = program.root();
        if (root === null) return;
        if (rootStart?.pid !== root) rootStart = { pid: root, startTime: yield* startTimeOf(root) };
        const pids = yield* treeOf(root);
        const statuses = yield* Effect.forEach(pids, (pid) =>
          fileSystem
            .readFileString(path.join(procRoot, String(pid), "status"))
            .pipe(Effect.orElseSucceed(() => "")),
        );
        const memoryBytes = statuses.reduce((sum, status) => sum + unreclaimableOf(status), 0);
        const reading = yield* gpus.read(pids);
        const gpuBytes = pids.reduce((sum, pid) => sum + (reading.byPid.get(pid) ?? 0), 0);
        const readable = reading.gpus.some((gpu) => gpu.source !== undefined && !gpu.integrated);
        const gpuMemoryBytes = readable ? gpuBytes : undefined;
        if (hold !== undefined) {
          yield* hold.report({
            holder: program.holder(),
            process: rootStart,
            usedBytes: memoryBytes,
            gpuUsedBytes: gpuMemoryBytes,
          });
        }
        yield* program.onSample({ memoryBytes, gpuMemoryBytes });
      });
      yield* sample.pipe(Effect.repeat(Schedule.spaced(SAMPLE_INTERVAL)), Effect.forkScoped);
    },
  );

  const report: ProgramBudgets["Service"]["report"] = Effect.fn("ProgramBudgets.report")(
    function* (profiles) {
      const reading = yield* gpus.read([], { cardUse: true });
      const budgetsOf = yield* Effect.forEach(profiles, (profile) =>
        budgetOf(profile).pipe(Effect.map((budget) => ({ profile: profile.id, ...budget }))),
      );
      return { budgets: Option.isSome(queue), gpus: reading.gpus, profiles: budgetsOf };
    },
  );

  return ProgramBudgets.of({
    budgetOf,
    check,
    admit,
    waiting: (id) => waitingTexts.get(id),
    cancel,
    track,
    report,
  });
});

export const layer = Layer.effect(ProgramBudgets, make({ procRoot: "/proc" }));

/** `Blender (scene.blend)`: the program, and its file when it has one. */
export const programLabel = (profile: HostedProgramProfile, file: string | null) =>
  file === null || file === "" ? profile.name : `${profile.name} (${file.split(/[\\/]/).pop()})`;
