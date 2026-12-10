import { HostedProgramProfile } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { BLENDER_PROFILE } from "./blenderProfile.ts";
import { FREECAD_PROFILE } from "./freecadProfile.ts";
import { revisionOf } from "./profileConfirmation.ts";
import { profileListing } from "./profileRoute.ts";
import {
  backupNamesOf,
  copyStemOf,
  isProjectFile,
  programCommand,
  programHelperArguments,
  profileVariables,
  recoveryStemOf,
  titledName,
  titledPath,
  workingCopyNameOf,
} from "./programProfile.ts";
import { comboKeys } from "./programInput.ts";
import { titleSays } from "./programInstance.ts";
import { TOUCHDESIGNER_PROFILE } from "./touchDesignerProfile.ts";
import {
  isWineDesktopTitle,
  wineDesktopName,
  wineDesktopValue,
  wineLaunchOf,
} from "./wineDesktop.ts";
import {
  cleanupOf,
  decodeRunFacts,
  encodeRunFacts,
  type RunFacts,
  snapshotOf,
} from "./Recovery.ts";

/** A program with no hook: what every baseline rule is checked against besides Blender. */
const HOOKLESS: HostedProgramProfile = {
  schemaVersion: 1,
  id: "sketcher",
  name: "Sketcher",
  origin: "user",
  find: ["sketcher"],
  launch: {
    command: ["sketcher", "--port={port}", "{file}"],
    display: "x11",
    audio: true,
    sessionBus: "private",
  },
  window: { fullscreen: "afterAppear", hideFirstWindow: false, unsavedTitleMarker: "*" },
  project: {
    kind: "file",
    extensions: [".skt"],
    defaultOpen: "direct",
    workingCopyName: "{stem}-copy-{tag}.skt",
    backups: ["{name}.bak"],
  },
  recovery: {
    files: [{ name: "Crash.{stem}.skt" }],
    note: "Sketcher leaves a crash file when it dies.",
  },
};

const encodeProfile = Schema.encodeSync(HostedProgramProfile);
const decodeProfile = Schema.decodeUnknownSync(HostedProgramProfile);
const decodeProfileOption = Schema.decodeOption(HostedProgramProfile);

/** A Windows program run with Wine itself, and one launch of it in its own desktop. */
const WINE_PROGRAM: HostedProgramProfile = {
  ...HOOKLESS,
  id: "wine-sketcher",
  find: ["wine"],
  launch: { ...HOOKLESS.launch, command: ["wine", "{file}", "/quiet"] },
  window: { ...HOOKLESS.window, titleMatch: "- Sketcher", appIdMatch: "sketcher.exe" },
  project: { ...HOOKLESS.project, extensions: [".exe"] },
};
const DESKTOP = wineDesktopName("0a521efe-fa70-48f0-a546-c15610b03502");
const WINE_LAUNCH = {
  stateDir: "/s",
  privateTemp: "/s/tmp",
  program: "/usr/bin/wine64",
  file: "/w/My App/app.exe",
  width: 1576,
  height: 1906,
  wineDesktop: { name: DESKTOP, value: wineDesktopValue(DESKTOP, { width: 1576, height: 1906 }) },
};
const WINE_FIT = "/opt/T3 Code/hidden-display/t3-wine-fit.exe";
const withCommand = (command: readonly [string, ...Array<string>]): HostedProgramProfile => ({
  ...WINE_PROGRAM,
  launch: { ...WINE_PROGRAM.launch, command },
});
const withWineDesktop = (wineDesktop: boolean): HostedProgramProfile => ({
  ...WINE_PROGRAM,
  launch: { ...WINE_PROGRAM.launch, wineDesktop },
});
/** What the helper runs, after its own options. */
const wineCommand = (profile: HostedProgramProfile, wineFit?: string) => {
  const args = programHelperArguments(profile, {
    ...WINE_LAUNCH,
    ...(wineFit === undefined ? {} : { wineFit }),
  });
  return args.slice(args.indexOf("--") + 1);
};

describe("shipped profiles", () => {
  it("are valid profiles, the same after a round trip through their schema", () => {
    for (const profile of [BLENDER_PROFILE, TOUCHDESIGNER_PROFILE]) {
      const encoded = encodeProfile(profile);
      expect(decodeProfile(JSON.parse(JSON.stringify(encoded)))).toEqual(profile);
    }
  });
});

