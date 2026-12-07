import { describe, expect, it } from "@effect/vitest";

import type { HostedProgramLaunchPreview, HostedProgramLaunchValue } from "@t3tools/contracts";

import { BLENDER_PROFILE } from "./blenderProfile.ts";
import { TOUCHDESIGNER_PROFILE } from "./touchDesignerProfile.ts";

const BOTH_SOCKETS = { pipewire: true, pulse: true };
import { mcpPreview, roleEnvironment } from "./blenderMcpStdio.ts";
import {
  displaySize,
  helperArguments,
  helperEnvironment,
  launchPreview,
  newestBlenderConfigVersion,
  runtimeParent,
} from "./BlenderLaunch.ts";

describe("helperArguments", () => {
  const launch = {
    stateDir: "/state/thread-1",
    userResources: "/state/user-resources",
    blender: "/usr/bin/blender",
    addonPath: "/state/thread-1/t3_control.py",
    blendPath: "/work/models/hero.blend",
    controlSocket: "/run/user/1000/t3hb-1/control.sock",
    mcpPort: 41234,
    width: 1280,
    height: 720,
  };

  it("leaves embedded scripts to the user's own setting only when auto-run is allowed", () => {
    expect(helperArguments({ ...launch, autoRun: true })).not.toContain("--disable-autoexec");
    expect(helperArguments({ ...launch, autoRun: false })).toContain("--disable-autoexec");
  });

  it("runs Blender online, without embedded scripts, with the control add-on and its own ports", () => {
    expect(
      helperArguments({
        stateDir: "/state/thread-1",
        userResources: "/state/user-resources",
        blender: "/usr/bin/blender",
        addonPath: "/state/thread-1/t3_control.py",
        blendPath: "/work/models/hero.blend",
        controlSocket: "/run/user/1000/t3hb-1/control.sock",
        mcpPort: 41234,
        recover: null,
        width: 1280,
        height: 720,
      }),
    ).toEqual([
      "--state-dir",
      "/state/thread-1",
      "--user-resources",
      "/state/user-resources",
      "--window-title",
      "3D Viewport",
      "--hide-first-window",
      "--width",
      "1280",
      "--height",
      "720",
      "--",
      "/usr/bin/blender",
      "--online-mode",
      "-noaudio",
      "--disable-autoexec",
      "/work/models/hero.blend",
      "--python",
      "/state/thread-1/t3_control.py",
      "--",
      "--t3-control",
      "/run/user/1000/t3hb-1/control.sock",
      "--t3-mcp-port",
      "41234",
    ]);

    expect(
      helperArguments({ ...launch, mcpListen: true }).slice(-3),
      "the agent listener starts only when told to",
    ).toEqual(["--t3-mcp-port", "41234", "--t3-mcp-listen"]);
    expect(helperArguments(launch)).not.toContain("--t3-mcp-listen");

    expect(
      helperArguments({ ...launch, mcpSnapshot: "/state/blender-lab" }).slice(-2),
      "the launch's Blender Lab snapshot goes only when there is one",
    ).toEqual(["--t3-mcp-snapshot", "/state/blender-lab"]);
    expect(helperArguments(launch)).not.toContain("--t3-mcp-snapshot");

    const recovering = helperArguments({
      ...launch,
      recover: "/state/recovery/thread-1/session.blend",
    });
    // Blender still opens the user's file, so that stays the file it saves to.
    expect(recovering, "a recovery copy keeps the user's file open").toContain(
      "/work/models/hero.blend",
    );
    expect(recovering.slice(-2), "a recovery copy is restored over it").toEqual([
      "--t3-recover",
      "/state/recovery/thread-1/session.blend",
    ]);
  });
});

it("passes neither T3's own variables nor Blender folder overrides to the helper", () => {
  expect(
    helperEnvironment({
      PATH: "/usr/bin",
      HOME: "/home/me",
      T3CODE_THREAD_ID: "thread-1",
      T3CODE_AUTH_TOKEN: "secret",
      BLENDER_USER_CONFIG: "/home/me/.config/blender/5.3/config",
      BLENDER_USER_SCRIPTS: "/home/me/scripts",
      UNSET: undefined,
    }),
  ).toEqual({ PATH: "/usr/bin", HOME: "/home/me" });
});

it("copies settings from the newest Blender version folder", () => {
  expect(newestBlenderConfigVersion(["4.2", "5.10", "5.3", "scripts", "5.3.1"])).toBe("5.10");
  expect(newestBlenderConfigVersion(["notes"])).toBeUndefined();
});

it("keeps display sizes even and within the encoder's range", () => {
  expect(displaySize(1601, 901)).toEqual({ width: 1600, height: 900 });
  expect(displaySize(10, 10)).toEqual({ width: 320, height: 240 });
  expect(displaySize(9999, 9999)).toEqual({ width: 3840, height: 2160 });
});

it("keeps the helper's runtime under a parent short enough that it never falls back to /tmp", () => {
  expect(runtimeParent("/run/user/1000")).toBe("/run/user/1000");
  expect(runtimeParent(`/run/user/${"x".repeat(60)}`)).toBe("/tmp");
  expect(runtimeParent(undefined)).toBe("/tmp");
  expect(runtimeParent("relative")).toBe("/tmp");
  // 35 characters, but 60 bytes in UTF-8.
  expect(runtimeParent(`/run/user/${"é".repeat(25)}`)).toBe("/tmp");
});

