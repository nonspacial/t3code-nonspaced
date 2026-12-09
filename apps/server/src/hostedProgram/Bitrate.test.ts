import { describe, expect, it } from "@effect/vitest";

import { BITRATE, BitrateControl } from "./Bitrate.ts";
import { ViewerFlow } from "./ViewerFlow.ts";

/** Acks `count` frames, `everyMs` apart, each `latencyMs` after it went out. */
const ackAll = (
  control: BitrateControl,
  from: number,
  count: number,
  latencyMs: number,
  everyMs = 33,
) => {
  const changes: number[] = [];
  for (let index = 0; index < count; index++) {
    const kbps = control.ack(latencyMs, from + index * everyMs);
    if (kbps !== null) changes.push(kbps);
  }
  return changes;
};

/**
 * A quick local link at 60 fps (acks 3 ms after each frame) whose viewer's main thread stalls for
 * `stallMs` every `everyMs`, as it does while a chat renders: each frame that arrives during a
 * stall is acked as it ends, together with the rest. Returns the rate at each second.
 */
const stallingViewer = (
  control: BitrateControl,
  { stallMs, everyMs, seconds }: { stallMs: number; everyMs: number; seconds: number },
) => {
  const rates: number[] = [];
  for (let frame = 0; frame < seconds * 60; frame++) {
    const sentAt = (frame * 1000) / 60;
    const stallStart = Math.floor(sentAt / everyMs) * everyMs;
    const stalled = stallStart > 0 && sentAt < stallStart + stallMs;
    const ackedAt = stalled ? stallStart + stallMs : sentAt + 3;
    control.ack(ackedAt - sentAt, ackedAt);
    if (frame % 60 === 59) rates.push(control.kbps);
  }
  return rates;
};

/**
 * Blender moving at 60 fps to one viewer on a link of `linkKbps(now)` with a 20 ms round trip, through
 * the real ViewerFlow: frames as large as the rate makes them, keyframes six times that, sent in
 * order, each acked as it arrives. A viewer that falls behind gets a keyframe (at most every
 * 250 ms, as the server asks). Returns the rate at each second.
 */
const movingOverLink = (
  control: BitrateControl,
  linkKbps: (now: number) => number,
  seconds: number,
) => {
  const flow = new ViewerFlow();
  const acks: number[] = [];
  let linkFreeAt = 0;
  let wantsKeyframe = true;
  let lastKeyframe = Number.NEGATIVE_INFINITY;
  const send = (frame: { readonly data: Uint8Array }, now: number) => {
    linkFreeAt = Math.max(now, linkFreeAt) + (frame.data.length * 8) / linkKbps(now);
    acks.push(linkFreeAt + 20);
  };
  const rates: number[] = [];
  let nextFrame = 0;
  for (let now = 0; now < seconds * 1000; now++) {
    while (acks.length > 0 && acks[0]! <= now) {
      acks.shift();
      const acked = flow.ack(now);
      for (const frame of acked.send) send(frame, now);
      if (acked.requestKeyframe) wantsKeyframe = true;
      if (acked.latencyMs !== null && acked.measuresLink) control.ack(acked.latencyMs, now);
    }
    if (now >= nextFrame) {
      nextFrame += 1000 / 60;
      const key = wantsKeyframe && now - lastKeyframe >= 250;
      if (key) {
        wantsKeyframe = false;
        lastKeyframe = now;
      }
      const bytes = Math.round((control.kbps * 1000) / 8 / 60) * (key ? 6 : 1);
      const offered = flow.offer({ key, data: new Uint8Array(bytes) }, now);
      if (offered.send) send(offered.send, now);
      if (offered.requestKeyframe) wantsKeyframe = true;
    }
    if (now % 1000 === 999) rates.push(control.kbps);
  }
  return rates;
};

