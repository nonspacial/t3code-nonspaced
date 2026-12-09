export const BITRATE = {
  /** The helper's own starting bitrate. */
  initialKbps: 8000,
  minKbps: 1000,
  maxKbps: 16_000,
  /** Acks this much slower than the link's quickest are frames queueing on it. */
  queueingMs: 80,
  /** Acks within this much of the quickest leave room to rise. */
  headroomMs: 25,
  /** Queueing must last this long before the rate falls. */
  congestedMs: 1000,
  /** Acks this close together arrived at once: a viewer's stalled main thread letting them go. */
  burstMs: 4,
  increaseIntervalMs: 2000,
  /** Each rise adds this share of the rate, and at least `minIncreaseKbps`. */
  increaseFactor: 1.1,
  minIncreaseKbps: 250,
  /** Each fall keeps this share of the rate. */
  decreaseFactor: 0.7,
  decreaseHoldMs: 500,
  /** Clean acks for this long after a fall restore the rate from before it. */
  recoverMs: 1000,
} as const;

/** How long the quickest ack stands for the link's round trip. */
const BASELINE_WINDOW_MS = 10_000;
const MIN_SAMPLES = 4;
/** Separate arrivals of slow acks before queueing counts. */
const SLOW_SAMPLES = 3;
/** A fall this soon after a restore says the restored rate was too much for the link. */
const RESTORE_TRUSTED_AFTER_MS = 10_000;

/**
 * The stream's bitrate, from the lead viewer's ack delay against its quickest of late. A slow link
 * returns late acks spaced as it delivers them, for as long as it is slow; a stalled main thread
 * returns them all at once, briefly. So only queueing that lasts a second lowers the rate.
 */
export class BitrateControl {
  kbps: number = BITRATE.initialKbps;
  private samples: Array<{ readonly at: number; readonly latencyMs: number }> = [];
  private lastAck: number | null = null;
  /** The current run of slow acks: when it started, and how many separate arrivals it holds. */
  private slowSince: number | null = null;
  private slowArrivals = 0;
  private cleanSince: number | null = null;
  /** The rate before the latest falls, while clean acks may still restore it. */
  private restoreTo: number | null = null;
  private restoredAt = Number.NEGATIVE_INFINITY;
  private lastChange: number | null = null;
  private lastDecrease = Number.NEGATIVE_INFINITY;

  /** A frame the lead viewer acknowledged `latencyMs` after it went out. Returns a new rate. */
  ack(latencyMs: number, now: number): number | null {
    this.samples.push({ at: now, latencyMs });
    while (this.samples[0]!.at < now - BASELINE_WINDOW_MS) this.samples.shift();
    const sinceLast = this.lastAck === null ? Number.POSITIVE_INFINITY : now - this.lastAck;
    this.lastAck = now;
    this.lastChange ??= now;
    if (this.samples.length < MIN_SAMPLES) return null;
    let quickest = latencyMs;
    for (const sample of this.samples) quickest = Math.min(quickest, sample.latencyMs);
    const queueing = latencyMs - quickest;

    if (queueing > BITRATE.queueingMs) {
      this.cleanSince = null;
      // A link that went quiet for as long has let go of what queued on it.
      if (this.slowSince === null || sinceLast > BITRATE.congestedMs) {
        this.slowSince = now;
        this.slowArrivals = 1;
      } else if (sinceLast > BITRATE.burstMs) {
        this.slowArrivals++;
      }
      return now - this.slowSince >= BITRATE.congestedMs && this.slowArrivals >= SLOW_SAMPLES
        ? this.decrease(now)
        : null;
    }
    this.slowSince = null;
    if (queueing > BITRATE.headroomMs) {
      this.cleanSince = null;
      return null;
    }
    this.cleanSince ??= now;
    if (this.restoreTo !== null && now - this.cleanSince >= BITRATE.recoverMs) {
      const restored = this.restoreTo;
      this.restoreTo = null;
      this.restoredAt = now;
      return this.set(restored, now);
    }
    if (now - this.lastChange < BITRATE.increaseIntervalMs) return null;
    return this.set(
      Math.max(this.kbps + BITRATE.minIncreaseKbps, Math.round(this.kbps * BITRATE.increaseFactor)),
      now,
    );
  }

  /** Another viewer leads; its link starts unmeasured. */
  reset(): void {
    this.samples = [];
    this.lastAck = null;
    this.slowSince = null;
    this.cleanSince = null;
    this.restoreTo = null;
  }

  private decrease(now: number): number | null {
    if (now - this.lastDecrease < BITRATE.decreaseHoldMs) return null;
    this.lastDecrease = now;
    this.restoreTo =
      now - this.restoredAt < RESTORE_TRUSTED_AFTER_MS
        ? null
        : Math.max(this.restoreTo ?? 0, this.kbps);
    return this.set(Math.round(this.kbps * BITRATE.decreaseFactor), now);
  }

  private set(kbps: number, now: number): number | null {
    const next = Math.min(BITRATE.maxKbps, Math.max(BITRATE.minKbps, kbps));
    this.lastChange = now;
    if (next === this.kbps) return null;
    this.kbps = next;
    return next;
  }
}
