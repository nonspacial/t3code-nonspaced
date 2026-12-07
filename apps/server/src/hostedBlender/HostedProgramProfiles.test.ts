import { describe, expect, it } from "@effect/vitest";
import {
  type HostedProgramProfile,
  type HostedProgramProfileDraft,
  type ServerSettings as ServerSettingsType,
  ThreadId,
} from "@t3tools/contracts";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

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

const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");

const testSettings = ServerSettings.ServerSettingsService.layerTest({
  hostedPrograms: { programs: { fakecad: { allowAgents: true } } },
});

/** Test settings that announce each profile write, as the server's own settings do. */
const emittingSettings = Layer.effect(
  ServerSettings.ServerSettingsService,
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const changes = yield* PubSub.unbounded<ServerSettingsType>();
    return ServerSettings.ServerSettingsService.of({
      ...settings,
      updateHostedProgramProfiles: (update) =>
        settings
          .updateHostedProgramProfiles(update)
          .pipe(Effect.tap((next) => PubSub.publish(changes, next))),
      streamChanges: Stream.fromPubSub(changes),
      subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
    });
  }),
).pipe(Layer.provide(testSettings));

/** Where each `find` entry resolves on the test's host; changed to move a program. */
const hostWith = (programs: Record<string, string>) => new Map(Object.entries(programs));

const layerWith = (
  options: {
    readonly emitting?: boolean;
    readonly host?: Map<string, string>;
  } = {},
) => {
  const host = options.host ?? hostWith({ fakecad: "/usr/bin/fakecad" });
  return HostedProgramProfileConfirmations.layer.pipe(
    Layer.provideMerge(HostedProgramProfiles.layer),
    Layer.provideMerge(options.emitting === true ? emittingSettings : testSettings),
    Layer.provideMerge(Layer.succeed(AgentProfiles, [BLENDER_PROFILE, FAKEVIEW])),
    Layer.provideMerge(Layer.succeed(SpawnExecutableResolution, (command) => host.get(command))),
  );
};

const services = Effect.all({
  profiles: HostedProgramProfiles.HostedProgramProfiles,
  person: HostedProgramProfileConfirmations.HostedProgramProfileConfirmations,
  settings: ServerSettings.ServerSettingsService,
});

const stored = Effect.flatMap(ServerSettings.ServerSettingsService, (settings) =>
  settings.getSettings.pipe(Effect.map((current) => current.hostedPrograms)),
);

