// oxlint-disable effecttsgo/node-builtin-import -- the test lists the frames T3 keeps on disk.
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import {
  type HostedProgramProfile,
  type HostedProgramProfileDraft,
  type HostedProgramProfileOverride,
  type ServerSettings as ServerSettingsType,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as NodeServices from "@effect/platform-node/NodeServices";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProgramTestMarks from "./ProgramTestMarks.ts";
import { BLENDER_PROFILE } from "./blenderProfile.ts";
import * as HostedBlenderSetup from "./HostedBlenderSetup.ts";
import * as HostedProgramProfileConfirmations from "./HostedProgramProfileConfirmations.ts";
import * as HostedProgramProfiles from "./HostedProgramProfiles.ts";
import * as HostedProgramSetup from "./HostedProgramSetup.ts";
import {
  AgentProfiles,
  confirmedMcp,
  layerAgentProfiles,
  profileListing,
  ShippedProfiles,
} from "./profileRoute.ts";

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
    readonly shipped?: ReadonlyArray<HostedProgramProfile>;
  } = {},
) => {
  const host = options.host ?? hostWith({ fakecad: "/usr/bin/fakecad" });
  return HostedProgramProfileConfirmations.layer.pipe(
    // No setup thread waits on these profiles.
    Layer.provide(
      Layer.succeed(
        HostedProgramSetup.HostedProgramSetup,
        HostedProgramSetup.HostedProgramSetup.of({
          installWithAgent: () => Effect.die("not used"),
          createWithAgent: () => Effect.die("not used"),
          confirmed: () => Effect.void,
        }),
      ),
    ),
    Layer.provideMerge(HostedProgramProfiles.layer),
    Layer.provideMerge(options.emitting === true ? emittingSettings : testSettings),
    Layer.provideMerge(
      Layer.succeed(ShippedProfiles, options.shipped ?? [BLENDER_PROFILE, FAKEVIEW]),
    ),
    Layer.provideMerge(Layer.succeed(SpawnExecutableResolution, (command) => host.get(command))),
  );
};

const services = Effect.all({
  profiles: HostedProgramProfiles.HostedProgramProfiles,
  person: HostedProgramProfileConfirmations.HostedProgramProfileConfirmations,
  settings: ServerSettings.ServerSettingsService,
});

/** What a person reviews before saving: the preview's revision and program. */
const reviewedOf = (resolved: HostedProgramProfiles.ResolvedProfile) => ({
  revision: resolved.revision,
  program: resolved.program,
});

/** A person's save in Settings: previewed, then saved as reviewed. */
const savePreviewed = (draft: HostedProgramProfileDraft) =>
  Effect.gen(function* () {
    const { profiles, person } = yield* services;
    const preview = yield* profiles.preview({ profile: draft });
    return yield* person.save(draft, reviewedOf(preview));
  });

