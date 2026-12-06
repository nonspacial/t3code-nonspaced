import type { HostedProgramGpu } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { loadNvml } from "./nvml.ts";

/** One NVIDIA GPU, as NVML reports it. */
export interface NvmlDevice {
  readonly name: string;
  readonly totalBytes: number;
  readonly usedBytes: number;
  /** Compute and graphics processes, a process in both listed twice. */
  readonly processes: ReadonlyArray<{ readonly pid: number; readonly usedBytes: number }>;
}

/** NVIDIA's management library, loaded. `devices` throws when the driver can't answer. */
export interface Nvml {
  readonly devices: () => ReadonlyArray<NvmlDevice>;
}

export interface GpuSettings {
  readonly procRoot: string;
  readonly sysRoot: string;
  /** Fails with why it can't be loaded. */
  readonly loadNvml: Effect.Effect<Nvml, string>;
  /** nvidia-smi's output for `args`; fails when it can't run. */
  readonly nvidiaSmi: (args: ReadonlyArray<string>) => Effect.Effect<string, string>;
}

export interface GpuReading {
  readonly gpus: ReadonlyArray<HostedProgramGpu>;
  /** Dedicated GPU memory each asked-for process holds; integrated GPUs' use is system memory. */
  readonly byPid: ReadonlyMap<number, number>;
}

/** Every GPU's memory on the machine, and what given processes hold of it. */
export class GpuMemory extends Context.Service<
  GpuMemory,
  {
    /**
     * `cardUse` also sums every process's use of cards that don't report their own (Intel xe):
     * a scan of the whole machine, for an admission or Settings, never for sampling.
     */
    readonly read: (
      pids: ReadonlyArray<number>,
      options?: { readonly cardUse?: boolean },
    ) => Effect.Effect<GpuReading>;
  }
>()("t3/hostedBlender/GpuMemory") {}

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;
// An APU's carve-out; the driver overflows it into system memory, so it isn't a budget of its own.
const APU_CARVE_OUT_BYTES = 2 * GiB;
// Intel's integrated GPU is always this PCI function; its discrete cards never are.
const INTEL_INTEGRATED_PDEV = /^[0-9a-f]{4}:00:02\.0$/i;

const UNITS: Record<string, number> = { "": 1, KiB: 1024, MiB, GiB };

/** `drm-*` keys of an fdinfo file, by name. */
const fdinfoFields = (text: string) => {
  const fields = new Map<string, string>();
  for (const line of text.split("\n")) {
    const match = /^(drm-[\w-]+):\s*(.*)$/.exec(line);
    if (match !== null) fields.set(match[1]!, match[2]!.trim());
  }
  return fields;
};

const sizeOf = (value: string) => {
  const match = /^(\d+)\s*(KiB|MiB|GiB)?$/.exec(value);
  return match === null ? undefined : Number(match[1]) * UNITS[match[2] ?? ""]!;
};

/**
 * A client's dedicated memory: amdgpu's `vram`, i915's `localN`, xe's `vramN`. Resident when the
 * driver says, else amdgpu's older `drm-memory-*`, else everything it allocated there.
 */
const dedicatedBytes = (fields: ReadonlyMap<string, string>) => {
  const byRegion = new Map<string, number>();
  for (const kind of ["resident", "memory", "total"]) {
    for (const [key, value] of fields) {
      const region = new RegExp(`^drm-${kind}-((?:vram|local)\\d*)$`).exec(key)?.[1];
      if (region === undefined || byRegion.has(region)) continue;
      const bytes = sizeOf(value);
      if (bytes !== undefined) byRegion.set(region, bytes);
    }
  }
  return [...byRegion.values()].reduce((sum, bytes) => sum + bytes, 0);
};

interface DrmCard {
  readonly card: string;
  readonly pdev: string;
  readonly driver: string;
}

const VENDOR_NAMES: Record<string, string> = {
  amdgpu: "AMD",
  i915: "Intel",
  xe: "Intel",
  nvidia: "NVIDIA",
};
const cardName = (card: DrmCard) =>
  VENDOR_NAMES[card.driver] === undefined
    ? `${card.card} (${card.driver})`
    : `${VENDOR_NAMES[card.driver]} GPU (${card.card})`;

interface NvidiaReading {
  readonly gpus: ReadonlyArray<HostedProgramGpu>;
  readonly byPid: ReadonlyMap<number, number>;
}

