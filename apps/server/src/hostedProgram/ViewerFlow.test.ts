import { describe, expect, it } from "@effect/vitest";

import { MAX_IN_FLIGHT_FRAMES, MAX_PENDING_FRAMES, ViewerFlow } from "./ViewerFlow.ts";

const frame = (key: boolean, id: number, settle = false) => ({
  key,
  settle,
  data: new Uint8Array([id]),
});
const ids = (frames: ReadonlyArray<{ readonly data: Uint8Array } | null>) =>
  frames.map((entry) => entry?.data[0] ?? null);

/** Fills the window with deltas after an acked keyframe, all sent at `now`. */
const filled = (flow: ViewerFlow, now = 0) => {
  flow.offer(frame(true, 0), now);
  flow.ack(now);
  for (let id = 1; id <= MAX_IN_FLIGHT_FRAMES; id++) flow.offer(frame(false, id), now);
};

describe("ViewerFlow", () => {
  it("waits for a keyframe and its ack, then keeps a few frames on the wire and the rest queued", () => {
    const flow = new ViewerFlow();
    expect(flow.offer(frame(false, 1), 0)).toEqual({ send: null, requestKeyframe: true });
    expect(ids([flow.offer(frame(true, 2), 0).send])).toEqual([2]);
    // Nothing follows a keyframe until it is acked: the viewer may still be starting its decoder.
    const gated = MAX_PENDING_FRAMES - 2;
    for (let id = 3; id < 3 + gated; id++) expect(flow.offer(frame(false, id), 0).send).toBeNull();
    expect(ids(flow.ack(0).send)).toEqual(Array.from({ length: gated }, (_, index) => 3 + index));
    for (let id = 3 + gated; id < 3 + MAX_IN_FLIGHT_FRAMES; id++) {
      expect(ids([flow.offer(frame(false, id), 0).send])).toEqual([id]);
    }
    // The window is full: later frames wait for acks, in order.
    expect(flow.offer(frame(false, 20), 0)).toEqual({ send: null, requestKeyframe: false });
    expect(flow.offer(frame(false, 21), 0).send).toBeNull();
    expect(ids([...flow.ack(0).send, ...flow.ack(0).send])).toEqual([20, 21]);
    expect(flow.ack(0).send).toEqual([]);

    // Each frame is timed from going out to its own ack, which feeds the bitrate. A keyframe or
    // a settle frame is larger than the rate makes frames: its ack says nothing about the link.
    const timed = new ViewerFlow();
    timed.offer(frame(true, 1), 100);
    timed.offer(frame(false, 2), 110);
    timed.offer(frame(false, 3, true), 120);
    expect(timed.ack(140), "the keyframe's own latency").toMatchObject({
      latencyMs: 40,
      measuresLink: false,
    });
    expect(timed.ack(200), "the delta's own latency").toEqual({
      send: [],
      latencyMs: 60,
      measuresLink: true,
      requestKeyframe: false,
    });
    expect(timed.ack(900), "a settle frame's").toMatchObject({
      latencyMs: 760,
      measuresLink: false,
    });
    expect(timed.ack(300).latencyMs, "an ack with nothing out").toBeNull();
  });

  it("drops queued deltas when a keyframe supersedes them", () => {
    const flow = new ViewerFlow();
    filled(flow);
    flow.offer(frame(false, 10), 0);
    flow.offer(frame(false, 11), 0);
    expect(flow.offer(frame(true, 12), 0)).toEqual({ send: null, requestKeyframe: false });
    flow.offer(frame(false, 13), 0);
    expect(ids(flow.ack(0).send)).toEqual([12]);
    expect(flow.ack(0).send).toEqual([]);

    // A resync waits for the next keyframe too, behind a full window.
    const resynced = new ViewerFlow();
    filled(resynced);
    resynced.offer(frame(false, 10), 0);
    resynced.resync();
    // Showing a pane asks for its keyframe itself; frames still out ask for nothing.
    expect(resynced.offer(frame(false, 11), 0).requestKeyframe, "resync asks nothing").toBe(false);
    expect(resynced.offer(frame(true, 12), 0).send, "the keyframe waits").toBeNull();
    expect(ids(resynced.ack(0).send), "then goes out alone").toEqual([12]);
  });

  it("falls back to the next keyframe when a slow viewer's queue overflows", () => {
    const flow = new ViewerFlow();
    filled(flow);
    for (let id = 1; id <= MAX_PENDING_FRAMES; id++) flow.offer(frame(false, 10 + id), 0);
    // The frames it's stuck on are still out, so it asks for nothing yet.
    expect(flow.offer(frame(false, 99), 0)).toEqual({ send: null, requestKeyframe: false });
    expect(flow.ack(0)).toEqual({
      send: [],
      latencyMs: 0,
      measuresLink: true,
      requestKeyframe: true,
    });
    for (let left = 1; left < MAX_IN_FLIGHT_FRAMES; left++) flow.ack(0);
    expect(flow.offer(frame(false, 100), 0)).toEqual({ send: null, requestKeyframe: true });
    expect(ids([flow.offer(frame(true, 101), 0).send])).toEqual([101]);

    // A stalled viewer asks for no keyframe until a stuck frame is acked, so it can't start a
    // keyframe storm: a second at 60 fps, with keyframes forced for others now and then.
    const stalled = new ViewerFlow();
    stalled.offer(frame(true, 0), 0);
    let requests = 0;
    for (let id = 1; id <= 60; id++) {
      if (stalled.offer(frame(id % 10 === 0, id), id * 16).requestKeyframe) requests += 1;
    }
    expect(requests, "keyframe requests from a stalled viewer").toBe(0);
  });
});
