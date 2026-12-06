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

/** Blender's own hook: the add-on, the desktop Blender and its setup are Blender's alone. */
export const hasBlenderHook = (profile: HostedProgramProfile) =>
  profile.hook?.extension === "blender";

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

/** The hidden display helper's command line for a program without a hook. */
export const programHelperArguments = (
  profile: HostedProgramProfile,
  launch: {
    readonly stateDir: string;
    /** The executable the profile's `find` located. */
    readonly program: string;
    /** A file project's file, or a folder project's folder; neither for an empty start. */
    readonly file?: string;
    readonly folder?: string;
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
    "--width",
    String(launch.width),
    "--height",
    String(launch.height),
    "--",
    ...programCommand(profile, launch.program, {
      ...(launch.file === undefined ? {} : { file: launch.file }),
      ...(launch.folder === undefined ? {} : { folder: launch.folder }),
    }),
  ];
};

const MODIFIER_KEYS: Readonly<Record<string, number>> = {
  ctrl: 29,
  control: 29,
  shift: 42,
  alt: 56,
  super: 125,
  meta: 125,
};
// Linux evdev codes by key name, as the helper's virtual keyboard takes them.
const LETTER_KEYS = "qwertyuiop.asdfghjkl.zxcvbnm";
const LETTER_ROW_STARTS = [16, 30, 44];
const keyCodeOf = (name: string): number | undefined => {
  if (/^[a-z]$/.test(name)) {
    const rows = LETTER_KEYS.split(".");
    const row = rows.findIndex((letters) => letters.includes(name));
    return LETTER_ROW_STARTS[row]! + rows[row]!.indexOf(name);
  }
  if (/^[0-9]$/.test(name)) return name === "0" ? 11 : Number(name) + 1;
  const f = /^f([1-9]|1[0-2])$/.exec(name);
  if (f === null) return undefined;
  const number = Number(f[1]);
  return number <= 10 ? 58 + number : number + 76;
};

/**
 * A profile's save shortcut, such as `Ctrl+S`, as the evdev keys to press in order: modifiers,
 * then one letter, digit or function key. Null when it can't be read.
 */
export const shortcutKeys = (shortcut: string): ReadonlyArray<number> | null => {
  const names = shortcut.split("+").map((name) => name.trim().toLowerCase());
  const key = keyCodeOf(names.at(-1) ?? "");
  const modifiers = names.slice(0, -1).flatMap((name) => {
    const code = MODIFIER_KEYS[name];
    return code === undefined ? [] : [code];
  });
  if (key === undefined || modifiers.length !== names.length - 1) return null;
  return [...modifiers, key];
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