describe("BitrateControl", () => {
  it("backs off when acks queue up behind the link, never below the floor", () => {
    const control = new BitrateControl();
    expect(control.kbps, "starts at the helper's own bitrate").toBe(BITRATE.initialKbps);
    expect(ackAll(control, 0, 3, 400), "holds it until the link is measured").toEqual([]);
    expect(ackAll(control, 200, 10, 20)).toEqual([]);
    const lowered = ackAll(control, 1000, 200, 300);
    expect(lowered[0]).toBeLessThan(BITRATE.initialKbps);
    expect(lowered.every((kbps, index) => index === 0 || kbps < lowered[index - 1]!)).toBe(true);
    expect(control.kbps).toBe(BITRATE.minKbps);
  });

  it("reads a viewer's stalls as the viewer, not the link, and still backs off a slow link within a second", () => {
    const stalling = stallingViewer(new BitrateControl(), {
      stallMs: 150,
      everyMs: 3000,
      seconds: 60,
    });
    expect(Math.min(...stalling.slice(30)), "150 ms stalls every 3 s keep the rate up").toBe(
      BITRATE.maxKbps,
    );

    // A congested link: every frame queues behind the last, acks spaced as the link delivers.
    const congested = new BitrateControl();
    ackAll(congested, 0, 20, 20, 17);
    const start = 1000;
    let firstCut: number | null = null;
    for (let index = 0; firstCut === null && index < 200; index++) {
      const now = start + index * 17;
      if (congested.ack(Math.min(400, 20 + index * 20), now) !== null) firstCut = now - start;
    }
    expect(firstCut, "the first cut").not.toBeNull();
    expect(firstCut!, "within about a second of frames queueing").toBeLessThanOrEqual(1100);
  });

  it("backs off a link that only keyframes get through, and one slow keyframe ack cuts nothing", () => {
    // The link drops to 2 Mbps at 5 s, too slow for the rate: the viewer resyncs on keyframe
    // after keyframe, whose acks are all it sends.
    const rates = movingOverLink(new BitrateControl(), (now) => (now < 5000 ? 50_000 : 2000), 25);
    expect(rates[6], "lower within two seconds of the drop").toBeLessThan(rates[4]!);
    expect(
      Math.max(...rates.slice(10)),
      "around what the link carries, no jump back above it",
    ).toBeLessThanOrEqual(2500);

    // A viewer's first keyframe is acked once its decoder starts, late; quick deltas follow.
    const joining = new BitrateControl();
    expect(joining.ack(300, 300)).toBeNull();
    expect(
      ackAll(joining, 310, 300, 20, 17).every((kbps) => kbps > BITRATE.initialKbps),
      "never cut",
    ).toBe(true);
  });

  it("goes back to the rate before a cut after a second or two of clean acks, once", () => {
    const control = new BitrateControl();
    ackAll(control, 0, 20, 20, 17);
    const before = control.kbps;
    // A little over a second of queueing: one cut.
    ackAll(control, 400, 70, 300, 17);
    expect(control.kbps).toBeLessThan(before);
    const cleanFrom = 400 + 70 * 17;
    ackAll(control, cleanFrom, 2000 / 17, 20, 17);
    expect(control.kbps, "back within 2 s of clean acks").toBe(before);

    // Queueing again right after: that rate was too much for the link, so it climbs back gently.
    const again = cleanFrom + 2000;
    ackAll(control, again, 90, 300, 17);
    const cut = control.kbps;
    expect(cut).toBeLessThan(before);
    ackAll(control, again + 90 * 17, 2000 / 17, 20, 17);
    expect(control.kbps, "no second jump straight back").toBeLessThan(before);
    expect(control.kbps).toBeGreaterThanOrEqual(cut);
  });

  it("judges delay against the link's own round trip, so a far viewer isn't starved", () => {
    const far = new BitrateControl();
    // A steady 180 ms relay round trip is the link, not congestion.
    ackAll(far, 0, 10, 180);
    expect(ackAll(far, 1000, 300, 190)[0], "a far steady relay rises").toBeGreaterThan(
      BITRATE.initialKbps,
    );

    const steady = new BitrateControl();
    // 60 fps from Blender, but one frame in flight on a steady 44 ms link: an ack every 44 ms.
    expect(
      ackAll(steady, 0, 300, 44, 44).every((kbps) => kbps >= BITRATE.initialKbps),
      "frames faster than acks on a steady link hold the rate",
    ).toBe(true);
    expect(steady.kbps).toBeGreaterThanOrEqual(BITRATE.initialKbps);

    const handedOver = new BitrateControl();
    ackAll(handedOver, 0, 10, 300);
    handedOver.reset();
    // A quick baseline from the new viewer; its acks no longer look like queueing.
    expect(
      ackAll(handedOver, 1000, 10, 20).every((kbps) => kbps >= BITRATE.initialKbps),
      "a new lead viewer's link is measured afresh",
    ).toBe(true);
  });
});
