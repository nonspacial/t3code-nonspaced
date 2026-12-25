import type { HostedProgramProfile } from "@t3tools/contracts/hostedProgram";
import { describe, expect, it } from "vite-plus/test";

import { BLENDER_PROFILE } from "./blenderProfile.ts";
import { BLENDER_HOOK } from "./blenderHook.ts";
import { answersAsk, CORE_HOOK, type HookAsk, hookSupports } from "./controlHook.ts";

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
  it("speaks every core message a hook declares, agentAccess included", () => {
    expect(
      (["state", "save", "quit", "reload", "restore", "agentAccess"] as const).every((m) =>
        hookSupports(PLUGIN, m),
      ),
    ).toBe(true);
    expect(hookSupports({ ...PLUGIN, hook: { ...PLUGIN.hook!, supports: [] } }, "save")).toBe(
      false,
    );
    expect(hookSupports(BLENDER_PROFILE, "reload")).toBe(true);
    expect(hookSupports(BLENDER_PROFILE, "agentAccess")).toBe(true);
  });

  it("names every quit's kind and deadline to a hook, a stop as a close", () => {
    const quit = { id: 4, hold: false, deadline: 1000 };
    expect(parsed(CORE_HOOK.quitLine({ ...quit, kind: "close", hold: true }))).toEqual({
      type: "quit",
      id: 4,
      kind: "close",
      hold: true,
      deadline: 1000,
    });
    expect(parsed(CORE_HOOK.quitLine({ ...quit, kind: "stop" }))).toEqual({
      type: "quit",
      id: 4,
      kind: "close",
      deadline: 1000,
    });
    expect(parsed(CORE_HOOK.quitLine({ ...quit, kind: "discard", filepath: "/w/a.fcad" }))).toEqual(
      {
        type: "quit",
        id: 4,
        kind: "discard",
        filepath: "/w/a.fcad",
        deadline: 1000,
      },
    );
    expect(parsed(CORE_HOOK.quitLine({ ...quit, kind: "save" }))).toEqual({
      type: "quit",
      id: 4,
      kind: "saveAndQuit",
      deadline: 1000,
    });
    expect(parsed(CORE_HOOK.quitLine({ ...quit, kind: "ifClean" }))).toEqual({
      type: "quit",
      id: 4,
      kind: "quitIfClean",
      deadline: 1000,
    });
  });

  it("sends Blender's add-on the quits it has always read", () => {
    const quit = { id: 4, hold: false, deadline: 1000 };
    expect(parsed(BLENDER_HOOK.quitLine({ ...quit, kind: "close" }))).toEqual({
      type: "quit",
      id: 4,
      save: false,
    });
    expect(parsed(BLENDER_HOOK.quitLine({ ...quit, kind: "close", hold: true }))).toEqual({
      type: "quit",
      id: 4,
      save: false,
      hold: true,
      deadline: 1000,
    });
    expect(
      parsed(BLENDER_HOOK.quitLine({ ...quit, kind: "discard", filepath: "/w/a.blend" })),
    ).toEqual({ type: "quit", id: 4, save: false, filepath: "/w/a.blend", deadline: 1000 });
    expect(parsed(BLENDER_HOOK.quitLine({ ...quit, kind: "save" }))).toEqual({
      type: "quit",
      id: 4,
      save: true,
      hold: true,
    });
    expect(parsed(BLENDER_HOOK.quitLine({ ...quit, kind: "ifClean" }))).toEqual({
      type: "quitIfClean",
      id: 4,
    });
  });

  it("takes an answer only to what T3 asked of the hook, by its kind", () => {
    const asked = new Map<number, HookAsk>([
      [1, "quit"],
      [2, "save"],
      [3, "request"],
      [4, "saveAndQuit"],
    ]);
    const answers = (profile: HostedProgramProfile, message: Record<string, unknown>) =>
      answersAsk(profile, message as never, (id) => asked.get(id));
    // An id T3 used for a window's close request was never asked of the hook.
    expect(answers(PLUGIN, { type: "quitAccepted", id: 9 })).toBe(false);
    expect(answers(PLUGIN, { type: "quitAccepted", id: 2 })).toBe(false);
    expect(answers(PLUGIN, { type: "quitAccepted", id: 1 })).toBe(true);
    expect(answers(PLUGIN, { type: "saved", id: 2, filepath: "", dirty: false, quit: false })).toBe(
      true,
    );
    expect(answers(PLUGIN, { type: "saved", id: 4, filepath: "", dirty: false })).toBe(true);
    // Each kind's own `saved`: a save in place stays open, Save and quit's doesn't.
    expect(answers(PLUGIN, { type: "saved", id: 2, filepath: "", dirty: false })).toBe(false);
    expect(answers(PLUGIN, { type: "saved", id: 4, filepath: "", dirty: false, quit: false })).toBe(
      false,
    );
    expect(answers(PLUGIN, { type: "saved", id: 3, filepath: "", dirty: false })).toBe(false);
    expect(answers(PLUGIN, { type: "saveFailed", id: 1, reason: "saveFailed" })).toBe(false);
    expect(answers(PLUGIN, { type: "reply", id: 3, result: null })).toBe(true);
    expect(answers(PLUGIN, { type: "reply", id: 1, result: null })).toBe(false);
    // A save made in the program, only from a hook that says it saves.
    const own = { type: "saved", filepath: "", dirty: false, quit: false };
    expect(answers(PLUGIN, own)).toBe(true);
    const noSave = { ...PLUGIN, hook: { ...PLUGIN.hook!, supports: ["state" as const] } };
    expect(answers(noSave, own)).toBe(false);
    expect(answers(PLUGIN, { type: "state", filepath: "", dirty: false })).toBe(true);
  });
});
