import type { HostedProgramProfile } from "@t3tools/contracts/hostedProgram";

// Every Wine program in a prefix shares one wineserver and, by default, one desktop, bound to the
// X display of the first. Each hosted program has a display of its own, so a second program in
// the same prefix gets the first one's desktop window, hits X's BadWindow and exits. A desktop of
// its own, named per instance, binds to its own display.

/** What a launcher reads to start Wine in the instance's own desktop: `<name>,<width>x<height>`. */
export const WINE_DESKTOP_ENV = "T3_WINE_DESKTOP";

/**
 * Where T3's `t3-wine-fit.exe` is, as a Unix path, for a launcher to start its program through:
 * `explorer "/desktop=$T3_WINE_DESKTOP" "$(winepath -w "$T3_WINE_FIT")" program.exe args`.
 */
export const WINE_FIT_ENV = "T3_WINE_FIT";

/** `native/wine-fit`'s build: keeps the program's main window filling its desktop. */
export const WINE_FIT_EXECUTABLE = "t3-wine-fit.exe";

/**
 * How a profile's launch meets Wine. `runsWine`: its command, or the program its `find` located,
 * is Wine's own loader (`wine` or `wine64`, maybe with a suffix such as `wine-staging`), which T3
 * starts in the desktop itself. `ownDesktop`: it runs in a Wine desktop of its own, as
 * `launch.wineDesktop` says, else whenever it runs Wine.
 */
export const wineLaunchOf = (profile: HostedProgramProfile, program?: string) => {
  const runsWine = [profile.launch.command[0], program].some(
    (command) =>
      command !== undefined &&
      /^wine(64)?(-[\w.]+)?$/.test(command.slice(command.lastIndexOf("/") + 1)),
  );
  return { runsWine, ownDesktop: profile.launch.wineDesktop ?? runsWine };
};

/** How a title is told apart as one of T3's desktops. */
const DESKTOP_PREFIX = "t3-";

/**
 * One per instance. Wine's `/desktop=` takes no comma, and Wine 9 cuts a name at its first space.
 */
export const wineDesktopName = (instanceId: string) => `${DESKTOP_PREFIX}${instanceId}`;

/** What `/desktop=` and `T3_WINE_DESKTOP` take: the desktop's name and its starting size. */
export const wineDesktopValue = (name: string, size: { width: number; height: number }) =>
  `${name},${size.width}x${size.height}`;

/**
 * One of T3's Wine desktops, whose title names no document: the program's own title, unsaved
 * marker included, is drawn inside it. Wine 10 and later write "Desktop".
 */
export const isWineDesktopTitle = (title: string) =>
  new RegExp(`^${DESKTOP_PREFIX}[0-9a-f-]+ - wine desktop$`, "i").test(title);

/** A Windows path for Wine's `explorer`, which takes no Unix path; any other path as it is. */
const windowsPath = (path: string) =>
  path.startsWith("/") ? `Z:${path.replaceAll("/", "\\")}` : path;

/**
 * `wine <program> <args>` as `wine explorer /desktop=<desktop> [<fit>] <program> <args>`, every
 * path a Windows one (explorer starts the program as Windows does). With `fit`, T3's fitter starts
 * the program and keeps its window filling the desktop. A command that names its own desktop gets
 * this one instead: one name for every instance is the collision itself.
 */
export const wineDesktopCommand = (
  argv: ReadonlyArray<string>,
  desktop: string,
  fit?: string,
): ReadonlyArray<string> => {
  const [wine, ...args] = argv;
  if (wine === undefined) return argv;
  const [program, ...rest] =
    /^explorer(\.exe)?$/i.test(args[0] ?? "") && /^\/desktop(=|$)/i.test(args[1] ?? "")
      ? args.slice(2)
      : args;
  const started = program === undefined ? [] : [...(fit === undefined ? [] : [fit]), program];
  return [wine, "explorer", `/desktop=${desktop}`, ...started.map(windowsPath), ...rest];
};
