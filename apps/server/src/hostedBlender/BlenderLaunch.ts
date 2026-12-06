import {
  HostedProgramLaunchCondition,
  type HostedProgramLaunchPart,
  type HostedProgramLaunchPreview,
  HostedProgramLaunchValue,
  type HostedProgramProfile,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { BLENDER_PROFILE } from "./blenderProfile.ts";
import { fillPlaceholders, hookArguments, programCommand } from "./programProfile.ts";

export interface BlenderLaunch {
  readonly stateDir: string;
  /** T3's copy of the user's Blender settings, used as `BLENDER_USER_RESOURCES`. */
  readonly userResources: string;
  readonly blender: string;
  readonly addonPath: string;
  readonly blendPath: string;
  readonly controlSocket: string;
  readonly mcpPort: number;
  /** A recovery copy or autosave the control add-on restores over `blendPath`. */
  readonly recover?: string | null;
  /** `blendPath`'s revision before Blender reads it, to tell a later change on disk. */
  readonly revision?: string | null;
  /** The official add-on listens on `mcpPort` for the thread's agent; otherwise it stays off. */
  readonly mcpListen?: boolean;
  /** The launch's own copy of Blender Lab's extension, the only one its grant may load. */
  readonly mcpSnapshot?: string;
  /** Embedded scripts follow the user's "Auto Run Python Scripts"; otherwise they are forced off. */
  readonly autoRun?: boolean;
  /** Blender's Timeline in a strip under the viewport window's 3D view. */
  readonly timeline?: boolean;
  readonly width: number;
  readonly height: number;
}

/**
 * The program's own command line: the profile's launch command, then what Blender's extension
 * adds. The helper runs it after its own options and a `--`.
 */
const programArguments = (
  launch: BlenderLaunch,
  profile: HostedProgramProfile,
): ReadonlyArray<string> => {
  const command = programCommand(profile, launch.blender, { file: launch.blendPath });
  // Before the file, so Blender reads it with embedded scripts off: only full-access threads let
  // them follow the user's setting.
  const fileAt = profile.launch.command.indexOf("{file}");
  if (launch.autoRun !== true) {
    command.splice(fileAt === -1 ? command.length : fileAt, 0, "--disable-autoexec");
  }
  return [
    ...command,
    ...hookArguments(profile, { plugin: launch.addonPath }),
    "--",
    "--t3-control",
    launch.controlSocket,
    "--t3-mcp-port",
    String(launch.mcpPort),
    ...(launch.revision ? ["--t3-revision", launch.revision] : []),
    ...(launch.recover ? ["--t3-recover", launch.recover] : []),
    ...(launch.mcpListen === true ? ["--t3-mcp-listen"] : []),
    ...(launch.timeline === true ? ["--t3-timeline"] : []),
    ...(launch.mcpSnapshot === undefined ? [] : ["--t3-mcp-snapshot", launch.mcpSnapshot]),
  ];
};

/**
 * The hidden display helper's command line: the profile's window rule, then the program's. The
 * helper sets Blender's private `TMPDIR` and `BLENDER_USER_RESOURCES` itself, because labwc
 * drops `TMPDIR` from programs it starts.
 */
export const helperArguments = (
  launch: BlenderLaunch,
  profile: HostedProgramProfile = BLENDER_PROFILE,
): ReadonlyArray<string> => [
  "--state-dir",
  launch.stateDir,
  "--user-resources",
  launch.userResources,
  ...(profile.window.titleMatch === undefined ? [] : ["--window-title", profile.window.titleMatch]),
  ...(profile.window.hideFirstWindow ? ["--hide-first-window"] : []),
  "--width",
  String(launch.width),
  "--height",
  String(launch.height),
  "--",
  ...programArguments(launch, profile),
];

// Marks a value only a launch knows inside the argv, so the preview can name it.
const MARK = "\u0000";
const mark = (value: HostedProgramLaunchValue) => `${MARK}${value}${MARK}`;
const isLaunchValue = Schema.is(HostedProgramLaunchValue);
const launchParts = (text: string): Array<HostedProgramLaunchPart> =>
  text
    .split(MARK)
    .flatMap((piece, index): Array<HostedProgramLaunchPart> =>
      piece === "" ? [] : index % 2 === 1 && isLaunchValue(piece) ? [{ value: piece }] : [piece],
    );

type Conditions = Readonly<Record<HostedProgramLaunchCondition, boolean>>;
const ALL_CONDITIONS: Conditions = {
  outsideFullAccess: true,
  agentsAllowed: true,
  timelineShown: true,
  recovering: true,
};

const markedLaunch = (on: Conditions): BlenderLaunch => ({
  stateDir: mark("privateRuntime"),
  userResources: mark("userResources"),
  blender: mark("program"),
  addonPath: mark("plugin"),
  blendPath: mark("file"),
  controlSocket: mark("controlSocket"),
  // Only ever written out as text.
  mcpPort: mark("mcpPort") as unknown as number,
  revision: mark("revision"),
  recover: on.recovering ? mark("recoveryCopy") : null,
  mcpListen: on.agentsAllowed,
  ...(on.agentsAllowed ? { mcpSnapshot: mark("mcpSnapshot") } : {}),
  timeline: on.timelineShown,
  autoRun: !on.outsideFullAccess,
  width: 0,
  height: 0,
});

/**
 * Exactly what a launch of `profile` runs, for Settings: the argv `helperArguments` builds, with
 * what only some launches add marked, and the variables the helper sets for the program (its
 * `program_env`, in Rust). Values only a launch knows are named, not filled.
 */
export const launchPreview = (profile: HostedProgramProfile): HostedProgramLaunchPreview => {
  const command = programArguments(markedLaunch(ALL_CONDITIONS), profile);
  const withouts = HostedProgramLaunchCondition.literals.map(
    (condition) =>
      [
        condition,
        new Set(programArguments(markedLaunch({ ...ALL_CONDITIONS, [condition]: false }), profile)),
      ] as const,
  );
  const display = profile.launch.display;
  const values = {
    file: mark("file"),
    folder: mark("folder"),
    port: mark("port"),
    instanceId: mark("instanceId"),
  };
  return {
    command: command.map((arg) => {
      const when = withouts.find(([, args]) => !args.has(arg))?.[0];
      return { parts: launchParts(arg), ...(when === undefined ? {} : { when }) };
    }),
    env: [
      ...Object.entries(profile.launch.env ?? {}).map(([name, value]) => ({
        name,
        parts: launchParts(fillPlaceholders(value, values)),
      })),
      ...(profile.launch.tempDirEnv ?? []).map((name) => ({
        name,
        parts: [{ value: "privateTemp" as const }],
      })),
      { name: "XDG_RUNTIME_DIR", parts: [{ value: "privateRuntime" }] },
      { name: "TMPDIR", parts: [{ value: "privateTemp" }] },
      { name: "BLENDER_USER_RESOURCES", parts: [{ value: "userResources" }] },
      ...(display === "x11"
        ? [{ name: "XDG_SESSION_TYPE", parts: ["x11"] }]
        : [{ name: "WAYLAND_DISPLAY", parts: [{ value: "waylandDisplay" as const }] }]),
      ...(display === "wayland"
        ? []
        : [{ name: "DISPLAY", parts: [{ value: "x11Display" as const }] }]),
      ...(profile.launch.audio
        ? [
            { name: "PIPEWIRE_REMOTE", parts: [{ value: "pipewire" as const }] },
            { name: "PULSE_SERVER", parts: [{ value: "pulse" as const }] },
          ]
        : []),
      { name: "LABWC_UPDATE_ACTIVATION_ENV", parts: ["0"] },
    ],
  };
};

/**
 * The helper's environment. T3's own variables never reach labwc or Blender, and neither do
 * `BLENDER_USER_*` overrides that could point a hosted Blender back at desktop settings.
 */
export const helperEnvironment = (
  parent: Readonly<Record<string, string | undefined>>,
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(parent).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined &&
        !entry[0].startsWith("T3CODE_") &&
        !entry[0].startsWith("BLENDER_USER_"),
    ),
  );

/** The newest `<major>.<minor>` folder in `~/.config/blender`, whose settings T3 copies. */
export const newestBlenderConfigVersion = (entries: ReadonlyArray<string>): string | undefined => {
  const versions = entries
    .map((entry) => ({ entry, match: /^(\d+)\.(\d+)$/.exec(entry) }))
    .filter((version) => version.match !== null)
    .map(({ entry, match }) => ({ entry, major: Number(match![1]), minor: Number(match![2]) }))
    .toSorted((a, b) => b.major - a.major || b.minor - a.minor);
  return versions[0]?.entry;
};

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
