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

/** The variables the profile sets for its program, with a launch's placeholders filled. */
export const programEnvironment = (profile: HostedProgramProfile, values: Placeholders) =>
  Object.fromEntries(
    Object.entries(profile.launch.env ?? {}).map(([name, value]) => [
      name,
      fillPlaceholders(value, values),
    ]),
  );

/**
 * The document a main window's title names, without the unsaved marker the title read looks for:
 * the project file ending it, after its path or a `: ` (TouchDesigner's `TouchDesigner <build>:
 * <path>`), else what comes before its `titleMatch` (`<doc> - FreeCAD`). None without either.
 */
export const titledName = (profile: HostedProgramProfile, title: string) => {
  const { titleMatch, unsavedTitleMarker: marker } = profile.window;
  if (titleMatch === undefined) return undefined;
  const unmarked = (text: string) => {
    let named = text.trim();
    if (marker !== undefined && named.startsWith(marker)) named = named.slice(marker.length).trim();
    if (marker !== undefined && named.endsWith(marker))
      named = named.slice(0, -marker.length).trim();
    return named;
  };
  // A Windows program under Wine names it by its Windows path.
  const last = (
    unmarked(title)
      .split(/[\\/:]/)
      .at(-1) ?? ""
  ).trim();
  if (isProjectFile(profile, last)) return last;
  const end = title.lastIndexOf(titleMatch);
  if (end < 0) return undefined;
  const named = unmarked(title.slice(0, end));
  return named === "" ? undefined : named;
};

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
 * The hidden display helper's command line for a program without Blender's extension: the
 * profile's command, then the arguments that load its hook's plugin, if it has one.
 */
export const programHelperArguments = (
  profile: HostedProgramProfile,
  launch: {
    readonly stateDir: string;
    /** The executable the profile's `find` located. */
    readonly program: string;
    /** A file project's file, or a folder project's folder; neither for an empty start. */
    readonly file?: string;
    readonly folder?: string;
    readonly instanceId?: string;
    /** The person's own runtime directory, where their sound server's sockets are. */
    readonly userRuntime?: string;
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
    // The helper's own XDG_RUNTIME_DIR is the private folder T3 gives it.
    ...(profile.launch.audio && launch.userRuntime !== undefined
      ? ["--user-runtime", launch.userRuntime]
      : []),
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
