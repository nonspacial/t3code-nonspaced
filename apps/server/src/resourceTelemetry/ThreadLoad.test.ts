import { describe, expect, it } from "@effect/vitest";

import { threadShares } from "./ThreadLoad.ts";

const GiB = 1024 ** 3;

describe("threadShares", () => {
  it("counts a thread's own agent, programs and runs, and nothing several threads share", () => {
    const shareOf = threadShares({
      agents: [
        { threadId: "thread-a", pids: [10, 11], memoryBytes: 1 * GiB },
        // A Codex app-server serving several threads.
        { threadId: undefined, pids: [20], memoryBytes: 3 * GiB },
        { threadId: "thread-b", pids: [30], memoryBytes: 2 * GiB },
      ],
      programs: [
        { holder: "thread-a", pids: [40], memoryBytes: 4 * GiB, gpuMemoryBytes: 6 * GiB },
        // One Blender two threads use counts to neither.
        { holder: "thread-a, thread-b", pids: [50], memoryBytes: 5 * GiB, gpuMemoryBytes: 1 * GiB },
      ],
      heavyRuns: [{ holder: "thread-a", usedBytes: 7 * GiB }],
      gpuMemoryByPid: new Map<number, number | null>([
        [11, 1 * GiB],
        [20, 2 * GiB],
        [30, null],
      ]),
      busyByPid: new Map([
        [11, 0.1],
        [40, 0.5],
        [50, 0.9],
      ]),
      cardCount: 2,
    });
    expect(shareOf("thread-a")).toEqual({
      memoryBytes: 12 * GiB,
      gpuMemoryBytes: 7 * GiB,
      // Of both cards' time.
      gpuUtilization: (0.1 + 0.5) / 2,
    });
    // A process the driver can't measure leaves GPU memory unknown, never smaller.
    expect(shareOf("thread-b")).toEqual({ memoryBytes: 2 * GiB, gpuUtilization: 0 });
    expect(shareOf("thread-c")).toEqual({ memoryBytes: 0, gpuMemoryBytes: 0, gpuUtilization: 0 });
  });
});
