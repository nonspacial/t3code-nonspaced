import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  HostedProgramProfile,
  HostedProgramProfileDraft,
  HostedProgramProfileToSave,
  HostedProgramsSettingsPatch,
} from "./hostedProgram.ts";

const decode = Schema.decodeUnknownExit(HostedProgramProfile);

const minimal = {
  schemaVersion: 1,
  id: "freecad",
  name: "FreeCAD",
  origin: "user",
  find: ["freecad"],
  launch: { command: ["freecad", "{file}"], display: "wayland", audio: true, sessionBus: "user" },
  window: { fullscreen: "onAppear", hideFirstWindow: false },
  project: { kind: "file", extensions: [".FCStd"], defaultOpen: "direct" },
  recovery: { files: [], note: "FreeCAD autosaves every 15 minutes." },
};

describe("HostedProgramProfile", () => {
  it("decodes a profile with only the fields every profile needs", () => {
    expect(decode(minimal)._tag).toBe("Success");
  });

  it("rejects a field it doesn't know, at the top or inside a group", () => {
    expect(decode({ ...minimal, versionedSaves: true })._tag).toBe("Failure");
    expect(decode({ ...minimal, launch: { ...minimal.launch, shell: "bash -c" } })._tag).toBe(
      "Failure",
    );
    expect(
      decode({ ...minimal, recovery: { files: [{ name: "x", folder: "home" }], note: "" } })._tag,
    ).toBe("Failure");
  });

  it("carries the schema version it was written for", () => {
    const { schemaVersion: _, ...unversioned } = minimal;
    expect(decode(unversioned)._tag).toBe("Failure");
    expect(decode({ ...minimal, schemaVersion: 2 })._tag).toBe("Failure");
  });

  it("names a working copy from the master's stem and the thread's tag", () => {
    const project = { ...minimal.project, defaultOpen: "workingCopy" };
    expect(
      decode({ ...minimal, project: { ...project, workingCopyName: "{stem}.wip-{tag}.FCStd" } })
        ._tag,
    ).toBe("Success");
    expect(
      decode({ ...minimal, project: { ...project, workingCopyName: "copy.FCStd" } })._tag,
    ).toBe("Failure");
  });

  it("saves a copy and its backups only by names beside the copy, each from its whole name", () => {
    const project = { ...minimal.project, defaultOpen: "workingCopy" };
    const save = Schema.decodeUnknownExit(HostedProgramProfileToSave);
    const draft = Schema.decodeUnknownExit(HostedProgramProfileDraft);
    const { origin: _, ...unsaved } = minimal;
    for (const bad of [
      { workingCopyName: "{stem}/../{tag}.FCStd" },
      { workingCopyName: "{stem}.wip-{tag}\\x.FCStd" },
      { backups: ["drawing.FCStd"] },
      { backups: ["{name}"] },
      { backups: ["#.bak"] },
      { backups: ["{name}/x"] },
    ]) {
      expect(save({ ...minimal, project: { ...project, ...bad } })._tag).toBe("Failure");
      expect(draft({ ...unsaved, project: { ...project, ...bad } })._tag).toBe("Failure");
      // A profile already stored so still reads, and T3 guards its names where it uses them.
      expect(decode({ ...minimal, project: { ...project, ...bad } })._tag).toBe("Success");
    }
    const good = { workingCopyName: "{stem}.wip-{tag}.FCStd", backups: ["{name}#", "{name}.bak"] };
    expect(save({ ...minimal, project: { ...project, ...good } })._tag).toBe("Success");
    expect(draft({ ...unsaved, project: { ...project, ...good } })._tag).toBe("Success");
  });

  it("lets only a shipped profile's hook name {plugin}, the file T3 writes for it", () => {
    const hook = { plugin: { arguments: ["--load", "{plugin}"] }, supports: ["state"] };
    expect(decode({ ...minimal, hook })._tag).toBe("Failure");
    expect(decode({ ...minimal, origin: "shipped", hook })._tag).toBe("Success");
    const own = { ...hook, plugin: { arguments: ["--load", "/home/me/t3hook.py"] } };
    expect(decode({ ...minimal, hook: own })._tag).toBe("Success");
  });

  it("takes only plain variable names, never one T3 sets itself, and no NUL in a value", () => {
    const withEnv = (env: object, tempDirEnv?: ReadonlyArray<string>) =>
      decode({
        ...minimal,
        launch: {
          ...minimal.launch,
          env,
          ...(tempDirEnv === undefined ? {} : { tempDirEnv }),
        },
      })._tag;
    expect(withEnv({ FREECAD_HOME: "/opt/freecad", _X1: "" }, ["FREECAD_USER_TEMP"])).toBe(
      "Success",
    );
    // A name with `=` would show as one variable and apply as another.
    for (const name of ["FOO=DISPLAY", "1ABC", "A-B", "", "A B"]) {
      expect(withEnv({ [name]: "x" }), name).toBe("Failure");
      expect(withEnv({}, [name]), name).toBe("Failure");
    }
    // Every name the helper sets for a program, Blender's settings, an X11 session and a private
    // session bus included.
    for (const reserved of [
      "DBUS_SESSION_BUS_ADDRESS",
      "DISPLAY",
      "TMPDIR",
      "T3_PROGRAM_INSTANCE_ID",
      "T3CODE_HOME",
      "BLENDER_USER_RESOURCES",
      "XDG_SESSION_TYPE",
    ]) {
      expect(withEnv({ [reserved]: "x" }), reserved).toBe("Failure");
      expect(withEnv({}, [reserved]), reserved).toBe("Failure");
    }
    expect(withEnv({ FREECAD_HOME: "/opt\u0000/evil" })).toBe("Failure");
  });
});

describe("HostedProgramsSettingsPatch", () => {
  it("takes an MCP path for Blender alone, whose MCP is found by its setup", () => {
    const patch = Schema.decodeUnknownExit(HostedProgramsSettingsPatch);
    expect(patch({ programs: { blender: { mcpPath: "/opt/blender-mcp" } } })._tag).toBe("Success");
    expect(patch({ programs: { fakecad: { allowAgents: true } } })._tag).toBe("Success");
    expect(patch({ programs: { fakecad: { mcpPath: "/opt/other-mcp" } } })._tag).toBe("Failure");
  });
});
