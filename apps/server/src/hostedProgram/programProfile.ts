import {
  type HostedProgramLaunchPart,
  HostedProgramLaunchValue,
  type HostedProgramProfile,
} from "@t3tools/contracts/hostedProgram";
import * as Schema from "effect/Schema";

import { WINE_DESKTOP_ENV, WINE_FIT_ENV, wineDesktopCommand, wineLaunchOf } from "./wineDesktop.ts";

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

const unmarkedTitle = (profile: HostedProgramProfile, text: string) => {
  const marker = profile.window.unsavedTitleMarker;
  let named = text.trim();
  if (marker !== undefined && named.startsWith(marker)) named = named.slice(marker.length).trim();
  if (marker !== undefined && named.endsWith(marker)) named = named.slice(0, -marker.length).trim();
  return named;
};

/**
 * The project file a main window's title ends with, after its path or a `: `
 * (TouchDesigner's `TouchDesigner <build>: <path>`), and that path as written, if it has one.
 */
const titledFile = (profile: HostedProgramProfile, title: string) => {
  if (profile.window.titleMatch === undefined) return undefined;
  const unmarked = unmarkedTitle(profile, title);
  // A Windows program under Wine names it by its Windows path.
  const name = (unmarked.split(/[\\/:]/).at(-1) ?? "").trim();
  if (!isProjectFile(profile, name)) return undefined;
  const written = (unmarked.split(": ").at(-1) ?? "").trim();
  return { name, path: /[\\/]/.test(written) ? written : undefined };
};

/**
 * The document a main window's title names, without the unsaved marker the title read looks for:
 * the project file ending it (see `titledFile`), else what comes before its `titleMatch`
 * (`<doc> - FreeCAD`). None without either.
 */
export const titledName = (profile: HostedProgramProfile, title: string) => {
  const file = titledFile(profile, title);
  if (file !== undefined) return file.name;
  const { titleMatch } = profile.window;
  const end = titleMatch === undefined ? -1 : title.lastIndexOf(titleMatch);
  if (end < 0) return undefined;
  const named = unmarkedTitle(profile, title.slice(0, end));
  return named === "" ? undefined : named;
};

/**
 * Where the title's document is, when the title gives its path: absolute, with Wine's `Z:` drive
 * as `/`. Null when T3 can't tell where that path is (another drive, or a relative path), and
 * undefined when the title names the document alone.
 */
export const titledPath = (profile: HostedProgramProfile, title: string) => {
  const written = titledFile(profile, title)?.path;
  if (written === undefined) return undefined;
  const unix = written.replaceAll("\\", "/");
  if (unix.startsWith("/")) return unix;
  return /^z:\//i.test(unix) ? unix.slice(2) : null;
};

/** The arguments that load the profile's hook plugin, if it has one. */
export const hookArguments = (profile: HostedProgramProfile, values: Placeholders) =>
  profile.hook === undefined ? [] : fill(profile.hook.plugin.arguments, values);

export const isProjectFile = (profile: HostedProgramProfile, name: string) => {
  const lower = name.toLowerCase();
  return profile.project.extensions.some((extension) => lower.endsWith(extension.toLowerCase()));
};

/** `name` without the profile's extension it ends with, in any case; recovery files are named so. */
export const recoveryStemOf = (profile: HostedProgramProfile, name: string) => {
  const extension = profile.project.extensions.length === 0 ? "" : extensionOf(profile, name);
  return extension === "" || extension === name ? name : name.slice(0, -extension.length);
};

/**
 * The extension `name` ends with, as written there: the profile's that matches it, or with none
 * declared (any file) its own. Empty when it has none.
 */
const extensionOf = (profile: HostedProgramProfile, name: string) => {
  const { extensions } = profile.project;
  if (extensions.length === 0) {
    const dot = name.lastIndexOf(".");
    return dot > 0 ? name.slice(dot) : "";
  }
  const lower = name.toLowerCase();
  const match = extensions.find((candidate) => lower.endsWith(candidate.toLowerCase()));
  return match === undefined ? "" : name.slice(name.length - match.length);
};

/**
 * Without its own pattern, a profile's copy is `<stem>.wip-<tag>-<profile>` with its master's
 * extension, so programs sharing an extension never share a copy. Blender's names its own.
 */
