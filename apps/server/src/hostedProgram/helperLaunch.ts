import { CONTROL_SOCKET_ENV } from "./controlHook.ts";

// How T3 runs the hidden display helper, for every program it hosts.

/**
 * The helper's environment. T3's own variables never reach labwc or Blender, and neither do
 * `BLENDER_USER_*` overrides that could point a hosted Blender back at desktop settings, or a
 * control socket T3 was itself handed: a program's hook gets only its own launch's.
 */
export const helperEnvironment = (
  parent: Readonly<Record<string, string | undefined>>,
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(parent).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined &&
        !entry[0].startsWith("T3CODE_") &&
        !entry[0].startsWith("BLENDER_USER_") &&
        entry[0] !== CONTROL_SOCKET_ENV,
    ),
  );

/** The hidden display's size as a program starts, before any pane sizes it. */
export const LAUNCH_SIZE = { width: 1280, height: 720 };

const MIN_WIDTH = 320;
const MIN_HEIGHT = 240;
const MAX_WIDTH = 3840;
const MAX_HEIGHT = 2160;

/** A viewer's pane size as a display size: clamped, and even for H.264 4:2:0. */
export const displaySize = (width: number, height: number) => {
  const even = (value: number, min: number, max: number) =>
    Math.min(max, Math.max(min, Math.round(value))) & ~1;
  return { width: even(width, MIN_WIDTH, MAX_WIDTH), height: even(height, MIN_HEIGHT, MAX_HEIGHT) };
};

// The helper keeps its Wayland runtime beside the control socket only under a parent this short.
const HELPER_RUNTIME_PARENT_MAX = 64;
const CONTROL_DIR_NAME_LENGTH = "/t3hb-XXXXXX".length;

/** Where a launch's private control and runtime folder goes, so the helper never falls back. */
export const runtimeParent = (xdgRuntimeDir: string | undefined): string =>
  xdgRuntimeDir?.startsWith("/") &&
  // The helper and the socket path limit count UTF-8 bytes, not characters.
  Buffer.byteLength(xdgRuntimeDir) + CONTROL_DIR_NAME_LENGTH <= HELPER_RUNTIME_PARENT_MAX
    ? xdgRuntimeDir
    : "/tmp";
