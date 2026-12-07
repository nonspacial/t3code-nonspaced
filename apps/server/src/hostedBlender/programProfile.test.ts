import { HostedProgramProfile } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { BLENDER_PROFILE } from "./blenderProfile.ts";
import {
  backupNamesOf,
  isProjectFile,
  programCommand,
  programHelperArguments,
  workingCopyNameOf,
  workingCopySuffixOf,
} from "./programProfile.ts";
import { comboKeys } from "./programInput.ts";
import { TOUCHDESIGNER_PROFILE } from "./touchDesignerProfile.ts";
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

describe("shipped profiles", () => {
  it("are valid profiles, the same after a round trip through their schema", () => {
    for (const profile of [BLENDER_PROFILE, TOUCHDESIGNER_PROFILE]) {
      const encoded = encodeProfile(profile);
      expect(decodeProfile(JSON.parse(JSON.stringify(encoded)))).toEqual(profile);
    }
  });

  it("runs TouchDesigner's launcher unpatched on X11 with audio, fullscreen once its main window appears", () => {
    expect(
      programHelperArguments(TOUCHDESIGNER_PROFILE, {
        stateDir: "/s",
        program: "/home/me/.local/bin/touchdesigner",
        file: "/w/My Set.toe",
        instanceId: "i1",
        userRuntime: "/run/user/1000",
        width: 1280,
        height: 720,
      }),
    ).toEqual([
      "--state-dir",
      "/s",
      // Matched by title alone: every Wine window has one app id.
      "--window-title",
      ".toe",
      "--fullscreen",
      "after-appear",
      "--display",
      "x11",
      "--audio",
      // Its sound server's sockets: the helper's own runtime directory is T3's private one.
      "--user-runtime",
      "/run/user/1000",
      "--width",
      "1280",
      "--height",
      "720",
      "--",
      "/home/me/.local/bin/touchdesigner",
      "--no-patch",
      "/w/My Set.toe",
    ]);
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
