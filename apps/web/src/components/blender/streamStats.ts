import type {
  HostedBlenderFrameRate,
  HostedBlenderStreamStats,
} from "@t3tools/client-runtime/hosted-blender/stream";

export interface StreamStats {
  readonly frameSize: { readonly width: number; readonly height: number } | null;
  readonly rate: HostedBlenderFrameRate | null;
  readonly server: HostedBlenderStreamStats | null;
}

export type StatsUpdate = (update: (current: StreamStats) => StreamStats) => void;

/** The stream's figures change every second; only the status strip re-renders for them. */
export function createStatsFeed() {
  let stats: StreamStats = { frameSize: null, rate: null, server: null };
  const listeners = new Set<() => void>();
  const update: StatsUpdate = (change) => {
    stats = change(stats);
    for (const listener of listeners) listener();
  };
  return {
    update,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    get: () => stats,
    hasFrame: () => stats.frameSize !== null,
  };
}
export type StatsFeed = ReturnType<typeof createStatsFeed>;