const defaultInfix = (profile: HostedProgramProfile, tag: string) => `.wip-${tag}-${profile.id}`;

/** The working copy of `masterName` for the thread tagged `tag`, beside its master. */
export const workingCopyNameOf = (
  profile: HostedProgramProfile,
  masterName: string,
  tag: string,
) => {
  const extension = extensionOf(profile, masterName);
  const stem = masterName.slice(0, masterName.length - extension.length);
  const pattern = profile.project.workingCopyName;
  return pattern === undefined
    ? `${stem}${defaultInfix(profile, tag)}${extension}`
    : fillPlaceholders(pattern, { stem, tag });
};

/**
 * The name earlier builds gave a copy without its own pattern, with the profile's first
 * extension whatever the master's; undefined where that is today's name.
 */
export const earlierWorkingCopyNameOf = (
  profile: HostedProgramProfile,
  masterName: string,
  tag: string,
) => {
  const { extensions, workingCopyName } = profile.project;
  // A file profile took no file at all without extensions then.
  if (workingCopyName !== undefined || extensions.length === 0) return undefined;
  const extension = extensionOf(profile, masterName);
  const stem = masterName.slice(0, masterName.length - extension.length);
  const earlier = `${stem}${defaultInfix(profile, tag)}${extensions[0]}`;
  return earlier === workingCopyNameOf(profile, masterName, tag) ? undefined : earlier;
};

/** The extensions a master of the copy named `copyName` may have. */
export const masterExtensionsOf = (profile: HostedProgramProfile, copyName: string) =>
  profile.project.extensions.length === 0
    ? [extensionOf(profile, copyName)]
    : profile.project.extensions;

/** The stem of the master `name` is the thread's working copy of, or undefined when it is none. */
export const copyStemOf = (profile: HostedProgramProfile, name: string, tag: string) => {
  const pattern = profile.project.workingCopyName;
  if (pattern !== undefined) {
    const suffix = fillPlaceholders(pattern.slice("{stem}".length), { tag });
    return name.endsWith(suffix) ? name.slice(0, name.length - suffix.length) : undefined;
  }
  const infix = defaultInfix(profile, tag);
  const named = name.slice(0, name.length - extensionOf(profile, name).length);
  return named.endsWith(infix) ? named.slice(0, named.length - infix.length) : undefined;
};

/** Blender keeps at most 32 save versions, the most a backup's `#` stands for. */
const SAVE_VERSIONS = 32;

/**
 * Every backup a save may leave beside the copy named `copyName`, numbered ones first to last.
 * Only names made from the copy's whole name count, never the copy's own or a path: a profile
 * stored before T3 checked its patterns may still name another file.
 */
export const backupNamesOf = (profile: HostedProgramProfile, copyName: string) =>
  (profile.project.backups ?? [])
    .flatMap((pattern) => {
      // Split first, so a `#` in the copy's own name is never numbered.
      const pieces = pattern.split("#").map((piece) => fillPlaceholders(piece, { name: copyName }));
      return pieces.length === 1
        ? pieces
        : Array.from({ length: SAVE_VERSIONS }, (_, index) => pieces.join(String(index + 1)));
    })
    .filter((name) => name !== copyName && name.includes(copyName) && !/[\\/]/.test(name));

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
 * The variables a profile sets for its program, each name once with the value that takes effect:
 * its own `launch.env`, filled as its argv is, then each `tempDirEnv` name pointed at the
 * program's private temp folder. The profile's schema keeps out names T3 sets itself.
 */
