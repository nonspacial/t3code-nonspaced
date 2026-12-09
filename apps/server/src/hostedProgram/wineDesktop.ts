import type { HostedProgramProfile } from "@t3tools/contracts";

// Every Wine program in a prefix shares one wineserver and, by default, one desktop, bound to the
// X display of the first. Each hosted program has a display of its own, so a second program in
// the same prefix gets the first one's desktop window, hits X's BadWindow and exits. A desktop of
// its own, named per instance, binds to its own display.

/** What a launcher reads to start Wine in the instance's own desktop: `<name>,<width>x<height>`. */
export const WINE_DESKTOP_ENV = "T3_WINE_DESKTOP";

/** Wine's own loader, `wine` or `wine64`, by the name a command runs it as. */
const isWineLoader = (command: string) =>
  /^wine(64)?$/.test(command.slice(command.lastIndexOf("/") + 1));

/**
 * The profile runs in a Wine desktop of its own: as `launch.wineDesktop` says, else when its
 * command, or the program its `find` located, is Wine's loader.
 */
export const usesWineDesktop = (profile: HostedProgramProfile, program?: string) =>
  profile.launch.wineDesktop ??
  (isWineLoader(profile.launch.command[0]) || (program !== undefined && isWineLoader(program)));

/** Whether the command is Wine's own, which T3 starts in the desktop itself. */
export const runsWine = (profile: HostedProgramProfile, program: string) =>
  isWineLoader(profile.launch.command[0]) || isWineLoader(program);

/**
 * One per instance. Wine's `/desktop=` takes no comma, and Wine 9 cuts a name at its first space;
 * the T3 prefix is how a title is told apart as one of T3's desktops.
 */
export const wineDesktopName = (instanceId: string) => `t3-${instanceId}`;

export const wineDesktopValue = (name: string, width: number, height: number) =>
  `${name},${width}x${height}`;

/**
 * One of T3's Wine desktops, whose title names no document: the program's own title, unsaved
 * marker included, is drawn inside it. Wine 10 and later write "Desktop".
 */
export const isWineDesktopTitle = (title: string) => /^t3-[0-9a-f-]+ - wine desktop$/i.test(title);

/**
 * `wine <program> <args>` as `wine explorer /desktop=<desktop> <program> <args>`, the program a
 * Windows path (explorer starts it as Windows does, and takes no Unix path). A command that names
 * its own desktop gets this one instead: one name for every instance is the collision itself.
 */
export const wineDesktopCommand = (
  argv: ReadonlyArray<string>,
  desktop: string,
): ReadonlyArray<string> => {
  const [wine, ...args] = argv;
  if (wine === undefined) return argv;
  const [program, ...rest] =
    /^explorer(\.exe)?$/i.test(args[0] ?? "") && /^\/desktop(=|$)/i.test(args[1] ?? "")
      ? args.slice(2)
      : args;
  const windowsPath =
    program === undefined
      ? []
      : [program.startsWith("/") ? `Z:${program.replaceAll("/", "\\")}` : program];
  return [wine, "explorer", `/desktop=${desktop}`, ...windowsPath, ...rest];
};
