import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { type HostResourcesSnapshot, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as GpuMemory from "../hostedProgram/gpuMemory.ts";
import * as ProgramBudgets from "../hostedProgram/ProgramBudgets.ts";
import * as HostResources from "./HostResources.ts";
import { ThreadLoad, layer, threadShares } from "./ThreadLoad.ts";

const GiB = 1024 ** 3;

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
    expect(shareOf("thread-d")).toEqual({ memoryBytes: 0, gpuMemoryBytes: 0, gpuUtilization: 0 });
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
    });
    expect(shareOf("thread-a")).toEqual({});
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

  it.effect(
    "answers with the machine alone while the GPU is slow, then with its last reading",
    () =>
      Effect.gen(function* () {
        const gpuAnswers = yield* Deferred.make<void>();
        const laterAnswers = yield* Deferred.make<void>();
        let readings = 0;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-load-test-" });
        yield* fs.makeDirectory(path.join(root, "driver", "nvidia"), { recursive: true });
        yield* fs.writeFileString(path.join(root, "driver", "nvidia", "version"), "NVRM 580\n");
        const gpus = Layer.effect(
          GpuMemory.GpuMemory,
          GpuMemory.make({
            procRoot: root,
            sysRoot: root,
            // The card reading waits until the test lets it answer.
            nvidiaSmi: (args) =>
              args[0] === "pmon"
                ? Effect.succeed("")
                : Effect.suspend(() => {
                    readings += 1;
                    return Deferred.await(readings === 1 ? gpuAnswers : laterAnswers);
                  }).pipe(Effect.as("GPU, 8192, 2048, 25\n")),
          }),
        );
        // No agent scopes here, so the machine's own files are never read.
        const threadLoad = layer.pipe(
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
            ).pipe(Layer.provideMerge(gpus)),
          ),
        );
        yield* Effect.gen(function* () {
          const { read } = yield* ThreadLoad;
          const input = { threadId: ThreadId.make("thread-a") };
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
          });
          // The first reading kept going rather than starting over.
          expect(readings).toBe(1);
          // Once that reading expires, a GPU that is always slow still shows, a reading behind.
          yield* TestClock.adjust("6 seconds");
          const later = yield* Effect.forkChild(read(input));
          yield* TestClock.adjust("2 seconds");
          expect((yield* Fiber.join(later)).gpu?.usedMemoryBytes).toBe(2 * GiB);
          expect(readings).toBe(2);
        }).pipe(Effect.provide(threadLoad));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