describe("launchPreview", () => {
  const launch = {
    stateDir: "/state/thread-1",
    userResources: "/state/user-resources",
    blender: "/usr/bin/blender",
    addonPath: "/state/thread-1/t3_control.py",
    blendPath: "/work/models/hero.blend",
    controlSocket: "/run/user/1000/t3hb-1/control.sock",
    mcpPort: 41234,
    revision: "1700000000:2048",
    width: 1280,
    height: 720,
  };
  const values: Partial<Record<HostedProgramLaunchValue, string>> = {
    program: launch.blender,
    file: launch.blendPath,
    plugin: launch.addonPath,
    controlSocket: launch.controlSocket,
    mcpPort: String(launch.mcpPort),
    revision: launch.revision,
    recoveryCopy: "/state/thread-1/tmp/quit.blend",
    mcpSnapshot: "/state/thread-1/blender-lab",
  };
  const filled = (preview: HostedProgramLaunchPreview, conditions: ReadonlyArray<string>) =>
    preview.command
      .filter((arg) => arg.when === undefined || conditions.includes(arg.when))
      .map((arg) =>
        arg.parts.map((part) => (typeof part === "string" ? part : values[part.value])).join(""),
      );
  // Blender's own command line: what follows the helper's options.
  const blenderPart = (args: ReadonlyArray<string>) => args.slice(args.indexOf("--") + 1);

  it("is what the helper runs, filled in, with each thing only some launches add marked by its own condition", () => {
    const preview = launchPreview(BLENDER_PROFILE, BOTH_SOCKETS);
    const base = { ...launch, autoRun: true };
    expect(filled(preview, [])).toEqual(blenderPart(helperArguments(base)));
    // Each condition is one field of the launch, so each can hold without the others: a working
    // copy can have agents allowed with no listener, and a listener whose snapshot failed.
    const one = {
      embeddedScriptsOff: { autoRun: false },
      agentListening: { mcpListen: true },
      mcpSnapshot: { mcpSnapshot: values.mcpSnapshot! },
      timelineShown: { timeline: true },
      recovering: { recover: values.recoveryCopy! },
    } as const;
    for (const [condition, field] of Object.entries(one)) {
      expect(filled(preview, [condition]), condition).toEqual(
        blenderPart(helperArguments({ ...base, ...field })),
      );
    }
  });

  it("names the variables the hidden display helper sets for Blender", () => {
    expect(launchPreview(BLENDER_PROFILE, BOTH_SOCKETS).env).toEqual([
      { name: "XDG_RUNTIME_DIR", parts: [{ value: "privateRuntime" }] },
      { name: "TMPDIR", parts: [{ value: "privateTemp" }] },
      { name: "BLENDER_USER_RESOURCES", parts: [{ value: "userResources" }] },
      { name: "WAYLAND_DISPLAY", parts: [{ value: "waylandDisplay" }] },
      { name: "LABWC_UPDATE_ACTIVATION_ENV", parts: ["0"] },
    ]);
  });

  it("names another program's variables, and sound only through the sockets the helper finds", () => {
    expect(launchPreview(TOUCHDESIGNER_PROFILE, { pipewire: true, pulse: false }).env).toEqual([
      { name: "TOUCH_NO_UPDATE_CHECK", parts: ["1"] },
      { name: "T3_PROGRAM_PROFILE", parts: ["touchdesigner"] },
      { name: "T3_PROGRAM_INSTANCE_ID", parts: [{ value: "instanceId" }] },
      { name: "XDG_RUNTIME_DIR", parts: [{ value: "privateRuntime" }] },
      { name: "TMPDIR", parts: [{ value: "privateTemp" }] },
      { name: "XDG_SESSION_TYPE", parts: ["x11"] },
      { name: "DISPLAY", parts: [{ value: "x11Display" }] },
      { name: "PIPEWIRE_REMOTE", parts: [{ value: "pipewire" }] },
      { name: "LABWC_UPDATE_ACTIVATION_ENV", parts: ["0"] },
    ]);
  });
});

describe("mcpPreview", () => {
  const target = { port: 41234, blenderPath: "/usr/bin/blender", tmpDir: "/state/mcp-tmp" };
  const values: Partial<Record<HostedProgramLaunchValue, string>> = {
    mcpPort: String(target.port),
    mcpTemp: target.tmpDir,
  };
  const text = (parts: HostedProgramLaunchPreview["env"][number]["parts"]) =>
    parts.map((part) => (typeof part === "string" ? part : values[part.value])).join("");

  it("is what a session's MCP server runs: the setup check's blender-mcp, with roleEnvironment's variables", () => {
    const preview = mcpPreview({
      command: "/home/user/.local/bin/blender-mcp",
      blenderPath: target.blenderPath,
    });
    expect(preview.resolved).toBe(true);
    expect(preview.command).toEqual([{ parts: ["/home/user/.local/bin/blender-mcp"] }]);
    expect(
      Object.fromEntries(preview.env.map((variable) => [variable.name, text(variable.parts)])),
    ).toEqual(roleEnvironment({}, target));
  });

  it("names the program until setup has resolved it", () => {
    const preview = mcpPreview(null);
    expect(preview.resolved).toBe(false);
    expect(preview.command).toEqual([{ parts: [{ value: "mcpProgram" }] }]);
    expect(preview.env.find((variable) => variable.name === "BLENDER_PATH")?.parts).toEqual([
      { value: "program" },
    ]);
  });
});
