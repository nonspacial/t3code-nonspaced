import { HostedProgramProfile } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { launchPreview } from "./BlenderLaunch.ts";
import { BLENDER_PROFILE } from "./blenderProfile.ts";
import { FREECAD_PROFILE } from "./freecadProfile.ts";
import { openInProfile, shippedProfiles } from "./profileRoute.ts";
import {
  backupNamesOf,
  isProjectFile,
  programCommand,
  programHelperArguments,
  tempDirEnvironment,
  titledName,
  workingCopyNameOf,
  workingCopySuffixOf,
} from "./programProfile.ts";
import { comboKeys } from "./programInput.ts";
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

describe("Blender's profile", () => {
  it("is a valid profile, the same after a round trip through its schema", () => {
    const encoded = encodeProfile(BLENDER_PROFILE);
    expect(decodeProfile(JSON.parse(JSON.stringify(encoded)))).toEqual(BLENDER_PROFILE);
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

  it("points its temp folder and TMPDIR at the instance's own folder", () => {
    expect(tempDirEnvironment(FREECAD_PROFILE, "/launches/a/tmp")).toEqual({
      FREECAD_USER_TEMP: "/launches/a/tmp",
    });
    const env = launchPreview(FREECAD_PROFILE).env;
    for (const name of ["FREECAD_USER_TEMP", "TMPDIR"]) {
      expect(env.find((variable) => variable.name === name)?.parts, name).toEqual([
        { value: "privateTemp" },
      ]);
    }
  });

  it("follows its document window by title, and reads the file and unsaved state from it", () => {
    const { titleMatch } = FREECAD_PROFILE.window;
    // The helper matches case-insensitively; the splash and start page never match.
    const matches = (title: string) => title.toLowerCase().includes(titleMatch.toLowerCase());
    expect(matches("FreeCAD")).toBe(false);
    expect(matches("FreeCAD 26.3.0")).toBe(false);
    expect(matches(" part - FreeCAD 26.3.0")).toBe(true);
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

  it("says how to install it on each distro it knows", () => {
    expect(Object.keys(FREECAD_PROFILE.install.steps).toSorted()).toEqual([
      "arch",
      "debian",
      "fedora",
      "flatpak",
      "ubuntu",
    ]);
  });

  it("is listed for Settings and the rail, and opens from a client by its id", () =>
    Effect.gen(function* () {
      expect(shippedProfiles(null).map((listing) => listing.profile.id)).toEqual([
        "blender",
        "freecad",
      ]);
      expect(yield* openInProfile("freecad", (profile) => Effect.succeed(profile))).toBe(
        FREECAD_PROFILE,
      );
      expect(yield* openInProfile("blender", (profile) => Effect.succeed(profile))).toBe(
        BLENDER_PROFILE,
      );
      const refused = yield* Effect.flip(openInProfile("sketcher", Effect.succeed));
      expect(refused._tag).toBe("HostedProgramUnknownProfileError");
    }).pipe(Effect.runPromise));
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

  it("launches a program without a hook with its window rule and nothing of Blender's", () => {
    expect(
      programHelperArguments(
        { ...HOOKLESS, window: { ...HOOKLESS.window, appIdMatch: "sketcher" } },
        { stateDir: "/s", program: "/bin/sketcher", file: "/w/a.skt", width: 1280, height: 720 },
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

  it("opens only the profile's own files, whatever their case", () => {
    expect(isProjectFile(HOOKLESS, "plans/Floor.SKT")).toBe(true);
    expect(isProjectFile(HOOKLESS, "plans/floor.blend")).toBe(false);
    expect(isProjectFile(BLENDER_PROFILE, "plans/floor.skt")).toBe(false);
  });

  it("names a working copy and its backups by the profile's patterns", () => {
    expect(workingCopyNameOf(HOOKLESS, "Floor.SKT", "3c4d5e6f")).toBe("Floor-copy-3c4d5e6f.skt");
    expect(workingCopySuffixOf(HOOKLESS, "3c4d5e6f")).toBe("-copy-3c4d5e6f.skt");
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