export const make = Effect.fn("GpuMemory.make")(function* (settings: GpuSettings) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { procRoot, sysRoot } = settings;
  const readText = (file: string) =>
    fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => undefined));
  const readNumber = (file: string) =>
    readText(file).pipe(
      Effect.map((text) => {
        const value = text === undefined ? Number.NaN : Number(text.trim());
        return Number.isSafeInteger(value) ? value : undefined;
      }),
    );

  // NVML is loaded once: a failed load says why for the server's life.
  let nvml: { readonly loaded: Nvml } | { readonly why: string } | undefined;
  const nvmlLoaded = Effect.gen(function* () {
    if (nvml === undefined) {
      nvml = yield* settings.loadNvml.pipe(
        Effect.map((loaded) => ({ loaded })),
        Effect.catch((why) => Effect.succeed({ why })),
      );
    }
    return nvml;
  });

  const drmCards = Effect.gen(function* () {
    const drm = path.join(sysRoot, "class", "drm");
    const entries = yield* fileSystem.readDirectory(drm).pipe(Effect.orElseSucceed(() => []));
    const cards = yield* Effect.forEach(
      entries.filter((entry) => /^card\d+$/.test(entry)).toSorted(),
      (card) =>
        Effect.gen(function* () {
          const device = path.join(drm, card, "device");
          // Only a PCI GPU has a vendor; a virtual display's card doesn't.
          if ((yield* readText(path.join(device, "vendor"))) === undefined) return undefined;
          const driver = yield* fileSystem
            .readLink(path.join(device, "driver"))
            .pipe(Effect.orElseSucceed(() => undefined));
          const pdev = yield* fileSystem
            .readLink(device)
            .pipe(Effect.orElseSucceed(() => undefined));
          if (driver === undefined || pdev === undefined) return undefined;
          return { card, pdev: path.basename(pdev), driver: path.basename(driver) };
        }),
    );
    return cards.filter((card) => card !== undefined);
  });

  const nvidiaPresent = (cards: ReadonlyArray<DrmCard>) =>
    cards.some((card) => card.driver === "nvidia")
      ? Effect.succeed(true)
      : fileSystem
          .exists(path.join(procRoot, "driver", "nvidia", "version"))
          .pipe(Effect.orElseSucceed(() => false));

  const fromNvml = (loaded: Nvml): NvidiaReading | string => {
    let devices: ReadonlyArray<NvmlDevice>;
    try {
      devices = loaded.devices();
    } catch (cause) {
      return cause instanceof Error ? cause.message : String(cause);
    }
    const byPid = new Map<number, number>();
    for (const device of devices) {
      // Each device lists a process once per kind; its use on different devices adds up.
      const onDevice = new Map<number, number>();
      for (const process of device.processes) {
        onDevice.set(process.pid, Math.max(onDevice.get(process.pid) ?? 0, process.usedBytes));
      }
      for (const [pid, bytes] of onDevice) byPid.set(pid, (byPid.get(pid) ?? 0) + bytes);
    }
    return {
      gpus: devices.map((device) => ({
        name: device.name,
        source: "nvml" as const,
        integrated: false,
        totalBytes: device.totalBytes,
        usedBytes: device.usedBytes,
      })),
      byPid,
    };
  };

  const fromNvidiaSmi = Effect.fn("GpuMemory.nvidiaSmi")(function* (why: string) {
    const cards = yield* settings.nvidiaSmi([
      "--query-gpu=name,memory.total,memory.used",
      "--format=csv,noheader,nounits",
    ]);
    const apps = yield* settings.nvidiaSmi([
      "--query-compute-apps=pid,used_memory",
      "--format=csv,noheader,nounits",
    ]);
    const byPid = new Map<number, number>();
    for (const line of apps.split("\n")) {
      const [pid, used] = line.split(",").map((field) => Number(field.trim()));
      if (pid === undefined || used === undefined || !Number.isSafeInteger(pid)) continue;
      if (!Number.isFinite(used)) continue;
      byPid.set(pid, (byPid.get(pid) ?? 0) + used * MiB);
    }
    const gpus = cards
      .split("\n")
      .map((line) => line.split(",").map((field) => field.trim()))
      .filter((fields) => fields.length === 3 && fields[0] !== "")
      .map(([name, total, used]) => ({
        name: name!,
        source: "nvidiaSmi" as const,
        integrated: false,
        totalBytes: Number(total) * MiB,
        usedBytes: Number(used) * MiB,
        unreadable: `NVML couldn't be loaded (${why}): read through nvidia-smi, which lists compute processes only.`,
      }));
    return { gpus, byPid } satisfies NvidiaReading;
  });

  const readNvidia = Effect.fnUntraced(function* (cards: ReadonlyArray<DrmCard>) {
    const loaded = yield* nvmlLoaded;
    const viaNvml = "loaded" in loaded ? fromNvml(loaded.loaded) : undefined;
    if (viaNvml !== undefined && typeof viaNvml !== "string") return viaNvml;
    const why = viaNvml ?? ("why" in loaded ? loaded.why : "");
    const viaSmi = yield* fromNvidiaSmi(why).pipe(Effect.option);
    if (viaSmi._tag === "Some") return viaSmi.value;
    const unreadable = `NVML couldn't be loaded (${why}) and nvidia-smi didn't answer: only system memory counts.`;
    const named = cards.filter((card) => card.driver === "nvidia");
    return {
      gpus: (named.length === 0 ? [undefined] : named).map((card) => ({
        name: card === undefined ? "NVIDIA GPU" : cardName(card),
        integrated: false,
        unreadable,
      })),
      byPid: new Map<number, number>(),
    } satisfies NvidiaReading;
  });

  /** The DRM clients a process has open: every file under /dev/dri, with its fdinfo. */
  const drmClientsOf = Effect.fn("GpuMemory.drmClientsOf")(function* (pid: number) {
    const fdDir = path.join(procRoot, String(pid), "fd");
    const fds = yield* fileSystem.readDirectory(fdDir).pipe(Effect.orElseSucceed(() => []));
    const clients = yield* Effect.forEach(fds, (fd) =>
      Effect.gen(function* () {
        const target = yield* fileSystem
          .readLink(path.join(fdDir, fd))
          .pipe(Effect.orElseSucceed(() => ""));
        if (!target.startsWith("/dev/dri/")) return undefined;
        const text = yield* readText(path.join(procRoot, String(pid), "fdinfo", fd));
        return text === undefined ? undefined : fdinfoFields(text);
      }),
    );
    return clients.filter((client) => client !== undefined);
  });

  /** Each process's dedicated memory on `cards`, a client shared by several files counted once. */
  const drmUse = Effect.fnUntraced(function* (
    pids: ReadonlyArray<number>,
    cards: ReadonlyMap<string, DrmCard>,
  ) {
    const seen = new Set<string>();
    const byPid = new Map<number, number>();
    const byCard = new Map<string, number>();
    for (const pid of pids) {
      for (const client of yield* drmClientsOf(pid)) {
        const pdev = client.get("drm-pdev");
        if (pdev === undefined || !cards.has(pdev)) continue;
        const id = `${pdev}#${client.get("drm-client-id") ?? `${pid}`}`;
        if (seen.has(id)) continue;
        seen.add(id);
        const bytes = dedicatedBytes(client);
        byPid.set(pid, (byPid.get(pid) ?? 0) + bytes);
        byCard.set(pdev, (byCard.get(pdev) ?? 0) + bytes);
      }
    }
    return { byPid, byCard };
  });

  const allPids = fileSystem.readDirectory(procRoot).pipe(
    Effect.map((entries) => entries.filter((entry) => /^\d+$/.test(entry)).map(Number)),
    Effect.orElseSucceed(() => []),
  );

  /** A non-NVIDIA card: what sysfs says of its size and use, or why it can't be read. */
  const drmCard = Effect.fnUntraced(function* (card: DrmCard) {
    const device = path.join(sysRoot, "class", "drm", card.card, "device");
    const name = cardName(card);
    switch (card.driver) {
      case "amdgpu": {
        const total = yield* readNumber(path.join(device, "mem_info_vram_total"));
        const used = yield* readNumber(path.join(device, "mem_info_vram_used"));
        if (total !== undefined && total < APU_CARVE_OUT_BYTES) {
          return { name, source: "drmFdinfo" as const, integrated: true };
        }
        return {
          name,
          source: "drmFdinfo" as const,
          integrated: false,
          ...(total === undefined ? {} : { totalBytes: total }),
          ...(used === undefined ? {} : { usedBytes: used }),
          ...(total === undefined
            ? {
                unreadable:
                  "amdgpu didn't report the card's memory size: only each program's use is read.",
              }
            : {}),
        };
      }
      case "i915":
      case "xe": {
        if (INTEL_INTEGRATED_PDEV.test(card.pdev)) {
          return { name, source: "drmFdinfo" as const, integrated: true };
        }
        if (card.driver === "i915") {
          return {
            name,
            source: "drmFdinfo" as const,
            integrated: false,
            unreadable:
              "i915 doesn't report the card's memory size: only each program's use is read.",
          };
        }
        const tiles = (yield* fileSystem
          .readDirectory(device)
          .pipe(Effect.orElseSucceed(() => []))).filter((entry) => /^tile\d+$/.test(entry));
        const sizes = yield* Effect.forEach(tiles, (tile) =>
          readNumber(path.join(device, tile, "physical_vram_size_bytes")),
        );
        const known = sizes.filter((size) => size !== undefined);
        return known.length === 0
          ? {
              name,
              source: "drmFdinfo" as const,
              integrated: false,
              unreadable: "xe didn't report the card's VRAM size: only each program's use is read.",
            }
          : {
              name,
              source: "drmFdinfo" as const,
              integrated: false,
              totalBytes: known.reduce((sum, size) => sum + size, 0),
            };
      }
      default:
        return {
          name,
          integrated: false,
          unreadable: `T3 can't read ${card.driver}'s memory: only system memory counts.`,
        };
    }
  });

  const read: GpuMemory["Service"]["read"] = Effect.fn("GpuMemory.read")(function* (pids, options) {
    const cards = yield* drmCards;
    const nvidia = (yield* nvidiaPresent(cards)) ? yield* readNvidia(cards) : undefined;
    const others = cards.filter((card) => card.driver !== "nvidia");
    const described = yield* Effect.forEach(others, (card) =>
      drmCard(card).pipe(Effect.map((gpu) => ({ card, gpu }))),
    );
    // Only discrete cards T3 reads count; an integrated one's use is system memory.
    const counted = new Map(
      described
        .filter(({ gpu }) => gpu.source !== undefined && !gpu.integrated)
        .map(({ card }) => [card.pdev, card] as const),
    );
    const own = counted.size === 0 ? undefined : yield* drmUse(pids, counted);
    // Cards without their own use figure (xe) sum every client on the machine, when asked.
    const needsScan = described.some(
      ({ card, gpu }) => counted.has(card.pdev) && !("usedBytes" in gpu) && "totalBytes" in gpu,
    );
    const machine =
      options?.cardUse === true && needsScan ? yield* drmUse(yield* allPids, counted) : undefined;
    const byPid = new Map(nvidia?.byPid ?? []);
    const asked = new Set(pids);
    for (const pid of byPid.keys()) if (!asked.has(pid)) byPid.delete(pid);
    for (const [pid, bytes] of own?.byPid ?? []) byPid.set(pid, (byPid.get(pid) ?? 0) + bytes);
    const gpus = [
      ...(nvidia?.gpus ?? []),
      ...described.map(({ card, gpu }) => {
        const summed = machine?.byCard.get(card.pdev);
        return summed === undefined || "usedBytes" in gpu ? gpu : { ...gpu, usedBytes: summed };
      }),
    ];
    // Two of one model share a name; Settings tells them apart by it.
    const seen = new Map<string, number>();
    const named = gpus.map((gpu) => {
      const count = (seen.get(gpu.name) ?? 0) + 1;
      seen.set(gpu.name, count);
      return count === 1 ? gpu : { ...gpu, name: `${gpu.name} #${count}` };
    });
    return { gpus: named, byPid } satisfies GpuReading;
  });

  return GpuMemory.of({ read });
});

/** The machine's own /proc and /sys, NVML through Node's FFI, else nvidia-smi. */
export const layer = Layer.effect(
  GpuMemory,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* make({
      procRoot: "/proc",
      sysRoot: "/sys",
      loadNvml,
      nvidiaSmi: (args) =>
        spawner
          .string(ChildProcess.make("nvidia-smi", [...args], { stdin: "ignore", stderr: "ignore" }))
          .pipe(
            Effect.timeoutOption("5 seconds"),
            Effect.flatMap((text) =>
              text._tag === "Some" ? Effect.succeed(text.value) : Effect.fail("timed out"),
            ),
            Effect.mapError((cause) => (typeof cause === "string" ? cause : "couldn't run")),
          ),
    });
  }),
);
