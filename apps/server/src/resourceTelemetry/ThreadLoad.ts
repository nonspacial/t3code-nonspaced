import type { HostGpuSnapshot, HostThreadShare, ThreadId } from "@t3tools/contracts";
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

export interface ThreadLoadReading {
  readonly gpu?: HostGpuSnapshot;
  readonly thread?: HostThreadShare;
}

/**
 * The machine's GPUs and what each thread's own processes use of them and of memory. One reading
 * serves every thread and client for a few seconds, and nothing reads while nobody asks.
 */
export class ThreadLoad extends Context.Service<
  ThreadLoad,
  {
    readonly read: (threadId: ThreadId) => Effect.Effect<ThreadLoadReading>;
    readonly gpu: Effect.Effect<HostGpuSnapshot | undefined>;
  }
>()("t3/resourceTelemetry/ThreadLoad") {}

const CGROUP_ROOT = "/sys/fs/cgroup";

export interface AgentUse {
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
  readonly agents: ReadonlyArray<AgentUse>;
  readonly programs: ReadonlyArray<ProgramBudgets.ProgramUse>;
  readonly heavyRuns: ReadonlyArray<{ readonly holder: string; readonly usedBytes?: number }>;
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
  const sums = new Map<string, Sum>();
  const sumOf = (threadId: string) => {
    let sum = sums.get(threadId);
    if (sum === undefined) {
      sum = { memory: 0, gpuMemory: input.gpuMemoryByPid === undefined ? undefined : 0, busy: 0 };
      sums.set(threadId, sum);
    }
    return sum;
  };
  const addPids = (
    sum: Sum,
    pids: ReadonlyArray<number>,
    gpuMemory: "fromPids" | number | undefined,
  ) => {
    for (const pid of pids) sum.busy += input.busyByPid?.get(pid) ?? 0;
    if (sum.gpuMemory === undefined) return;
    if (gpuMemory !== "fromPids") {
      sum.gpuMemory = gpuMemory === undefined ? undefined : sum.gpuMemory + gpuMemory;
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
  const addMemory = (sum: Sum, bytes: number | undefined) => {
    sum.memory = sum.memory === undefined || bytes === undefined ? undefined : sum.memory + bytes;
  };
  for (const agent of input.agents) {
    if (agent.threadId === undefined) continue;
    const sum = sumOf(agent.threadId);
    addMemory(sum, agent.memoryBytes);
    addPids(sum, agent.pids, "fromPids");
  }
  // A program's holder names every thread using it; it is a thread's only when it names just one.
  for (const program of input.programs) {
    const sum = sumOf(program.holder);
    addMemory(sum, program.memoryBytes);
    addPids(sum, program.pids, program.gpuMemoryBytes);
  }
  for (const run of input.heavyRuns) addMemory(sumOf(run.holder), run.usedBytes ?? 0);

  const busyKnown = input.busyByPid !== undefined && input.cardCount > 0;
  return (threadId) => {
    const sum = sums.get(threadId) ?? {
      memory: 0,
      gpuMemory: input.gpuMemoryByPid === undefined ? undefined : 0,
      busy: 0,
    };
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
  const gpus = yield* GpuMemory.GpuMemory;
  const budgets = yield* Effect.serviceOption(ProgramBudgets.ProgramBudgets);
  const queue = yield* Effect.serviceOption(HeavyRunQueue.HeavyRunQueue);
  const readText = (file: string) =>
    fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => undefined));

  const agents = Effect.gen(function* () {
    const groups = yield* agentScope.controlGroups;
    if (groups === undefined) return undefined;
    return yield* Effect.forEach(
      groups.scopes,
      (scope) =>
        Effect.all([
          readText(`${CGROUP_ROOT}${scope.path}/cgroup.procs`),
          readText(`${CGROUP_ROOT}${scope.path}/memory.stat`),
        ]).pipe(
          Effect.map(([procs, stat]): AgentUse => ({
            threadId: scope.threadId,
            pids: pidsOf(procs ?? ""),
            memoryBytes: stat === undefined ? undefined : unreclaimableOf(stat),
          })),
        ),
      { concurrency: 4 },
    );
  });

  const sample = Effect.gen(function* () {
    const agentUses = yield* agents;
    // Without agent scopes a thread's own processes can't be told from the rest.
    if (agentUses === undefined) {
      return { gpu: gpuSnapshot((yield* gpus.load).cards), shareOf: undefined };
    }
    const [load, gpuMemoryByPid, programs, status] = yield* Effect.all(
      [
        gpus.load,
        gpus.processes(agentUses.flatMap((agent) => agent.pids)),
        Option.isNone(budgets) ? Effect.succeed([]) : budgets.value.uses,
        Option.isNone(queue)
          ? Effect.undefined
          : queue.value.status.pipe(Effect.orElseSucceed(() => undefined)),
      ],
      { concurrency: "unbounded" },
    );
    const gpu = gpuSnapshot(load.cards);
    const shareOf = threadShares({
      agents: agentUses,
      programs,
      heavyRuns: status?.running ?? [],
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
    read: Effect.fn("ThreadLoad.read")(function* (threadId) {
      const { gpu, shareOf } = yield* reading;
      return {
        ...(gpu === undefined ? {} : { gpu }),
        ...(shareOf === undefined ? {} : { thread: shareOf(threadId) }),
      };
    }),
    gpu: reading.pipe(Effect.map(({ gpu }) => gpu)),
  });
});

export const layer = Layer.effect(ThreadLoad, make());
