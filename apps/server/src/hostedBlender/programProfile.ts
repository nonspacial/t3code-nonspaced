import type { HostedProgramProfile } from "@t3tools/contracts";

/** What a launch fills in a profile's argv; a placeholder with no value stays as written. */
export interface Placeholders {
  readonly file?: string;
  readonly folder?: string;
  readonly port?: number;
  readonly instanceId?: string;
  /** The hook plugin file T3 writes for the launch. */
  readonly plugin?: string;
}

const fill = (argv: ReadonlyArray<string>, values: Placeholders) =>
  argv.map((element) =>
    element.replace(/\{(file|folder|port|instanceId|plugin)\}/g, (placeholder, name: string) => {
      const value = values[name as keyof Placeholders];
      return value === undefined ? placeholder : String(value);
    }),
  );

/** The profile's launch argv for `program`, the executable its `find` located. */
export const programCommand = (
  profile: HostedProgramProfile,
  program: string,
  values: Placeholders,
): Array<string> => [program, ...fill(profile.launch.command.slice(1), values)];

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
  return workingCopyPattern(profile).replace("{stem}", stem).replace("{tag}", tag);
};

/** What every working copy of the thread tagged `tag` ends with, after its master's stem. */
export const workingCopySuffixOf = (profile: HostedProgramProfile, tag: string) =>
  workingCopyPattern(profile).slice("{stem}".length).replace("{tag}", tag);

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A profile's file name pattern as a regular expression: `#` is one or more digits. */
export const namePattern = (pattern: string, fills: Readonly<Record<string, string>>) =>
  new RegExp(
    `^${pattern
      .split(/(\{[a-z]+\}|#)/)
      .map((part) =>
        part === "#"
          ? "\\d+"
          : /^\{[a-z]+\}$/.test(part) && fills[part.slice(1, -1)] !== undefined
            ? escapeRegExp(fills[part.slice(1, -1)]!)
            : escapeRegExp(part),
      )
      .join("")}$`,
  );

/** Whether `entry`, beside the copy named `copyName`, is a backup a save of it left. */
export const isBackupOf = (profile: HostedProgramProfile, copyName: string, entry: string) =>
  (profile.project.backups ?? []).some((pattern) =>
    namePattern(pattern, { name: copyName }).test(entry),
  );
