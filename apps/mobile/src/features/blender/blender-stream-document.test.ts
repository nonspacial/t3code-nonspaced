import { describe, expect, it } from "vite-plus/test";

import {
  blenderStreamMessage,
  blenderViewerReducer,
  initialBlenderViewer,
} from "./blender-stream-document";

describe("mobile Blender viewer recovery", () => {
  it("refreshes a refused ticket a few times, then keeps trying with backoff while it can't reach the stream", () => {
    let state = initialBlenderViewer("v0");
    for (const viewer of ["v1", "v2", "v3"]) {
      state = blenderViewerReducer(state, { type: "refused", viewer });
      expect(state).toMatchObject({ status: "connecting", viewer, retryInMs: null });
    }
    // A fresh ticket refused again is the network: wait, then try again with another viewer.
    state = blenderViewerReducer(state, { type: "refused", viewer: "v4" });
    expect(state).toMatchObject({ status: "unreachable", viewer: "v3", retryInMs: 500 });
    state = blenderViewerReducer(state, { type: "retry", viewer: "v5" });
    expect(state).toMatchObject({ status: "unreachable", viewer: "v5", retryInMs: null });
    // The new viewer's own "connecting" doesn't hide that it still can't reach the stream.
    state = blenderViewerReducer(state, { type: "status", status: "connecting" });
    expect(state.status).toBe("unreachable");
    state = blenderViewerReducer(state, { type: "refused", viewer: "v6" });
    expect(state).toMatchObject({ status: "unreachable", retryInMs: 1000 });

    // Once live, earlier refusals are forgotten.
    state = blenderViewerReducer(state, { type: "retry", viewer: "v7" });
    state = blenderViewerReducer(state, { type: "status", status: "live" });
    state = blenderViewerReducer(state, { type: "refused", viewer: "v8" });
    expect(state).toMatchObject({ status: "connecting", viewer: "v8" });
  });

  it("stops for a viewer that died, until Reconnect", () => {
    let state = blenderViewerReducer(initialBlenderViewer("v2"), {
      type: "status",
      status: "error",
    });
    expect(state.status).toBe("error");
    state = blenderViewerReducer(state, { type: "reconnect", viewer: "v3" });
    expect(state).toMatchObject({ status: "connecting", viewer: "v3" });
  });
});

describe("mobile Blender stream bridge", () => {
  it("carries the stream's stats across whole, as web reads them", () => {
    const stats = {
      type: "stats",
      encoder: "x264enc",
      target: "window",
      memoryBytes: 1024,
      gpuMemoryBytes: 2048,
      softwareEncode: true,
    };
    expect(blenderStreamMessage(JSON.stringify(stats))).toEqual(stats);
  });
});
