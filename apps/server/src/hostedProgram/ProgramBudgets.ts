import type { HeavyRun, HeavyRunProgram } from "@t3tools/contracts/heavyRun";
import type {
  HostedProgramGpu,
  HostedProgramMemoryHolder,
  HostedProgramMemoryReport,
  HostedProgramProfile,
} from "@t3tools/contracts/hostedProgram";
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

/** What a program's open needs: its file's measured peaks, else what the profile expects. */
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

/** A running program's last sample: whose it is, its processes, and what they use. */
export interface ProgramUse {
  /** As `TrackedProgram.holders` gave them then. */
  readonly holders: ReadonlyArray<string>;
  readonly pids: ReadonlyArray<number>;
  readonly memoryBytes: number;
  /** Absent where it couldn't be read. */
  readonly gpuMemoryBytes?: number | undefined;
}

export interface TrackedProgram {
  /** Its place in the queue: the instance id, or the id its admitted open waited under. */
  readonly id: string;
  readonly profile: HostedProgramProfile;
  readonly file: string | null;
  /** The program, and its file when it has one. */
  readonly program: string;
  /** The threads using it, read at each sample: a shared program is one holder naming them. */
  readonly holders: () => ReadonlyArray<string>;
  /** The root of its process tree (the hidden-display helper), once it has started. */
  readonly root: () => number | null;
  readonly onSample: (sample: ProgramSample) => Effect.Effect<void>;
}

/**
 * Hosted programs against the machine's memory and GPU memory: what each open needs, whether
 * an open fits, an agent's open waiting in the heavy-run queue, and running programs counted as
 * holders. Nothing here stops a program for memory.
 */
