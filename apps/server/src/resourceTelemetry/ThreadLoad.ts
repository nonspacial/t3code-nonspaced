import type {
  HostGpuSnapshot,
  HostResourcesInput,
  HostResourcesSnapshot,
  HostThreadShare,
} from "@t3tools/contracts";
import * as AgentScope from "@t3tools/shared/AgentScope";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import * as HeavyRunQueue from "../heavyRun/HeavyRunQueue.ts";
import * as GpuMemory from "../hostedProgram/gpuMemory.ts";
import * as ProgramBudgets from "../hostedProgram/ProgramBudgets.ts";
import * as HostResources from "./HostResources.ts";

/**
 * The machine's resources with its GPUs, and what each thread's own processes use of them and
 * of memory. One GPU reading serves every thread and client for a few seconds, and nothing reads
 * the GPU while nobody asks.
 */
export class ThreadLoad extends Context.Service<
  ThreadLoad,
  {
    /** The machine's resources; naming a thread adds the GPUs and that thread's share. */
    readonly read: (input: HostResourcesInput) => Effect.Effect<HostResourcesSnapshot>;
  }
>()("t3/resourceTelemetry/ThreadLoad") {}

const CGROUP_ROOT = "/sys/fs/cgroup";

/** An agent's scope or a heavy run's: its processes and what they hold. */
export interface ProcessUse {
  /** Undefined for a process several threads share. */
  readonly threadId: string | undefined;
  /** Undefined when its cgroup is there but can't be read. */
  readonly pids: ReadonlyArray<number> | undefined;
  /** Undefined when unreadable. */
  readonly memoryBytes: number | undefined;
}

/** The cards summed, as the panel shows them: one GPU row for however many there are. */
const gpuSnapshot = (cards: ReadonlyArray<GpuMemory.GpuLoadCard>): HostGpuSnapshot | undefined => {
  const counted = cards.filter((card) => card.totalBytes > 0);
  if (counted.length === 0) return undefined;
  const busy = counted.map((card) => card.busy);
  return {
    names: counted.map((card) => card.name),
    usedMemoryBytes: counted.reduce(
      (sum, card) => sum + Math.min(card.usedBytes, card.totalBytes),
      0,
    ),
    totalMemoryBytes: counted.reduce((sum, card) => sum + card.totalBytes, 0),
    utilization: busy.includes(null)
      ? null
      : Math.min(1, busy.reduce<number>((sum, value) => sum + (value ?? 0), 0) / busy.length),
  };
};

/**
 * The cards' busy figure, never below what their processes kept them busy: the two come from
 * separate nvidia-smi calls, which can disagree. Every thread then reads one machine figure.
 */
const withProcessBusy = (
  gpu: HostGpuSnapshot,
  busyByPid: ReadonlyMap<number, number> | undefined,
): HostGpuSnapshot => {
  if (gpu.utilization === null || busyByPid === undefined) return gpu;
  const processes = [...busyByPid.values()].reduce((sum, busy) => sum + busy, 0);
  return {
    ...gpu,
    utilization: Math.min(1, Math.max(gpu.utilization, processes / gpu.names.length)),
  };
};

/**
 * Each thread's share: its agent's own scope, and the programs and heavy runs it alone holds. One
 * unreadable part leaves that field out rather than reading smaller. An agent in a shared scope
 * counts nothing, so memory shows only while the thread holds something; with no scope, never.
 */