describe("FreeCAD's profile", () => {
  it("is a valid profile, the same after a round trip through its schema", () => {
    const encoded = encodeProfile(FREECAD_PROFILE);
    expect(decodeProfile(JSON.parse(JSON.stringify(encoded)))).toEqual(FREECAD_PROFILE);
  });

  it("opens its file directly on Wayland, never handing it to a desktop FreeCAD", () => {
    const args = programHelperArguments(FREECAD_PROFILE, {
      stateDir: "/s",
      privateTemp: "/s/tmp",
      threadTemp: "/temp/thread",
      program: "/usr/bin/freecad",
      file: "/w/part.FCStd",
      instanceId: "i1",
      width: 1280,
      height: 720,
    });
    expect(args).toEqual([
      "--state-dir",
      "/s",
      "--window-title",
      "- FreeCAD",
      "--env",
      "FREECAD_USER_TEMP=/temp/thread",
      "--width",
      "1280",
      "--height",
      "720",
      "--",
      "/usr/bin/freecad",
      "/w/part.FCStd",
    ]);
    expect(args.some((arg) => arg.includes("single-instance"))).toBe(false);
    expect(FREECAD_PROFILE.project.defaultOpen).toBe("direct");
    expect(isProjectFile(FREECAD_PROFILE, "parts/Bracket.fcstd")).toBe(true);
  });

  it("points its temp folder at the thread's own, TMPDIR at the launch's, and nothing of Blender's", () => {
    expect(
      profileVariables(FREECAD_PROFILE, { privateTemp: "/launch/tmp", threadTemp: "/temp/thread" }),
    ).toEqual([["FREECAD_USER_TEMP", "/temp/thread"]]);
    const listing = (profile: HostedProgramProfile) =>
      profileListing(
        { profile, revision: revisionOf(profile), confirmed: true, changedSinceConfirmed: false },
        null,
        { pipewire: false, pulse: false },
      ).launch?.env ?? [];
    const env = listing(FREECAD_PROFILE);
    const parts = (name: string) => env.find((variable) => variable.name === name)?.parts;
    expect(parts("FREECAD_USER_TEMP")).toEqual([{ value: "threadTemp" }]);
    expect(parts("TMPDIR")).toEqual([{ value: "privateTemp" }]);
    expect(parts("BLENDER_USER_RESOURCES")).toBeUndefined();
    expect(listing(BLENDER_PROFILE).some((v) => v.name === "BLENDER_USER_RESOURCES")).toBe(true);
  });

  it("reads the document and unsaved state from its real titles", () => {
    expect(titledName(FREECAD_PROFILE, " part - FreeCAD 26.3.0")).toBe("part");
    expect(titledName(FREECAD_PROFILE, "* part - FreeCAD 26.3.0")).toBe("part");
    expect(titledName(FREECAD_PROFILE, " my - part - FreeCAD 26.3.0")).toBe("my - part");
    expect(titledName(FREECAD_PROFILE, "FreeCAD 26.3.0")).toBeUndefined();
    expect("* part - FreeCAD 26.3.0".includes(FREECAD_PROFILE.window.unsavedTitleMarker)).toBe(
      true,
    );
    expect(FREECAD_PROFILE.quit.saveShortcut).toBe("Ctrl+S");
    expect(comboKeys(FREECAD_PROFILE.quit.saveShortcut)).toEqual([29, 31]);
  });
});

