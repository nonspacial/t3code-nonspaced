import type { HostedProgramGpu } from "@t3tools/contracts/hostedProgram";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export interface GpuSettings {
  readonly procRoot: string;
  readonly sysRoot: string;
  /** nvidia-smi's output for `args`; fails when it can't run. */
  readonly nvidiaSmi: (args: ReadonlyArray<string>) => Effect.Effect<string, string>;
}

/** Every GPU's memory on the machine, and what given processes hold of it. */
export class GpuMemory extends Context.Service<
  GpuMemory,
  {
    /**
     * Dedicated GPU memory each asked process holds, graphics and compute, from one reading: one
     * nvidia-smi call, and fdinfo of those processes only. Null for a process the driver lists
     * but can't measure; nothing where no GPU can be read. An integrated GPU's use is system
     * memory, so it is never read here.
     */
    readonly processes: (
      pids: ReadonlyArray<number>,
    ) => Effect.Effect<ReadonlyMap<number, number | null> | undefined>;
    /** Every GPU with its size and use where they can be read, for an admission or Settings. */
    readonly cards: Effect.Effect<ReadonlyArray<HostedProgramGpu>>;
    /** The discrete cards whose memory can be read, how busy they are, and who keeps them busy. */
    readonly load: Effect.Effect<GpuLoad>;
    /**
     * When every GPU is integrated, each one's reserved and borrowable memory now, where its
     * driver says; nothing otherwise. Settled once read: until nvidia-smi says, asked at most once
     * a minute, NVIDIA's GPUs are taken for cards, and its failing after changes nothing.
     */
    readonly unified: Effect.Effect<UnifiedGpus | undefined>;
    /**
     * On a unified machine, what each asked process holds of its GPUs, from one reading; null
     * where it can't be read. Nothing on any other machine, without reading a GPU.
     */
    readonly unifiedProcesses: (
      pids: ReadonlyArray<number>,
    ) => Effect.Effect<ReadonlyMap<number, GpuShare | null> | undefined>;
  }
>()("t3/hostedProgram/gpuMemory") {}

/** A unified machine's GPUs: what each has reserved and may borrow, where its driver says. */
export type UnifiedGpus = ReadonlyArray<Pick<HostedProgramGpu, "reserved" | "borrowable">>;

/** A process's GPU memory on a unified machine: in the GPU's reservation, and in system memory. */
export interface GpuShare {
  readonly reservedBytes: number;
  readonly sharedBytes: number;
}

export interface GpuLoadCard {
  readonly name: string;
  readonly totalBytes: number;
  readonly usedBytes: number;
  /** 0 to 1; null when the driver doesn't say. */
  readonly busy: number | null;
}

export interface GpuLoad {
  readonly cards: ReadonlyArray<GpuLoadCard>;
  /**
   * Each process's share of one card's time, 0 to 1, summed over the cards it uses; a process
   * missing kept no card busy. Absent where it can't be read (NVIDIA only, through `pmon`).
   */
  readonly busyByPid?: ReadonlyMap<number, number>;
  /** A card whose memory can't be read is left out of `cards`, though its processes are read. */
  readonly omitted: boolean;
}

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;
// With neither busy file to go by, an AMD GPU with less of its own memory is taken for an APU.
const APU_CARVE_OUT_BYTES = 2 * GiB;
// Vega 10's PCI device ids: it hides `mem_busy_percent` as an APU does.
const VEGA_10 = new Set(
  [0x6860, 0x6861, 0x6862, 0x6863, 0x6864, 0x687f]
    .concat(Array.from({ length: 9 }, (_, index) => 0x6867 + index))
    .map((id) => `0x${id.toString(16)}`),
);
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

// The memory regions amdgpu, i915 and xe name. xe's `drm-total-cycles-*` counts clock cycles.
const REGION = "(?:vram|local|gtt|cpu|system|stolen-system|stolen-local|stolen)\\d*";

