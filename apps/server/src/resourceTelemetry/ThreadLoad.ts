import type {
  HostGpuSnapshot,
  HostResourcesInput,
  HostResourcesSnapshot,
  HostThreadShare,
} from "@t3tools/contracts";
import * as AgentScope from "@t3tools/shared/AgentScope";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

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
    /** The machine's resources and GPUs, for agents comparing machines. */
    readonly readMachine: Effect.Effect<HostResourcesSnapshot>;
  }
>()("t3/resourceTelemetry/ThreadLoad") {}

const CGROUP_ROOT = "/sys/fs/cgroup";

/** An agent's scope or a heavy run's: its processes and what they hold. */
export interface ProcessUse {
  /** Undefined for a process several threads share. */
  readonly threadId: string | undefined;
  readonly pids: ReadonlyArray<number>;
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
 * Each thread's share. A thread's processes are its agent's scope, and the hosted programs and
 * heavy runs it alone holds; shared ones count to no thread. One unreadable part leaves that
 * field out rather than reading smaller.
 */
export const threadShares = (input: {
  readonly agents: ReadonlyArray<ProcessUse>;
  readonly programs: ReadonlyArray<ProgramBudgets.ProgramUse>;
  readonly heavyRuns: ReadonlyArray<ProcessUse>;
  /** Undefined where no GPU's per-process memory can be read. */
  readonly gpuMemoryByPid: ReadonlyMap<number, number | null> | undefined;
  /** Undefined where per-process GPU time can't be read. */
  readonly busyByPid: ReadonlyMap<number, number> | undefined;
  readonly cardCount: number;
}): ((threadId: string) => HostThreadShare) => {
  interface Sum {
    memory: number | undefined;
    gpuMemory: number | undefined;
    busy: number;
  }
  const emptySum = (): Sum => ({
    memory: 0,
    gpuMemory: input.gpuMemoryByPid === undefined ? undefined : 0,
    busy: 0,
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
      readonly pids: ReadonlyArray<number>;
      readonly memoryBytes: number | undefined;
      readonly gpuMemoryBytes?: number | undefined;
    },
    gpuMemory: "fromPids" | "given",
  ) => {
    sum.memory =
      sum.memory === undefined || use.memoryBytes === undefined
        ? undefined
        : sum.memory + use.memoryBytes;
    for (const pid of use.pids) sum.busy += input.busyByPid?.get(pid) ?? 0;
    if (sum.gpuMemory === undefined) return;
    if (gpuMemory === "given") {
      sum.gpuMemory =
        use.gpuMemoryBytes === undefined ? undefined : sum.gpuMemory + use.gpuMemoryBytes;
      return;
    }
    for (const pid of use.pids) {
      // Unlisted holds none; listed as null is unknown.
      const bytes = input.gpuMemoryByPid?.get(pid);
      if (bytes === null) {
        sum.gpuMemory = undefined;
        return;
      }
      sum.gpuMemory += bytes ?? 0;
    }
  };
  for (const owned of [...input.agents, ...input.heavyRuns]) {
    if (owned.threadId !== undefined) add(sumOf(owned.threadId), owned, "fromPids");
  }
  for (const program of input.programs) {
    const [only, ...others] = program.holders;
    if (only !== undefined && others.length === 0) add(sumOf(only), program, "given");
  }

  const busyKnown = input.busyByPid !== undefined && input.cardCount > 0;
  return (threadId) => {
    const sum = sums.get(threadId) ?? emptySum();
    return {
      ...(sum.memory === undefined ? {} : { memoryBytes: sum.memory }),
      ...(sum.gpuMemory === undefined ? {} : { gpuMemoryBytes: sum.gpuMemory }),
      ...(busyKnown ? { gpuUtilization: Math.min(1, sum.busy / input.cardCount) } : {}),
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

const READING_TTL = "5 seconds";

const make = Effect.fn("ThreadLoad.make")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const agentScope = yield* AgentScope.AgentScope;
  const hostResources = yield* HostResources.HostResources;
  const gpus = yield* GpuMemory.GpuMemory;
  const budgets = yield* ProgramBudgets.ProgramBudgets;
  // The machine's queue is left out when its state folder can't be opened (server.ts).
  const queue = yield* Effect.serviceOption(HeavyRunQueue.HeavyRunQueue);
  const readText = (file: string) =>
    fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => undefined));

  /** A cgroup's processes and what they can't give back; undefined once the cgroup is gone. */
  const groupUse = Effect.fn("ThreadLoad.groupUse")(function* (
    threadId: string | undefined,
    controlGroup: string,
  ) {
    const [procs, stat] = yield* Effect.all([
      readText(`${CGROUP_ROOT}${controlGroup}/cgroup.procs`),
      readText(`${CGROUP_ROOT}${controlGroup}/memory.stat`),
    ]);
    if (procs === undefined) return undefined;
    return {
      threadId,
      pids: pidsOf(procs),
      memoryBytes: stat === undefined ? undefined : unreclaimableOf(stat),
    } satisfies ProcessUse;
  });

  const owned = Effect.gen(function* () {
    const groups = yield* agentScope.controlGroups;
    if (groups === undefined) return undefined;
    const runs = Option.isNone(queue)
      ? []
      : yield* queue.value.runningGroups.pipe(Effect.orElseSucceed(() => []));
    const [agents, heavyRuns] = yield* Effect.all([
      Effect.forEach(groups.scopes, (scope) => groupUse(scope.threadId, scope.path), {
        concurrency: 4,
      }),
      Effect.forEach(runs, (run) => groupUse(run.holder, run.controlGroup), { concurrency: 4 }),
    ]);
    return {
      agents: agents.filter((use) => use !== undefined),
      heavyRuns: heavyRuns.filter((use) => use !== undefined),
    };
  });

  const sample = Effect.gen(function* () {
    const processes = yield* owned;
    // Without agent scopes a thread's own processes can't be told from the rest.
    if (processes === undefined) {
      return { gpu: gpuSnapshot((yield* gpus.load).cards), shareOf: undefined };
    }
    const [load, gpuMemoryByPid, programs] = yield* Effect.all(
      [
        gpus.load,
        gpus.processes([...processes.agents, ...processes.heavyRuns].flatMap((use) => use.pids)),
        budgets.uses,
      ],
      { concurrency: "unbounded" },
    );
    const gpu = gpuSnapshot(load.cards);
    const shareOf = threadShares({
      ...processes,
      programs,
      gpuMemoryByPid: gpu === undefined ? undefined : gpuMemoryByPid,
      busyByPid: gpu === undefined ? undefined : load.busyByPid,
      cardCount: gpu?.names.length ?? 0,
    });
    return { gpu, shareOf };
  }).pipe(Effect.withSpan("ThreadLoad.sample"));

  const cache = yield* Cache.make({
    capacity: 1,
    lookup: (_key: "machine") => sample,
    timeToLive: READING_TTL,
  });
  const reading = Cache.get(cache, "machine");

  return ThreadLoad.of({
    read: Effect.fn("ThreadLoad.read")(function* (input) {
      if (input.threadId === undefined) return yield* hostResources.read;
      const [snapshot, { gpu, shareOf }] = yield* Effect.all([hostResources.read, reading], {
        concurrency: "unbounded",
      });
      return {
        ...snapshot,
        ...(gpu === undefined ? {} : { gpu }),
        ...(shareOf === undefined ? {} : { thread: shareOf(input.threadId) }),
      };
    }),
    readMachine: Effect.all([hostResources.read, reading], { concurrency: "unbounded" }).pipe(
      Effect.map(([snapshot, { gpu }]) => (gpu === undefined ? snapshot : { ...snapshot, gpu })),
      Effect.withSpan("ThreadLoad.readMachine"),
    ),
  });
});

export const layer = Layer.effect(ThreadLoad, make());

/** The machine's resources as `HostResources` reads them, with no GPU and no thread share. */
export const layerTest = Layer.effect(
  ThreadLoad,
  Effect.gen(function* () {
    const hostResources = yield* HostResources.HostResources;
    return ThreadLoad.of({
      read: Effect.fn("ThreadLoad.read")(function* () {
        return yield* hostResources.read;
      }),
      readMachine: hostResources.read,
    });
  }),
);
