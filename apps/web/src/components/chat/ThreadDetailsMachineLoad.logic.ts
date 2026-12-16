import type { HostDiskSnapshot, HostResourcesSnapshot } from "@t3tools/contracts";

const unroundedPercentOf = (fraction: number) => Math.max(0, Math.min(1, fraction)) * 100;

export const percentOf = (fraction: number) => Math.round(unroundedPercentOf(fraction));

/** A percent as the panel prints it: whole, and a share under 1% as `<1`. */
export const percentText = (percent: number) => {
  // Float noise, as in 8% − 7% = 0.9999…%, isn't a share under 1%.
  const value = Math.round(percent * 1e6) / 1e6;
  return value > 0 && value < 1 ? "<1" : String(Math.round(value));
};

const percentUsed = (used: number, total: number) => (total > 0 ? percentOf(used / total) : 0);

const WINDOWS_DRIVE_ROOT = /^([A-Za-z]):\\?$/;

function formatHostDiskName(disk: Pick<HostDiskSnapshot, "mount" | "label">): string {
  const driveMatch = WINDOWS_DRIVE_ROOT.exec(disk.mount);
  if (driveMatch) {
    const drive = `${driveMatch[1]!.toUpperCase()}:`;
    return disk.label ? `${disk.label} (${drive})` : drive;
  }
  return disk.label ?? disk.mount;
}

interface HostDiskEntry {
  readonly mount: string;
  readonly displayName: string;
  readonly freeBytes: number;
  readonly usedBytes: number;
  readonly totalBytes: number;
  readonly usedPercent: number;
  readonly isT3Storage: boolean;
}

export interface HostStorageSummary {
  /** Volume shown by the card's Disk gauge: T3's active volume, or local host totals if that path was unreadable. */
  readonly primary: {
    readonly freeBytes: number;
    readonly usedBytes: number;
    readonly totalBytes: number;
    readonly usedPercent: number;
  };
  readonly primarySource: "t3" | "disks";
  /** All mounted local disks reported by the server, sorted with T3 storage first. */
  readonly disks: ReadonlyArray<HostDiskEntry>;
  readonly totalAllBytes: number;
  readonly freeAllBytes: number;
  readonly usedAllBytes: number;
  readonly allUsedPercent: number;
}

export function summarizeHostStorage(
  snapshot: Pick<HostResourcesSnapshot, "diskFreeBytes" | "diskTotalBytes" | "disks">,
): HostStorageSummary | null {
  const disks: Array<HostDiskEntry> = [];
  let totalAllBytes = 0;
  let freeAllBytes = 0;
  for (const entry of snapshot.disks ?? []) {
    if (entry.totalBytes <= 0) continue;
    const freeBytes = Math.min(entry.totalBytes, Math.max(0, entry.freeBytes));
    const usedBytes = entry.totalBytes - freeBytes;
    totalAllBytes += entry.totalBytes;
    freeAllBytes += freeBytes;
    disks.push({
      mount: entry.mount,
      displayName: formatHostDiskName(entry),
      freeBytes,
      usedBytes,
      totalBytes: entry.totalBytes,
      usedPercent: percentUsed(usedBytes, entry.totalBytes),
      isT3Storage: entry.isT3Storage === true,
    });
  }
  const usedAllBytes = Math.max(0, totalAllBytes - freeAllBytes);
  const allUsedPercent = percentUsed(usedAllBytes, totalAllBytes);

  const diskFree = snapshot.diskFreeBytes ?? null;
  const diskTotal = snapshot.diskTotalBytes ?? null;
  if (diskFree !== null && diskTotal !== null && diskTotal > 0) {
    const primaryFree = Math.min(diskTotal, Math.max(0, diskFree));
    const primaryUsed = diskTotal - primaryFree;
    return {
      primary: {
        freeBytes: primaryFree,
        usedBytes: primaryUsed,
        totalBytes: diskTotal,
        usedPercent: percentUsed(primaryUsed, diskTotal),
      },
      primarySource: "t3",
      disks,
      totalAllBytes,
      freeAllBytes,
      usedAllBytes,
      allUsedPercent,
    };
  }

  if (disks.length > 0 && totalAllBytes > 0) {
    return {
      primary: {
        freeBytes: freeAllBytes,
        usedBytes: usedAllBytes,
        totalBytes: totalAllBytes,
        usedPercent: allUsedPercent,
      },
      primarySource: "disks",
      disks,
      totalAllBytes,
      freeAllBytes,
      usedAllBytes,
      allUsedPercent,
    };
  }

  return null;
}

/**
 * A bar's split: this thread's part of what is used, everything else, and what is left. The
 * thread's part and everything else are null when its part can't be read.
 */
export interface UsageSplit {
  readonly mine: number | null;
  readonly others: number | null;
  readonly free: number;
  readonly total: number;
  /** The bar, 0 to 100, unrounded. */
  readonly usedPercent: number;
  /** Its leading segment, 0 to 100; never longer than the bar. */
  readonly minePercent: number | null;
}

export function usageSplit(used: number, total: number, mine: number | null): UsageSplit | null {
  if (total <= 0) return null;
  const usedBytes = Math.min(total, Math.max(0, used));
  const mineBytes = mine === null ? null : Math.min(usedBytes, Math.max(0, mine));
  return {
    mine: mineBytes,
    others: mineBytes === null ? null : usedBytes - mineBytes,
    free: total - usedBytes,
    total,
    // Unrounded: a thread under half a percent still gets its segment.
    usedPercent: (usedBytes / total) * 100,
    minePercent: mineBytes === null ? null : (mineBytes / total) * 100,
  };
}

export interface ThreadGpuLoad {
  readonly names: ReadonlyArray<string>;
  /** Null when the cards don't say how busy they are. */
  readonly busy: {
    /** 0 to 100, unrounded, as `UsageSplit`'s. */
    readonly usedPercent: number;
    /** Null when this thread's part can't be read. */
    readonly minePercent: number | null;
  } | null;
  readonly memory: UsageSplit;
}

/** The GPU rows, only where a GPU can be read and this thread uses it. */
export function threadGpuLoad(
  snapshot: Pick<HostResourcesSnapshot, "gpu" | "thread">,
): ThreadGpuLoad | null {
  const { gpu, thread } = snapshot;
  if (gpu === undefined || thread === undefined) return null;
  const mineMemory = thread.gpuMemoryBytes ?? null;
  const mineBusy = thread.gpuUtilization;
  // Shown only where the thread measurably uses the GPU; unknown memory alone is not use.
  if ((mineMemory ?? 0) <= 0 && (mineBusy ?? 0) <= 0) return null;
  const memory = usageSplit(gpu.usedMemoryBytes, gpu.totalMemoryBytes, mineMemory);
  if (memory === null) return null;
  const cardPercent = gpu.utilization === null ? null : unroundedPercentOf(gpu.utilization);
  const minePercent = mineBusy === undefined ? null : unroundedPercentOf(mineBusy);
  return {
    names: gpu.names,
    busy:
      cardPercent === null
        ? null
        : {
            // Card and thread come from separate nvidia-smi calls, which can disagree; the card
            // is never less busy than one of its threads.
            usedPercent: Math.max(cardPercent, minePercent ?? 0),
            minePercent,
          },
    memory,
  };
}