export const threadShares = (input: {
  readonly agents: ReadonlyArray<ProcessUse>;
  readonly programs: ReadonlyArray<ProgramBudgets.ProgramUse>;
  /** Undefined when the queue can't be read: then no thread's share is known. */
  readonly heavyRuns: ReadonlyArray<ProcessUse> | undefined;
  readonly threadScopes: AgentScope.AgentControlGroups["threadScopes"];
  /** Undefined where no GPU's per-process memory can be read. */
  readonly gpuMemoryByPid: ReadonlyMap<number, number | null> | undefined;
  /** Undefined where per-process GPU time can't be read. */
  readonly busyByPid: ReadonlyMap<number, number> | undefined;
  readonly cardCount: number;
}): ((threadId: string) => HostThreadShare) => {
  interface Sum {
    memory: number | undefined;
    /** Programs and heavy runs the thread alone holds. */
    held: number;
    gpuMemory: number | undefined;
    busy: number | undefined;
  }
  const runsKnown = input.heavyRuns !== undefined;
  const emptySum = (): Sum => ({
    memory: runsKnown ? 0 : undefined,
    held: 0,
    gpuMemory: runsKnown && input.gpuMemoryByPid !== undefined ? 0 : undefined,
    busy: runsKnown ? 0 : undefined,
  });
  const sums = new Map<string, Sum>();
  const sumOf = (threadId: string) => {
    let sum = sums.get(threadId);
    if (sum === undefined) {
      sum = emptySum();
      sums.set(threadId, sum);
    }
    return sum;
  };
  /** `gpuMemory` is what the processes hold when already read, else read from their pids. */
  const add = (
    sum: Sum,
    use: {
      readonly pids: ReadonlyArray<number> | undefined;
      readonly memoryBytes: number | undefined;
      readonly gpuMemoryBytes?: number | undefined;
    },
    gpuMemory: "fromPids" | "given",
  ) => {
    sum.memory =
      sum.memory === undefined || use.memoryBytes === undefined
        ? undefined
        : sum.memory + use.memoryBytes;
    const pids = use.pids;
    if (pids === undefined) {
      sum.busy = undefined;
      sum.gpuMemory = undefined;
      return;
    }
    if (sum.busy !== undefined) {
      for (const pid of pids) sum.busy += input.busyByPid?.get(pid) ?? 0;
    }
    if (sum.gpuMemory === undefined) return;
    if (gpuMemory === "given") {
      sum.gpuMemory =
        use.gpuMemoryBytes === undefined ? undefined : sum.gpuMemory + use.gpuMemoryBytes;
      return;
    }
    for (const pid of pids) {
      // Unlisted holds none; listed as null is unknown.
      const bytes = input.gpuMemoryByPid?.get(pid);
      if (bytes === null) {
        sum.gpuMemory = undefined;
        return;
      }
      sum.gpuMemory += bytes ?? 0;
    }
  };
  for (const agent of input.agents) {
    if (agent.threadId !== undefined) add(sumOf(agent.threadId), agent, "fromPids");
  }
  for (const run of input.heavyRuns ?? []) {
    if (run.threadId === undefined) continue;
    const sum = sumOf(run.threadId);
    sum.held += 1;
    add(sum, run, "fromPids");
  }
  for (const program of input.programs) {
    const [only, ...others] = program.holders;
    if (only === undefined || others.length > 0) continue;
    const sum = sumOf(only);
    sum.held += 1;
    add(sum, program, "given");
  }

  const busyKnown = input.busyByPid !== undefined && input.cardCount > 0;
  return (threadId) => {
    const sum = sums.get(threadId) ?? emptySum();
    const scope = input.threadScopes.get(threadId);
    const measured = scope === "own" || (scope === "shared" && sum.held > 0);
    return {
      ...(sum.memory === undefined || !measured ? {} : { memoryBytes: sum.memory }),
      ...(sum.gpuMemory === undefined ? {} : { gpuMemoryBytes: sum.gpuMemory }),
      ...(busyKnown && sum.busy !== undefined
        ? { gpuUtilization: Math.min(1, sum.busy / input.cardCount) }
        : {}),
    };
  };
};

const pidsOf = (text: string) =>
  text
    .split("\n")
    .filter((line) => /^\d+$/.test(line))
    .map(Number);

/** Memory the kernel can't reclaim, as hosted programs are counted: not file cache. */
const unreclaimableOf = (stat: string) => {
  const field = (key: string) => new RegExp(`^${key} (\\d+)$`, "m").exec(stat)?.[1];
  const anon = field("anon");
  return anon === undefined ? undefined : Number(anon) + Number(field("shmem") ?? 0);
};

