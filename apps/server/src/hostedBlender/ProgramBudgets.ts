import type {
  HeavyRun,
  HeavyRunProgram,
  HostedProgramGpu,
  HostedProgramMemoryHolder,
  HostedProgramMemoryReport,
  HostedProgramProfile,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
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
  /** Absent where no GPU can be read. */
  readonly gpuMemoryBytes?: number | undefined;
}

/** Why an open doesn't fit, and who holds what it needs, for the client to word. */
export interface ProgramShortfall {
  readonly short: "memory" | "gpuMemory";
  readonly holders: ReadonlyArray<HostedProgramMemoryHolder>;
}

export interface TrackedProgram {
  /** Its place in the queue: the instance id, or the id its admitted open waited under. */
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
    /** Why a person's open doesn't fit now, and who holds what it needs; nothing when it fits. */
    readonly check: (profile: HostedProgramProfile) => Effect.Effect<ProgramShortfall | undefined>;
    /**
     * An agent's open, waiting in the heavy-run queue under `id`; `onWaiting` is told each time
     * who holds the memory changes. Admitted, its place is kept until the scope closes, or for
     * as long as the program's own hold under the same id has it.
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
    /**
     * Counts a running program as a holder until the scope closes. Every tracked program is
     * sampled on one tick, from one GPU reading.
     */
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
// Opening waits or asks once the program's card would pass this share of its memory.
const GPU_SHARE = 0.9;
// Settings lists every program's use, so it is sampled whether or not anyone watches.
const SAMPLE_INTERVAL = Duration.seconds(5);
// A waiting open checks the GPU on each of the queue's polls; its cards change slower than that.
const CARDS_KEPT = Duration.seconds(10);
const MAX_TREE = 512;

/** Use the kernel can't reclaim, as the heavy-run queue learns budgets: not file cache. */
const unreclaimableOf = (status: string) => {
  const kib = (key: string) =>
    Number(new RegExp(`^${key}:\\s+(\\d+) kB$`, "m").exec(status)?.[1] ?? 0);
  return (kib("RssAnon") + kib("RssShmem")) * KiB;
};

const formatSize = HeavyRunQueue.formatSize;

const runHolder = (run: HeavyRun): HostedProgramMemoryHolder => ({
  kind: "heavyRun",
  name: run.job,
  holder: run.holder,
  bytes: run.usedBytes ?? run.budgetBytes,
});

const programHolder = (program: HeavyRunProgram): HostedProgramMemoryHolder => ({
  kind: "program",
  name: program.program,
  holder: program.holder,
  bytes: program.usedBytes ?? program.budgetBytes,
  ...(program.gpuUsedBytes === undefined ? {} : { gpuBytes: program.gpuUsedBytes }),
});

/** Programs holding GPU memory, which is what a GPU-short open waits for. */
const gpuHolders = (programs: ReadonlyArray<HeavyRunProgram>) =>
  programs.filter((program) => (program.gpuUsedBytes ?? 0) > 0).map(programHolder);

/** An agent's words for who holds what: `thread-9 (Blender (city.blend)) holds 3.1 GB`. */
const holdsText = (holders: ReadonlyArray<HostedProgramMemoryHolder>, gpu: boolean) =>
  holders
    .slice(0, 3)
    .map((holder) =>
      gpu
        ? `${holder.holder} (${holder.name}) holds ${formatSize(holder.gpuBytes ?? 0)} of GPU memory`
        : `${holder.holder} (${holder.name}) holds ${formatSize(holder.bytes ?? 0)}`,
    )
    .concat(holders.length > 3 ? [`and ${holders.length - 3} more`] : [])
    .join("; ");

/**
 * The most a single readable discrete card has room for, below 90% of it, less what hosted
 * programs may still grow into on the GPU; nothing when no card's size and use are known.
 */
const gpuRoom = (
  cards: ReadonlyArray<HostedProgramGpu>,
  programs: ReadonlyArray<HeavyRunProgram>,
) => {
  const rooms = cards
    .filter((gpu) => !gpu.integrated && gpu.totalBytes !== undefined && gpu.usedBytes !== undefined)
    .map((gpu) => gpu.totalBytes! * GPU_SHARE - gpu.usedBytes!);
  if (rooms.length === 0) return undefined;
  // A program's card isn't known, so what programs may still take counts against every card.
  const headroom = programs.reduce(
    (sum, program) =>
      sum + Math.max(0, (program.gpuBudgetBytes ?? 0) - (program.gpuUsedBytes ?? 0)),
    0,
  );
  return Math.max(0, Math.max(...rooms) - headroom);
};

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