export class ProgramBudgets extends Context.Service<
  ProgramBudgets,
  {
    /** With `file`, what that file has peaked at: one heavy file doesn't budget every other. */
    readonly budgetOf: (
      profile: HostedProgramProfile,
      file?: string | null,
    ) => Effect.Effect<ProgramBudget>;
    /**
     * A person's open, never queued: reserved under `id` in the same step that finds it fits,
     * until the program's own hold under that id takes it over or `unreserve`. Why it doesn't
     * fit, and who holds what it needs, otherwise.
     */
    readonly reserve: (input: {
      readonly id: string;
      readonly profile: HostedProgramProfile;
      readonly file: string | null;
      readonly program: string;
      readonly holder: string;
    }) => Effect.Effect<ProgramShortfall | undefined>;
    /** Lets go of a reservation nothing took over. */
    readonly unreserve: (id: string) => Effect.Effect<void>;
    /**
     * An agent's open, waiting in the heavy-run queue under `id`; `onWaiting` is told each time
     * who holds the memory changes. Admitted, its place is kept until the scope closes, or for
     * as long as the program's own hold under the same id has it.
     */
    readonly admit: (
      input: {
        readonly id: string;
        readonly profile: HostedProgramProfile;
        readonly file: string | null;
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
    /** Every tracked program's last sample, read from the sampler without sampling again. */
    readonly uses: Effect.Effect<ReadonlyArray<ProgramUse>>;
  }
>()("t3/hostedProgram/ProgramBudgets") {}

const KiB = 1024;
// What an unmeasured program with no expected size is budgeted: a modest app, no GPU room.
const DEFAULT_MEMORY_BYTES = 2 * 1024 ** 3;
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

/** How the queue names a program's holders: `thread-1, thread-2`. */
const holderOf = (holders: ReadonlyArray<string>) => holders.join(", ");

const runHolder = (run: HeavyRun): HostedProgramMemoryHolder => ({
  kind: "heavyRun",
  name: run.job,
  holder: run.holder,
  bytes: run.usedBytes ?? run.budgetBytes,
});

/** With `unified`, the memory it holds counts its GPU memory, which is RAM there. */
const programHolder =
  (unified: boolean) =>
  (program: HeavyRunProgram): HostedProgramMemoryHolder => ({
    kind: "program",
    name: program.program,
    holder: program.holder,
    bytes:
      (program.usedBytes ?? program.budgetBytes) +
      (unified ? (program.gpuUsedBytes ?? program.gpuBudgetBytes ?? 0) : 0),
    ...(program.gpuUsedBytes === undefined ? {} : { gpuBytes: program.gpuUsedBytes }),
  });

/** Programs holding GPU memory, which is what a GPU-short open waits for. */
const gpuHolders = (programs: ReadonlyArray<HeavyRunProgram>, unified: boolean) =>
  programs.filter((program) => (program.gpuUsedBytes ?? 0) > 0).map(programHolder(unified));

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
 * The most one readable discrete card has room for below 90% of it, as the hardware says now;
 * nothing when no card's size and use are known. What programs reserved is the queue's to count.
 */
const roomiestCard = (cards: ReadonlyArray<HostedProgramGpu>) => {
  const rooms = cards
    .filter((gpu) => !gpu.integrated && gpu.totalBytes !== undefined && gpu.usedBytes !== undefined)
    .map((gpu) => Math.max(0, gpu.totalBytes! * HeavyRunQueue.GPU_SHARE - gpu.usedBytes!));
  return rooms.length === 0 ? undefined : Math.max(...rooms);
};

/** Who holds what a refused open needs: GPU holders when only the GPU is short. */
const holdersOf = (
  short: "memory" | "gpuMemory",
  runs: ReadonlyArray<HeavyRun>,
  programs: ReadonlyArray<HeavyRunProgram>,
  unified: boolean,
) =>
  short === "gpuMemory"
    ? gpuHolders(programs, unified)
    : [...runs.map(runHolder), ...programs.map(programHolder(unified))];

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
    function* (profile, file) {
      const peaks = Option.isNone(queue)
        ? {}
        : yield* queue.value
            .programPeaks(learnedUnder(profile, file ?? null))
            .pipe(logged("read learned peaks", {}));
      const expected = profile.resources;
      const measured = peaks.peakBytes !== undefined;
      return {
        memoryBytes: measured
          ? peaks.peakBytes!
          : (expected?.expectedMemory ?? DEFAULT_MEMORY_BYTES),
        // The GPU seed stands until a GPU reading replaces it, a learned memory peak or not.
        gpuMemoryBytes:
          peaks.gpuPeakBytes !== undefined
            ? peaks.gpuPeakBytes
            : (expected?.expectedGpuMemory ?? 0),
        measured,
      };
    },
  );

  /**
   * What an open needs of the GPU, and the roomiest card's room, read afresh for each decision
   * (one nvidia-smi call): a cached reading beside newer program use could count room twice.
   */
  const gpuNeed = Effect.fn("ProgramBudgets.gpuNeed")(function* (gpuBudget: number) {
    const room = gpuBudget === 0 ? undefined : roomiestCard(yield* gpus.cards);
    return { budgetBytes: gpuBudget, room } satisfies HeavyRunQueue.GpuNeed;
  });

  const reserve: ProgramBudgets["Service"]["reserve"] = Effect.fn("ProgramBudgets.reserve")(
    function* (input) {
      if (Option.isNone(queue)) return undefined;
      const budget = yield* budgetOf(input.profile, input.file);
      const reservation = yield* queue.value
        .reserveProgram({
          id: input.id,
          holder: input.holder,
          program: input.program,
          profile: learnedUnder(input.profile, input.file),
          budgetBytes: budget.memoryBytes,
          gpu: gpuNeed(budget.gpuMemoryBytes),
        })
        .pipe(logged("check memory", { reserved: true } as const));
      return reservation.reserved
        ? undefined
        : ({
            short: reservation.short,
            holders: holdersOf(
              reservation.short,
              reservation.holders,
              reservation.programs,
              reservation.unified,
            ),
          } satisfies ProgramShortfall);
    },
  );

  const unreserve: ProgramBudgets["Service"]["unreserve"] = (id) =>
    Option.isNone(queue)
      ? Effect.void
      : queue.value.unreserveProgram(id).pipe(logged("release a reservation", undefined));

  const admit: ProgramBudgets["Service"]["admit"] = Effect.fn("ProgramBudgets.admit")(
    function* (input, onWaiting) {
      if (Option.isNone(queue)) return "admitted" as const;
      const budget = yield* budgetOf(input.profile, input.file);
      yield* Effect.addFinalizer(() => Effect.sync(() => waitingTexts.delete(input.id)));
      return yield* queue.value
        .admitProgram(
          {
            id: input.id,
            holder: input.holder,
            program: input.program,
            profile: learnedUnder(input.profile, input.file),
            budgetBytes: budget.memoryBytes,
            gpuBudgetBytes: budget.gpuMemoryBytes,
            gpu: gpuNeed(budget.gpuMemoryBytes),
          },
          (event) =>
            Effect.gen(function* () {
              const gpu = event.reason === "gpuMemory";
              const holders = holdersOf(
                gpu ? "gpuMemory" : "memory",
                event.holders,
                event.programs,
                event.unified === true,
              );
              // A program's open never waits behind an older run by age: it waits only for room.
              const text =
                holders.length === 0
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
    lastUse: ProgramUse | undefined;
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
    const allPids = sampled.flatMap((tree) => tree.pids);
    const shares = yield* gpus.unifiedProcesses(allPids);
    const gpu =
      shares === undefined
        ? yield* gpus.processes(allPids)
        : new Map(
            [...shares].map(([pid, share]) => [
              pid,
              share === null ? null : share.reservedBytes + share.sharedBytes,
            ]),
          );
    for (const { entry, pids, memoryBytes } of sampled) {
      // One process the driver can't measure makes the program's use unknown, never smaller.
      // Unlisted is none; listed as null is unknown.
      const readings =
        gpu === undefined
          ? undefined
          : pids.map((pid) => {
              const bytes = gpu.get(pid);
              return bytes === undefined ? 0 : bytes;
            });
      const gpuMemoryBytes =
        readings === undefined || readings.includes(null)
          ? undefined
          : readings.reduce<number>((sum, bytes) => sum + (bytes ?? 0), 0);
      const holders = entry.program.holders();
      entry.lastUse = { holders, pids, memoryBytes, gpuMemoryBytes };
      if (entry.hold !== undefined) {
        yield* entry.hold.report({
          holder: holderOf(holders),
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
      const budget = yield* budgetOf(program.profile, program.file);
      const hold = Option.isNone(queue)
        ? undefined
        : yield* queue.value
            .holdProgram({
              id: program.id,
              holder: holderOf(program.holders()),
              program: program.program,
              profile: learnedUnder(program.profile, program.file),
              budgetBytes: budget.memoryBytes,
              gpuBudgetBytes: budget.gpuMemoryBytes,
            })
            .pipe(logged("count a hosted program", undefined));
      tracked.set(program.id, { program, hold, rootStart: undefined, lastUse: undefined });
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
    reserve,
    unreserve,
    admit,
    waiting: (id) => waitingTexts.get(id),
    cancel,
    track,
    report,
    uses: Effect.sync(() =>
      [...tracked.values()].flatMap((entry) =>
        entry.lastUse === undefined ? [] : [entry.lastUse],
      ),
    ),
  });
});

export const layer = Layer.effect(ProgramBudgets, make({ procRoot: "/proc" }));

/**
 * `file` as a program opened on it learns its peaks: its real path, from a thread's `root` when
 * relative. As given when it can't be found, which the open itself refuses.
 */
export const learnedFileOf = Effect.fnUntraced(function* (file: string, root: string | undefined) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (root === undefined && !path.isAbsolute(file)) return file;
  return yield* fileSystem
    .realPath(root === undefined ? file : path.resolve(root, file))
    .pipe(Effect.orElseSucceed(() => file));
});

/**
 * What a program's peaks are learned under: its profile, and the file it opens with any working
 * copy's `.wip-<tag>` dropped, so every copy of one master shares the master's budget.
 */
const learnedUnder = (profile: HostedProgramProfile, file: string | null) =>
  file === null || file === ""
    ? profile.id
    : `${profile.id}:${file.replace(/\.wip-[^./\\]+(?=\.[^./\\]*$|$)/, "")}`;

/**
 * `Blender (scene.blend)`: the program, and its file when it has one. An open whose working copy
 * of `file` isn't made yet is `Blender (scene.blend, working copy)`, never read as the master's.
 */
export const programLabel = (
  profile: HostedProgramProfile,
  file: string | null,
  options?: { readonly workingCopy?: boolean | undefined },
) =>
  file === null || file === ""
    ? profile.name
    : `${profile.name} (${file.split(/[\\/]/).pop()}${options?.workingCopy === true ? ", working copy" : ""})`;