export const profileVariables = (
  profile: HostedProgramProfile,
  launch: {
    readonly privateTemp: string;
    /** The thread's own temp folder for the program, which its `tempDirEnv` names. */
    readonly threadTemp?: string;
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
  // As the helper applies them, a later assignment of a name replaces an earlier one.
  const effective = new Map<string, string>([
    ...Object.entries(profile.launch.env ?? {}).map(
      ([name, value]) => [name, fillPlaceholders(value, values)] as const,
    ),
    ...(profile.launch.tempDirEnv ?? []).map(
      (name) => [name, launch.threadTemp ?? launch.privateTemp] as const,
    ),
  ]);
  return [...effective];
};

/**
 * The helper's command line for a program without Blender's extension: its command, then its
 * hook's plugin arguments. In a Wine desktop of its own, the helper takes the desktop's window as
 * the main one, a Wine command starts in it (through T3's fitter, if any), and the program gets
 * `T3_WINE_DESKTOP` and `T3_WINE_FIT`.
 */
export const programHelperArguments = (
  profile: HostedProgramProfile,
  launch: {
    readonly stateDir: string;
    /** The helper's private temp folder for the program, its `TMPDIR`: `<stateDir>/tmp`. */
    readonly privateTemp: string;
    /** The thread's own temp folder for the program, kept for its own recovery. */
    readonly threadTemp?: string;
    /** The executable the profile's `find` located. */
    readonly program: string;
    /** A file project's file, or a folder project's folder; neither for an empty start. */
    readonly file?: string;
    readonly folder?: string;
    readonly instanceId?: string;
    /** The person's own runtime directory, where their sound server's sockets are. */
    readonly userRuntime?: string;
    /** Where its MCP listens, for a profile that registers one. */
    readonly port?: number;
    readonly width: number;
    readonly height: number;
    /**
     * Its own Wine desktop: the name the helper matches, and what Wine takes (`<name>,<W>x<H>`,
     * the display's size).
     */
    readonly wineDesktop?: { readonly name: string; readonly value: string };
    /** `t3-wine-fit.exe`, which keeps the program's main window filling its Wine desktop. */
    readonly wineFit?: string;
  },
): ReadonlyArray<string> => {
  const { window } = profile;
  const desktop = launch.wineDesktop;
  const fit = desktop === undefined ? undefined : launch.wineFit;
  const matched =
    window.titleMatch !== undefined || window.appIdMatch !== undefined || desktop !== undefined;
  const command = programCommand(profile, launch.program, {
    ...(launch.file === undefined ? {} : { file: launch.file }),
    ...(launch.folder === undefined ? {} : { folder: launch.folder }),
    ...(launch.instanceId === undefined ? {} : { instanceId: launch.instanceId }),
    ...(launch.port === undefined ? {} : { port: launch.port }),
  });
  return [
    "--state-dir",
    launch.stateDir,
    ...(window.titleMatch === undefined ? [] : ["--window-title", window.titleMatch]),
    ...(window.appIdMatch === undefined ? [] : ["--app-id", window.appIdMatch]),
    ...(desktop === undefined ? [] : ["--wine-desktop", desktop.name]),
    ...(matched && window.fullscreen === "afterAppear" ? ["--fullscreen", "after-appear"] : []),
    ...(matched && window.hideFirstWindow ? ["--hide-first-window"] : []),
    ...(profile.launch.display === "wayland" ? [] : ["--display", profile.launch.display]),
    ...(profile.launch.audio ? ["--audio"] : []),
    // The helper's own XDG_RUNTIME_DIR is the private folder T3 gives it.
    ...(profile.launch.audio && launch.userRuntime !== undefined
      ? ["--user-runtime", launch.userRuntime]
      : []),
    // The helper fails the launch rather than hand a program the person's bus in its own's place.
    ...(profile.launch.sessionBus === "private" ? ["--session-bus", "private"] : []),
    // The profile's variables reach the program alone, never labwc or the helper.
    ...profileVariables(profile, launch).flatMap(([name, value]) => ["--env", `${name}=${value}`]),
    ...(desktop === undefined ? [] : ["--env", `${WINE_DESKTOP_ENV}=${desktop.value}`]),
    ...(fit === undefined ? [] : ["--env", `${WINE_FIT_ENV}=${fit}`]),
    "--width",
    String(launch.width),
    "--height",
    String(launch.height),
    "--",
    ...(desktop !== undefined && wineLaunchOf(profile, launch.program).runsWine
      ? wineDesktopCommand(command, desktop.value, fit)
      : command),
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

/** The variables of T3's own environment `passes` lets through, for a process T3 starts. */
export const passedEnvironment = (
  environment: Readonly<Record<string, string | undefined>>,
  passes: (name: string) => boolean,
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(environment).filter(
      (entry): entry is [string, string] => entry[1] !== undefined && passes(entry[0]),
    ),
  );
