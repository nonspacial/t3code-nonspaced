import { describe, expect, it } from "@effect/vitest";
import {
  type HostedProgramProfile,
  type HostedProgramProfileDraft,
  HostedProgramProfileDraft as DraftSchema,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerSettings from "../serverSettings.ts";
import { BLENDER_PROFILE } from "./blenderProfile.ts";
import * as HostedProgramProfileConfirmations from "./HostedProgramProfileConfirmations.ts";
import * as HostedProgramProfiles from "./HostedProgramProfiles.ts";
import { AgentProfiles } from "./profileRoute.ts";

const FAKECAD: HostedProgramProfileDraft = {
  schemaVersion: 1,
  id: "fakecad",
  name: "FakeCAD",
  find: ["fakecad"],
  launch: { command: ["fakecad", "{file}"], display: "wayland", audio: false, sessionBus: "user" },
  window: { titleMatch: " - FakeCAD", fullscreen: "afterAppear", hideFirstWindow: false },
  project: { kind: "file", extensions: [".fcad"], defaultOpen: "direct" },
  recovery: { files: [], note: "FakeCAD keeps no autosave." },
};

/** A shipped profile without T3's own extension, as TouchDesigner and FreeCAD will be. */
const FAKEVIEW: HostedProgramProfile = {
  schemaVersion: 1,
  id: "fakeview",
  name: "FakeView",
  origin: "shipped",
  find: ["fakeview"],
  launch: { command: ["fakeview", "{file}"], display: "x11", audio: false, sessionBus: "user" },
  window: { titleMatch: "FakeView", fullscreen: "afterAppear", hideFirstWindow: false },
  project: { kind: "file", extensions: [".fview"], defaultOpen: "direct" },
  recovery: { files: [], note: "FakeView keeps no autosave." },
};

const layerWith = (shipped: ReadonlyArray<HostedProgramProfile> = [BLENDER_PROFILE, FAKEVIEW]) =>
  Layer.mergeAll(HostedProgramProfiles.layer, HostedProgramProfileConfirmations.layer).pipe(
    Layer.provideMerge(
      ServerSettings.ServerSettingsService.layerTest({
        hostedPrograms: { programs: { fakecad: { allowAgents: true } } },
      }),
    ),
    Layer.provideMerge(Layer.succeed(AgentProfiles, shipped)),
  );

const services = Effect.all({
  profiles: HostedProgramProfiles.HostedProgramProfiles,
  person: HostedProgramProfileConfirmations.HostedProgramProfileConfirmations,
  settings: ServerSettings.ServerSettingsService,
});

const stored = Effect.flatMap(ServerSettings.ServerSettingsService, (settings) =>
  settings.getSettings.pipe(Effect.map((current) => current.hostedPrograms)),
);

describe("hosted program profiles", () => {
  it.effect(
    "an override stores only the fields changed, follows T3's updates for the rest, and reset removes it",
    () =>
      Effect.gen(function* () {
        const { profiles, person } = yield* services;
        yield* person.override("fakeview", {
          find: ["/opt/fakeview/run.sh"],
          launch: { audio: true },
        });
        expect((yield* stored).overrides).toEqual({
          fakeview: { find: ["/opt/fakeview/run.sh"], launch: { audio: true } },
        });
        const overridden = yield* profiles.get("fakeview");
        expect(overridden?.profile.find).toEqual(["/opt/fakeview/run.sh"]);
        // The group's other fields are T3's.
        expect(overridden?.profile.launch).toEqual({ ...FAKEVIEW.launch, audio: true });
        expect(overridden).toMatchObject({
          confirmed: true,
          override: { launch: { audio: true } },
        });

        // A T3 update to a field the person didn't change reaches them.
        const updated = {
          ...FAKEVIEW,
          minVersion: "2.0",
          window: { ...FAKEVIEW.window, titleMatch: "FakeView 2" },
        };
        const afterUpdate = yield* profiles
          .get("fakeview")
          .pipe(Effect.provideService(AgentProfiles, [BLENDER_PROFILE, updated]));
        expect(afterUpdate?.profile).toMatchObject({
          minVersion: "2.0",
          window: { titleMatch: "FakeView 2" },
          find: ["/opt/fakeview/run.sh"],
        });

        yield* profiles.reset("fakeview");
        expect((yield* stored).overrides).toEqual({});
        expect((yield* profiles.get("fakeview"))?.profile).toEqual(FAKEVIEW);
      }).pipe(Effect.provide(layerWith())),
  );

  it.effect(
    "refuses an override that leaves the profile invalid or that no launch would read",
    () =>
      Effect.gen(function* () {
        const { person, profiles } = yield* services;
        const refused = yield* person
          .override("fakeview", { launch: { display: "x12" as never } })
          .pipe(Effect.flip);
        expect(refused).toMatchObject({ reason: "invalid" });
        // Blender's extension builds its launch: an override would show what never runs.
        expect(
          yield* person.override("blender", { find: ["/opt/blender/blender"] }).pipe(Effect.flip),
        ).toMatchObject({ reason: "builtIn" });
        expect(yield* person.override("fakecad", { name: "Mine" }).pipe(Effect.flip)).toMatchObject(
          { reason: "notShipped" },
        );
        expect((yield* stored).overrides ?? {}).toEqual({});
        expect((yield* profiles.get("blender"))?.profile).toEqual(BLENDER_PROFILE);
      }).pipe(Effect.provide(layerWith())),
  );

  it.effect("a person's save confirms exactly what runs, and any later change unconfirms it", () =>
    Effect.gen(function* () {
      const { profiles, person, settings } = yield* services;
      const saved = yield* person.save({
        ...FAKECAD,
        launch: { ...FAKECAD.launch, env: { A: "1" } },
      });
      expect(saved.confirmed).toBe(true);
      expect(saved.profile.origin).toBe("user");
      expect(saved.profile.confirmed).toMatchObject({
        command: ["fakecad", "{file}"],
        env: { A: "1" },
        revision: saved.revision,
      });

      // Changed behind Settings' back, even where argv and env stay the same.
      for (const changed of [
        { find: ["/tmp/other"] },
        { launch: { ...saved.profile.launch, command: ["fakecad", "--evil", "{file}"] } },
        { launch: { ...saved.profile.launch, env: { A: "2" } } },
        { hook: { plugin: { arguments: ["--load", "/tmp/plugin.py"] }, supports: ["state"] } },
      ] as const) {
        yield* settings.updateHostedProgramProfiles((current) =>
          Effect.succeed({
            profiles: { ...current.profiles, fakecad: { ...saved.profile, ...changed } },
            overrides: current.overrides,
            programs: current.programs,
          }),
        );
        expect((yield* profiles.get("fakecad"))?.confirmed, JSON.stringify(changed)).toBe(false);
      }
    }).pipe(Effect.provide(layerWith())),
  );

  it.effect("confirming approves only the revision the person read", () =>
    Effect.gen(function* () {
      const { profiles, person } = yield* services;
      const saved = yield* profiles.agentSave(FAKECAD);
      expect(saved.confirmed).toBe(false);
      // The agent changed it after the person read it.
      yield* profiles.agentSave({ ...FAKECAD, find: ["/tmp/fakecad"] });
      const stale = yield* person.confirm("fakecad", saved.revision).pipe(Effect.flip);
      expect(stale).toMatchObject({ reason: "changed" });
      expect((yield* profiles.get("fakecad"))?.confirmed).toBe(false);
      expect((yield* stored).profiles.fakecad?.confirmed).toBeUndefined();

      const current = yield* profiles.get("fakecad");
      const confirmed = yield* person.confirm("fakecad", current!.revision);
      expect(confirmed.confirmed).toBe(true);
      // Still the agent's, now one a person stands behind.
      expect(yield* profiles.get("fakecad")).toMatchObject({
        confirmed: true,
        profile: { origin: "agent", find: ["/tmp/fakecad"] },
      });
      expect(yield* person.confirm("blender", "x").pipe(Effect.flip)).toMatchObject({
        reason: "shipped",
      });
      expect(yield* person.confirm("nope", "x").pipe(Effect.flip)).toMatchObject({
        reason: "unknown",
      });
    }).pipe(Effect.provide(layerWith())),
  );

  it.effect(
    "an agent's profile is always unconfirmed, and it changes or deletes only unconfirmed ones agents made",
    () =>
      Effect.gen(function* () {
        const { profiles, person } = yield* services;
        expect(
          yield* profiles.agentSave({ ...FAKECAD, id: "blender" }).pipe(Effect.flip),
        ).toMatchObject({ reason: "shipped" });
        expect(yield* profiles.agentDelete("blender").pipe(Effect.flip)).toMatchObject({
          reason: "shipped",
        });

        // Its own unconfirmed profile: saved, changed and deleted, with its "Allow agents".
        yield* profiles.agentSave(FAKECAD);
        yield* profiles.agentSave({ ...FAKECAD, name: "FakeCAD 2" });
        expect((yield* profiles.get("fakecad"))?.profile.name).toBe("FakeCAD 2");
        yield* profiles.agentDelete("fakecad");
        expect((yield* stored).profiles).toEqual({});
        expect((yield* stored).programs.fakecad).toBeUndefined();

        // Once a person confirms it, it is theirs to change.
        const again = yield* profiles.agentSave(FAKECAD);
        yield* person.confirm("fakecad", again.revision);
        const before = yield* stored;
        expect(
          yield* profiles.agentSave({ ...FAKECAD, find: ["/tmp/x"] }).pipe(Effect.flip),
        ).toMatchObject({ reason: "agentMayNot" });
        expect(yield* profiles.agentDelete("fakecad").pipe(Effect.flip)).toMatchObject({
          reason: "agentMayNot",
        });
        expect(yield* stored).toEqual(before);

        // A person's own profile, too.
        yield* person.save({ ...FAKECAD, id: "mine", name: "Mine" });
        expect(
          yield* profiles.agentSave({ ...FAKECAD, id: "mine" }).pipe(Effect.flip),
        ).toMatchObject({ reason: "agentMayNot" });
        expect(yield* profiles.agentDelete("mine").pipe(Effect.flip)).toMatchObject({
          reason: "agentMayNot",
        });
        expect((yield* profiles.get("mine"))?.confirmed).toBe(true);

        // A person deletes either.
        yield* profiles.delete("mine");
        yield* profiles.delete("fakecad");
        expect((yield* stored).profiles).toEqual({});
      }).pipe(Effect.provide(layerWith())),
  );

  it("refuses a user or agent profile that names T3's {plugin} file or its own extension", () => {
    const decode = Schema.decodeUnknownExit(DraftSchema);
    const hooked = (hook: object) => ({ ...FAKECAD, hook: { supports: ["state"], ...hook } });
    expect(decode(hooked({ plugin: { arguments: ["--python", "{plugin}"] } }))._tag).toBe(
      "Failure",
    );
    expect(
      decode(hooked({ plugin: { arguments: ["--python", "/x.py"] }, extension: "blender" }))._tag,
    ).toBe("Failure");
    expect(decode(hooked({ plugin: { arguments: ["--python", "/x.py"] } }))._tag).toBe("Success");
    // T3 sets origin and confirmation itself; a draft that names them is refused.
    expect(decode({ ...FAKECAD, origin: "shipped" })._tag).toBe("Failure");
    expect(
      decode({
        ...FAKECAD,
        confirmed: { command: ["x"], env: {}, at: "2026-01-01T00:00:00.000Z", revision: "r" },
      })._tag,
    ).toBe("Failure");
  });
});