/**
 * A client's memory in each region it names: resident when the driver says, else amdgpu's older
 * `drm-memory-*`, else everything it allocated there; null for a size that can't be read.
 */
const regionSizes = (fields: ReadonlyMap<string, string>) => {
  const byRegion = new Map<string, number | null>();
  for (const kind of ["resident", "memory", "total"]) {
    for (const [key, value] of fields) {
      const region = new RegExp(`^drm-${kind}-(${REGION})$`).exec(key)?.[1];
      if (region === undefined || (byRegion.get(region) ?? null) !== null) continue;
      byRegion.set(region, sizeOf(value) ?? null);
    }
  }
  return byRegion;
};

/** The sum of `regions`' sizes; null with none, or one that can't be read: unknown, never none. */
const sumOf = (regions: ReadonlyArray<readonly [string, number | null]>) => {
  const sizes = regions.map(([, bytes]) => bytes);
  if (sizes.length === 0 || sizes.includes(null)) return null;
  return sizes.reduce<number>((sum, bytes) => sum + (bytes ?? 0), 0);
};

/** A client's dedicated memory: amdgpu's `vram`, i915's `localN`, xe's `vramN`. */
const dedicatedBytes = (fields: ReadonlyMap<string, string>) =>
  sumOf([...regionSizes(fields)].filter(([region]) => /^(?:vram|local)\d*$/.test(region)));