const overridePreviewed = (id: string, fields: HostedProgramProfileOverride) =>
  Effect.gen(function* () {
    const { profiles, person } = yield* services;
    const preview = yield* profiles.preview({ shipped: id, override: fields });
    return yield* person.override(id, fields, reviewedOf(preview));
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
  it("lists a program's sound variables only for the sockets the helper will find", () => {
    const soundOn = { ...FAKEVIEW, launch: { ...FAKEVIEW.launch, audio: true } };
    const resolved = {
      profile: soundOn,
      revision: "r" as never,
      confirmed: true,
      changedSinceConfirmed: false,
    };
    const named = (pipewire: boolean, pulse: boolean) =>
      (profileListing(resolved, null, { pipewire, pulse }).launch?.env ?? []).map(
        (variable) => variable.name,
      );
    expect(named(true, false)).toContain("PIPEWIRE_REMOTE");
    expect(named(true, false)).not.toContain("PULSE_SERVER");
    expect(named(false, false).filter((name) => /PIPEWIRE|PULSE/.test(name))).toEqual([]);
  });

  it.effect(
    "a person opens a profile as Settings resolves it, override included, once it is confirmed",
    () =>
      Effect.gen(function* () {
        const { profiles } = yield* services;
        // T3's shipped profile is confirmed as it ships.
        expect(yield* HostedProgramProfiles.openableProfile(profiles, "fakeview")).toEqual(
          FAKEVIEW,
        );
        // A person's override is what opens.
        yield* overridePreviewed("fakeview", { find: ["/opt/fakeview/bin/fakeview"] });
        expect((yield* HostedProgramProfiles.openableProfile(profiles, "fakeview")).find).toEqual([
          "/opt/fakeview/bin/fakeview",
        ]);
        // An agent's profile nobody confirmed is refused until a person does.
        yield* storeAsIs({ ...FAKECAD, origin: "agent" });
        expect(
          yield* HostedProgramProfiles.openableProfile(profiles, "fakecad").pipe(Effect.flip),
        ).toMatchObject({ _tag: "HostedBlenderError", reason: "profileUnconfirmed" });
        expect(
          yield* HostedProgramProfiles.openableProfile(profiles, "nothing").pipe(Effect.flip),
        ).toMatchObject({ _tag: "HostedProgramUnknownProfileError", profile: "nothing" });
      }).pipe(
        Effect.provide(
          layerWith({
            host: hostWith({
              fakecad: "/usr/bin/fakecad",
              fakeview: "/usr/bin/fakeview",
              "/opt/fakeview/bin/fakeview": "/opt/fakeview/bin/fakeview",
            }),
          }),
        ),
      ),
  );

  it.effect(
    "a person's launch runs the program they approved, and starts nothing once the profile changes or loses confirmation",
    () =>
      Effect.gen(function* () {
        const { profiles } = yield* services;
        yield* overridePreviewed("fakeview", { find: ["/opt/fakeview/bin/fakeview"] });
        const launch = yield* HostedProgramProfiles.personLaunch(profiles, "fakeview");
        expect(launch.profile.find).toEqual(["/opt/fakeview/bin/fakeview"]);
        expect(launch.program).toBe("/opt/fakeview/bin/fakeview");
        yield* launch.authorize;
        // Changed since: the launch it pinned starts nothing.
        yield* overridePreviewed("fakeview", { find: ["/usr/bin/fakeview"] });
        expect(yield* launch.authorize.pipe(Effect.flip)).toMatchObject({
          reason: "profileUnconfirmed",
        });
        // Never confirmed: refused at launch, whatever asked for it.
        yield* storeAsIs({ ...FAKECAD, origin: "agent" });
        const unconfirmed = yield* HostedProgramProfiles.personLaunch(profiles, "fakecad");
        expect(yield* unconfirmed.authorize.pipe(Effect.flip)).toMatchObject({
          reason: "profileUnconfirmed",
        });
        expect(
          yield* HostedProgramProfiles.personLaunch(profiles, "nothing").pipe(Effect.flip),
        ).toMatchObject({ _tag: "HostedProgramUnknownProfileError" });
      }).pipe(
        Effect.provide(
          layerWith({
            host: hostWith({
              fakecad: "/usr/bin/fakecad",
              fakeview: "/usr/bin/fakeview",
              "/opt/fakeview/bin/fakeview": "/opt/fakeview/bin/fakeview",
            }),
          }),
        ),
      ),
  );

  it.effect("a person's launch of a program with nothing approved to run starts nothing", () =>
    Effect.gen(function* () {
      const { profiles } = yield* services;
      // Shipped, so confirmed, but its program isn't on this host: no other resolver runs.
      const launch = yield* HostedProgramProfiles.personLaunch(profiles, "fakeview");
      expect(launch.program).toBeUndefined();
      expect(yield* launch.authorize.pipe(Effect.flip)).toMatchObject({ reason: "notSetUp" });
    }).pipe(Effect.provide(layerWith({ host: hostWith({}) }))),
  );

  it.effect("getting one profile resolves that profile's program alone", () => {
    const host = hostWith({ fakecad: "/usr/bin/fakecad", fakeview: "/usr/bin/fakeview" });
    const looked: Array<string> = [];
    const counting = new Map(host);
    counting.get = (command: string) => {
      looked.push(command);
      return host.get(command);
    };
    return Effect.gen(function* () {
      const { profiles } = yield* services;
      yield* savePreviewed(FAKECAD);
      looked.length = 0;
      expect(yield* profiles.get("fakecad")).toMatchObject({
        confirmed: true,
        executable: "/usr/bin/fakecad",
      });
      expect(looked).toEqual(["fakecad"]);
      looked.length = 0;
      expect(yield* profiles.get("fakeview")).toMatchObject({ executable: "/usr/bin/fakeview" });
      expect(looked).toEqual(["fakeview"]);
      expect(yield* profiles.get("missing")).toBeUndefined();
    }).pipe(Effect.provide(layerWith({ host: counting })));
  });

  it.effect(
    "a `~/` program is found in the person's home by Settings, confirmation and launch",
    () =>
      Effect.gen(function* () {
        const { profiles, person } = yield* services;
        const home = "/home/someone/.local/bin/fakeview";
        const shipped = (yield* profiles.get("fakeview"))!;
        expect(shipped).toMatchObject({ program: home, executable: home });
        expect((yield* HostedProgramProfiles.personLaunch(profiles, "fakeview")).program).toBe(
          home,
        );
        // Overridden, a person confirms the program it finds there, and a launch runs that one.
        const override: HostedProgramProfileOverride = { name: "My FakeView" };
        const preview = yield* profiles.preview({ shipped: "fakeview", override });
        expect(preview.program).toBe(home);
        yield* person.override("fakeview", override, reviewedOf(preview));
        const launch = yield* HostedProgramProfiles.personLaunch(profiles, "fakeview");
        expect(launch.program).toBe(home);
        yield* launch.authorize;
      }).pipe(
        Effect.provide(
          layerWith({
            host: hostWith({
              "/home/someone/.local/bin/fakeview": "/home/someone/.local/bin/fakeview",
            }),
            shipped: [
              BLENDER_PROFILE,
              { ...FAKEVIEW, find: ["fakeview", "~/.local/bin/fakeview"] },
            ],
          }),
        ),
        Effect.provideService(HostProcess.Environment, { HOME: "/home/someone", PATH: "/usr/bin" }),
      ),
  );

  it.effect(
    "an override stores only the fields changed, follows T3's updates for the rest, and reset removes it",
    () =>
      Effect.gen(function* () {
        const { profiles } = yield* services;
        yield* overridePreviewed("fakeview", {
          find: ["/opt/fakeview/run.sh"],
          launch: { audio: true },
        });
        // Its fields, and the person's approval of the profile they make with T3's.
        expect((yield* stored).overrides).toEqual({
          fakeview: {
            fields: { find: ["/opt/fakeview/run.sh"], launch: { audio: true } },
            confirmed: { at: expect.any(String), revision: expect.any(String) },
          },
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
          .pipe(Effect.provideService(ShippedProfiles, [BLENDER_PROFILE, updated]));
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
        const { profiles } = yield* services;
        const refused = yield* overridePreviewed("fakeview", {
          launch: { display: "x12" as never, env: { API_TOKEN: "s3cret-value" } },
        }).pipe(Effect.flip);
        expect(refused).toMatchObject({ _tag: "HostedProgramProfileError", reason: "invalid" });
        // Its message is the reason's alone: an override's env can hold secrets.
        expect(refused.message).not.toContain("s3cret-value");
        // Blender's extension builds its launch: an override would show what never runs.
        expect(
          yield* overridePreviewed("blender", { find: ["/opt/blender/blender"] }).pipe(Effect.flip),
        ).toMatchObject({ reason: "builtIn" });
        expect(
          yield* overridePreviewed("fakecad", { name: "Mine" }).pipe(Effect.flip),
        ).toMatchObject({ reason: "notShipped" });
        expect((yield* stored).overrides ?? {}).toEqual({});
        expect((yield* profiles.get("blender"))?.profile).toEqual(BLENDER_PROFILE);
      }).pipe(Effect.provide(layerWith())),
  );

  it.effect(
    "names the program it finds by its absolute path, where `find` resolves a relative one",
    () =>
      Effect.gen(function* () {
        const { profiles } = yield* services;
        const preview = yield* profiles.preview({ profile: FAKECAD });
        expect(preview.program).toBe(`${process.cwd()}/tools/fakecad`);
      }).pipe(Effect.provide(layerWith({ host: hostWith({ fakecad: "tools/fakecad" }) }))),
  );

  it.effect("an override saved empty changes nothing: only Reset makes a profile T3's again", () =>
    Effect.gen(function* () {
      const { profiles, person } = yield* services;
      yield* overridePreviewed("fakeview", { find: ["/opt/fakeview/run.sh"] });
      const before = (yield* stored).overrides;
      const shipped = yield* profiles.get("fakeview");
      const previewed = yield* profiles
        .preview({ shipped: "fakeview", override: {} })
        .pipe(Effect.flip);
      expect(previewed).toMatchObject({ reason: "emptyOverride" });
      const saved = yield* person
        .override("fakeview", {}, { revision: shipped!.revision, program: shipped!.program })
        .pipe(Effect.flip);
      expect(saved).toMatchObject({ reason: "emptyOverride" });
      expect((yield* stored).overrides).toEqual(before);
      yield* profiles.reset("fakeview");
      expect((yield* stored).overrides ?? {}).toEqual({});
    }).pipe(
      Effect.provide(
        layerWith({
          host: hostWith({
            fakeview: "/usr/bin/fakeview",
            "/opt/fakeview/run.sh": "/opt/fakeview/run.sh",
          }),
        }),
      ),
    ),
  );

  it.effect(
    "agents' profiles follow every change, with an MCP only once a person confirmed it",
    () =>
      Effect.gen(function* () {
        const { profiles, person } = yield* services;
        const store = yield* AgentProfiles;
        const agentsSee = (until: (listed: ReadonlyArray<HostedProgramProfile>) => boolean) =>
          store.changes.pipe(Stream.filter(until), Stream.runHead, Effect.map(Option.getOrThrow));
        const named = (listed: ReadonlyArray<HostedProgramProfile>) =>
          listed.find((profile) => profile.id === "fakecad");
        const mcp = {
          command: ["fakecad-mcp", "--port", "{port}"],
          readOnlyTools: [],
          portStaysOpenWarning: false,
        } as const;
        yield* profiles.agentSave({ ...FAKECAD, mcp }, threadA);
        // An agent's profile opens by id at once, but its MCP runs only once confirmed.
        const unconfirmed = named(yield* agentsSee((listed) => named(listed) !== undefined));
        expect(unconfirmed?.mcp).toBeUndefined();
        const saved = yield* profiles.get("fakecad");
        yield* person.confirm("fakecad", reviewedOf(saved!));
        const confirmed = named(yield* agentsSee((listed) => named(listed)?.mcp !== undefined));
        expect(confirmedMcp(confirmed!)).toEqual(mcp);
        yield* profiles.delete("fakecad");
        yield* agentsSee((listed) => named(listed) === undefined);
      }).pipe(
        Effect.provide(
          HostedProgramProfiles.layerFeedingAgentProfiles.pipe(
            Layer.provideMerge(layerWith({ emitting: true })),
            Layer.provideMerge(layerAgentProfiles([BLENDER_PROFILE, FAKEVIEW])),
          ),
        ),
      ),
  );

  it.effect(
    "a person's save confirms what runs, the program it finds included, and any change unconfirms it",
    () =>
      Effect.gen(function* () {
        const { profiles } = yield* services;
        const mcp = {
          command: ["fakecad-mcp", "--port", "{port}"],
          env: { FAKECAD_HOME: "/opt/fakecad" },
          readOnlyTools: ["get_document"],
          portStaysOpenWarning: false,
        } as const;
        const saved = yield* savePreviewed({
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
            .confirm("fakecad", { revision: saved.revision, program: "/opt/fakecad/bin/fakecad" })
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "changed" });
        const confirmed = yield* person.confirm("fakecad", {
          revision: saved.revision,
          program: "/usr/bin/fakecad",
        });
        expect(confirmed).toMatchObject({ confirmed: true, changedSinceConfirmed: false });
        expect(confirmed.profile.confirmed?.program).toBe("/usr/bin/fakecad");

        // Something else now comes first on PATH.
        host.set("fakecad", "/home/user/.local/bin/fakecad");
        expect(yield* profiles.get("fakecad")).toMatchObject({
          confirmed: false,
          changedSinceConfirmed: true,
          program: "/home/user/.local/bin/fakecad",
        });
        const again = yield* person.confirm("fakecad", {
          revision: saved.revision,
          program: "/home/user/.local/bin/fakecad",
        });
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
      yield* person.confirm("fakecad", { revision: saved.revision, program: saved.program });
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
        yield* person
          .confirm("fakecad", { revision: saved.revision, program: saved.program })
          .pipe(Effect.flip),
      ).toMatchObject({ reason: "changed" });
      expect((yield* stored).profiles?.fakecad?.confirmed).toBeUndefined();

      const current = yield* profiles.get("fakecad");
      yield* person.confirm("fakecad", { revision: current!.revision, program: current!.program });
      expect(yield* profiles.get("fakecad")).toMatchObject({
        confirmed: true,
        // Still the agent's and its thread's, now one a person stands behind.
        profile: { origin: "agent", madeBy: { threadId: threadA }, name: "FakeCAD 2" },
      });
      expect(
        yield* person
          .confirm("blender", { revision: saved.revision, program: undefined })
          .pipe(Effect.flip),
      ).toMatchObject({ _tag: "HostedProgramProfileShippedError" });
      expect(
        yield* person
          .confirm("nope", { revision: saved.revision, program: undefined })
          .pipe(Effect.flip),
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
        yield* person.confirm("fakecad", { revision: again.revision, program: again.program });
        expect(
          yield* profiles.agentSave({ ...FAKECAD, find: ["/tmp/x"] }, threadA).pipe(Effect.flip),
        ).toMatchObject({ _tag: "HostedProgramProfileAgentMayNotError" });
        expect(yield* profiles.agentDelete("fakecad", threadA).pipe(Effect.flip)).toMatchObject({
          _tag: "HostedProgramProfileAgentMayNotError",
        });

        // A person's own profile, too, and a person deletes either.
        yield* savePreviewed({ ...FAKECAD, id: "mine", name: "Mine" });
        expect(
          yield* profiles.agentSave({ ...FAKECAD, id: "mine" }, threadA).pipe(Effect.flip),
        ).toMatchObject({ _tag: "HostedProgramProfileAgentMayNotError" });
        yield* profiles.delete("mine");
        yield* profiles.delete("fakecad");
        expect((yield* stored).profiles ?? {}).toEqual({});
      }).pipe(Effect.provide(layerWith())),
  );

  it.effect(
    "an override is confirmed by its own approval: a T3 update asks again, and reset makes it T3's",
    () => {
      const host = hostWith({ fakecad: "/usr/bin/fakecad", fakeview: "/usr/bin/fakeview" });
      return Effect.gen(function* () {
        const { profiles, person } = yield* services;
        // As shipped, T3's: confirmed, running what `find` resolves to.
        expect(yield* profiles.get("fakeview")).toMatchObject({
          confirmed: true,
          executable: "/usr/bin/fakeview",
        });
        yield* overridePreviewed("fakeview", { launch: { audio: true } });
        expect(yield* profiles.get("fakeview")).toMatchObject({
          confirmed: true,
          executable: "/usr/bin/fakeview",
          override: { launch: { audio: true } },
        });
        // A T3 update changes the profile the override makes: the person approves it again.
        const updated = { ...FAKEVIEW, minVersion: "2.0" };
        const afterUpdate = yield* profiles
          .get("fakeview")
          .pipe(Effect.provideService(ShippedProfiles, [BLENDER_PROFILE, updated]));
        expect(afterUpdate).toMatchObject({ confirmed: false, changedSinceConfirmed: true });
        const reconfirmed = yield* person
          .confirm("fakeview", reviewedOf(afterUpdate!))
          .pipe(Effect.provideService(ShippedProfiles, [BLENDER_PROFILE, updated]));
        expect(reconfirmed).toMatchObject({ confirmed: true });

        // Saved against a preview the program moved since: nothing changes.
        const preview = yield* profiles.preview({
          shipped: "fakeview",
          override: { launch: { audio: false } },
        });
        host.set("fakeview", "/tmp/fakeview");
        expect(
          yield* person
            .override("fakeview", { launch: { audio: false } }, reviewedOf(preview))
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "changed" });
        expect((yield* stored).overrides?.fakeview?.fields).toEqual({ launch: { audio: true } });

        // Reset: T3's again, trusted as it ships.
        yield* profiles.reset("fakeview");
        expect(yield* profiles.get("fakeview")).toMatchObject({
          confirmed: true,
          executable: "/tmp/fakeview",
        });
        expect(
          yield* person
            .confirm("fakeview", { revision: preview.revision, program: undefined })
            .pipe(Effect.flip),
        ).toMatchObject({ _tag: "HostedProgramProfileShippedError" });
      }).pipe(Effect.provide(layerWith({ host })));
    },
  );

  it.effect("a person's save confirms only what its preview showed", () => {
    const host = hostWith({});
    return Effect.gen(function* () {
      const { profiles, person } = yield* services;
      // Confirmed while its program is missing: nothing to run until confirmed again.
      const missing = yield* savePreviewed(FAKECAD);
      expect(missing).toMatchObject({ confirmed: true });
      expect(missing.executable).toBeUndefined();

      host.set("fakecad", "/usr/bin/fakecad");
      const preview = yield* profiles.preview({ profile: FAKECAD });
      expect(preview).toMatchObject({ confirmed: false, program: "/usr/bin/fakecad" });
      // The profile edited after its preview: refused, and nothing saved.
      expect(
        yield* person
          .save({ ...FAKECAD, find: ["/tmp/fakecad"] }, reviewedOf(preview))
          .pipe(Effect.flip),
      ).toMatchObject({ reason: "changed" });
      // The program moved after its preview: refused too.
      host.set("fakecad", "/home/user/.local/bin/fakecad");
      expect(yield* person.save(FAKECAD, reviewedOf(preview)).pipe(Effect.flip)).toMatchObject({
        reason: "changed",
      });
      expect((yield* stored).profiles?.fakecad?.confirmed?.program).toBeUndefined();

      const saved = yield* savePreviewed(FAKECAD);
      expect(saved).toMatchObject({
        confirmed: true,
        executable: "/home/user/.local/bin/fakecad",
      });
    }).pipe(Effect.provide(layerWith({ host })));
  });

  it.effect(
    "T3 marks a profile tested only for the version and program a launch ran, and any change clears it",
    () =>
      Effect.gen(function* () {
        const { profiles, person } = yield* services;
        const marks = yield* ProgramTestMarks.ProgramTestMarks;
        const testedNow = profiles.get("fakecad").pipe(Effect.map((resolved) => resolved?.tested));
        const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
        const saved = yield* profiles.agentSave(FAKECAD, threadA);
        const ran = (
          profile: HostedProgramProfile,
          program: string,
          withFrame: Uint8Array | false = false,
          evidence: "observed" | "hook" = "observed",
        ) =>
          marks.mark({
            profile,
            program,
            threadId: threadA,
            frame: withFrame === false ? null : { png: withFrame, width: 1, height: 1 },
            evidence,
          });
        // The screenshot files T3 keeps for the profile's marks.
        const config = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const keptFrames = fileSystem
          .readDirectory(NodePath.join(config.stateDir, "hosted-programs", "fakecad"))
          .pipe(
            Effect.orElseSucceed((): ReadonlyArray<string> => []),
            Effect.map((names) => names.filter((name) => name.endsWith(".png"))),
          );
        // A launch of an earlier version, or of another program than the profile runs: nothing.
        yield* ran({ ...saved.profile, name: "Older FakeCAD" }, "/usr/bin/fakecad");
        yield* ran(saved.profile, "/opt/elsewhere/fakecad");
        // Only the plugin's word for an agent's unconfirmed profile, whose agent may have written
        // the plugin: nothing either.
        yield* ran(saved.profile, "/usr/bin/fakecad", png, "hook");
        expect(yield* testedNow).toBeUndefined();
        // This version and its program: marked, with the thread and the screenshot kept.
        yield* ran(saved.profile, "/usr/bin/fakecad", png);
        expect(yield* testedNow).toMatchObject({
          revision: saved.revision,
          program: "/usr/bin/fakecad",
          threadId: threadA,
          screenshot: true,
        });
        expect((yield* profiles.listings).find((l) => l.profile.id === "fakecad")?.tested).toEqual(
          yield* testedNow,
        );
        expect((yield* marks.screenshot("fakecad")).screenshot).toEqual({
          mimeType: "image/png",
          data: Buffer.from(png).toString("base64"),
        });
        // Another launch's test replaces the mark: its own frame, never the first's, which goes.
        const later = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 9, 9]);
        yield* ran(saved.profile, "/usr/bin/fakecad", later);
        expect((yield* marks.screenshot("fakecad")).screenshot?.data).toBe(
          Buffer.from(later).toString("base64"),
        );
        expect(yield* keptFrames).toHaveLength(1);
        // Confirming changes nothing it runs, so the mark stays; and a plugin's word now counts.
        yield* person.confirm("fakecad", reviewedOf(saved));
        expect(yield* testedNow).toBeDefined();
        // A routine close with no screenshot, of the same version and program, keeps the one there.
        yield* ran(saved.profile, "/usr/bin/fakecad", false, "hook");
        expect((yield* testedNow)?.screenshot).toBe(true);
        expect((yield* marks.screenshot("fakecad")).screenshot?.data).toBe(
          Buffer.from(later).toString("base64"),
        );
        expect(yield* keptFrames).toHaveLength(1);
        // A person's edit changes what it runs: cleared, and changing it back doesn't restore it.
        yield* savePreviewed({ ...FAKECAD, name: "FakeCAD 2" });
        expect(yield* testedNow).toBeUndefined();
        yield* savePreviewed(FAKECAD);
        expect(yield* testedNow).toBeUndefined();
        expect((yield* marks.screenshot("fakecad")).screenshot).toBeNull();
        // A cleared mark's frame goes too, as settings change.
        expect(
          yield* keptFrames.pipe(Effect.repeat({ until: (frames) => frames.length === 0 })),
        ).toHaveLength(0);
      }).pipe(
        Effect.provide(
          ProgramTestMarks.layer.pipe(
            Layer.provideMerge(layerWith({ emitting: true })),
            Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-tested-" })),
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
  );

  it.effect("reading a mark's screenshot never changes what is kept", () =>
    Effect.gen(function* () {
      const { profiles } = yield* services;
      const marks = yield* ProgramTestMarks.ProgramTestMarks;
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const saved = yield* profiles.agentSave(FAKECAD, threadA);
      yield* marks.mark({
        profile: saved.profile,
        program: "/usr/bin/fakecad",
        threadId: threadA,
        frame: { png: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 5]), width: 1, height: 1 },
        evidence: "observed",
      });
      // A reader that sees the profile changed under the mark, as a stale one would.
      yield* storeAsIs({ ...saved.profile, name: "FakeCAD, edited by hand" });
      expect((yield* marks.screenshot("fakecad")).screenshot).toBeNull();
      const kept = (yield* fileSystem.readDirectory(
        NodePath.join(config.stateDir, "hosted-programs", "fakecad"),
      )).filter((name) => name.endsWith(".png"));
      expect(kept).toHaveLength(1);
    }).pipe(
      Effect.provide(
        ProgramTestMarks.layer.pipe(
          Layer.provideMerge(layerWith()),
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-tested-" })),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect(
    "Blender's mark is of the Blender its setup found: another path or version clears it",
    () => {
      // Blender as setup found it, which a test changes as a person would point at another one.
      let blender = { path: "/opt/blender/blender", version: "5.0.1" };
      const setup = Layer.succeed(
        HostedBlenderSetup.HostedBlenderSetup,
        HostedBlenderSetup.HostedBlenderSetup.of({
          readiness: Stream.suspend(() =>
            Stream.make({
              status: "ok" as const,
              helper: "/usr/lib/t3/helper",
              blender: blender.path,
              blenderVersion: blender.version,
              blenderMcp: null,
              blenderMcpCapture: null,
            }),
          ),
          state: Stream.suspend(() =>
            Stream.make({
              result: {
                status: "checked" as const,
                ready: true,
                checks: [
                  { item: "blender" as const, status: "ok" as const, found: blender.version },
                ],
                distro: "Arch Linux",
                packageManager: "pacman" as const,
                capture: "wlr-screencopy" as const,
                commands: [],
                checkedAt: 0,
              },
              checking: false,
              installThreadId: null,
            }),
          ),
        } as never),
      );
      return Effect.gen(function* () {
        const { profiles } = yield* services;
        const marks = yield* ProgramTestMarks.ProgramTestMarks;
        const testedNow = profiles.get("blender").pipe(Effect.map((resolved) => resolved?.tested));
        // A launch's Blender: its path, and the version setup found as it launched.
        const ran = (program: string, version = blender.version) =>
          marks.mark({
            profile: BLENDER_PROFILE,
            program,
            version,
            threadId: threadA,
            frame: null,
            evidence: "hook",
          });
        yield* ran("/usr/bin/blender");
        expect(yield* testedNow).toBeUndefined();
        // Upgraded in place while an older Blender still ran: that one's close tests nothing new.
        blender = { path: "/opt/blender/blender", version: "5.1.0" };
        yield* ran("/opt/blender/blender", "5.0.1");
        expect((yield* stored).tested?.blender).toBeUndefined();
        blender = { path: "/opt/blender/blender", version: "5.0.1" };
        // T3's own Blender, as shipped: its add-on's word counts.
        yield* ran("/opt/blender/blender");
        expect(yield* testedNow).toMatchObject({
          program: "/opt/blender/blender",
          version: "5.0.1",
        });
        blender = { path: "/opt/blender/blender", version: "5.1.0" };
        expect(yield* testedNow).toBeUndefined();
        blender = { path: "/home/user/blender/blender", version: "5.0.1" };
        expect(yield* testedNow).toBeUndefined();
      }).pipe(
        Effect.provide(
          ProgramTestMarks.layer.pipe(
            Layer.provideMerge(layerWith()),
            Layer.provideMerge(setup),
            Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-tested-" })),
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      );
    },
  );
});
