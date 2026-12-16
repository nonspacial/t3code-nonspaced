import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { type HostResourcesSnapshot, ThreadId } from "@t3tools/contracts";
import * as AgentScope from "@t3tools/shared/AgentScope";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as HeavyRunHost from "../heavyRun/HeavyRunHost.ts";
import * as HeavyRunQueue from "../heavyRun/HeavyRunQueue.ts";
import * as GpuMemory from "../hostedProgram/gpuMemory.ts";
import * as ProgramBudgets from "../hostedProgram/ProgramBudgets.ts";
import * as HostResources from "./HostResources.ts";
import { ThreadLoad, layer, threadShares } from "./ThreadLoad.ts";

const GiB = 1024 ** 3;

/** The real queue with nothing running, on a host that launches nothing. */
const idleQueue = (stateDir: string) =>
  HeavyRunQueue.layer({ stateDir }).pipe(
    Layer.provide(
      Layer.succeed(
        HeavyRunHost.HeavyRunHost,
        HeavyRunHost.HeavyRunHost.of({
          scopes: true,
          insideHeavyRun: false,
          totalMemory: 16 * GiB,
          availableMemory: Effect.succeed(4 * GiB),
          self: { pid: 1001, startTime: "boot" },
          isAlive: () => Effect.succeed(true),
          isStopped: () => Effect.succeed(false),
          readMemory: () => Effect.succeed({}),
          findScope: () => Effect.undefined,
          stopScope: () => Effect.succeed(true),
          launch: () => Effect.die("no heavy runs launch in these tests"),
        }),
      ),
    ),
    Layer.provide(SecureRandom.layerWebCrypto),
  );