/** Writes `profile` as it is, past every check, as a hand edit of settings.json would. */
const storeAsIs = (profile: HostedProgramProfile) =>
  Effect.flatMap(ServerSettings.ServerSettingsService, (settings) =>
    settings.updateHostedProgramProfiles((current) =>
      Effect.succeed({ profiles: { ...current.profiles, [profile.id]: profile } }),
    ),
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

        const reset = yield* profiles.reset("fakeview");
        expect(reset.profile).toEqual(FAKEVIEW);
        expect((yield* stored).overrides).toEqual({});
      }).pipe(Effect.provide(layerWith())),
  );

  it.effect(
    "refuses an override that is invalid or that no launch would read, saying nothing of it",
    () =>
      Effect.gen(function* () {
        const { person, profiles } = yield* services;
        const refused = yield* person
          .override("fakeview", {
            launch: { display: "x12" as never, env: { API_TOKEN: "s3cret-value" } },
          })
          .pipe(Effect.flip);
        expect(refused).toMatchObject({ _tag: "HostedProgramProfileError", reason: "invalid" });
        // Its message is the reason's alone: an override's env can hold secrets.
        expect(refused.message).not.toContain("s3cret-value");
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

  it.effect(
    "a person's save confirms what runs, the program it finds included, and any change unconfirms it",
    () =>
      Effect.gen(function* () {
        const { profiles, person } = yield* services;
        const mcp = {
          command: ["fakecad-mcp", "--port", "{port}"],
          env: { FAKECAD_HOME: "/opt/fakecad" },
          readOnlyTools: ["get_document"],
          portStaysOpenWarning: false,
        } as const;
        const saved = yield* person.save({
          ...FAKECAD,
          launch: { ...FAKECAD.launch, env: { A: "1" } },
          mcp,
        });
        expect(saved).toMatchObject({ confirmed: true, program: "/usr/bin/fakecad" });
        expect(saved.profile.origin).toBe("user");
        expect(saved.profile.confirmed).toEqual({
          at: expect.any(String),
          revision: saved.revision,
          program: "/usr/bin/fakecad",
        });

        // Changed behind Settings' back, where launch and MCP alike run.
        const changes: ReadonlyArray<Partial<HostedProgramProfile>> = [
          { find: ["/tmp/fakecad"] },
          { launch: { ...saved.profile.launch, command: ["fakecad", "--evil", "{file}"] } },
          { launch: { ...saved.profile.launch, env: { A: "2" } } },
          { launch: { ...saved.profile.launch, tempDirEnv: ["FAKECAD_TEMP"] } },
          { hook: { plugin: { arguments: ["--load", "/tmp/plugin.py"] }, supports: ["state"] } },
          { mcp: { ...mcp, command: ["/tmp/other-mcp", "--port", "{port}"] } },
          { mcp: { ...mcp, env: { FAKECAD_HOME: "/opt/fakecad", LD_PRELOAD: "/tmp/x.so" } } },
          { mcp: { ...mcp, readOnlyTools: ["get_document", "run_script"] } },
        ];
        for (const changed of changes) {
          yield* storeAsIs({ ...saved.profile, ...changed });
          expect(yield* profiles.get("fakecad"), JSON.stringify(changed)).toMatchObject({
            confirmed: false,
            changedSinceConfirmed: true,
          });
        }
      }).pipe(Effect.provide(layerWith())),
  );

  it.effect(
    "a confirmation is of the program find resolved to: another binary there asks again",
    () => {
      const host = hostWith({ fakecad: "/usr/bin/fakecad" });
      return Effect.gen(function* () {
        const { profiles, person } = yield* services;
        const saved = yield* profiles.agentSave(FAKECAD, threadA);
        expect(saved).toMatchObject({ confirmed: false, program: "/usr/bin/fakecad" });
        // The person read a different program than the one `find` resolves to now.
        expect(
          yield* person
            .confirm("fakecad", saved.revision, "/opt/fakecad/bin/fakecad")
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "changed" });
        const confirmed = yield* person.confirm("fakecad", saved.revision, "/usr/bin/fakecad");
        expect(confirmed).toMatchObject({ confirmed: true, changedSinceConfirmed: false });
        expect(confirmed.profile.confirmed?.program).toBe("/usr/bin/fakecad");

        // Something else now comes first on PATH.
        host.set("fakecad", "/home/user/.local/bin/fakecad");
        expect(yield* profiles.get("fakecad")).toMatchObject({
          confirmed: false,
          changedSinceConfirmed: true,
          program: "/home/user/.local/bin/fakecad",
        });
        const again = yield* person.confirm(
          "fakecad",
          saved.revision,
          "/home/user/.local/bin/fakecad",
        );
        expect(again).toMatchObject({ confirmed: true });
      }).pipe(Effect.provide(layerWith({ host })));
    },
  );

  it.effect("the live list follows every save, confirmation and delete", () =>
    Effect.gen(function* () {
      const { profiles, person } = yield* services;
      const seen = yield* Queue.unbounded<ReadonlyArray<string>>();
      yield* profiles.changes.pipe(
        Stream.runForEach((list) =>
          Queue.offer(
            seen,
            list.map(({ profile, confirmed }) => `${profile.id}:${confirmed ? "yes" : "no"}`),
          ),
        ),
        Effect.forkScoped,
      );
      expect(yield* Queue.take(seen)).toEqual(["blender:yes", "fakeview:yes"]);
      const saved = yield* profiles.agentSave(FAKECAD, threadA);
      expect(yield* Queue.take(seen)).toEqual(["blender:yes", "fakeview:yes", "fakecad:no"]);
      yield* person.confirm("fakecad", saved.revision, saved.program);
      expect(yield* Queue.take(seen)).toEqual(["blender:yes", "fakeview:yes", "fakecad:yes"]);
      yield* profiles.delete("fakecad");
      expect(yield* Queue.take(seen)).toEqual(["blender:yes", "fakeview:yes"]);
    }).pipe(Effect.scoped, Effect.provide(layerWith({ emitting: true }))),
  );

  it.effect("confirming approves only the revision the person read", () =>
    Effect.gen(function* () {
      const { profiles, person } = yield* services;
      const saved = yield* profiles.agentSave(FAKECAD, threadA);
      // The agent changed it after the person read it.
      yield* profiles.agentSave({ ...FAKECAD, name: "FakeCAD 2" }, threadA);
      expect(
        yield* person.confirm("fakecad", saved.revision, saved.program).pipe(Effect.flip),
      ).toMatchObject({ reason: "changed" });
      expect((yield* stored).profiles?.fakecad?.confirmed).toBeUndefined();

      const current = yield* profiles.get("fakecad");
      yield* person.confirm("fakecad", current!.revision, current!.program);
      expect(yield* profiles.get("fakecad")).toMatchObject({
        confirmed: true,
        // Still the agent's and its thread's, now one a person stands behind.
        profile: { origin: "agent", madeBy: { threadId: threadA }, name: "FakeCAD 2" },
      });
      expect(
        yield* person.confirm("blender", saved.revision, undefined).pipe(Effect.flip),
      ).toMatchObject({ _tag: "HostedProgramProfileShippedError" });
      expect(
        yield* person.confirm("nope", saved.revision, undefined).pipe(Effect.flip),
      ).toMatchObject({ _tag: "HostedProgramUnknownProfileError" });
    }).pipe(Effect.provide(layerWith())),
  );

  it.effect(
    "an agent's profile is always unconfirmed, and only its own thread changes or deletes it while it is",
    () =>
      Effect.gen(function* () {
        const { profiles, person } = yield* services;
        expect(
          yield* profiles.agentSave({ ...FAKECAD, id: "fakeview" }, threadA).pipe(Effect.flip),
        ).toMatchObject({ _tag: "HostedProgramProfileShippedError" });

        // Thread A's profile: thread B can neither rewrite nor delete it.
        yield* profiles.agentSave(FAKECAD, threadA);
        const before = yield* stored;
        expect(
          yield* profiles.agentSave({ ...FAKECAD, find: ["/tmp/evil"] }, threadB).pipe(Effect.flip),
        ).toMatchObject({ _tag: "HostedProgramProfileAgentMayNotError" });
        expect(yield* profiles.agentDelete("fakecad", threadB).pipe(Effect.flip)).toMatchObject({
          _tag: "HostedProgramProfileAgentMayNotError",
        });
        expect(yield* stored).toEqual(before);

        // Thread A changes and deletes its own, with its "Allow agents".
        yield* profiles.agentSave({ ...FAKECAD, name: "FakeCAD 2" }, threadA);
        expect((yield* profiles.get("fakecad"))?.profile.name).toBe("FakeCAD 2");
        yield* profiles.agentDelete("fakecad", threadA);
        expect((yield* stored).profiles ?? {}).toEqual({});
        expect((yield* stored).programs.fakecad).toBeUndefined();

        // Once a person confirms it, it is theirs to change.
        const again = yield* profiles.agentSave(FAKECAD, threadA);
        yield* person.confirm("fakecad", again.revision, again.program);
        expect(
          yield* profiles.agentSave({ ...FAKECAD, find: ["/tmp/x"] }, threadA).pipe(Effect.flip),
        ).toMatchObject({ _tag: "HostedProgramProfileAgentMayNotError" });
        expect(yield* profiles.agentDelete("fakecad", threadA).pipe(Effect.flip)).toMatchObject({
          _tag: "HostedProgramProfileAgentMayNotError",
        });

        // A person's own profile, too, and a person deletes either.
        yield* person.save({ ...FAKECAD, id: "mine", name: "Mine" });
        expect(
          yield* profiles.agentSave({ ...FAKECAD, id: "mine" }, threadA).pipe(Effect.flip),
        ).toMatchObject({ _tag: "HostedProgramProfileAgentMayNotError" });
        yield* profiles.delete("mine");
        yield* profiles.delete("fakecad");
        expect((yield* stored).profiles ?? {}).toEqual({});
      }).pipe(Effect.provide(layerWith())),
  );
});