  let cardsRead: { readonly at: number; readonly cards: ReadonlyArray<HostedProgramGpu> } | null =
    null;
  const recentCards = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (cardsRead !== null && now - cardsRead.at < Duration.toMillis(CARDS_KEPT)) {
      return cardsRead.cards;
    }
    const cards = yield* gpus.cards;
    cardsRead = { at: now, cards };
    return cards;
  });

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

  /** Whether `gpuBudget` fits on one card beside the programs holding GPU memory. */
  const gpuFits = Effect.fnUntraced(function* (
    gpuBudget: number,
    programs: ReadonlyArray<HeavyRunProgram>,
  ) {
    if (gpuBudget === 0) return { fits: true, room: 0 } as const;
    const room = gpuRoom(yield* recentCards, programs);
    return { fits: room === undefined || gpuBudget <= room, room: room ?? 0 } as const;
  });

  const check: ProgramBudgets["Service"]["check"] = Effect.fn("ProgramBudgets.check")(
    function* (profile) {
      if (Option.isNone(queue)) return undefined;
      const budget = yield* budgetOf(profile);
      const fit = yield* queue.value
        .fits({ budgetBytes: budget.memoryBytes })
        .pipe(logged("check memory", undefined));
      if (fit === undefined) return undefined;
      if (!fit.fits) {
        return {
          short: "memory",
          holders: [...fit.holders.map(runHolder), ...fit.programs.map(programHolder)],
        } satisfies ProgramShortfall;
      }
      const gpu = yield* gpuFits(budget.gpuMemoryBytes, fit.programs);
      return gpu.fits
        ? undefined
        : ({ short: "gpuMemory", holders: gpuHolders(fit.programs) } satisfies ProgramShortfall);
    },
  );

  const admit: ProgramBudgets["Service"]["admit"] = Effect.fn("ProgramBudgets.admit")(
    function* (input, onWaiting) {
      if (Option.isNone(queue)) return "admitted" as const;
      const budget = yield* budgetOf(input.profile);
      const gpuBlocked = Effect.gen(function* () {
        const status = yield* queue.value.status.pipe(Effect.option);
        const programs = Option.isSome(status) ? (status.value.programs ?? []) : [];
        const gpu = yield* gpuFits(budget.gpuMemoryBytes, programs);
        return gpu.fits
          ? undefined
          : `needs ${formatSize(budget.gpuMemoryBytes)} of GPU memory, and ${formatSize(gpu.room)} is spare below 90% of a GPU`;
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
            gpuFits: gpuBlocked,
          },
          (event) =>
            Effect.gen(function* () {
              const gpu = event.reason === "gpuMemory";
              const holders = gpu
                ? gpuHolders(event.programs)
                : [...event.holders.map(runHolder), ...event.programs.map(programHolder)];
              const text =
                event.reason === "aging" && event.ahead !== undefined
                  ? `waiting for memory: ${event.ahead.holder} (${event.ahead.job}) has waited longer and goes first`
                  : holders.length === 0
                    ? `waiting for ${gpu ? "GPU memory" : "memory"}: other programs on this computer hold it`
                    : `waiting for ${gpu ? "GPU memory" : "memory"}: ${holdsText(holders, gpu)}`;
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

  interface Tracked {
    readonly program: TrackedProgram;
    readonly hold: HeavyRunQueue.ProgramHold | undefined;
    rootStart: { readonly pid: number; readonly startTime: string } | undefined;
  }
  const tracked = new Map<string, Tracked>();

  /** Every tracked program's tree and memory, then one GPU reading for all of them. */
  const tick = Effect.gen(function* () {
    const trees = yield* Effect.forEach([...tracked.values()], (entry) =>
      Effect.gen(function* () {
        const root = entry.program.root();
        if (root === null) return undefined;
        if (entry.rootStart?.pid !== root) {
          entry.rootStart = { pid: root, startTime: yield* startTimeOf(root) };
        }
        const pids = yield* treeOf(root);
        const statuses = yield* Effect.forEach(pids, (pid) =>
          fileSystem
            .readFileString(path.join(procRoot, String(pid), "status"))
            .pipe(Effect.orElseSucceed(() => "")),
        );
        const memoryBytes = statuses.reduce((sum, status) => sum + unreclaimableOf(status), 0);
        return { entry, pids, memoryBytes };
      }),
    );
    const sampled = trees.filter((tree) => tree !== undefined);
    if (sampled.length === 0) return;
    const gpu = yield* gpus.processes(sampled.flatMap((tree) => tree.pids));
    for (const { entry, pids, memoryBytes } of sampled) {
      const gpuMemoryBytes =
        gpu === undefined ? undefined : pids.reduce((sum, pid) => sum + (gpu.get(pid) ?? 0), 0);
      if (entry.hold !== undefined) {
        yield* entry.hold.report({
          holder: entry.program.holder(),
          process: entry.rootStart,
          usedBytes: memoryBytes,
          gpuUsedBytes: gpuMemoryBytes,
        });
      }
      yield* entry.program.onSample({ memoryBytes, gpuMemoryBytes });
    }
  }).pipe(Effect.withSpan("ProgramBudgets.tick"));

  // One sampler for every program, asleep while none runs.
  let wake = yield* Deferred.make<void>();
  yield* Effect.gen(function* () {
    while (true) {
      if (tracked.size === 0) {
        yield* Deferred.await(wake);
        wake = yield* Deferred.make<void>();
        continue;
      }
      yield* tick;
      yield* Effect.sleep(SAMPLE_INTERVAL);
    }
  }).pipe(Effect.forkScoped);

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
      tracked.set(program.id, { program, hold, rootStart: undefined });
      yield* Effect.addFinalizer(() => Effect.sync(() => tracked.delete(program.id)));
      yield* Deferred.succeed(wake, undefined);
    },
  );

  const report: ProgramBudgets["Service"]["report"] = Effect.fn("ProgramBudgets.report")(
    function* (profiles) {
      const cards = yield* gpus.cards;
      const budgetsOf = yield* Effect.forEach(profiles, (profile) =>
        budgetOf(profile).pipe(Effect.map((budget) => ({ profile: profile.id, ...budget }))),
      );
      return { budgets: Option.isSome(queue), gpus: cards, profiles: budgetsOf };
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