describe("profile rules", () => {
  it("fills a launch command per element, with the program it found first", () => {
    expect(
      programCommand(HOOKLESS, "/opt/sketcher/bin/sketcher", { file: "/w/a b.skt", port: 4100 }),
    ).toEqual(["/opt/sketcher/bin/sketcher", "--port=4100", "/w/a b.skt"]);
  });

  it("takes a value as written, never as a pattern or another placeholder", () => {
    expect(
      programCommand(HOOKLESS, "sketcher", { file: "/w/$&{port}$'{file}.skt", port: 4100 }),
    ).toEqual(["sketcher", "--port=4100", "/w/$&{port}$'{file}.skt"]);
    expect(workingCopyNameOf(BLENDER_PROFILE, "a$&b.blend", "3c4d5e6f")).toBe(
      "a$&b.wip-3c4d5e6f.blend",
    );
    expect(workingCopyNameOf(BLENDER_PROFILE, "my{tag}$'$$.blend", "3c4d5e6f")).toBe(
      "my{tag}$'$$.wip-3c4d5e6f.blend",
    );
  });

  it("reads a save shortcut as the evdev keys to press, modifiers first", () => {
    expect(comboKeys("Ctrl+S")).toEqual([29, 31]);
    expect(comboKeys("ctrl + shift + s")).toEqual([29, 42, 31]);
    expect(comboKeys("Alt+F2")).toEqual([56, 60]);
    expect(comboKeys("Ctrl+1")).toEqual([29, 2]);
    for (const unreadable of ["", "Ctrl+", "Ctrl+Hyper", "S+Ctrl", "Ctrl+S+D"]) {
      expect(comboKeys(unreadable), unreadable).toBeNull();
    }
  });

  it("launches a program without a hook with its window rule, its variables and nothing of Blender's", () => {
    expect(
      programHelperArguments(
        {
          ...HOOKLESS,
          launch: {
            ...HOOKLESS.launch,
            // A name in both is set once, to the value that takes effect: the temp folder's.
            env: {
              SKETCH_HOME: "/opt/sketch",
              SKETCH_RUN: "run-{instanceId}",
              SKETCH_TEMP: "/home/user/tmp",
            },
            tempDirEnv: ["SKETCH_TEMP"],
          },
          window: { ...HOOKLESS.window, appIdMatch: "sketcher" },
        },
        {
          stateDir: "/s",
          privateTemp: "/s/tmp",
          program: "/bin/sketcher",
          file: "/w/a.skt",
          instanceId: "i-1",
          width: 1280,
          height: 720,
        },
      ),
    ).toEqual([
      "--state-dir",
      "/s",
      "--app-id",
      "sketcher",
      "--fullscreen",
      "after-appear",
      "--display",
      "x11",
      "--audio",
      // Its own session bus for its lifetime, never the person's.
      "--session-bus",
      "private",
      "--env",
      "SKETCH_HOME=/opt/sketch",
      "--env",
      "SKETCH_RUN=run-i-1",
      "--env",
      "SKETCH_TEMP=/s/tmp",
      "--width",
      "1280",
      "--height",
      "720",
      "--",
      "/bin/sketcher",
      "--port={port}",
      "/w/a.skt",
    ]);
  });

  it("starts a Wine command in a Wine desktop of its own, named for the instance", () => {
    // Wine's `/desktop=` takes no comma, and Wine 9 cuts the name at a space.
    expect(DESKTOP).toMatch(/^[^, ]+$/);
    const args = programHelperArguments(WINE_PROGRAM, WINE_LAUNCH);
    // The rule still names the program's own windows, and the desktop's beside it.
    expect(args.slice(0, 10)).toEqual([
      "--state-dir",
      "/s",
      "--window-title",
      "- Sketcher",
      "--app-id",
      "sketcher.exe",
      "--wine-desktop",
      DESKTOP,
      "--fullscreen",
      "after-appear",
    ]);
    expect(args).toContain(`T3_WINE_DESKTOP=${DESKTOP},1576x1906`);
    // explorer starts the program as Windows does, so a Unix path goes by Wine's Z: drive.
    expect(wineCommand(WINE_PROGRAM)).toEqual([
      "/usr/bin/wine64",
      "explorer",
      `/desktop=${DESKTOP},1576x1906`,
      "Z:\\w\\My App\\app.exe",
      "/quiet",
    ]);
    expect(wineCommand(withCommand(["wine", "C:\\a.exe"]))).toEqual([
      "/usr/bin/wine64",
      "explorer",
      `/desktop=${DESKTOP},1576x1906`,
      "C:\\a.exe",
    ]);
  });

  it("starts a Wine command's program through T3's fitter when there is one", () => {
    expect(wineCommand(WINE_PROGRAM, WINE_FIT)).toEqual([
      "/usr/bin/wine64",
      "explorer",
      `/desktop=${DESKTOP},1576x1906`,
      "Z:\\opt\\T3 Code\\hidden-display\\t3-wine-fit.exe",
      "Z:\\w\\My App\\app.exe",
      "/quiet",
    ]);
    expect(programHelperArguments(WINE_PROGRAM, { ...WINE_LAUNCH, wineFit: WINE_FIT })).toContain(
      `T3_WINE_FIT=${WINE_FIT}`,
    );
    // Only a program in a Wine desktop of its own has a window to fit.
    const { wineDesktop: _, ...noDesktop } = WINE_LAUNCH;
    expect(
      programHelperArguments(HOOKLESS, { ...noDesktop, wineFit: WINE_FIT }).join(" "),
    ).not.toContain("t3-wine-fit");
  });

  it("gives a Wine command that names its own desktop this instance's instead", () => {
    // One name for every instance is the collision itself; its program and arguments stay.
    for (const own of ["/desktop=mine,800x600", "/desktop"]) {
      expect(wineCommand(withCommand(["wine", "explorer", own, "/w/x.exe", "-q"])), own).toEqual([
        "/usr/bin/wine64",
        "explorer",
        `/desktop=${DESKTOP},1576x1906`,
        "Z:\\w\\x.exe",
        "-q",
      ]);
    }
  });

  it("tells a launcher that runs Wine itself its desktop, and leaves its command as written", () => {
    const args = programHelperArguments(TOUCHDESIGNER_PROFILE, {
      ...WINE_LAUNCH,
      program: "/home/me/.local/bin/touchdesigner",
      wineFit: WINE_FIT,
    });
    expect(args.slice(args.indexOf("--") + 1)).toEqual([
      "/home/me/.local/bin/touchdesigner",
      "--no-patch",
      "/w/My App/app.exe",
    ]);
    expect(args).toContain(`T3_WINE_DESKTOP=${DESKTOP},1576x1906`);
    expect(args).toContain(`T3_WINE_FIT=${WINE_FIT}`);
  });

  it("knows a Wine launch by Wine's loader, or by the profile's word", () => {
    for (const [profile, program, runsWine, ownDesktop] of [
      [WINE_PROGRAM, undefined, true, true],
      [HOOKLESS, "/opt/wine/bin/wine64", true, true],
      [HOOKLESS, "/usr/bin/wine-staging", true, true],
      [HOOKLESS, "/opt/wine-stable/bin/wine-stable", true, true],
      [HOOKLESS, "/opt/wine/bin/wine64-preloader", true, true],
      [HOOKLESS, "/usr/bin/winecfg", false, false],
      [HOOKLESS, "/usr/bin/winetricks", false, false],
      [HOOKLESS, undefined, false, false],
      [TOUCHDESIGNER_PROFILE, "/home/me/.local/bin/touchdesigner", false, true],
      [withWineDesktop(false), undefined, true, false],
    ] as const) {
      expect(wineLaunchOf(profile, program), `${profile.id} ${program}`).toEqual({
        runsWine,
        ownDesktop,
      });
    }
    // A profile never sets the variables T3 sets.
    for (const name of ["T3_WINE_DESKTOP", "T3_WINE_FIT"]) {
      expect(
        Option.isNone(
          decodeProfileOption({
            ...encodeProfile(WINE_PROGRAM),
            launch: { ...WINE_PROGRAM.launch, env: { [name]: "x" } },
          }),
        ),
        name,
      ).toBe(true);
    }
  });

  it("shows a Wine launch's desktop in Settings as a value only the launch knows", () => {
    const listed = profileListing(
      {
        profile: WINE_PROGRAM,
        revision: revisionOf(WINE_PROGRAM),
        confirmed: true,
        changedSinceConfirmed: false,
      },
      null,
      { pipewire: false, pulse: false },
    ).launch;
    expect(listed?.command.slice(1, 4).map((arg) => arg.parts)).toEqual([
      ["explorer"],
      ["/desktop=", { value: "wineDesktop" }],
      [{ value: "wineFit" }],
    ]);
    const env = (name: string) => listed?.env.find((variable) => variable.name === name)?.parts;
    expect(env("T3_WINE_DESKTOP")).toEqual([{ value: "wineDesktop" }]);
    expect(env("T3_WINE_FIT")).toEqual([{ value: "wineFit" }]);
  });

  it("reads nothing of the document or unsaved state from a Wine desktop's title", () => {
    const name = DESKTOP;
    // Wine 9 writes "Wine desktop", Wine 10 and later "Wine Desktop".
    for (const title of [`${name} - Wine desktop`, `${name} - Wine Desktop`]) {
      expect(isWineDesktopTitle(title)).toBe(true);
      const desktop = { id: 1, title, appId: "explorer.exe", parent: null, main: true };
      expect(titleSays(TOUCHDESIGNER_PROFILE, [desktop]), title).toBe("unknown");
      expect(
        titleSays(
          {
            ...TOUCHDESIGNER_PROFILE,
            window: { ...TOUCHDESIGNER_PROFILE.window, titleMatch: "Wine" },
          },
          [desktop],
        ),
      ).toBe("unknown");
    }
    expect(isWineDesktopTitle("Default - Wine desktop")).toBe(false);
    // A launcher that ran TouchDesigner outside the desktop: its own title still says.
    const own = {
      id: 2,
      title: "TouchDesigner 2025: z:/w/set.toe*",
      appId: "",
      parent: null,
      main: true,
    };
    expect(titleSays(TOUCHDESIGNER_PROFILE, [own])).toBe(false);
  });

  it("reads the document a main window's title names, by the profile's format", () => {
    const freecadLike: HostedProgramProfile = {
      ...HOOKLESS,
      window: { ...HOOKLESS.window, titleMatch: " - FakeCAD", unsavedTitleMarker: "*" },
      project: { ...HOOKLESS.project, extensions: [".fcad"] },
    };
    for (const [profile, title, named] of [
      [freecadLike, "* drawing - FakeCAD", "drawing"],
      [freecadLike, "Start Page", undefined],
      [TOUCHDESIGNER_PROFILE, "TouchDesigner 2025.32460: z:/w/My Set.toe*", "My Set.toe"],
      [TOUCHDESIGNER_PROFILE, "TouchDesigner 2025.32460: C:\\Users\\me\\set.toe", "set.toe"],
      [TOUCHDESIGNER_PROFILE, "TouchDesigner 2025: set.toe", "set.toe"],
      [TOUCHDESIGNER_PROFILE, "TouchDesigner", undefined],
    ] as const) {
      expect(titledName(profile, title), title).toBe(named);
    }
    // Where it gives the path, the file is that path: Wine's Z: drive is /, and any other drive
    // is nowhere T3 can name.
    for (const [title, at] of [
      ["TouchDesigner 2025.32460: z:/w/My Set.toe*", "/w/My Set.toe"],
      ["TouchDesigner 2025.32460: Z:\\w\\set.toe", "/w/set.toe"],
      ["TouchDesigner 2025.32460: C:\\Users\\me\\set.toe", null],
      ["TouchDesigner 2025: set.toe", undefined],
    ] as const) {
      expect(titledPath(TOUCHDESIGNER_PROFILE, title), title).toBe(at);
    }
  });

  it("opens only the profile's own files, whatever their case", () => {
    expect(recoveryStemOf(FREECAD_PROFILE, "Bracket.fcstd")).toBe("Bracket");
    expect(recoveryStemOf(FREECAD_PROFILE, "Bracket.FCStd")).toBe("Bracket");
    expect(isProjectFile(HOOKLESS, "plans/Floor.SKT")).toBe(true);
    expect(isProjectFile(HOOKLESS, "plans/floor.blend")).toBe(false);
    expect(isProjectFile(BLENDER_PROFILE, "plans/floor.skt")).toBe(false);
  });

  it("names a working copy and its backups by the profile's patterns", () => {
    expect(workingCopyNameOf(HOOKLESS, "Floor.SKT", "3c4d5e6f")).toBe("Floor-copy-3c4d5e6f.skt");
    expect(backupNamesOf(HOOKLESS, "f.skt")).toEqual(["f.skt.bak"]);
    // Blender's save versions, `.blend1` to `.blend32`, and nothing past them.
    expect(backupNamesOf(BLENDER_PROFILE, "f$&#.blend")).toEqual(
      Array.from({ length: 32 }, (_, index) => `f$&#.blend${index + 1}`),
    );
  });

  it("never names a backup outside the copy's own folder", () => {
    const escaping: HostedProgramProfile = {
      ...HOOKLESS,
      project: { ...HOOKLESS.project, backups: ["../{name}.bak", "sub/{name}", "..", "{name}~"] },
    };
    expect(backupNamesOf(escaping, "f.skt")).toEqual(["f.skt~"]);
  });

  it("names a backup only from the copy's whole name, never the copy itself or another file", () => {
    // As a stored profile may still hold them: a literal name, the copy's own, a bare number.
    const stored: HostedProgramProfile = {
      ...HOOKLESS,
      project: { ...HOOKLESS.project, backups: ["f.skt", "{name}", "#.bak", "{name}.bak"] },
    };
    expect(backupNamesOf(stored, "f-copy-3c4d5e6f.skt")).toEqual(["f-copy-3c4d5e6f.skt.bak"]);
  });

  it("keeps the master's own extension in the default copy name, and knows the older name", () => {
    const twoKinds: HostedProgramProfile = {
      ...HOOKLESS,
      project: { kind: "file", extensions: [".skt", ".sketch"], defaultOpen: "workingCopy" },
    };
    expect(workingCopyNameOf(twoKinds, "Floor.skt", "3c4d5e6f")).toBe(
      "Floor.wip-3c4d5e6f-sketcher.skt",
    );
    expect(workingCopyNameOf(twoKinds, "Floor.SKETCH", "3c4d5e6f")).toBe(
      "Floor.wip-3c4d5e6f-sketcher.SKETCH",
    );
    // Copies this version named with the first extension are still the thread's copies.
    for (const name of [
      "Floor.wip-3c4d5e6f-sketcher.SKETCH",
      "Floor.wip-3c4d5e6f-sketcher.skt",
      "Floor.wip-3c4d5e6f-sketcher.sketch",
    ]) {
      expect(copyStemOf(twoKinds, name, "3c4d5e6f")).toBe("Floor");
    }
    expect(copyStemOf(twoKinds, "Floor.sketch", "3c4d5e6f")).toBeUndefined();
    expect(copyStemOf(twoKinds, "Floor.wip-00000000-sketcher.skt", "3c4d5e6f")).toBeUndefined();
    expect(copyStemOf(HOOKLESS, "Floor-copy-3c4d5e6f.skt", "3c4d5e6f")).toBe("Floor");
    expect(copyStemOf(BLENDER_PROFILE, "cube.wip-3c4d5e6f.blend", "3c4d5e6f")).toBe("cube");
    // A profile that takes any file keeps that file's own extension.
    const anyFile: HostedProgramProfile = {
      ...twoKinds,
      project: { ...twoKinds.project, extensions: [] },
    };
    expect(workingCopyNameOf(anyFile, "notes.txt", "3c4d5e6f")).toBe(
      "notes.wip-3c4d5e6f-sketcher.txt",
    );
    expect(copyStemOf(anyFile, "notes.wip-3c4d5e6f-sketcher.txt", "3c4d5e6f")).toBe("notes");
  });

  it("fills only the placeholders a launch gives, never inherited names", () => {
    const tricky: HostedProgramProfile = {
      ...HOOKLESS,
      launch: {
        ...HOOKLESS.launch,
        command: ["sketcher", "{constructor}", "{toString}", "{file}"],
      },
    };
    expect(programCommand(tricky, "/bin/sketcher", { file: "a.skt" })).toEqual([
      "/bin/sketcher",
      "{constructor}",
      "{toString}",
      "a.skt",
    ]);
  });

  it("keeps the program's own crash file as the recovery copy", () => {
    const files = [
      { name: "Crash.floor.skt", mtimeMs: 10 },
      { name: "quit.blend", mtimeMs: 20 },
    ];
    expect(snapshotOf(files, { stem: "floor", since: 0 }, HOOKLESS)).toBe("Crash.floor.skt");
    expect(snapshotOf(files, { stem: "wall", since: 0 }, HOOKLESS)).toBeUndefined();
    expect(snapshotOf(files, { stem: null, since: 0 }, HOOKLESS)).toBeUndefined();
  });
});

describe("unknown unsaved state", () => {
  const facts: RunFacts = {
    restore: "none",
    endFile: { file: { kind: "workspace", relativePath: "a.skt" }, path: "/w/a.skt", since: 0 },
    saved: false,
    clean: "unknown",
  };

  it("survives the run facts salvage reads back", () => {
    expect(Option.getOrThrow(decodeRunFacts(encodeRunFacts(facts)))).toEqual(facts);
    // What every run wrote before unknown existed still reads.
    expect(Option.getOrThrow(decodeRunFacts(encodeRunFacts({ ...facts, clean: true }))).clean).toBe(
      true,
    );
  });

  it("is never read as clean, and never turns a close into a crash", () => {
    const run = { restore: facts.restore, saved: facts.saved, clean: facts.clean };
    expect(cleanupOf({ ...run, ending: "closed" })).toEqual({ action: "keep", kind: "closed" });
    expect(cleanupOf({ ...run, ending: "stopped" })).toEqual({ action: "leave" });
    expect(cleanupOf({ ...run, clean: true, ending: "closed" })).toEqual({ action: "leave" });
  });
});
