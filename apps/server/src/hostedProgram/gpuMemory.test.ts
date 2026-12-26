import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as GpuMemory from "./gpuMemory.ts";

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

const PIDS = ["-q", "-d", "PIDS"];
const CARDS = "--query-gpu=name,memory.total,memory.used";

/** `nvidia-smi -q -d PIDS` as the driver prints it: graphics and compute, on two GPUs. */
const PIDS_OUTPUT = `
==============NVSMI LOG==============

Attached GPUs                                          : 2
GPU 00000000:65:00.0
    Processes
        GPU instance ID                   : N/A
        Compute instance ID               : N/A
        Process ID                        : 4788
            Type                          : C+G
            Name                          : /usr/bin/kwin_wayland --x11-display : 0
            Used GPU Memory               : 347 MiB
        GPU instance ID                   : N/A
        Compute instance ID               : N/A
        Process ID                        : 6520
            Type                          : G
            Name                          : /usr/bin/Xwayland
            Used GPU Memory               : 8 MiB
        GPU instance ID                   : N/A
        Compute instance ID               : N/A
        Process ID                        : 70670
            Type                          : C
            Name                          : /usr/bin/blender
            Used GPU Memory               : 1271 MiB
        GPU instance ID                   : N/A
        Compute instance ID               : N/A
        Process ID                        : 7000
            Type                          : G
            Name                          : /usr/bin/td
            Used GPU Memory               : N/A
GPU 00000000:66:00.0
    Processes
        GPU instance ID                   : N/A
        Compute instance ID               : N/A
        Process ID                        : 4788
            Type                          : G
            Name                          : /usr/bin/kwin_wayland
            Used GPU Memory               : 20 MiB
`;

