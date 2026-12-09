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
  usesWineDesktop,
  wineDesktopName,
  wineDesktopValue,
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

  it("starts each Wine program in a Wine desktop of its own, named for the instance", () => {
    // Wine's `/desktop=` takes no comma, and Wine 9 cuts the name at a space.
    const name = wineDesktopName("0a521efe-fa70-48f0-a546-c15610b03502");
    expect(name).toMatch(/^[^, ]+$/);
    const wineProgram: HostedProgramProfile = {
      ...HOOKLESS,
      find: ["wine"],
      launch: { ...HOOKLESS.launch, command: ["wine", "{file}", "/quiet"] },
      window: { ...HOOKLESS.window, titleMatch: "- Sketcher", appIdMatch: "sketcher.exe" },
      project: { ...HOOKLESS.project, extensions: [".exe"] },
    };
    const launch = {
      stateDir: "/s",
      privateTemp: "/s/tmp",
      program: "/usr/bin/wine64",
      file: "/w/My App/app.exe",
      width: 1280,
      height: 720,
      wineDesktop: { name, value: wineDesktopValue(name, 1280, 720) },
    };
    const args = programHelperArguments(wineProgram, launch);
    // The rule still names the program's own windows, and the desktop's beside it.
    expect(args.slice(0, 10)).toEqual([
      "--state-dir",
      "/s",
      "--window-title",
      "- Sketcher",
      "--app-id",
      "sketcher.exe",
      "--wine-desktop",
      name,
      "--fullscreen",
      "after-appear",
    ]);
    expect(args).toContain(`T3_WINE_DESKTOP=${name},1280x720`);
    // explorer starts the program as Windows does, so a Unix path goes by Wine's Z: drive.
    expect(args.slice(args.indexOf("--") + 1)).toEqual([
      "/usr/bin/wine64",
      "explorer",
      `/desktop=${name},1280x720`,
      "Z:\\w\\My App\\app.exe",
      "/quiet",
    ]);
    const command = (profile: HostedProgramProfile) => {
      const argv = programHelperArguments(profile, launch);
      return argv.slice(argv.indexOf("--") + 1);
    };
    // A command that names its own desktop gets this instance's instead, or every instance would
    // share it; its program and arguments stay. A Windows path is left as written.
    for (const own of ["/desktop=mine,800x600", "/desktop"]) {
      expect(
        command({
          ...wineProgram,
          launch: { ...wineProgram.launch, command: ["wine", "explorer", own, "/w/x.exe", "-q"] },
        }),
      ).toEqual(["/usr/bin/wine64", "explorer", `/desktop=${name},1280x720`, "Z:\\w\\x.exe", "-q"]);
    }
    expect(
      command({
        ...wineProgram,
        launch: { ...wineProgram.launch, command: ["wine", "C:\\a.exe"] },
      }),
    ).toEqual(["/usr/bin/wine64", "explorer", `/desktop=${name},1280x720`, "C:\\a.exe"]);
    // A launcher runs Wine itself: it gets the desktop as T3_WINE_DESKTOP, its command as written.
    const td = programHelperArguments(TOUCHDESIGNER_PROFILE, {
      ...launch,
      program: "/home/me/.local/bin/touchdesigner",
    });
    expect(td.slice(td.indexOf("--") + 1)).toEqual([
      "/home/me/.local/bin/touchdesigner",
      "--no-patch",
      "/w/My App/app.exe",
    ]);
    expect(td).toContain(`T3_WINE_DESKTOP=${name},1280x720`);

    expect(usesWineDesktop(wineProgram)).toBe(true);
    expect(usesWineDesktop(HOOKLESS, "/opt/wine/bin/wine64")).toBe(true);
    expect(usesWineDesktop(HOOKLESS, "/usr/bin/winecfg")).toBe(false);
    expect(usesWineDesktop(HOOKLESS)).toBe(false);
    expect(usesWineDesktop(TOUCHDESIGNER_PROFILE, "/home/me/.local/bin/touchdesigner")).toBe(true);
    expect(
      usesWineDesktop({ ...wineProgram, launch: { ...wineProgram.launch, wineDesktop: false } }),
    ).toBe(false);
    expect(decodeProfile(encodeProfile(wineProgram))).toEqual(wineProgram);
    // A profile never sets the variable T3 sets.
    expect(
      Option.isNone(
        decodeProfileOption({
          ...encodeProfile(wineProgram),
          launch: { ...wineProgram.launch, env: { T3_WINE_DESKTOP: "x,1x1" } },
        }),
      ),
    ).toBe(true);

    // Settings shows the desktop as a value only the launch knows.
    const listed = profileListing(
      {
        profile: wineProgram,
        revision: revisionOf(wineProgram),
        confirmed: true,
        changedSinceConfirmed: false,
      },
      null,
      { pipewire: false, pulse: false },
    ).launch;
    expect(listed?.command.slice(1, 3).map((arg) => arg.parts)).toEqual([
      ["explorer"],
      ["/desktop=", { value: "wineDesktop" }],
    ]);
    expect(listed?.env.find((variable) => variable.name === "T3_WINE_DESKTOP")?.parts).toEqual([
      { value: "wineDesktop" },
    ]);
  });

  it("reads nothing of the document or unsaved state from a Wine desktop's title", () => {
    const name = wineDesktopName("0a521efe-fa70-48f0-a546-c15610b03502");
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