describe("threadShares", () => {
  it("counts a thread's own agent, programs and runs, and nothing several threads share", () => {
    const shareOf = threadShares({
      agents: [
        { threadId: "thread-a", pids: [10, 11], memoryBytes: 1 * GiB },
        // A Codex app-server serving several threads.
        { threadId: undefined, pids: [20], memoryBytes: 3 * GiB },
        { threadId: "thread-b", pids: [30], memoryBytes: 2 * GiB },
        // A live scope whose processes can't be listed: its GPU use is unknown, its memory not.
        { threadId: "thread-e", pids: undefined, memoryBytes: 1 * GiB },
      ],
      programs: [
        { holders: ["thread-a"], pids: [40], memoryBytes: 4 * GiB, gpuMemoryBytes: 6 * GiB },
        // One Blender two threads use counts to neither.
        {
          holders: ["thread-a", "thread-b"],
          pids: [50],
          memoryBytes: 5 * GiB,
          gpuMemoryBytes: 1 * GiB,
        },
      ],
      heavyRuns: [
        // A render: its GPU use is read from its processes, as an agent's is.
        { threadId: "thread-a", pids: [60], memoryBytes: 7 * GiB },
        // A run whose memory can't be read leaves the thread's memory unknown, never smaller.
        { threadId: "thread-c", pids: [70], memoryBytes: undefined },
      ],
      gpuMemoryByPid: new Map<number, number | null>([
        [11, 1 * GiB],
        [20, 2 * GiB],
        [30, null],
        [60, 3 * GiB],
      ]),
      busyByPid: new Map([
        [11, 0.1],
        [40, 0.5],
        [50, 0.9],
        [60, 0.2],
      ]),
      cardCount: 2,
      threadScopes: new Map([
        ["thread-a", "own"],
        ["thread-b", "own"],
        ["thread-c", "own"],
        ["thread-e", "own"],
      ]),
    });
    expect(shareOf("thread-a")).toEqual({
      memoryBytes: 12 * GiB,
      gpuMemoryBytes: 10 * GiB,
      // Of both cards' time.
      gpuUtilization: (0.1 + 0.2 + 0.5) / 2,
    });
    // A process the driver can't measure leaves GPU memory unknown, never smaller.
    expect(shareOf("thread-b")).toEqual({ memoryBytes: 2 * GiB, gpuUtilization: 0 });
    expect(shareOf("thread-c")).toEqual({ gpuMemoryBytes: 0, gpuUtilization: 0 });
    // No known scope: its agent can't be measured.
    expect(shareOf("thread-d")).toEqual({ gpuMemoryBytes: 0, gpuUtilization: 0 });
    expect(shareOf("thread-e")).toEqual({ memoryBytes: 1 * GiB });
  });

  it("knows no thread's share while the heavy-run queue can't be read", () => {
    const shareOf = threadShares({
      agents: [{ threadId: "thread-a", pids: [10], memoryBytes: 1 * GiB }],
      programs: [],
      heavyRuns: undefined,
      gpuMemoryByPid: new Map(),
      busyByPid: new Map(),
      cardCount: 1,
      threadScopes: new Map([["thread-a", "own"]]),
    });
    expect(shareOf("thread-a")).toEqual({});
  });

  it("keeps a program's GPU memory known while its threads' process list can't be read", () => {
    const shareOf = threadShares({
      agents: [{ threadId: "thread-a", pids: [10], memoryBytes: GiB }],
      programs: [{ holders: ["thread-p"], pids: [40], memoryBytes: GiB, gpuMemoryBytes: 2 * GiB }],
      heavyRuns: [],
      // nvidia-smi failed for the agents' pids; the program was measured on its own.
      gpuMemoryByPid: new Map([[10, null]]),
      busyByPid: new Map(),
      cardCount: 1,
      threadScopes: new Map([
        ["thread-a", "own"],
        ["thread-p", "own"],
      ]),
    });
    expect(shareOf("thread-a")).toEqual({ memoryBytes: GiB, gpuUtilization: 0 });
    expect(shareOf("thread-p")).toEqual({
      memoryBytes: GiB,
      gpuMemoryBytes: 2 * GiB,
      gpuUtilization: 0,
    });
  });

  it("counts only what a thread alone holds while its agent shares a scope, and no agent memory without one", () => {
    const shareOf = threadShares({
      // A Codex app-server: its scope names no thread.
      agents: [{ threadId: undefined, pids: [20], memoryBytes: 3 * GiB }],
      programs: [
        { holders: ["thread-a"], pids: [40], memoryBytes: GiB, gpuMemoryBytes: 2 * GiB },
        { holders: ["thread-n"], pids: [41], memoryBytes: 2 * GiB, gpuMemoryBytes: GiB },
      ],
      heavyRuns: [
        // Launched, its cgroup not saved yet.
        { threadId: "thread-b", pids: undefined, memoryBytes: undefined },
        { threadId: "thread-r", pids: [60], memoryBytes: 3 * GiB },
      ],
      gpuMemoryByPid: new Map([[60, GiB]]),
      busyByPid: new Map([
        [40, 0.5],
        [41, 0.25],
      ]),
      cardCount: 1,
      threadScopes: new Map([
        ["thread-a", "shared"],
        ["thread-b", "shared"],
        ["thread-r", "shared"],
        ["thread-s", "shared"],
      ]),
    });
    expect(shareOf("thread-a")).toEqual({
      memoryBytes: GiB,
      gpuMemoryBytes: 2 * GiB,
      gpuUtilization: 0.5,
    });
    expect(shareOf("thread-r")).toEqual({
      memoryBytes: 3 * GiB,
      gpuMemoryBytes: GiB,
      gpuUtilization: 0,
    });
    // A held run of unknown size leaves memory unknown, never smaller.
    expect(shareOf("thread-b")).toEqual({});
    // Holding nothing, a shared-scope thread's memory is unknown, not 0 B.
    expect(shareOf("thread-s")).toEqual({ gpuMemoryBytes: 0, gpuUtilization: 0 });
    // No known scope, such as a provider without one: GPU use from its program only.
    expect(shareOf("thread-n")).toEqual({ gpuMemoryBytes: GiB, gpuUtilization: 0.25 });
  });
});

