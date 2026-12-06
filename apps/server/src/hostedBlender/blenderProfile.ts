import type { HostedProgramProfile } from "@t3tools/contracts";
import { T3_CODE_HOSTED_BLENDER_INSTRUCTIONS } from "@t3tools/provider-core/server/orchestrationInstructions";

import { BLENDER_MCP_READ_ONLY_TOOLS } from "../provider/hostedBlenderMcp.ts";

/**
 * Blender, the first shipped profile. Its extension (`BlenderLaunch.ts`, the control add-on)
 * adds what no profile field says: the settings copy, `--disable-autoexec` outside full access,
 * and the add-on's own arguments.
 */
export const BLENDER_PROFILE = {
  schemaVersion: 1,
  id: "blender",
  name: "Blender",
  icon: "box",
  origin: "shipped",
  find: ["blender"],
  // The oldest Blender LTS still supported; raise it when that LTS reaches end of life.
  minVersion: "4.5",
  install: { link: "https://www.blender.org/download/" },
  launch: {
    // The official MCP add-on only starts with online access. A file on the command line also
    // keeps the splash screen away.
    command: ["blender", "--online-mode", "-noaudio", "{file}"],
    display: "wayland",
    audio: false,
    sessionBus: "user",
  },
  window: {
    // The title Blender gives a window holding a single 3D Viewport area.
    titleMatch: "3D Viewport",
    fullscreen: "onAppear",
    hideFirstWindow: true,
  },
  project: {
    kind: "file",
    extensions: [".blend"],
    defaultOpen: "workingCopy",
    workingCopyName: "{stem}.wip-{tag}.blend",
    backups: ["{name}#"],
  },
  recovery: {
    files: [
      { name: "quit.blend" },
      { name: "{stem}_#_autosave.blend", untitled: "#_autosave.blend", sinceOpen: true },
    ],
    note: "Blender writes quit.blend as it quits and autosaves every few minutes. T3 keeps the newest as the thread's recovery copy.",
  },
  hook: {
    plugin: { arguments: ["--python", "{plugin}"] },
    supports: ["state", "save", "quit", "reload", "restore", "agentAccess"],
    extension: "blender",
  },
  mcp: {
    command: ["blender-mcp"],
    // `localhost` is Blender Lab's own default and what its add-on listens on.
    env: { BLENDER_MCP_HOST: "localhost", BLENDER_MCP_PORT: "{port}" },
    readOnlyTools: BLENDER_MCP_READ_ONLY_TOOLS,
    portStaysOpenWarning: false,
  },
  agent: { instructions: T3_CODE_HOSTED_BLENDER_INSTRUCTIONS },
} satisfies HostedProgramProfile;
