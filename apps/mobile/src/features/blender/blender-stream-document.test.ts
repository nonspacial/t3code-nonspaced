import { describe, expect, it } from "vite-plus/test";

import {
  blenderStreamMessage,
  blenderViewerReducer,
  initialBlenderViewer,
} from "./blender-stream-document";

describe("mobile Blender stream bridge", () => {
  it("reads who is in control and drops anything else", () => {
    expect(
      blenderStreamMessage('{"type":"control","canOperate":true,"controller":"another-viewer"}'),
    ).toEqual({ type: "control", canOperate: true, controller: "another-viewer" });
    expect(blenderStreamMessage('{"type":"control","canOperate":true,"controller":"me"}')).toBe(
      null,
    );
    expect(blenderStreamMessage("not json")).toBe(null);
    expect(blenderStreamMessage('{"type":"status","status":"unreachable"}')).toEqual({
      type: "status",
      status: "unreachable",
    });
    expect(blenderStreamMessage('{"type":"frameSize","width":1046,"height":2004}')).toEqual({
      type: "frameSize",
      width: 1046,
      height: 2004,
    });
  });
});

describe("mobile Blender viewer recovery", () => {
  it("refreshes a refused ticket a few times, then says the stream can't be reached", () => {
    let state = initialBlenderViewer("v0");
    for (const viewer of ["v1", "v2", "v3"]) {
      state = blenderViewerReducer(state, { type: "unauthorized", viewer });
      expect(state).toMatchObject({ status: "connecting", viewer });
    }
    state = blenderViewerReducer(state, { type: "unauthorized", viewer: "v4" });
    // Fresh tickets refused before the socket opens every time: the network, not the ticket.
    expect(state).toMatchObject({ status: "unreachable", viewer: "v3" });
    state = blenderViewerReducer(state, { type: "reconnect", viewer: "v5" });
    expect(state).toMatchObject({ status: "connecting", viewer: "v5" });
    state = blenderViewerReducer(state, { type: "unauthorized", viewer: "v6" });
    expect(state).toMatchObject({ status: "connecting", viewer: "v6" });

    // A live stream forgets earlier refusals, so a later one retries again.
    for (const viewer of ["v7", "v8"]) {
      state = blenderViewerReducer(state, { type: "unauthorized", viewer });
    }
    state = blenderViewerReducer(state, { type: "status", status: "live" });
    for (const viewer of ["v9", "v10", "v11"]) {
      state = blenderViewerReducer(state, { type: "unauthorized", viewer });
      expect(state, "retries after the stream was live").toMatchObject({
        status: "connecting",
        viewer,
      });
    }
  });
});