/** One sample of the GPUs and every thread's share; undefined parts couldn't be read. */
interface Reading {
  readonly gpu: HostGpuSnapshot | undefined;
  readonly shareOf: ((threadId: string) => HostThreadShare) | undefined;
}

const READING_TTL = "5 seconds";
// Well inside the client's 5 s limit on the request; nvidia-smi may take up to 5 s a call.
const READING_WAIT = "1500 millis";
// How old a finished reading may be to stand in for one still running.
const LAST_READING_MAX_AGE_MS = 60_000;

const make = Effect.fn("ThreadLoad.make")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const agentScope = yield* AgentScope.AgentScope;
  const hostResources = yield* HostResources.HostResources;
  const gpus = yield* GpuMemory.GpuMemory;
  const budgets = yield* ProgramBudgets.ProgramBudgets;
  // The machine's queue is left out when its state folder can't be opened (server.ts).
  const queue = yield* Effect.serviceOption(HeavyRunQueue.HeavyRunQueue);
  const scope = yield* Effect.scope;
  /** A file's text; null once it's gone, undefined when it can't be read. */
  const readText = (file: string) =>
    fileSystem.readFileString(file).pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)),
      Effect.orElseSucceed(() => undefined),
    );

  /** A cgroup's processes and what they can't give back; undefined once the cgroup is gone. */
  const groupUse = Effect.fn("ThreadLoad.groupUse")(function* (
    threadId: string | undefined,
    controlGroup: string,
  ) {
    const [procs, stat] = yield* Effect.all([
      readText(`${CGROUP_ROOT}${controlGroup}/cgroup.procs`),
      readText(`${CGROUP_ROOT}${controlGroup}/memory.stat`),
    ]);
    if (procs === null) return undefined;
    if (procs === undefined || typeof stat !== "string") {
      yield* Effect.logDebug("A cgroup can't be read; its share is unknown", { controlGroup });
    }
    return {
      threadId,
      pids: procs === undefined ? undefined : pidsOf(procs),
      memoryBytes: typeof stat === "string" ? unreclaimableOf(stat) : undefined,
    } satisfies ProcessUse;
  });

  const owned = Effect.fn("ThreadLoad.owned")(function* () {
    const groups = yield* agentScope.controlGroups;
    if (groups === undefined) return undefined;
    const runs = Option.isNone(queue)
      ? undefined
      : yield* queue.value.runningGroups.pipe(Effect.orElseSucceed(() => undefined));
    if (runs === undefined) {
      yield* Effect.logDebug("The heavy-run queue can't be read; threads' shares are unknown");
    }
    // A scope several threads share counts to none of them, so it isn't read.
    const ownedScopes = groups.scopes.filter((scope) => scope.threadId !== undefined);
    const [agents, heavyRuns] = yield* Effect.all([
      Effect.forEach(ownedScopes, (scope) => groupUse(scope.threadId, scope.path), {
        concurrency: 4,
      }),
      runs === undefined
        ? Effect.undefined
        : Effect.forEach(
            runs,
            (run) =>
              // A launched run whose cgroup isn't saved yet is still the holder's, size unknown.
              run.controlGroup === null
                ? Effect.succeed<ProcessUse>({
                    threadId: run.holder,
                    pids: undefined,
                    memoryBytes: undefined,
                  })
                : groupUse(run.holder, run.controlGroup),
            { concurrency: 4 },
          ),
    ]);
    return {
      agents: agents.filter((use) => use !== undefined),
      heavyRuns: heavyRuns?.filter((use) => use !== undefined),
      threadScopes: groups.threadScopes,
    };
  });

  // Kept so a GPU slower than the wait still shows, a poll behind, instead of never.
  const lastReading = yield* Ref.make<{ readonly at: number; readonly value: Reading } | undefined>(
    undefined,
  );

  const sample = Effect.gen(function* () {
    const processes = yield* owned();
    // Without agent scopes a thread's own processes can't be told from the rest, so the GPU
    // rows, which show only beside a thread's share, can't show.
    if (processes === undefined) return { gpu: undefined, shareOf: undefined } satisfies Reading;
    const programs = yield* budgets.uses;
    const pids = [...processes.agents, ...(processes.heavyRuns ?? [])].flatMap(
      (use) => use.pids ?? [],
    );
    const withoutGpu = (): Reading => ({
      gpu: undefined,
      shareOf: threadShares({
        ...processes,
        programs,
        gpuMemoryByPid: undefined,
        busyByPid: undefined,
        cardCount: 0,
      }),
    });
    const heldByOne = programs.filter((program) => program.holders.length === 1);
    // With nothing any thread could be given, the GPU isn't read, nor woken.
    if (processes.heavyRuns === undefined || (pids.length === 0 && heldByOne.length === 0)) {
      return withoutGpu();
    }
    // nvidia-smi runs even for no pids, and its failure would hide the programs' own reading.
    const gpuMemoryByPid =
      pids.length === 0 ? new Map<number, number | null>() : yield* gpus.processes(pids);
    // The cards are read only when some thread holds GPU memory, or may.
    const holdsGpu =
      pids.some((pid) => {
        const bytes = gpuMemoryByPid === undefined ? null : gpuMemoryByPid.get(pid);
        return bytes === null || (bytes ?? 0) > 0;
      }) ||
      heldByOne.some(
        (program) => program.gpuMemoryBytes === undefined || program.gpuMemoryBytes > 0,
      );
    if (!holdsGpu) return withoutGpu();
    const load = yield* gpus.load;
    const cards = gpuSnapshot(load.cards);
    // Process readings cover every card the readers see, so with one left out of the totals a
    // thread's GPU share would count against the others.
    const whole = cards !== undefined && !load.omitted && cards.names.length === load.cards.length;
    if (cards !== undefined && !whole) {
      yield* Effect.logDebug("A GPU can't be read; threads' GPU shares are unknown");
    }
    const gpu = cards !== undefined && whole ? withProcessBusy(cards, load.busyByPid) : cards;
    const shareOf = threadShares({
      ...processes,
      programs,
      gpuMemoryByPid: whole ? gpuMemoryByPid : undefined,
      busyByPid: whole ? load.busyByPid : undefined,
      cardCount: gpu?.names.length ?? 0,
    });
    return { gpu, shareOf } satisfies Reading;
  }).pipe(
    Effect.tap((value) =>
      Clock.currentTimeMillis.pipe(Effect.flatMap((at) => Ref.set(lastReading, { at, value }))),
    ),
    Effect.withSpan("ThreadLoad.sample"),
  );

  const cache = yield* Cache.make({
    capacity: 1,
    lookup: (_key: "machine") => sample,
    timeToLive: READING_TTL,
  });
  const reading = Cache.get(cache, "machine");
  const lastFresh = Effect.gen(function* () {
    const last = yield* Ref.get(lastReading);
    const now = yield* Clock.currentTimeMillis;
    return last !== undefined && now - last.at <= LAST_READING_MAX_AGE_MS
      ? Option.some(last.value)
      : Option.none();
  });

  return ThreadLoad.of({
    read: Effect.fn("ThreadLoad.read")(function* (input) {
      if (input.threadId === undefined) return yield* hostResources.read;
      // A slow GPU reading answers with the last one, or the machine alone; it keeps going in the
      // layer's scope, so a later poll has it.
      const [snapshot, sampled] = yield* Effect.all(
        [
          hostResources.read,
          Effect.forkIn(reading, scope).pipe(
            Effect.flatMap(Fiber.join),
            Effect.timeoutOption(READING_WAIT),
          ),
        ],
        { concurrency: "unbounded" },
      );
      const usable = Option.isSome(sampled) ? sampled : yield* lastFresh;
      if (Option.isNone(usable)) return snapshot;
      const { gpu, shareOf } = usable.value;
      return {
        ...snapshot,
        ...(gpu === undefined ? {} : { gpu }),
        ...(shareOf === undefined ? {} : { thread: shareOf(input.threadId) }),
      };
    }),
  });
});

export const layer = Layer.effect(ThreadLoad, make());
