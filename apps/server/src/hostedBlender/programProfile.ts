import {
  type HostedProgramLaunchPart,
  HostedProgramLaunchValue,
  type HostedProgramProfile,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

/** What a launch fills in a profile's argv; a placeholder with no value stays as written. */
export type Placeholders = {
  readonly file?: string;
  readonly folder?: string;
  readonly port?: number;
  readonly instanceId?: string;
  /** The hook plugin file T3 writes for the launch. */
  readonly plugin?: string;
};

/**
 * Fills every `{name}` in one pass with a function replacer, so a value is taken as written: a
 * `$&` or a placeholder inside it is never read as one.
 */
export const fillPlaceholders = (
  text: string,
  values: Readonly<Record<string, string | number | undefined>>,
) =>
  text.replace(/\{([A-Za-z]+)\}/g, (placeholder, name: string) => {
    const value = Object.hasOwn(values, name) ? values[name] : undefined;
    return value === undefined ? placeholder : String(value);
  });

const fill = (argv: ReadonlyArray<string>, values: Placeholders) =>
  argv.map((element) => fillPlaceholders(element, values));

/** The profile's launch argv for `program`, the executable its `find` located. */
export const programCommand = (
  profile: HostedProgramProfile,
  program: string,
  values: Placeholders,
) => [program, ...fill(profile.launch.command.slice(1), values)];

/** The arguments that load the profile's hook plugin, if it has one. */
export const hookArguments = (profile: HostedProgramProfile, values: Placeholders) =>
  profile.hook === undefined ? [] : fill(profile.hook.plugin.arguments, values);

export const isProjectFile = (profile: HostedProgramProfile, name: string) => {
  const lower = name.toLowerCase();
  return profile.project.extensions.some((extension) => lower.endsWith(extension.toLowerCase()));
};

/** `name` without the profile's extension it ends with exactly; recovery files are named so. */
export const recoveryStemOf = (profile: HostedProgramProfile, name: string) => {
  const extension = profile.project.extensions.find(
    (candidate) => name.endsWith(candidate) && name !== candidate,
  );
  return extension === undefined ? name : name.slice(0, -extension.length);
};

/** Without its own pattern, a profile's copy is `<stem>.wip-<tag>` with its first extension. */
const workingCopyPattern = (profile: HostedProgramProfile) =>
  profile.project.workingCopyName ?? `{stem}.wip-{tag}${profile.project.extensions[0] ?? ""}`;

/** The working copy of `masterName` for the thread tagged `tag`, beside its master. */
export const workingCopyNameOf = (
  profile: HostedProgramProfile,
  masterName: string,
  tag: string,
) => {
  const lower = masterName.toLowerCase();
  const extension = profile.project.extensions.find((candidate) =>
    lower.endsWith(candidate.toLowerCase()),
  );
  const stem = extension === undefined ? masterName : masterName.slice(0, -extension.length);
  return fillPlaceholders(workingCopyPattern(profile), { stem, tag });
};

/** What every working copy of the thread tagged `tag` ends with, after its master's stem. */
export const workingCopySuffixOf = (profile: HostedProgramProfile, tag: string) =>
  fillPlaceholders(workingCopyPattern(profile).slice("{stem}".length), { tag });

/** Blender keeps at most 32 save versions, the most a backup's `#` stands for. */
const SAVE_VERSIONS = 32;

/** A user or agent profile's pattern may name `..` or a path; backups only sit beside the copy. */
const isBesideCopy = (name: string) => name !== "." && name !== ".." && !/[\\/]/.test(name);

/** Every backup a save may leave beside the copy named `copyName`, numbered ones first to last. */
export const backupNamesOf = (profile: HostedProgramProfile, copyName: string) =>
  (profile.project.backups ?? [])
    .flatMap((pattern) => {
      // Split first, so a `#` in the copy's own name is never numbered.
      const pieces = pattern.split("#").map((piece) => fillPlaceholders(piece, { name: copyName }));
      return pieces.length === 1
        ? pieces
        : Array.from({ length: SAVE_VERSIONS }, (_, index) => pieces.join(String(index + 1)));
    })
    .filter(isBesideCopy);

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A profile's file name pattern as a regular expression: `#` is one or more digits. */
export const namePattern = (pattern: string, fills: Readonly<Record<string, string>>) =>
  new RegExp(
    `^${pattern
      .split(/(\{[a-z]+\}|#)/)
      .map((part) => {
        if (part === "#") return "\\d+";
        const name = part.slice(1, -1);
        const value =
          /^\{[a-z]+\}$/.test(part) && Object.hasOwn(fills, name) ? fills[name] : undefined;
        return escapeRegExp(value ?? part);
      })
      .join("")}$`,
  );

/**
 * Variables T3 and the helper set for every program, which a profile never replaces: the helper
 * drops the display, runtime and sound ones it sets itself, and these name the launch to its
 * hook and MCP.
 */
const SET_BY_T3: ReadonlySet<string> = new Set([
  "T3_PROGRAM_PROFILE",
  "T3_PROGRAM_INSTANCE_ID",
  "T3_CONTROL_SOCKET",
  "WAYLAND_DISPLAY",
  "WAYLAND_SOCKET",
  "DISPLAY",
  "XAUTHORITY",
  "XDG_RUNTIME_DIR",
  "TMPDIR",
  "LABWC_UPDATE_ACTIVATION_ENV",
  "PIPEWIRE_REMOTE",
  "PIPEWIRE_RUNTIME_DIR",
  "PULSE_SERVER",
  "PULSE_RUNTIME_PATH",
]);

/**
 * The variables a profile sets for its program: its own `launch.env`, filled as its argv is, and
 * each `tempDirEnv` name pointed at the program's private temp folder.
 */
export const profileVariables = (
  profile: HostedProgramProfile,
  launch: {
    readonly privateTemp: string;
    readonly file?: string;
    readonly folder?: string;
    readonly instanceId?: string;
  },
): ReadonlyArray<readonly [string, string]> => {
  const values = {
    ...(launch.file === undefined ? {} : { file: launch.file }),
    ...(launch.folder === undefined ? {} : { folder: launch.folder }),
    ...(launch.instanceId === undefined ? {} : { instanceId: launch.instanceId }),
  };
  return [
    ...Object.entries(profile.launch.env ?? {}).map(
      ([name, value]) => [name, fillPlaceholders(value, values)] as const,
    ),
    ...(profile.launch.tempDirEnv ?? []).map((name) => [name, launch.privateTemp] as const),
  ].filter(([name]) => !SET_BY_T3.has(name) && !name.startsWith("T3CODE_"));
};

/**
 * The hidden display helper's command line for a program without Blender's extension: the
 * profile's command, then the arguments that load its hook's plugin, if it has one.
 */
export const programHelperArguments = (
  profile: HostedProgramProfile,
  launch: {
    readonly stateDir: string;
    /** The helper's private temp folder for the program, its `TMPDIR`: `<stateDir>/tmp`. */
    readonly privateTemp: string;
    /** The executable the profile's `find` located. */
    readonly program: string;
    /** A file project's file, or a folder project's folder; neither for an empty start. */
    readonly file?: string;
    readonly folder?: string;
    readonly instanceId?: string;
    readonly width: number;
    readonly height: number;
  },
): ReadonlyArray<string> => {
  const { window } = profile;
  const matched = window.titleMatch !== undefined || window.appIdMatch !== undefined;
  return [
    "--state-dir",
    launch.stateDir,
    ...(window.titleMatch === undefined ? [] : ["--window-title", window.titleMatch]),
    ...(window.appIdMatch === undefined ? [] : ["--app-id", window.appIdMatch]),
    ...(matched && window.fullscreen === "afterAppear" ? ["--fullscreen", "after-appear"] : []),
    ...(matched && window.hideFirstWindow ? ["--hide-first-window"] : []),
    ...(profile.launch.display === "wayland" ? [] : ["--display", profile.launch.display]),
    ...(profile.launch.audio ? ["--audio"] : []),
    // The profile's variables reach the program alone, never labwc or the helper.
    ...profileVariables(profile, launch).flatMap(([name, value]) => ["--env", `${name}=${value}`]),
    "--width",
    String(launch.width),
    "--height",
    String(launch.height),
    "--",
    ...programCommand(profile, launch.program, {
      ...(launch.file === undefined ? {} : { file: launch.file }),
      ...(launch.folder === undefined ? {} : { folder: launch.folder }),
      ...(launch.instanceId === undefined ? {} : { instanceId: launch.instanceId }),
    }),
    ...hookArguments(profile, {}),
  ];
};

// Marks a value only a launch knows inside an argument, so a preview can name it.
const MARK = "\u0000";
export const markLaunchValue = (value: HostedProgramLaunchValue) => `${MARK}${value}${MARK}`;
const isLaunchValue = Schema.is(HostedProgramLaunchValue);

/** An argument or variable built from marked values, as text and the values it names. */
export const launchParts = (text: string): Array<HostedProgramLaunchPart> =>
  text
    .split(MARK)
    .flatMap((piece, index): Array<HostedProgramLaunchPart> =>
      piece === "" ? [] : index % 2 === 1 && isLaunchValue(piece) ? [{ value: piece }] : [piece],
    );
