import type { HostedProgramProfile } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { BLENDER_PROFILE } from "./blenderProfile.ts";
import { hookSupports, quitLine } from "./controlHook.ts";

const PLUGIN: HostedProgramProfile = {
  schemaVersion: 1,
  id: "fakecad",
  name: "FakeCAD",
  origin: "user",
  find: ["fakecad"],
  launch: { command: ["fakecad", "{file}"], display: "wayland", audio: false, sessionBus: "user" },
  window: { fullscreen: "afterAppear", hideFirstWindow: false },
  project: { kind: "file", extensions: [".fcad"], defaultOpen: "direct" },
  recovery: { files: [], note: "None." },
  hook: {
    plugin: { arguments: ["--t3-hook"] },
    supports: ["state", "save", "quit", "reload", "restore", "agentAccess"],
  },
};

const parsed = (line: string) => JSON.parse(line) as Record<string, unknown>;

describe("the control hook's core protocol", () => {
  it("speaks reload and agentAccess only with Blender, whatever another hook declares", () => {
    expect(
      (["state", "save", "quit", "restore"] as const).every((m) => hookSupports(PLUGIN, m)),
    ).toBe(true);
    expect(hookSupports(PLUGIN, "reload")).toBe(false);
    expect(hookSupports(PLUGIN, "agentAccess")).toBe(false);
    expect(hookSupports(BLENDER_PROFILE, "reload")).toBe(true);
    expect(hookSupports(BLENDER_PROFILE, "agentAccess")).toBe(true);
  });

  it("names every quit's kind and deadline to a hook, a stop as a close", () => {
    const quit = { id: 4, hold: false, deadline: 1000 };
    expect(parsed(quitLine(PLUGIN, { ...quit, kind: "close", hold: true }))).toEqual({
      type: "quit",
      id: 4,
      kind: "close",
      hold: true,
      deadline: 1000,
    });
    expect(parsed(quitLine(PLUGIN, { ...quit, kind: "stop" }))).toEqual({
      type: "quit",
      id: 4,
      kind: "close",
      deadline: 1000,
    });
    expect(parsed(quitLine(PLUGIN, { ...quit, kind: "discard", filepath: "/w/a.fcad" }))).toEqual({
      type: "quit",
      id: 4,
      kind: "discard",
      filepath: "/w/a.fcad",
      deadline: 1000,
    });
    expect(parsed(quitLine(PLUGIN, { ...quit, kind: "save" }))).toEqual({
      type: "quit",
      id: 4,
      kind: "saveAndQuit",
      deadline: 1000,
    });
    expect(parsed(quitLine(PLUGIN, { ...quit, kind: "ifClean" }))).toEqual({
      type: "quit",
      id: 4,
      kind: "quitIfClean",
      deadline: 1000,
    });
  });

  it("sends Blender's add-on the quits it has always read", () => {
    const quit = { id: 4, hold: false, deadline: 1000 };
    expect(parsed(quitLine(BLENDER_PROFILE, { ...quit, kind: "close" }))).toEqual({
      type: "quit",
      id: 4,
      save: false,
    });
    expect(parsed(quitLine(BLENDER_PROFILE, { ...quit, kind: "close", hold: true }))).toEqual({
      type: "quit",
      id: 4,
      save: false,
      hold: true,
      deadline: 1000,
    });
    expect(
      parsed(quitLine(BLENDER_PROFILE, { ...quit, kind: "discard", filepath: "/w/a.blend" })),
    ).toEqual({ type: "quit", id: 4, save: false, filepath: "/w/a.blend", deadline: 1000 });
    expect(parsed(quitLine(BLENDER_PROFILE, { ...quit, kind: "save" }))).toEqual({
      type: "quit",
      id: 4,
      save: true,
      hold: true,
    });
    expect(parsed(quitLine(BLENDER_PROFILE, { ...quit, kind: "ifClean" }))).toEqual({
      type: "quitIfClean",
      id: 4,
    });
  });
});
