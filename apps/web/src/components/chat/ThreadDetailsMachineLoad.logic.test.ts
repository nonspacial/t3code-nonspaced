import type { HostGpuSnapshot } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { threadGpuLoad, usageSplit } from "./ThreadDetailsMachineLoad.logic";

const GiB = 1024 ** 3;
const gpu: HostGpuSnapshot = {
  names: ["NVIDIA GeForce RTX 4090"],
  usedMemoryBytes: 8 * GiB,
  totalMemoryBytes: 24 * GiB,
  utilization: 0.4,
};

describe("threadGpuLoad", () => {
  it("shows no GPU rows for a thread with nothing on the GPU", () => {
    expect(threadGpuLoad({ gpu })).toBeNull();
    expect(threadGpuLoad({ gpu, thread: { gpuMemoryBytes: 0, gpuUtilization: 0 } })).toBeNull();
  });

  it("shows the machine's GPU memory, with no split, where the thread's is unknown", () => {
    const load = threadGpuLoad({ gpu, thread: { gpuUtilization: 0.2 } });
    expect(load?.memory).toMatchObject({ mine: null, others: null, minePercent: null });
    expect(load?.memory.free).toBe(16 * GiB);
    // Unknown memory alone isn't use: an idle thread, or one whose shares can't be read, shows none.
    expect(threadGpuLoad({ gpu, thread: { gpuUtilization: 0 } })).toBeNull();
    expect(threadGpuLoad({ gpu, thread: {} })).toBeNull();
  });

  it("keeps a lead for a share under half a percent and a fractional busy share", () => {
    const load = threadGpuLoad({
      gpu: { ...gpu, utilization: 0.405 },
      thread: { gpuMemoryBytes: Math.round(0.003 * 24 * GiB), gpuUtilization: 0.004 },
    });
    expect(load?.memory.minePercent).toBeGreaterThan(0);
    expect(load?.busy?.minePercent).toBeGreaterThan(0);
    expect(load?.busy?.usedPercent).toBeCloseTo(40.5);
  });
});

describe("usageSplit", () => {
  it("gives the bar and its lead one scale, so a thread holding all used memory fills it", () => {
    const split = usageSplit(0.504 * 32 * GiB, 32 * GiB, 0.504 * 32 * GiB);
    expect(split?.minePercent).toBe(split?.usedPercent);
    expect(split?.usedPercent).toBeCloseTo(50.4);
  });
});