/** An integrated GPU's client: its `vram` is the GPU's reservation, the rest system memory. */
const shareOf = (fields: ReadonlyMap<string, string>): GpuShare | null => {
  const regions = [...regionSizes(fields)];
  if (sumOf(regions) === null) return null;
  const reserved = ([region]: readonly [string, number | null]) => /^vram\d*$/.test(region);
  return {
    reservedBytes: sumOf(regions.filter(reserved)) ?? 0,
    sharedBytes: sumOf(regions.filter((region) => !reserved(region))) ?? 0,
  };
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

// nvidia-smi is NVML underneath, run as its own process: nothing it does can crash the server.
// Graphics clients too, which `--query-compute-apps` leaves out: a viewport is one.
const PROCESSES = ["-q", "-d", "PIDS"];
const CARD_TOTALS = ["--query-gpu=name,memory.total,memory.used", "--format=csv,noheader,nounits"];
const CARD_LOAD = [
  "--query-gpu=name,memory.total,memory.used,utilization.gpu",
  "--format=csv,noheader,nounits",
];
// One sample of each process's SM use; about 60 ms on an RTX 4090.
const PROCESS_LOAD = ["pmon", "-c", "1", "-s", "u"];

/**
 * `nvidia-smi pmon -s u` rows: `gpu pid type sm mem ...`, `-` where a process was idle, and the
 * cards it listed, an idle card as a row of `-`. A listing with no header was cut short:
 * unknown, not idle.
 */
const processBusy = (text: string) => {
  if (!/^#\s*gpu\s+pid\s+type\s+sm\b/m.test(text)) return undefined;
  const byPid = new Map<number, number>();
  const cards = new Set<number>();
  for (const line of text.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+|-)\s+\S+\s+(\d+|-)\s/.exec(line);
    if (match === null) continue;
    cards.add(Number(match[1]));
    if (match[2] === "-" || match[3] === "-") continue;
    const pid = Number(match[2]);
    byPid.set(pid, (byPid.get(pid) ?? 0) + Number(match[3]) / 100);
  }
  return { byPid, cards };
};

/**
 * Each process's memory in `nvidia-smi -q -d PIDS`, over every GPU; null where the driver says
 * N/A or its record ends without one. Only the `Process ID` and `Used GPU Memory` lines are
 * read: a name may hold anything.
 */
const processMemory = (text: string) => {
  // A listing without its header was cut short: unknown, not a machine with nothing on its GPU.
  if (!/^\s*Attached GPUs\s*:/m.test(text)) return undefined;
  const byPid = new Map<number, number | null>();
  let pid: number | undefined;
  for (const line of text.split("\n")) {
    const id = /^\s*Process ID\s*:\s*(\d+)\s*$/.exec(line)?.[1];
    if (id !== undefined) {
      if (pid !== undefined) byPid.set(pid, null);
      pid = Number(id);
      continue;
    }
    const used = /^\s*Used GPU Memory\s*:\s*(.+?)\s*$/.exec(line)?.[1];
    if (used === undefined || pid === undefined) continue;
    const mib = /^(\d+) MiB$/.exec(used)?.[1];
    const before = byPid.get(pid);
    byPid.set(pid, mib === undefined || before === null ? null : (before ?? 0) + Number(mib) * MiB);
    pid = undefined;
  }
  if (pid !== undefined) byPid.set(pid, null);
  return byPid;
};

/** A whole number of MiB from nvidia-smi's CSV, in bytes; none for `[N/A]` or anything else. */
const mibField = (field: string | undefined) =>
  field !== undefined && /^\d+$/.test(field) ? Number(field) * MiB : undefined;

/** The driver saying it keeps no such figure, unlike an error in the figure's place. */
const noFigure = (field: string | undefined) =>
  field !== undefined && /^\[?(?:N\/A|Not Supported)\]?$/i.test(field);

/** `a, b, c` lines of nvidia-smi's CSV. */
const csvRows = (text: string) =>
  text
    .split("\n")
    .map((line) => line.split(",").map((field) => field.trim()))
    .filter((fields) => fields.length > 1 && fields[0] !== "");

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

  // The machine's cards and whether it has NVIDIA's driver, read once: they don't change while
  // the server runs.
  const drm = path.join(sysRoot, "class", "drm");
  const entries = yield* fileSystem.readDirectory(drm).pipe(Effect.orElseSucceed(() => []));
  const found = yield* Effect.forEach(
    entries.filter((entry) => /^card\d+$/.test(entry)).toSorted(),
    Effect.fnUntraced(function* (card) {
      const device = path.join(drm, card, "device");
      // Only a PCI GPU has a vendor; a virtual display's card doesn't.
      if ((yield* readText(path.join(device, "vendor"))) === undefined) return undefined;
      const driver = yield* fileSystem
        .readLink(path.join(device, "driver"))
        .pipe(Effect.orElseSucceed(() => undefined));
      const pdev = yield* fileSystem.readLink(device).pipe(Effect.orElseSucceed(() => undefined));
      if (driver === undefined || pdev === undefined) return undefined;
      return { card, pdev: path.basename(pdev), driver: path.basename(driver) } satisfies DrmCard;
    }),
  );
  const cardsFound = found.filter((card) => card !== undefined);
  /** A card the kernel has powered down is idle; reading it, nvidia-smi included, wakes it. */
  const asleep = (pdev: string) =>
    readText(path.join(sysRoot, "bus", "pci", "devices", pdev, "power", "runtime_status")).pipe(
      Effect.map((status) => status?.trim() === "suspended"),
    );
  const nvidiaDrm = cardsFound.filter((card) => card.driver === "nvidia");
  const nvidia =
    nvidiaDrm.length > 0 ||
    (yield* fileSystem
      .exists(path.join(procRoot, "driver", "nvidia", "version"))
      .pipe(Effect.orElseSucceed(() => false)));
  // Without nvidia_drm there are no DRM cards, so NVIDIA's display controllers are found on PCI.
  const pciDevices = path.join(sysRoot, "bus", "pci", "devices");
  const nvidiaPci = !nvidia
    ? []
    : nvidiaDrm.length > 0
      ? nvidiaDrm.map((card) => card.pdev)
      : (yield* Effect.forEach(
          yield* fileSystem.readDirectory(pciDevices).pipe(Effect.orElseSucceed(() => [])),
          Effect.fnUntraced(function* (pdev) {
            const vendor = yield* readText(path.join(pciDevices, pdev, "vendor"));
            if (vendor?.trim() !== "0x10de") return [];
            const pciClass = yield* readText(path.join(pciDevices, pdev, "class"));
            return pciClass?.trim().startsWith("0x03") === true ? [pdev] : [];
          }),
        )).flat();
  // nvidia-smi reads every card, so it waits until one is awake.
  const nvidiaAsleep =
    nvidiaPci.length === 0
      ? Effect.succeed(false)
      : Effect.forEach(nvidiaPci, asleep).pipe(Effect.map((states) => states.every(Boolean)));

  // The untraced helpers from here on are small sysfs and procfs reads, within the span of `make`
  // or of the service operation that calls them.

  /**
   * Whether a non-NVIDIA GPU is integrated, settled at start; `guessed` when only amdgpu's
   * reservation size said. Nothing for a driver T3 can't read.
   */
  const kindOf = Effect.fnUntraced(function* (card: DrmCard) {
    const device = path.join(drm, card.card, "device");
    // Whether a file exists, never what it says: reading a busy file wakes a sleeping card.
    const has = (name: string) =>
      fileSystem.exists(path.join(device, name)).pipe(Effect.orElseSucceed(() => false));
    switch (card.driver) {
      case "amdgpu": {
        if (yield* has("uma")) return { integrated: true };
        if (yield* has("mem_busy_percent")) return { integrated: false };
        if (yield* has("gpu_busy_percent")) {
          const id = (yield* readText(path.join(device, "device")))?.trim();
          return { integrated: id !== undefined && !VEGA_10.has(id) };
        }
        const total = yield* readNumber(path.join(device, "mem_info_vram_total"));
        return { integrated: total !== undefined && total < APU_CARVE_OUT_BYTES, guessed: true };
      }
      case "i915":
      case "xe":
        return { integrated: INTEL_INTEGRATED_PDEV.test(card.pdev) };
      default:
        return undefined;
    }
  });
  const others = yield* Effect.forEach(
    cardsFound.filter((card) => card.driver !== "nvidia"),
    (card) => kindOf(card).pipe(Effect.map((kind) => ({ card, kind }))),
  );

  /** A size and its use, where the driver gives the size. */
  const memoryPart = Effect.fnUntraced(function* (totalFile: string, usedFile: string) {
    const totalBytes = yield* readNumber(totalFile);
    const usedBytes = yield* readNumber(usedFile);
    if (totalBytes === undefined) return undefined;
    return usedBytes === undefined ? { totalBytes } : { totalBytes, usedBytes };
  });

  /** An integrated amdgpu's reserved memory and the most it may borrow, where it says. */
  const amdParts = Effect.fnUntraced(function* (card: DrmCard) {
    const device = path.join(drm, card.card, "device");
    const reserved = yield* memoryPart(
      path.join(device, "mem_info_vram_total"),
      path.join(device, "mem_info_vram_used"),
    );
    const borrowable = yield* memoryPart(
      path.join(device, "mem_info_gtt_total"),
      path.join(device, "mem_info_gtt_used"),
    );
    return {
      ...(reserved === undefined ? {} : { reserved }),
      ...(borrowable === undefined ? {} : { borrowable }),
    };
  });

  /** A non-NVIDIA card: what sysfs says of its size and use, or what can't be read. */
  const drmCard = Effect.fnUntraced(function* ({
    card,
    kind,
  }: {
    readonly card: DrmCard;
    readonly kind: { readonly integrated: boolean; readonly guessed?: boolean } | undefined;
  }) {
    const device = path.join(drm, card.card, "device");
    const named = { name: cardName(card), driver: card.driver };
    const note = kind?.guessed === true ? { note: "integratedByVramSize" as const } : {};
    if (kind?.integrated === true) {
      return {
        ...named,
        source: "drmFdinfo" as const,
        integrated: true,
        ...(card.driver === "amdgpu" ? yield* amdParts(card) : {}),
        ...note,
      };
    }
    switch (card.driver) {
      case "amdgpu": {
        const total = yield* readNumber(path.join(device, "mem_info_vram_total"));
        const used = yield* readNumber(path.join(device, "mem_info_vram_used"));
        return {
          ...named,
          source: "drmFdinfo" as const,
          integrated: false,
          ...note,
          ...(total === undefined
            ? { unreadable: "cardSizeUnknown" as const }
            : { totalBytes: total }),
          ...(used === undefined ? {} : { usedBytes: used }),
        };
      }
      case "i915":
        return {
          ...named,
          source: "drmFdinfo" as const,
          integrated: false,
          unreadable: "cardSizeUnknown" as const,
        };
      case "xe": {
        const tiles = (yield* fileSystem
          .readDirectory(device)
          .pipe(Effect.orElseSucceed(() => []))).filter((entry) => /^tile\d+$/.test(entry));
        const sizes = yield* Effect.forEach(tiles, (tile) =>
          readNumber(path.join(device, tile, "physical_vram_size_bytes")),
        );
        const known = sizes.filter((size) => size !== undefined);
        // xe reports no card-wide use; summing every process's fdinfo is too costly to repeat.
        return known.length === 0
          ? {
              ...named,
              source: "drmFdinfo" as const,
              integrated: false,
              unreadable: "cardSizeUnknown" as const,
            }
          : {
              ...named,
              source: "drmFdinfo" as const,
              integrated: false,
              totalBytes: known.reduce((sum, size) => sum + size, 0),
              unreadable: "cardUseUnknown" as const,
            };
      }
      default:
        return { ...named, integrated: false, unreadable: "driverUnsupported" as const };
    }
  });

  // Discrete cards whose processes fdinfo reads, by PCI address, and integrated GPUs likewise.
  const counted = new Map(
    others
      .filter(({ kind }) => kind?.integrated === false)
      .map(({ card }) => [card.pdev, card] as const),
  );
  const integrated = new Map(
    others
      .filter(({ kind }) => kind?.integrated === true)
      .map(({ card }) => [card.pdev, card] as const),
  );

  /**
   * The DRM clients a process has open: every file under /dev/dri, with its fdinfo. Null when
   * its files or one of them can't be read, since its memory is then unknown, not none; a
   * process or file gone meanwhile holds nothing.
   */
  const drmClientsOf = Effect.fn("GpuMemory.drmClientsOf")(function* (pid: number) {
    const fdDir = path.join(procRoot, String(pid), "fd");
    const fds = yield* fileSystem.readDirectory(fdDir).pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])),
      Effect.orElseSucceed(() => null),
    );
    if (fds === null) return null;
    const clients = yield* Effect.forEach(fds, (fd) =>
      Effect.gen(function* () {
        const target = yield* fileSystem.readLink(path.join(fdDir, fd)).pipe(
          Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("")),
          Effect.orElseSucceed(() => null),
        );
        if (target === null) return null;
        if (!target.startsWith("/dev/dri/")) return undefined;
        const text = yield* readText(path.join(procRoot, String(pid), "fdinfo", fd));
        return text === undefined ? null : fdinfoFields(text);
      }),
    );
    if (clients.includes(null)) return null;
    return clients.filter((client) => client !== undefined && client !== null);
  });

  /** Each process's DRM clients on `on`'s GPUs, files of one client counted once. */
  const clientsOn = Effect.fnUntraced(function* (
    pids: ReadonlyArray<number>,
    on: ReadonlyMap<string, DrmCard>,
  ) {
    const seen = new Set<string>();
    const clientsByPid = yield* Effect.forEach(
      pids,
      (pid) => drmClientsOf(pid).pipe(Effect.map((clients) => ({ pid, clients }))),
      { concurrency: 8 },
    );
    return clientsByPid.map(({ pid, clients }) => ({
      pid,
      clients:
        clients === null
          ? null
          : clients.filter((client) => {
              const pdev = client.get("drm-pdev");
              if (pdev === undefined || !on.has(pdev)) return false;
              const id = `${pdev}#${client.get("drm-client-id") ?? `${pid}`}`;
              if (seen.has(id)) return false;
              seen.add(id);
              return true;
            }),
    }));
  });

  /** nvidia-smi's listing of every process; empty while its cards sleep, none when it fails. */
  const nvidiaProcesses = Effect.gen(function* () {
    if (yield* nvidiaAsleep) return new Map<number, number | null>();
    return yield* settings.nvidiaSmi(PROCESSES).pipe(
      Effect.map(processMemory),
      Effect.orElseSucceed(() => undefined),
    );
  });

  const processes: GpuMemory["Service"]["processes"] = Effect.fn("GpuMemory.processes")(
    function* (pids) {
      const asked = new Set(pids);
      const byPid = new Map<number, number | null>();
      const add = (pid: number, bytes: number | null) => {
        const before = byPid.get(pid);
        byPid.set(pid, bytes === null || before === null ? null : (before ?? 0) + bytes);
      };
      const listed = nvidia ? yield* nvidiaProcesses : undefined;
      // An NVIDIA GPU nvidia-smi can't read leaves every program's GPU use unknown.
      if (nvidia && listed === undefined) {
        yield* Effect.logDebug("nvidia-smi listed no processes; their GPU memory is unknown");
        return undefined;
      }
      for (const [pid, used] of listed ?? []) {
        if (asked.has(pid)) add(pid, used);
      }
      if (counted.size > 0) {
        for (const { pid, clients } of yield* clientsOn(pids, counted)) {
          if (clients === null) add(pid, null);
          for (const client of clients ?? []) add(pid, dedicatedBytes(client));
        }
      }
      return nvidia || counted.size > 0 ? byPid : undefined;
    },
  );

  let nvidiaIntegrated: boolean | undefined;
  /**
   * nvidia-smi's cards, settling whether they are integrated by the first answer that says.
   * Integrated only when no GPU has a total or a use, as on a DGX Spark: one such beside a
   * measured card can't be told from a card. An error settles nothing.
   */
  const settleNvidia = Effect.gen(function* () {
    const rows = yield* settings.nvidiaSmi(CARD_TOTALS).pipe(
      Effect.map(csvRows),
      Effect.orElseSucceed(() => []),
    );
    const figures = rows.flatMap(([, total, used]) => [total, used]);
    if (figures.some((figure) => mibField(figure) !== undefined)) nvidiaIntegrated ??= false;
    else if (figures.length > 0 && figures.every(noFigure)) nvidiaIntegrated ??= true;
    return rows;
  }).pipe(Effect.withSpan("GpuMemory.settleNvidia"));
  // The queue and the sampler ask every few seconds; an nvidia-smi that can't answer costs seconds.
  const settleNvidiaSeldom = yield* Effect.cachedWithTTL(settleNvidia, "1 minute");

  const nvidiaCards = Effect.gen(function* () {
    const rows = yield* settleNvidia;
    if (rows.length > 0 && nvidiaIntegrated) {
      return rows.map(([name]) => ({
        name: name!,
        driver: "nvidia",
        source: "nvidiaSmi" as const,
        integrated: true,
      }));
    }
    if (rows.length > 0) {
      return rows.map(([name, total, used]) => {
        const totalBytes = mibField(total);
        const usedBytes = mibField(used);
        return {
          name: name!,
          driver: "nvidia",
          source: "nvidiaSmi" as const,
          integrated: false,
          ...(totalBytes === undefined
            ? { unreadable: "cardSizeUnknown" as const }
            : usedBytes === undefined
              ? { totalBytes, unreadable: "cardUseUnknown" as const }
              : { totalBytes, usedBytes }),
        };
      });
    }
    const named = cardsFound.filter((card) => card.driver === "nvidia");
    return (named.length === 0 ? [undefined] : named).map((card) => ({
      name: card === undefined ? "NVIDIA GPU" : cardName(card),
      driver: "nvidia",
      integrated: nvidiaIntegrated === true,
      unreadable: "nvidiaSmiFailed" as const,
    }));
  });

  const cards: GpuMemory["Service"]["cards"] = Effect.gen(function* () {
    const all = [
      ...(nvidia ? yield* nvidiaCards : []),
      ...(yield* Effect.forEach(others, drmCard)),
    ];
    // Two of one model share a name; Settings tells them apart by it.
    const seen = new Map<string, number>();
    return all.map((gpu) => {
      const count = (seen.get(gpu.name) ?? 0) + 1;
      seen.set(gpu.name, count);
      return count === 1 ? gpu : { ...gpu, name: `${gpu.name} #${count}` };
    });
  }).pipe(Effect.withSpan("GpuMemory.cards"));

  const nvidiaLoad = Effect.gen(function* () {
    if (yield* nvidiaAsleep) return { cards: [], busyByPid: undefined, omitted: false };
    const [rows, busy] = yield* Effect.all(
      [
        settings.nvidiaSmi(CARD_LOAD).pipe(
          Effect.map(csvRows),
          Effect.orElseSucceed(() => []),
        ),
        settings.nvidiaSmi(PROCESS_LOAD).pipe(
          Effect.map(processBusy),
          Effect.orElseSucceed(() => undefined),
        ),
      ],
      { concurrency: "unbounded" },
    );
    // nvidia-smi lists cards in index order, the index pmon names them by.
    const indexed = rows.flatMap(([name, total, used, utilization], index) => {
      const totalBytes = mibField(total);
      const usedBytes = mibField(used);
      if (name === undefined || totalBytes === undefined || usedBytes === undefined) return [];
      const percent =
        utilization !== undefined && /^\d+$/.test(utilization) ? Number(utilization) : undefined;
      const card: GpuLoadCard = {
        name,
        totalBytes,
        usedBytes,
        busy: percent === undefined ? null : percent / 100,
      };
      return [{ index, card }];
    });
    const covered = busy !== undefined && indexed.every(({ index }) => busy.cards.has(index));
    if (!covered) yield* Effect.logDebug("nvidia-smi pmon didn't list every card; busy unknown");
    return {
      cards: indexed.map(({ card }) => card),
      busyByPid: covered ? busy.byPid : undefined,
      omitted: rows.length === 0 || indexed.length < rows.length,
    };
  });

  /** amdgpu's card-wide counters; xe and i915 say nothing of use, so they don't count. */
  const drmLoad = Effect.fn("GpuMemory.drmLoad")(function* (card: DrmCard) {
    if (card.driver !== "amdgpu") return undefined;
    if (yield* asleep(card.pdev)) return null;
    const device = path.join(drm, card.card, "device");
    const [totalBytes, usedBytes, busy] = yield* Effect.all([
      readNumber(path.join(device, "mem_info_vram_total")),
      readNumber(path.join(device, "mem_info_vram_used")),
      readNumber(path.join(device, "gpu_busy_percent")),
    ]);
    if (totalBytes === undefined || usedBytes === undefined) return undefined;
    return {
      name: cardName(card),
      totalBytes,
      usedBytes,
      busy: busy === undefined ? null : busy / 100,
    } satisfies GpuLoadCard;
  });

  const load: GpuMemory["Service"]["load"] = Effect.gen(function* () {
    const nvidiaPart = nvidia
      ? yield* nvidiaLoad
      : { cards: [], busyByPid: undefined, omitted: false };
    const drmCards = yield* Effect.forEach([...counted.values()], drmLoad);
    // A sleeping card is idle and holds nothing, so it is left out without being omitted.
    const cards = [
      ...nvidiaPart.cards,
      ...drmCards.filter((card) => card !== undefined && card !== null),
    ];
    const omitted = nvidiaPart.omitted || drmCards.includes(undefined);
    return nvidiaPart.busyByPid !== undefined && drmCards.every((card) => card === null)
      ? { cards, busyByPid: nvidiaPart.busyByPid, omitted }
      : { cards, omitted };
  }).pipe(Effect.withSpan("GpuMemory.load"));

  const isUnified = Effect.gen(function* () {
    if (others.some(({ kind }) => kind?.integrated !== true)) return false;
    if (nvidia && nvidiaIntegrated === undefined && !(yield* nvidiaAsleep)) {
      yield* settleNvidiaSeldom;
    }
    return nvidia ? nvidiaIntegrated === true : others.length > 0;
  });

  const unified: GpuMemory["Service"]["unified"] = Effect.gen(function* () {
    if (!(yield* isUnified)) return undefined;
    return (yield* Effect.forEach(others, ({ card }) =>
      card.driver === "amdgpu" ? amdParts(card) : Effect.succeed({}),
    )).filter((parts) => Object.keys(parts).length > 0);
  }).pipe(Effect.withSpan("GpuMemory.unified"));

  const unifiedProcesses: GpuMemory["Service"]["unifiedProcesses"] = Effect.fn(
    "GpuMemory.unifiedProcesses",
  )(function* (pids) {
    if (!(yield* isUnified)) return undefined;
    const byPid = new Map<number, GpuShare | null>();
    const add = (pid: number, share: GpuShare | null) => {
      const before = byPid.get(pid);
      byPid.set(
        pid,
        share === null || before === null
          ? null
          : {
              reservedBytes: (before?.reservedBytes ?? 0) + share.reservedBytes,
              sharedBytes: (before?.sharedBytes ?? 0) + share.sharedBytes,
            },
      );
    };
    if (nvidia) {
      const asked = new Set(pids);
      // An integrated NVIDIA GPU has no memory of its own; nvidia-smi failing leaves all unknown.
      const listed = (yield* nvidiaProcesses) ?? pids.map((pid) => [pid, null] as const);
      for (const [pid, used] of listed) {
        if (asked.has(pid))
          add(pid, used === null ? null : { reservedBytes: 0, sharedBytes: used });
      }
    }
    if (integrated.size > 0) {
      for (const { pid, clients } of yield* clientsOn(pids, integrated)) {
        if (clients === null) add(pid, null);
        for (const client of clients ?? []) add(pid, shareOf(client));
      }
    }
    return byPid;
  });

  return GpuMemory.of({ processes, cards, load, unified, unifiedProcesses });
});

/** The machine's own /proc and /sys, and its nvidia-smi. */
export const layer = Layer.effect(
  GpuMemory,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* make({
      procRoot: "/proc",
      sysRoot: "/sys",
      // Its output counts only when it exited cleanly: a failed probe prints little or nothing.
      nvidiaSmi: (args) =>
        Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* spawner.spawn(
              ChildProcess.make("nvidia-smi", [...args], { stdin: "ignore", stderr: "ignore" }),
            );
            const [text, code] = yield* Effect.all(
              [handle.stdout.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode],
              { concurrency: "unbounded" },
            );
            return Number(code) === 0 ? text : yield* Effect.fail(`exited with ${code}`);
          }),
        ).pipe(
          Effect.timeoutOption("5 seconds"),
          Effect.flatMap((text) =>
            text._tag === "Some" ? Effect.succeed(text.value) : Effect.fail("timed out"),
          ),
          Effect.mapError((cause) => (typeof cause === "string" ? cause : "couldn't run")),
        ),
    });
  }),
);
