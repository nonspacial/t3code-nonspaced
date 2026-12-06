import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as GpuMemory from "./gpuMemory.ts";

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

/** A fake machine: its /proc and /sys under one folder, NVIDIA's library and tool as told. */
const machine = Effect.fnUntraced(function* (options?: {
  readonly nvml?: GpuMemory.Nvml | string;
  readonly nvidiaSmi?: (args: ReadonlyArray<string>) => string | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-gpu-memory-test-" });
  const procRoot = path.join(root, "proc");
  const sysRoot = path.join(root, "sys");
  const write = (file: string, text: string) =>
    fs
      .makeDirectory(path.dirname(file), { recursive: true })
      .pipe(Effect.andThen(fs.writeFileString(file, text)));
  const smiCalls: Array<ReadonlyArray<string>> = [];
  let nvmlLoads = 0;
  const gpus = GpuMemory.make({
    procRoot,
    sysRoot,
    loadNvml: Effect.suspend(() => {
      nvmlLoads += 1;
      const nvml = options?.nvml ?? "libnvidia-ml.so.1 isn't installed";
      return typeof nvml === "string" ? Effect.fail(nvml) : Effect.succeed(nvml);
    }),
    nvidiaSmi: (args) =>
      Effect.suspend(() => {
        smiCalls.push(args);
        const answer = options?.nvidiaSmi?.(args);
        return answer === undefined ? Effect.fail("nvidia-smi: not found") : Effect.succeed(answer);
      }),
  });
  return {
    gpus: yield* gpus,
    smiCalls,
    nvmlLoads: () => nvmlLoads,
    /** A PCI GPU at `pdev` with its driver, as /sys/class/drm/cardN shows it. */
    card: Effect.fnUntraced(function* (
      card: string,
      pdev: string,
      driver: string,
      files: Record<string, string> = {},
    ) {
      const device = path.join(sysRoot, "devices", "pci0000:00", pdev);
      yield* write(path.join(device, "vendor"), "0x1002\n");
      for (const [name, text] of Object.entries(files)) yield* write(path.join(device, name), text);
      yield* fs.makeDirectory(path.join(sysRoot, "bus", "pci", "drivers", driver), {
        recursive: true,
      });
      yield* fs.symlink(path.join(sysRoot, "bus", "pci", "drivers", driver), `${device}/driver`);
      yield* fs.makeDirectory(path.join(sysRoot, "class", "drm", card), { recursive: true });
      yield* fs.symlink(device, path.join(sysRoot, "class", "drm", card, "device"));
    }),
    /** A connector or a virtual card, which isn't a GPU. */
    virtualCard: Effect.fnUntraced(function* (card: string) {
      yield* fs.makeDirectory(path.join(sysRoot, "class", "drm", card, "device"), {
        recursive: true,
      });
    }),
    nvidiaDriver: write(path.join(procRoot, "driver", "nvidia", "version"), "NVRM 580\n"),
    /** An open DRM file of `pid`, with its fdinfo. */
    drmClient: Effect.fnUntraced(function* (pid: number, fd: number, fdinfo: string) {
      yield* fs.makeDirectory(path.join(procRoot, String(pid), "fd"), { recursive: true });
      yield* fs.symlink("/dev/dri/renderD128", path.join(procRoot, String(pid), "fd", String(fd)));
      yield* write(path.join(procRoot, String(pid), "fdinfo", String(fd)), fdinfo);
    }),
    /** An open file that isn't a GPU's. */
    otherFile: Effect.fnUntraced(function* (pid: number, fd: number) {
      yield* fs.makeDirectory(path.join(procRoot, String(pid), "fd"), { recursive: true });
      yield* fs.symlink(
        "/home/user/scene.blend",
        path.join(procRoot, String(pid), "fd", String(fd)),
      );
      yield* write(path.join(procRoot, String(pid), "fdinfo", String(fd)), "pos:\t0\nflags:\t0\n");
    }),
  };
});

const run = <A, E>(
  body: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | import("effect/Scope").Scope>,
) => body.pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const nvml = (devices: ReadonlyArray<GpuMemory.NvmlDevice>): GpuMemory.Nvml & { calls: number } => {
  const fake = {
    calls: 0,
    devices: () => {
      fake.calls += 1;
      return devices;
    },
  };
  return fake;
};

describe("GpuMemory", () => {
  it.effect("reads NVIDIA cards and each process's use through NVML, loaded once", () =>
    run(
      Effect.gen(function* () {
        const library = nvml([
          {
            name: "NVIDIA GeForce RTX 4090",
            totalBytes: 24 * GiB,
            usedBytes: 7 * GiB,
            processes: [
              { pid: 100, usedBytes: 600 * MiB },
              // Listed as compute and graphics both: counted once.
              { pid: 100, usedBytes: 600 * MiB },
              { pid: 101, usedBytes: 40 * MiB },
              { pid: 999, usedBytes: 3 * GiB },
            ],
          },
        ]);
        const fake = yield* machine({ nvml: library });
        yield* fake.nvidiaDriver;
        yield* fake.card("card0", "0000:01:00.0", "nvidia");
        const first = yield* fake.gpus.read([100, 101, 102]);
        expect(first.gpus).toEqual([
          {
            name: "NVIDIA GeForce RTX 4090",
            source: "nvml",
            integrated: false,
            totalBytes: 24 * GiB,
            usedBytes: 7 * GiB,
          },
        ]);
        expect(first.byPid.get(100)).toBe(600 * MiB);
        expect(first.byPid.get(101)).toBe(40 * MiB);
        expect(first.byPid.has(102)).toBe(false);
        expect(first.byPid.has(999)).toBe(false);
        yield* fake.gpus.read([100]);
        expect(fake.nvmlLoads()).toBe(1);
        expect(fake.smiCalls).toEqual([]);
      }),
    ),
  );

  it.effect("falls back to nvidia-smi only when NVML can't be loaded, and says so", () =>
    run(
      Effect.gen(function* () {
        const fake = yield* machine({
          nvml: "Node's FFI isn't available in this runtime",
          nvidiaSmi: (args) =>
            args.some((arg) => arg.startsWith("--query-gpu"))
              ? "NVIDIA GeForce RTX 4090, 24564, 6614\n"
              : "4788, 347\n70670, 1271\n",
        });
        yield* fake.nvidiaDriver;
        const reading = yield* fake.gpus.read([70670]);
        expect(reading.gpus).toEqual([
          {
            name: "NVIDIA GeForce RTX 4090",
            source: "nvidiaSmi",
            integrated: false,
            totalBytes: 24564 * MiB,
            usedBytes: 6614 * MiB,
            unreadable:
              "NVML couldn't be loaded (Node's FFI isn't available in this runtime): read through nvidia-smi, which lists compute processes only.",
          },
        ]);
        expect(reading.byPid.get(70670)).toBe(1271 * MiB);
        // The library isn't tried again on every read.
        yield* fake.gpus.read([70670]);
        expect(fake.nvmlLoads()).toBe(1);
      }),
    ),
  );

  it.effect("states an NVIDIA card it can read through neither NVML nor nvidia-smi", () =>
    run(
      Effect.gen(function* () {
        const fake = yield* machine({ nvml: "libnvidia-ml.so.1 isn't installed" });
        yield* fake.nvidiaDriver;
        yield* fake.card("card0", "0000:01:00.0", "nvidia");
        const reading = yield* fake.gpus.read([100]);
        expect(reading.gpus).toEqual([
          {
            name: "NVIDIA GPU (card0)",
            integrated: false,
            unreadable:
              "NVML couldn't be loaded (libnvidia-ml.so.1 isn't installed) and nvidia-smi didn't answer: only system memory counts.",
          },
        ]);
        expect(reading.byPid.size).toBe(0);
      }),
    ),
  );

  it.effect("reads an AMD card's totals from sysfs and each process's VRAM from fdinfo", () =>
    run(
      Effect.gen(function* () {
        const fake = yield* machine();
        yield* fake.card("card0", "0000:03:00.0", "amdgpu", {
          mem_info_vram_total: `${16 * GiB}\n`,
          mem_info_vram_used: `${3 * GiB}\n`,
        });
        yield* fake.virtualCard("card1");
        // Newer amdgpu: resident VRAM; two files of one client count once.
        const client = [
          "drm-driver:\tamdgpu",
          "drm-pdev:\t0000:03:00.0",
          "drm-client-id:\t7",
          "drm-total-vram:\t900000 KiB",
          "drm-resident-vram:\t819200 KiB",
          "drm-total-gtt:\t2048 KiB",
          "",
        ].join("\n");
        yield* fake.drmClient(200, 5, client);
        yield* fake.drmClient(200, 6, client);
        yield* fake.otherFile(200, 3);
        // An older amdgpu says drm-memory-vram.
        yield* fake.drmClient(
          201,
          4,
          "drm-driver:\tamdgpu\ndrm-pdev:\t0000:03:00.0\ndrm-client-id:\t8\ndrm-memory-vram:\t1024 KiB\ndrm-memory-gtt:\t4096 KiB\n",
        );
        const reading = yield* fake.gpus.read([200, 201]);
        expect(reading.gpus).toEqual([
          {
            name: "AMD GPU (card0)",
            source: "drmFdinfo",
            integrated: false,
            totalBytes: 16 * GiB,
            usedBytes: 3 * GiB,
          },
        ]);
        expect(reading.byPid.get(200)).toBe(800 * MiB);
        expect(reading.byPid.get(201)).toBe(1 * MiB);
      }),
    ),
  );

  it.effect("counts an integrated GPU as system memory, never as a GPU budget", () =>
    run(
      Effect.gen(function* () {
        const fake = yield* machine();
        // Intel's integrated GPU always sits at 00:02.0; an AMD APU has only a small carve-out.
        yield* fake.card("card0", "0000:00:02.0", "i915");
        yield* fake.card("card1", "0000:c5:00.0", "amdgpu", {
          mem_info_vram_total: `${512 * MiB}\n`,
          mem_info_vram_used: `${300 * MiB}\n`,
        });
        yield* fake.drmClient(
          300,
          5,
          "drm-driver:\ti915\ndrm-pdev:\t0000:00:02.0\ndrm-client-id:\t3\ndrm-total-system0:\t500 MiB\ndrm-resident-system0:\t400 MiB\n",
        );
        const reading = yield* fake.gpus.read([300]);
        expect(reading.gpus).toEqual([
          { name: "Intel GPU (card0)", source: "drmFdinfo", integrated: true },
          { name: "AMD GPU (card1)", source: "drmFdinfo", integrated: true },
        ]);
        expect(reading.byPid.has(300)).toBe(false);
      }),
    ),
  );

  it.effect("reads a discrete Intel xe card's VRAM regions, summing its clients for use", () =>
    run(
      Effect.gen(function* () {
        const fake = yield* machine();
        yield* fake.card("card0", "0000:03:00.0", "xe", {
          "tile0/physical_vram_size_bytes": `${12 * GiB}\n`,
        });
        yield* fake.drmClient(
          400,
          5,
          "drm-driver:\txe\ndrm-pdev:\t0000:03:00.0\ndrm-client-id:\t11\ndrm-total-vram0:\t2 GiB\ndrm-resident-vram0:\t1 GiB\ndrm-total-gtt:\t64 MiB\n",
        );
        yield* fake.drmClient(
          401,
          5,
          "drm-driver:\txe\ndrm-pdev:\t0000:03:00.0\ndrm-client-id:\t12\ndrm-resident-vram0:\t512 MiB\n",
        );
        const sampled = yield* fake.gpus.read([400]);
        expect(sampled.byPid.get(400)).toBe(1 * GiB);
        // Totals come from sysfs; xe reports no card-wide use, so it is summed on request.
        expect(sampled.gpus).toEqual([
          {
            name: "Intel GPU (card0)",
            source: "drmFdinfo",
            integrated: false,
            totalBytes: 12 * GiB,
          },
        ]);
        const whole = yield* fake.gpus.read([400], { cardUse: true });
        expect(whole.gpus[0]?.usedBytes).toBe(1.5 * GiB);
      }),
    ),
  );

  it.effect(
    "says when a discrete i915 card's size can't be read, and still reads its clients",
    () =>
      run(
        Effect.gen(function* () {
          const fake = yield* machine();
          yield* fake.card("card0", "0000:03:00.0", "i915");
          yield* fake.card("card1", "0000:04:00.0", "nouveau");
          yield* fake.drmClient(
            500,
            5,
            "drm-driver:\ti915\ndrm-pdev:\t0000:03:00.0\ndrm-client-id:\t1\ndrm-resident-local0:\t256 MiB\n",
          );
          const reading = yield* fake.gpus.read([500]);
          expect(reading.gpus).toEqual([
            {
              name: "Intel GPU (card0)",
              source: "drmFdinfo",
              integrated: false,
              unreadable:
                "i915 doesn't report the card's memory size: only each program's use is read.",
            },
            {
              name: "card1 (nouveau)",
              integrated: false,
              unreadable: "T3 can't read nouveau's memory: only system memory counts.",
            },
          ]);
          expect(reading.byPid.get(500)).toBe(256 * MiB);
        }),
      ),
  );
});
