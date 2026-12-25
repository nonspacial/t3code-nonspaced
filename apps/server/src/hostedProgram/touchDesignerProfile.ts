import {
  type HostedProgramProfile,
  TOUCHDESIGNER_PROFILE_ID,
} from "@t3tools/contracts/hostedProgram";

/**
 * TouchDesigner under Wine, through the TouchDesigner-Linux launcher, which picks the Wine runner
 * and the person's own prefix: TouchDesigner's licence lives there, so every hosted instance
 * shares it. No hook: a close shows TouchDesigner's own save prompt in the stream.
 */
export const TOUCHDESIGNER_PROFILE = {
  schemaVersion: 1,
  id: TOUCHDESIGNER_PROFILE_ID,
  name: "TouchDesigner",
  icon: "workflow",
  origin: "shipped",
  // The installer's command, which a T3 started without `~/.local/bin` on its PATH can't see.
  find: ["touchdesigner", "~/.local/bin/touchdesigner"],
  install: {
    link: "https://github.com/ismail-bahloul/TouchDesigner-Linux",
    steps: {
      linux: [
        "curl -sSL https://raw.githubusercontent.com/ismail-bahloul/TouchDesigner-Linux/main/install.sh | bash",
        "touchdesigner --list",
      ],
    },
  },
  launch: {
    // Without `--no-patch` the launcher rewrites the `.toe` to add its font fix before opening it.
    command: ["touchdesigner", "--no-patch", "{file}"],
    env: { TOUCH_NO_UPDATE_CHECK: "1" },
    display: "x11",
    audio: true,
    sessionBus: "user",
    // Every instance shares the person's prefix: each needs a Wine desktop of its own. The
    // launcher runs Wine itself, so it starts it there only if it reads `T3_WINE_DESKTOP`.
    wineDesktop: true,
  },
  window: {
    // Its app id is the Wine build's (`steam_proton`) for every window, and its splash and
    // launcher windows are named TouchDesigner too: only the main window's title names the
    // project, as `TouchDesigner <build>: <path>.toe`.
    titleMatch: ".toe",
    // Made fullscreen as it maps, Wine's window hangs.
    fullscreen: "afterAppear",
    hideFirstWindow: false,
    unsavedTitleMarker: "*",
  },
  project: { kind: "file", extensions: [".toe"], defaultOpen: "direct" },
  // Playing sound, it showed its save prompt about 3 s after a close.
  close: { answerTimeoutMs: 8000 },
  recovery: {
    files: [{ name: "{projectDir}/CrashAutoSave.{stem}.toe", sinceOpen: true }],
    note: "TouchDesigner has no timed autosave. If it crashes it writes CrashAutoSave.<name>.toe beside the project, which opens in safe mode, and T3 Code keeps a copy as the thread's recovery copy. That location is from TouchDesigner's documentation and hasn't been checked under Wine. The hosted TouchDesigner runs in your own Wine prefix, so it shares your preferences, recent files, licence and startup components; an MCP server inside it, such as twozero's, can be reached by any local process, outside T3 Code's agent lock and Allow agents. Wine draws TouchDesigner 22 px short of the window, so a thin strip shows at the bottom of the pane.",
  },
  resources: { expectedMemory: 3_000_000_000, expectedGpuMemory: 400_000_000 },
} satisfies HostedProgramProfile;