/** A fake machine: its /proc and /sys under one folder, and nvidia-smi as told. */
const machine = Effect.fnUntraced(function* (options?: {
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
  // Opened again before the folder is removed.
  const fdMode = (dir: string, mode: number) =>
    Effect.acquireRelease(fs.chmod(dir, mode), () => fs.chmod(dir, 0o755).pipe(Effect.ignore));
  return {
    smiCalls,
    /** The reader, made once the machine's cards are in place, as the server makes it at start. */
    gpus: () =>
      GpuMemory.make({
        procRoot,
        sysRoot,
        nvidiaSmi: (args) =>
          Effect.suspend(() => {
            smiCalls.push(args);
            const answer = options?.nvidiaSmi?.(args);
            return answer === undefined
              ? Effect.fail("nvidia-smi: not found")
              : Effect.succeed(answer);
          }),
      }),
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
    /** The kernel has powered down the PCI device at `pdev`. */
    asleep: (pdev: string) =>
      write(
        path.join(sysRoot, "bus", "pci", "devices", pdev, "power", "runtime_status"),
        "suspended\n",
      ),
    /** A PCI device with no DRM card, as a GPU is without its DRM driver. */
    pciDevice: Effect.fnUntraced(function* (pdev: string, vendor: string, pciClass: string) {
      const device = path.join(sysRoot, "bus", "pci", "devices", pdev);
      yield* write(path.join(device, "vendor"), `${vendor}\n`);
      yield* write(path.join(device, "class"), `${pciClass}\n`);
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
    /** The fdinfo of `pid`'s open file `fd` can't be read, as when the kernel refuses it. */
    unreadableFdinfo: (pid: number, fd: number) =>
      fs.remove(path.join(procRoot, String(pid), "fdinfo", String(fd))),
    /** `pid`'s open files can't be listed, until the test ends. */
    unlisted: (pid: number) => fdMode(path.join(procRoot, String(pid), "fd"), 0o000),
    /** `pid`'s open files are listed, but what each is can't be read, until the test ends. */
    unnamed: (pid: number) => fdMode(path.join(procRoot, String(pid), "fd"), 0o444),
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

const run = <A, E>(body: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
  body.pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("GpuMemory", () => {
  it.effect(
    "reads NVIDIA's processes with one nvidia-smi call per reading, and its cards' totals, unknown where it says N/A",
    () =>
      run(
        Effect.gen(function* () {
          const fake = yield* machine({
            nvidiaSmi: (args) =>
              args.includes(CARDS)
                ? [
                    "NVIDIA GeForce RTX 4090, 24564, 6614",
                    "NVIDIA GeForce RTX 4090, 24564, 1000",
                    "NVIDIA RTX A2000, 12282, [N/A]",
                    "NVIDIA T400, [N/A], [N/A]",
                    "",
                  ].join("\n")
                : args.join(" ") === PIDS.join(" ")
                  ? PIDS_OUTPUT
                  : undefined,
          });
          yield* fake.nvidiaDriver;
          yield* fake.card("card0", "0000:01:00.0", "nvidia");
          const gpus = yield* fake.gpus();
          const used = yield* gpus.processes([70670, 4788, 6520, 7000, 5]);
          // Graphics-only clients (a viewport) count as compute ones do; one the driver can't
          // measure is unknown, never none.
          expect(used).toEqual(
            new Map([
              [4788, 347 * MiB + 20 * MiB],
              [6520, 8 * MiB],
              [70670, 1271 * MiB],
              [7000, null],
            ]),
          );
          expect(fake.smiCalls).toEqual([PIDS]);
          // Two of one model are told apart by Settings.
          expect(yield* gpus.cards).toEqual([
            {
              name: "NVIDIA GeForce RTX 4090",
              driver: "nvidia",
              source: "nvidiaSmi",
              integrated: false,
              totalBytes: 24564 * MiB,
              usedBytes: 6614 * MiB,
            },
            {
              name: "NVIDIA GeForce RTX 4090 #2",
              driver: "nvidia",
              source: "nvidiaSmi",
              integrated: false,
              totalBytes: 24564 * MiB,
              usedBytes: 1000 * MiB,
            },
            {
              name: "NVIDIA RTX A2000",
              driver: "nvidia",
              source: "nvidiaSmi",
              integrated: false,
              totalBytes: 12282 * MiB,
              unreadable: "cardUseUnknown",
            },
            {
              name: "NVIDIA T400",
              driver: "nvidia",
              source: "nvidiaSmi",
              integrated: false,
              unreadable: "cardSizeUnknown",
            },
          ]);
        }),
      ),
  );

  it.effect(
    "reads NVIDIA's load: each card's busy share, and each process's from pmon over every card",
    () =>
      run(
        Effect.gen(function* () {
          let pmon = [
            "# gpu         pid   type     sm    mem    enc    dec    jpg    ofa    command ",
            "# Idx           #    C/G      %      %      %      %      %      %    name ",
            "    0       4690   C+G      -      -      -      0      -      -    kwin_wayland   ",
            "    0      70670   C+G     15      4      -      -      -      -    blender        ",
            "    1      70670     C     40      9      -      -      -      -    blender        ",
            "    1          -     -      -      -      -      -      -      -    -              ",
            "",
          ].join("\n");
          let cards =
            "NVIDIA GeForce RTX 4090, 24564, 6614, 31\nNVIDIA RTX A2000, 12282, 100, [N/A]\n";
          const fake = yield* machine({
            nvidiaSmi: (args) =>
              args[0] === "pmon"
                ? pmon
                : args.includes("--query-gpu=name,memory.total,memory.used,utilization.gpu")
                  ? cards
                  : undefined,
          });
          yield* fake.nvidiaDriver;
          const gpus = yield* fake.gpus();
          // An idle process (`-`) kept no card busy, so it is left out, not unknown.
          expect(yield* gpus.load).toEqual({
            cards: [
              {
                name: "NVIDIA GeForce RTX 4090",
                totalBytes: 24564 * MiB,
                usedBytes: 6614 * MiB,
                busy: 0.31,
              },
              {
                name: "NVIDIA RTX A2000",
                totalBytes: 12282 * MiB,
                usedBytes: 100 * MiB,
                busy: null,
              },
            ],
            busyByPid: new Map([[70670, 0.15 + 0.4]]),
            omitted: false,
          });
          // A listing that leaves a card out would read that card's processes as idle: unknown.
          pmon = pmon
            .split("\n")
            .filter((line) => !/^\s+1\s/.test(line))
            .join("\n");
          expect((yield* gpus.load).busyByPid).toBeUndefined();
          // A listing cut short before its header is unknown, never idle.
          pmon = "";
          expect((yield* gpus.load).busyByPid).toBeUndefined();
          // A card whose memory can't be read is left out, and says so.
          cards = "NVIDIA GeForce RTX 4090, 24564, 6614, 31\nNVIDIA RTX A2000, [N/A], [N/A], 0\n";
          expect((yield* gpus.load).omitted).toBe(true);
        }),
      ),
  );

  it.effect("doesn't wake a sleeping card: no nvidia-smi or sysfs reads, nothing on it", () =>
    run(
      Effect.gen(function* () {
        const fake = yield* machine({ nvidiaSmi: () => "" });
        yield* fake.nvidiaDriver;
        yield* fake.card("card0", "0000:01:00.0", "nvidia");
        yield* fake.card("card1", "0000:03:00.0", "amdgpu", {
          mem_info_vram_total: `${8 * GiB}\n`,
          mem_info_vram_used: `${1 * GiB}\n`,
        });
        const gpus = yield* fake.gpus();
        yield* fake.asleep("0000:01:00.0");
        yield* fake.asleep("0000:03:00.0");
        // The amdgpu counters would read if asked; a sleeping card isn't asked.
        expect(yield* gpus.load).toEqual({ cards: [], omitted: false });
        expect(yield* gpus.processes([10])).toEqual(new Map());
        expect(fake.smiCalls).toEqual([]);
      }),
    ),
  );

  it.effect("doesn't wake a sleeping NVIDIA card found without nvidia_drm", () =>
    run(
      Effect.gen(function* () {
        const fake = yield* machine({ nvidiaSmi: () => "" });
        yield* fake.nvidiaDriver;
        // No DRM card: the GPU and its audio function are found on PCI alone.
        yield* fake.pciDevice("0000:01:00.0", "0x10de", "0x030000");
        yield* fake.pciDevice("0000:01:00.1", "0x10de", "0x040300");
        yield* fake.asleep("0000:01:00.0");
        const gpus = yield* fake.gpus();
        expect(yield* gpus.load).toEqual({ cards: [], omitted: false });
        expect(yield* gpus.processes([10])).toEqual(new Map());
        expect(fake.smiCalls).toEqual([]);
      }),
    ),
  );

  it.effect("reads a process record cut short before its memory as unknown", () =>
    run(
      Effect.gen(function* () {
        const fake = yield* machine({
          nvidiaSmi: () =>
            [
              "Attached GPUs : 1",
              "GPU 00000000:01:00.0",
              "    Process ID : 10",
              "    Process ID : 11",
              "        Used GPU Memory : 5 MiB",
              "    Process ID : 12",
              "",
            ].join("\n"),
        });
        yield* fake.nvidiaDriver;
        const gpus = yield* fake.gpus();
        expect(yield* gpus.processes([10, 11, 12])).toEqual(
          new Map([
            [10, null],
            [11, 5 * MiB],
            [12, null],
          ]),
        );
      }),
    ),
  );

  it.effect("states an NVIDIA card nvidia-smi can't read, and reads no processes from it", () =>
    run(
      Effect.gen(function* () {
        const fake = yield* machine();
        yield* fake.nvidiaDriver;
        yield* fake.card("card0", "0000:01:00.0", "nvidia");
        const gpus = yield* fake.gpus();
        expect(yield* gpus.cards).toEqual([
          {
            name: "NVIDIA GPU (card0)",
            driver: "nvidia",
            integrated: false,
            unreadable: "nvidiaSmiFailed",
          },
        ]);
        expect(yield* gpus.processes([100])).toBeUndefined();
      }),
    ),
  );

  it.effect("reads an nvidia-smi that answers nothing whole as unknown, never as none", () =>
    run(
      Effect.gen(function* () {
        // It ran, but printed no process listing, or no card: an incomplete probe.
        const fake = yield* machine({ nvidiaSmi: () => "" });
        yield* fake.nvidiaDriver;
        yield* fake.card("card0", "0000:01:00.0", "nvidia");
        const gpus = yield* fake.gpus();
        expect(yield* gpus.processes([100, 200])).toBeUndefined();
        expect(yield* gpus.cards).toEqual([
          {
            name: "NVIDIA GPU (card0)",
            driver: "nvidia",
            integrated: false,
            unreadable: "nvidiaSmiFailed",
          },
        ]);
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
        const gpus = yield* fake.gpus();
        expect(yield* gpus.cards).toEqual([
          {
            name: "AMD GPU (card0)",
            driver: "amdgpu",
            source: "drmFdinfo",
            integrated: false,
            totalBytes: 16 * GiB,
            usedBytes: 3 * GiB,
            note: "integratedByVramSize",
          },
        ]);
        expect(yield* gpus.processes([200, 201])).toEqual(
          new Map([
            [200, 800 * MiB],
            [201, 1 * MiB],
          ]),
        );
        expect(fake.smiCalls).toEqual([]);
      }),
    ),
  );

  it.effect(
    "reads a discrete card's client with no readable VRAM counter as unknown, never zero",
    () =>
      run(
        Effect.gen(function* () {
          const fake = yield* machine();
          yield* fake.card("card0", "0000:03:00.0", "amdgpu", {
            mem_info_vram_total: `${16 * GiB}\n`,
            mem_info_vram_used: `${3 * GiB}\n`,
          });
          const amd = "drm-driver:\tamdgpu\ndrm-pdev:\t0000:03:00.0\n";
          // No VRAM counter at all, and one the driver wrote that can't be read.
          yield* fake.drmClient(600, 5, `${amd}drm-client-id:\t1\ndrm-total-gtt:\t4096 KiB\n`);
          yield* fake.drmClient(601, 5, `${amd}drm-client-id:\t2\ndrm-resident-vram:\tlots\n`);
          // An explicit zero is measured.
          yield* fake.drmClient(602, 5, `${amd}drm-client-id:\t3\ndrm-resident-vram:\t0 KiB\n`);
          // A live process whose DRM file's fdinfo can't be read.
          yield* fake.drmClient(603, 5, `${amd}drm-client-id:\t4\ndrm-resident-vram:\t1024 KiB\n`);
          yield* fake.unreadableFdinfo(603, 5);
          // Processes whose open files the kernel won't list, or won't name.
          yield* fake.drmClient(604, 5, `${amd}drm-client-id:\t5\ndrm-resident-vram:\t1024 KiB\n`);
          yield* fake.drmClient(605, 5, `${amd}drm-client-id:\t6\ndrm-resident-vram:\t1024 KiB\n`);
          yield* fake.unlisted(604);
          yield* fake.unnamed(605);
          // One closed its file mid-walk: what it still holds counts.
          yield* fake.drmClient(606, 5, `${amd}drm-client-id:\t7\ndrm-resident-vram:\t1024 KiB\n`);
          yield* fake.drmClient(606, 6, `${amd}drm-client-id:\t8\ndrm-resident-vram:\t1024 KiB\n`);
          const fs = yield* FileSystem.FileSystem;
          const gpus = yield* fake.gpus().pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              readLink: (link) =>
                link.endsWith("/606/fd/6")
                  ? Effect.fail(
                      PlatformError.systemError({
                        _tag: "NotFound",
                        module: "FileSystem",
                        method: "readLink",
                        pathOrDescriptor: link,
                      }),
                    )
                  : fs.readLink(link),
            }),
          );
          expect(yield* gpus.processes([600, 601, 602, 603, 604, 605, 606])).toEqual(
            new Map([
              [600, null],
              [601, null],
              [602, 0],
              [603, null],
              [604, null],
              [605, null],
              [606, 1024 * 1024],
            ]),
          );
        }),
      ),
  );

  it.effect("counts an integrated GPU as system memory, never as a GPU budget", () =>
    run(
      Effect.gen(function* () {
        const fake = yield* machine();
        // Intel's integrated GPU always sits at 00:02.0; this AMD one says only its size.
        yield* fake.card("card0", "0000:00:02.0", "i915");
        yield* fake.card("card1", "0000:c5:00.0", "amdgpu", {
          mem_info_vram_total: `${512 * MiB}\n`,
          mem_info_vram_used: `${300 * MiB}\n`,
        });
        yield* fake.drmClient(
          300,
          5,
          "drm-driver:\ti915\ndrm-pdev:\t0000:00:02.0\ndrm-client-id:\t3\ndrm-resident-system0:\t400 MiB\n",
        );
        const gpus = yield* fake.gpus();
        expect(yield* gpus.cards).toEqual([
          { name: "Intel GPU (card0)", driver: "i915", source: "drmFdinfo", integrated: true },
          {
            name: "AMD GPU (card1)",
            driver: "amdgpu",
            source: "drmFdinfo",
            integrated: true,
            reserved: { totalBytes: 512 * MiB, usedBytes: 300 * MiB },
            note: "integratedByVramSize",
          },
        ]);
        // Nothing to read: system memory already counts it.
        expect(yield* gpus.processes([300])).toBeUndefined();
      }),
    ),
  );

  it.effect(
    "tells an APU from an AMD graphics card by the files amdgpu publishes, without reading them",
    () =>
      run(
        Effect.gen(function* () {
          const fake = yield* machine();
          const sizes = (vram: number, vramUsed: number, gtt: number, gttUsed: number) => ({
            mem_info_vram_total: `${vram}\n`,
            mem_info_vram_used: `${vramUsed}\n`,
            mem_info_gtt_total: `${gtt}\n`,
            mem_info_gtt_used: `${gttUsed}\n`,
          });
          // Kernel 7.0+ gives an APU a `uma` folder; older ones hide `mem_busy_percent` on it.
          yield* fake.card("card0", "0000:c5:00.0", "amdgpu", {
            ...sizes(4 * GiB, 1 * GiB, 14 * GiB, 2 * GiB),
            device: "0x1586\n",
            "uma/carveout": "0\n",
            gpu_busy_percent: "3\n",
          });
          yield* fake.card("card1", "0000:c6:00.0", "amdgpu", {
            ...sizes(96 * GiB, 10 * GiB, 16 * GiB, 0),
            device: "0x1586\n",
            gpu_busy_percent: "3\n",
          });
          // Graphics cards publish both, whatever their size.
          for (const [card, pdev, vram] of [
            ["card2", "0000:03:00.0", 4 * GiB],
            ["card3", "0000:04:00.0", 96 * GiB],
          ] as const) {
            yield* fake.card(card, pdev, "amdgpu", {
              ...sizes(vram, 1 * GiB, 16 * GiB, 0),
              gpu_busy_percent: "3\n",
              mem_busy_percent: "1\n",
            });
          }
          // Vega 10 hides `mem_busy_percent` as an APU does.
          yield* fake.card("card4", "0000:05:00.0", "amdgpu", {
            ...sizes(8 * GiB, 1 * GiB, 16 * GiB, 0),
            device: "0x687f\n",
            gpu_busy_percent: "3\n",
          });
          const fs = yield* FileSystem.FileSystem;
          const reads: Array<string> = [];
          const gpus = yield* fake.gpus().pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              readFileString: (file, encoding) => {
                reads.push(file);
                return fs.readFileString(file, encoding);
              },
            }),
          );
          const amd = { driver: "amdgpu", source: "drmFdinfo" } as const;
          expect(yield* gpus.cards).toEqual([
            {
              ...amd,
              name: "AMD GPU (card0)",
              integrated: true,
              reserved: { totalBytes: 4 * GiB, usedBytes: 1 * GiB },
              borrowable: { totalBytes: 14 * GiB, usedBytes: 2 * GiB },
            },
            {
              ...amd,
              name: "AMD GPU (card1)",
              integrated: true,
              reserved: { totalBytes: 96 * GiB, usedBytes: 10 * GiB },
              borrowable: { totalBytes: 16 * GiB, usedBytes: 0 },
            },
            {
              ...amd,
              name: "AMD GPU (card2)",
              integrated: false,
              totalBytes: 4 * GiB,
              usedBytes: 1 * GiB,
            },
            {
              ...amd,
              name: "AMD GPU (card3)",
              integrated: false,
              totalBytes: 96 * GiB,
              usedBytes: 1 * GiB,
            },
            {
              ...amd,
              name: "AMD GPU (card4)",
              integrated: false,
              totalBytes: 8 * GiB,
              usedBytes: 1 * GiB,
            },
          ]);
          // Reading a busy file wakes a sleeping card; only whether it exists is asked.
          expect(reads.filter((file) => file.endsWith("busy_percent"))).toEqual([]);
          // An APU beside a graphics card: the card's check stands.
          expect(yield* gpus.unified).toBeUndefined();
          expect(yield* gpus.unifiedProcesses([1])).toBeUndefined();
        }),
      ),
  );

  it.effect("says a machine is unified only when every GPU on it is integrated", () =>
    run(
      Effect.gen(function* () {
        const apu = yield* machine();
        yield* apu.card("card0", "0000:c5:00.0", "amdgpu", {
          mem_info_vram_total: `${4 * GiB}\n`,
          mem_info_vram_used: `${1 * GiB}\n`,
          mem_info_gtt_total: `${14 * GiB}\n`,
          mem_info_gtt_used: `${2 * GiB}\n`,
          device: "0x15bf\n",
          gpu_busy_percent: "3\n",
        });
        expect(yield* (yield* apu.gpus()).unified).toEqual([
          {
            reserved: { totalBytes: 4 * GiB, usedBytes: 1 * GiB },
            borrowable: { totalBytes: 14 * GiB, usedBytes: 2 * GiB },
          },
        ]);
        const intel = yield* machine();
        yield* intel.card("card0", "0000:00:02.0", "i915");
        expect(yield* (yield* intel.gpus()).unified).toEqual([]);
        // A GPU T3 can't classify counts as a card.
        const unknown = yield* machine();
        yield* unknown.card("card0", "0000:00:02.0", "i915");
        yield* unknown.card("card1", "0000:01:00.0", "nouveau");
        expect(yield* (yield* unknown.gpus()).unified).toBeUndefined();
        const none = yield* machine();
        yield* none.virtualCard("card0");
        expect(yield* (yield* none.gpus()).unified).toBeUndefined();
      }),
    ),
  );

  it.effect(
    "settles an NVIDIA GPU with no total and no use as integrated once nvidia-smi answers",
    () =>
      run(
        Effect.gen(function* () {
          let answer: string | undefined;
          const fake = yield* machine({
            nvidiaSmi: (args) => (args.includes(CARDS) ? answer : undefined),
          });
          yield* fake.nvidiaDriver;
          yield* fake.card("card0", "000f:01:00.0", "nvidia");
          const gpus = yield* fake.gpus();
          const failed = {
            name: "NVIDIA GPU (card0)",
            driver: "nvidia",
            unreadable: "nvidiaSmiFailed",
          } as const;
          // A failed or empty nvidia-smi can't be read, and settles nothing.
          expect(yield* gpus.cards).toEqual([{ ...failed, integrated: false }]);
          expect(yield* gpus.unified).toBeUndefined();
          answer = "";
          expect(yield* gpus.cards).toEqual([{ ...failed, integrated: false }]);
          expect(yield* gpus.unified).toBeUndefined();
          // Nor does an error in a figure's place, on any GPU: only the driver's "no figure" does.
          for (const error of [
            "[Unknown Error]",
            "[GPU is lost]",
            "[Insufficient Permissions]",
            "",
          ]) {
            for (const row of [`${error}, ${error}`, `[N/A], ${error}`, `${error}, [N/A]`]) {
              answer = `NVIDIA GB10, [N/A], [N/A]\nNVIDIA GB10, ${row}\n`;
              expect((yield* gpus.cards).map((gpu) => gpu.integrated)).toEqual([false, false]);
              expect(yield* gpus.unified).toBeUndefined();
            }
          }
          // A DGX Spark.
          answer = "NVIDIA GB10, [N/A], Not Supported\nNVIDIA GB10, n/a, [NOT SUPPORTED]\n";
          expect((yield* gpus.cards).map((gpu) => gpu.integrated)).toEqual([true, true]);
          answer = "NVIDIA GB10, [N/A], [N/A]\n";
          expect(yield* gpus.cards).toEqual([
            { name: "NVIDIA GB10", driver: "nvidia", source: "nvidiaSmi", integrated: true },
          ]);
          expect(yield* gpus.unified).toEqual([]);
          // A later failure doesn't make it a card.
          answer = undefined;
          expect(yield* gpus.unified).toEqual([]);
          expect(yield* gpus.cards).toEqual([{ ...failed, integrated: true }]);

          // Until it settles, the queue's own reads ask at most once a minute.
          const unsettled = yield* fake.gpus();
          const asked = () => fake.smiCalls.filter((args) => args.includes(CARDS)).length;
          const before = asked();
          expect(yield* unsettled.unified).toBeUndefined();
          answer = "NVIDIA GB10, [N/A], [N/A]\n";
          yield* TestClock.adjust("59 seconds");
          expect(yield* unsettled.unified).toBeUndefined();
          expect(yield* unsettled.unifiedProcesses([1])).toBeUndefined();
          expect(asked()).toBe(before + 1);
          yield* TestClock.adjust("1 second");
          expect(yield* unsettled.unified).toEqual([]);
          expect(yield* unsettled.unifiedProcesses([1])).toEqual(new Map([[1, null]]));
          expect(asked()).toBe(before + 2);
        }),
      ),
  );

  it.effect(
    "says a machine with an NVIDIA card isn't unified without asking nvidia-smi again or waking it",
    () =>
      run(
        Effect.gen(function* () {
          const fake = yield* machine({
            nvidiaSmi: (args) =>
              args.includes(CARDS) ? "NVIDIA GeForce RTX 4090, 24564, 6614\n" : undefined,
          });
          yield* fake.nvidiaDriver;
          yield* fake.card("card0", "0000:01:00.0", "nvidia");
          const gpus = yield* fake.gpus();
          yield* fake.asleep("0000:01:00.0");
          // Asleep and never read: unknown, so a card, and left asleep.
          expect(yield* gpus.unified).toBeUndefined();
          expect(fake.smiCalls).toEqual([]);
          yield* gpus.cards;
          expect(yield* gpus.unified).toBeUndefined();
          expect(yield* gpus.unified).toBeUndefined();
          expect(fake.smiCalls).toHaveLength(1);
        }),
      ),
  );

  it.effect(
    "reads each process's GPU memory on a unified machine, reserved and shared, each client once",
    () =>
      run(
        Effect.gen(function* () {
          const amd = yield* machine();
          yield* amd.card("card0", "0000:c5:00.0", "amdgpu", {
            "uma/carveout": "0\n",
            mem_info_vram_total: `${4 * GiB}\n`,
          });
          const apu = "drm-driver:\tamdgpu\ndrm-pdev:\t0000:c5:00.0\n";
          const client = [
            `${apu}drm-client-id:\t7`,
            "drm-total-vram:\t2097152 KiB",
            "drm-resident-vram:\t1048576 KiB",
            "drm-total-gtt:\t4194304 KiB",
            "drm-resident-gtt:\t3145728 KiB",
            "drm-resident-cpu:\t524288 KiB",
            "drm-shared-gtt:\t1024 KiB",
            "",
          ].join("\n");
          yield* amd.drmClient(700, 5, client);
          yield* amd.drmClient(700, 6, client);
          // An older amdgpu says drm-memory-*.
          yield* amd.drmClient(
            701,
            4,
            `${apu}drm-client-id:\t8\ndrm-memory-vram:\t1024 KiB\ndrm-memory-gtt:\t4096 KiB\ndrm-memory-cpu:\t0 KiB\n`,
          );
          yield* amd.drmClient(702, 4, `${apu}drm-client-id:\t9\ndrm-resident-gtt:\t1024 KiB\n`);
          yield* amd.unreadableFdinfo(702, 4);
          yield* amd.drmClient(703, 4, `${apu}drm-client-id:\t10\ndrm-engine-gfx:\t100 ns\n`);
          yield* amd.otherFile(704, 3);
          expect(yield* (yield* amd.gpus()).unifiedProcesses([700, 701, 702, 703, 704])).toEqual(
            new Map([
              [700, { reservedBytes: 1 * GiB, sharedBytes: 3 * GiB + 512 * MiB }],
              [701, { reservedBytes: 1 * MiB, sharedBytes: 4 * MiB }],
              [702, null],
              [703, null],
            ]),
          );
          expect(amd.smiCalls).toEqual([]);

          const xe = yield* machine();
          yield* xe.card("card0", "0000:00:02.0", "xe");
          yield* xe.drmClient(
            710,
            5,
            "drm-driver:\txe\ndrm-pdev:\t0000:00:02.0\ndrm-client-id:\t1\ndrm-total-system:\t600 MiB\ndrm-resident-system:\t500 MiB\ndrm-total-gtt:\t64 MiB\ndrm-total-stolen:\t8 MiB\ndrm-cycles-rcs:\t28257900\ndrm-total-cycles-rcs:\t7655183225\n",
          );
          expect(yield* (yield* xe.gpus()).unifiedProcesses([710])).toEqual(
            new Map([[710, { reservedBytes: 0, sharedBytes: 572 * MiB }]]),
          );

          const i915 = yield* machine();
          yield* i915.card("card0", "0000:00:02.0", "i915");
          yield* i915.drmClient(
            720,
            5,
            "drm-driver:\ti915\ndrm-pdev:\t0000:00:02.0\ndrm-client-id:\t1\ndrm-resident-system0:\t400 MiB\ndrm-total-stolen-system0:\t32 MiB\n",
          );
          expect(yield* (yield* i915.gpus()).unifiedProcesses([720])).toEqual(
            new Map([[720, { reservedBytes: 0, sharedBytes: 432 * MiB }]]),
          );

          // A DGX Spark: nvidia-smi's figure is all shared, and one it can't give is unknown.
          let pidsAnswer: string | undefined = [
            "Attached GPUs : 1",
            "GPU 0000000F:01:00.0",
            "    Process ID : 800",
            "        Used GPU Memory : 1271 MiB",
            "    Process ID : 801",
            "        Used GPU Memory : N/A",
            "",
          ].join("\n");
          const spark = yield* machine({
            nvidiaSmi: (args) =>
              args.includes(CARDS)
                ? "NVIDIA GB10, [N/A], [N/A]\n"
                : args.join(" ") === PIDS.join(" ")
                  ? pidsAnswer
                  : undefined,
          });
          yield* spark.nvidiaDriver;
          yield* spark.card("card0", "000f:01:00.0", "nvidia");
          const sparkGpus = yield* spark.gpus();
          expect(yield* sparkGpus.unifiedProcesses([800, 801, 5])).toEqual(
            new Map([
              [800, { reservedBytes: 0, sharedBytes: 1271 * MiB }],
              [801, null],
            ]),
          );
          pidsAnswer = undefined;
          expect(yield* sparkGpus.unifiedProcesses([800, 5])).toEqual(
            new Map([
              [800, null],
              [5, null],
            ]),
          );
        }),
      ),
  );

  it.effect("reads a discrete Intel xe card's VRAM size, saying its use isn't reported", () =>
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
        const gpus = yield* fake.gpus();
        expect(yield* gpus.processes([400])).toEqual(new Map([[400, 1 * GiB]]));
        expect(yield* gpus.cards).toEqual([
          {
            name: "Intel GPU (card0)",
            driver: "xe",
            source: "drmFdinfo",
            integrated: false,
            totalBytes: 12 * GiB,
            unreadable: "cardUseUnknown",
          },
        ]);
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
          const gpus = yield* fake.gpus();
          expect(yield* gpus.cards).toEqual([
            {
              name: "Intel GPU (card0)",
              driver: "i915",
              source: "drmFdinfo",
              integrated: false,
              unreadable: "cardSizeUnknown",
            },
            {
              name: "card1 (nouveau)",
              driver: "nouveau",
              integrated: false,
              unreadable: "driverUnsupported",
            },
          ]);
          expect(yield* gpus.processes([500])).toEqual(new Map([[500, 256 * MiB]]));
        }),
      ),
  );
});