describe("ThreadLoad.read", () => {
  const machine: HostResourcesSnapshot = {
    sampledAt: 1,
    cpuUtilization: 0.5,
    cpuCount: 8,
    availableMemoryBytes: 4 * GiB,
    totalMemoryBytes: 16 * GiB,
  };
  const input = { threadId: ThreadId.make("thread-a") };
  const SCOPE = "/sys/fs/cgroup/t3.slice/agent-a.scope";

  /**
   * ThreadLoad on a fake NVIDIA machine where thread-a's agent scope holds `procs` and 1 GiB, and
   * nvidia-smi answers as told.
   */
  const threadLoadOn = Effect.fnUntraced(function* (options: {
    readonly nvidiaSmi: (args: ReadonlyArray<string>) => Effect.Effect<string, string>;
    readonly procs?: string;
    /** False leaves the heavy-run queue out, as when its state folder can't be opened. */
    readonly queue?: boolean;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-load-test-" });
    yield* fs.makeDirectory(path.join(root, "driver", "nvidia"), { recursive: true });
    yield* fs.writeFileString(path.join(root, "driver", "nvidia", "version"), "NVRM 580\n");
    const smiCalls: Array<ReadonlyArray<string>> = [];
    const gpus = Layer.effect(
      GpuMemory.GpuMemory,
      GpuMemory.make({
        procRoot: root,
        sysRoot: root,
        nvidiaSmi: (args) => Effect.suspend(() => (smiCalls.push(args), options.nvidiaSmi(args))),
      }),
    );
    const cgroupFiles = new Map([
      [`${SCOPE}/cgroup.procs`, options.procs ?? "10\n"],
      [`${SCOPE}/memory.stat`, `anon ${1 * GiB}\nshmem 0\n`],
    ]);
    const cgroups = FileSystem.FileSystem.of({
      ...fs,
      readFileString: (file, encoding) => {
        const text = cgroupFiles.get(file);
        return text === undefined ? fs.readFileString(file, encoding) : Effect.succeed(text);
      },
    });
    const layerThreadLoad = layer.pipe(
      // Only ThreadLoad reads the fake cgroup.
      Layer.provide(Layer.succeed(FileSystem.FileSystem, cgroups)),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(
            HostResources.HostResources,
            HostResources.HostResources.of({
              read: Effect.succeed(machine),
              pressure: Stream.empty,
              readPressure: Effect.die("not used"),
            }),
          ),
          Layer.effect(ProgramBudgets.ProgramBudgets, ProgramBudgets.make({ procRoot: root })),
          Layer.succeed(AgentScope.AgentScope, {
            ...AgentScope.AgentScope.defaultValue(),
            controlGroups: Effect.succeed({
              slice: "/t3.slice",
              scopes: [{ path: "/t3.slice/agent-a.scope", threadId: "thread-a", agent: "claude" }],
              threadScopes: new Map([["thread-a", "own" as const]]),
            }),
          }),
          options.queue === false ? Layer.empty : idleQueue(path.join(root, "queue")),
        ).pipe(Layer.provideMerge(gpus)),
      ),
    );
    const { read } = yield* Layer.build(layerThreadLoad).pipe(Effect.map(Context.get(ThreadLoad)));
    return { read, smiCalls };
  });

  const run = <A, E>(body: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
    body.pipe(Effect.scoped, Effect.provide(NodeServices.layer));

  /** `nvidia-smi -q -d PIDS` with thread-a's agent holding 512 MiB. */
  const PIDS =
    "Attached GPUs : 1\nGPU 00000000:01:00.0\n    Process ID : 10\n    Used GPU Memory : 512 MiB\n";

  it.effect(
    "answers with the machine alone while the GPU is slow, then with its last reading",
    () =>
      run(
        Effect.gen(function* () {
          const gpuAnswers = yield* Deferred.make<void>();
          const laterAnswers = yield* Deferred.make<void>();
          let readings = 0;
          const { read } = yield* threadLoadOn({
            // The card reading waits until the test lets it answer.
            nvidiaSmi: (args) =>
              args[0] === "pmon"
                ? Effect.succeed("")
                : args[0] === "-q"
                  ? Effect.succeed(PIDS)
                  : Effect.suspend(() => {
                      readings += 1;
                      return Deferred.await(readings === 1 ? gpuAnswers : laterAnswers);
                    }).pipe(Effect.as("GPU, 8192, 2048, 25\n")),
          });
          const first = yield* Effect.forkChild(read(input));
          yield* TestClock.adjust("2 seconds");
          expect(yield* Fiber.join(first)).toEqual(machine);
          yield* Deferred.succeed(gpuAnswers, undefined);
          expect(yield* read(input)).toEqual({
            ...machine,
            gpu: {
              names: ["GPU"],
              usedMemoryBytes: 2 * GiB,
              totalMemoryBytes: 8 * GiB,
              utilization: 0.25,
            },
            thread: { memoryBytes: 1 * GiB, gpuMemoryBytes: 512 * 1024 ** 2 },
          });
          // The first reading kept going rather than starting over.
          expect(readings).toBe(1);
          // Once that reading expires, a GPU that is always slow still shows, a reading behind.
          yield* TestClock.adjust("6 seconds");
          const later = yield* Effect.forkChild(read(input));
          yield* TestClock.adjust("2 seconds");
          expect((yield* Fiber.join(later)).gpu?.usedMemoryBytes).toBe(2 * GiB);
          expect(readings).toBe(2);
        }),
      ),
  );

  it.effect("reads no GPU while no thread could be given any of it", () =>
    run(
      Effect.gen(function* () {
        const { read, smiCalls } = yield* threadLoadOn({
          nvidiaSmi: () => Effect.die("not used"),
          procs: "",
        });
        // The thread's memory is still known.
        expect(yield* read(input)).toEqual({ ...machine, thread: { memoryBytes: 1 * GiB } });
        expect(smiCalls).toEqual([]);
      }),
    ),
  );

  it.effect("reads only the process list while no thread holds GPU memory", () =>
    run(
      Effect.gen(function* () {
        const { read, smiCalls } = yield* threadLoadOn({
          nvidiaSmi: (args) =>
            args[0] === "-q"
              ? Effect.succeed("Attached GPUs : 1\nGPU 00000000:01:00.0\n")
              : Effect.die("not used"),
        });
        expect(yield* read(input)).toEqual({ ...machine, thread: { memoryBytes: 1 * GiB } });
        expect(smiCalls).toEqual([["-q", "-d", "PIDS"]]);
      }),
    ),
  );

  it.effect("knows no thread's share without the heavy-run queue", () =>
    run(
      Effect.gen(function* () {
        const { read, smiCalls } = yield* threadLoadOn({
          nvidiaSmi: () => Effect.die("not used"),
          queue: false,
        });
        expect(yield* read(input)).toEqual({ ...machine, thread: {} });
        expect(smiCalls).toEqual([]);
      }),
    ),
  );

  it.effect("never reads the card less busy than its processes kept it", () =>
    run(
      Effect.gen(function* () {
        const { read } = yield* threadLoadOn({
          nvidiaSmi: (args) =>
            Effect.succeed(
              args[0] === "pmon"
                ? "# gpu pid type sm mem\n    0  10  C  40  5\n    0  99  C  20  5\n"
                : args[0] === "-q"
                  ? PIDS
                  : "GPU, 8192, 2048, 25\n",
            ),
        });
        const snapshot = yield* read(input);
        // Every process the card lists, not only this thread's.
        expect(snapshot.gpu?.utilization).toBeCloseTo(0.6);
        expect(snapshot.thread?.gpuUtilization).toBeCloseTo(0.4);
      }),
    ),
  );

  it.effect("leaves the GPU and the thread's GPU share out while a card is left out", () =>
    run(
      Effect.gen(function* () {
        const { read } = yield* threadLoadOn({
          nvidiaSmi: (args) =>
            Effect.succeed(
              args[0] === "pmon"
                ? "# gpu pid type sm mem\n    0  10  C  40  5\n    1  -  -  -  -\n"
                : args[0] === "-q"
                  ? PIDS
                  : "GPU, 8192, 2048, 25\nGPU, [N/A], [N/A], 0\n",
            ),
        });
        expect(yield* read(input)).toEqual({ ...machine, thread: { memoryBytes: 1 * GiB } });
      }),
    ),
  );
});
