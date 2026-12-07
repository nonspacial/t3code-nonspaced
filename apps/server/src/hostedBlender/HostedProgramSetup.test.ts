// @effect-diagnostics nodeBuiltinImport:off - the tests write a fake /etc to a temp folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  type HostedProgramProfile,
  type HostedProgramProfileDraft,
  type HostedProgramProfileRevision,
  type HostedProgramsSettings,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";

import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { BLENDER_PROFILE } from "./blenderProfile.ts";
import * as HostedProgramProfileConfirmations from "./HostedProgramProfileConfirmations.ts";
import * as HostedProgramProfiles from "./HostedProgramProfiles.ts";
import * as HostedProgramSetup from "./HostedProgramSetup.ts";
import { ShippedProfiles } from "./profileRoute.ts";

const scratch = ProjectId.make("project-scratch");

/** A shipped profile whose program this host doesn't have yet. */
const FAKEVIEW: HostedProgramProfile = {
  schemaVersion: 1,
  id: "fakeview",
  name: "FakeView",
  origin: "shipped",
  find: ["fakeview"],
  install: { steps: { arch: ["sudo pacman -S fakeview"], linux: ["curl -sSL fake | sh"] } },
  launch: { command: ["fakeview", "{file}"], display: "x11", audio: false, sessionBus: "user" },
  window: { titleMatch: "FakeView", fullscreen: "afterAppear", hideFirstWindow: false },
  project: { kind: "file", extensions: [".fview"], defaultOpen: "direct" },
  recovery: { files: [], note: "FakeView keeps no autosave." },
};

const KRITA: HostedProgramProfileDraft = {
  schemaVersion: 1,
  id: "krita",
  name: "Krita",
  find: ["krita"],
  launch: { command: ["krita", "{file}"], display: "wayland", audio: false, sessionBus: "user" },
  window: { titleMatch: " — Krita", fullscreen: "afterAppear", hideFirstWindow: false },
  project: { kind: "file", extensions: [".kra"], defaultOpen: "direct" },
  recovery: { files: [], note: "Krita autosaves." },
};

interface Launched {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly text: string;
  readonly runtimeMode: string;
  readonly projectId: ProjectId;
}

/**
 * A host with Arch's os-release, programs found where `programs` says, and fake threads: each
 * launch is recorded, each thread's turn ends when the test says, and a thread can go away.
 */
const harness = Effect.gen(function* () {
  const dir = yield* Effect.acquireRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-program-setup-"))),
    (made) => Effect.sync(() => NodeFS.rmSync(made, { recursive: true, force: true })),
  );
  NodeFS.mkdirSync(NodePath.join(dir, "etc"));
  NodeFS.writeFileSync(NodePath.join(dir, "etc", "os-release"), 'ID=arch\nPRETTY_NAME="Arch"\n');
  const programs = new Map<string, string>();
  const launched: Array<Launched> = [];
  const sent: Array<{ readonly threadId: ThreadId; readonly text: string; readonly mode: string }> =
    [];
  const gone = new Set<ThreadId>();
  const writes = yield* Queue.unbounded<HostedProgramsSettings>();
  const turns = new Map<ThreadId, Deferred.Deferred<void>>();
  const turnOf = (threadId: ThreadId) => {
    const existing = turns.get(threadId);
    if (existing !== undefined) return existing;
    const made = Deferred.makeUnsafe<void>();
    turns.set(threadId, made);
    return made;
  };
  const layer = HostedProgramProfileConfirmations.layer.pipe(
    Layer.provideMerge(HostedProgramProfiles.layer),
    Layer.provideMerge(
      // Each profile write, as the turn-end check makes it from its own fiber.
      Layer.effect(
        ServerSettings.ServerSettingsService,
        Effect.map(ServerSettings.ServerSettingsService, (base) =>
          ServerSettings.ServerSettingsService.of({
            ...base,
            updateHostedProgramProfiles: (update) =>
              base
                .updateHostedProgramProfiles(update)
                .pipe(Effect.tap((next) => Queue.offer(writes, next.hostedPrograms))),
          }),
        ),
      ).pipe(
        Layer.provide(
          ServerSettings.ServerSettingsService.layerTest({
            defaultRuntimeMode: "approval-required",
            defaultModelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-cheap",
            },
          }),
        ),
      ),
    ),
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/unused",
          ensureScratchProject: Effect.succeed({ projectId: scratch }),
        }),
        Layer.mock(ProjectService.ProjectService)({
          getById: (projectId) =>
            Effect.succeedSome({ id: projectId, workspaceRoot: dir, title: "No project" } as never),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ThreadLaunch.ThreadLaunchService)({
          launch: (input) =>
            Effect.sync(() => {
              const threadId = ThreadId.make(`thread-${launched.length + 1}`);
              launched.push({
                threadId,
                title: input.title,
                text: input.initialMessage?.text ?? "",
                runtimeMode: input.runtimeMode,
                projectId: input.projectId,
              });
              return { threadId } as never;
            }),
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (threadId) =>
            Effect.succeed(
              gone.has(threadId)
                ? null
                : ({ projectId: scratch, archivedAt: null, deletedAt: null } as never),
            ),
          waitForThread: (input) =>
            Deferred.await(turnOf(input.threadId)).pipe(
              Effect.as({ threadId: input.threadId, run: null, timedOut: false }),
            ),
          sendToThread: (input) =>
            Effect.sync(() => {
              sent.push({ threadId: input.threadId, text: input.text, mode: input.mode });
              return {} as never;
            }),
        }),
        Layer.succeed(ShippedProfiles, [BLENDER_PROFILE, FAKEVIEW]),
        Layer.succeed(SpawnExecutableResolution, (command) => programs.get(command)),
        SecureRandom.layerWebCrypto,
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
  );
  // The host's /etc is the test's: the service reads os-release from `systemRoot`.
  const context = yield* Layer.build(
    Layer.effect(
      HostedProgramSetup.HostedProgramSetup,
      HostedProgramSetup.makeWith({ systemRoot: dir }),
    ).pipe(Layer.provideMerge(layer)),
  );
  const setupThreads = Effect.flatMap(ServerSettings.ServerSettingsService, (settings) =>
    settings.getSettings.pipe(Effect.map((current) => current.hostedPrograms.setupThreads ?? {})),
  ).pipe(Effect.provide(context));
  // Shipped profiles are a reference read where each call runs, as the server's default is.
  const within = <A, E>(effect: Effect.Effect<A, E>) => effect.pipe(Effect.provideContext(context));
  const setup = Context.get(context, HostedProgramSetup.HostedProgramSetup);
  const profiles = Context.get(context, HostedProgramProfiles.HostedProgramProfiles);
  const person = Context.get(
    context,
    HostedProgramProfileConfirmations.HostedProgramProfileConfirmations,
  );
  return {
    setup: {
      installWithAgent: (id: string) => within(setup.installWithAgent(id)),
      createWithAgent: (input: { readonly name: string; readonly notes: string }) =>
        within(setup.createWithAgent(input)),
      confirmed: (id: string) => within(setup.confirmed(id)),
    },
    profiles: {
      get: (id: string) => within(profiles.get(id)),
      agentSave: (draft: HostedProgramProfileDraft, threadId: ThreadId) =>
        within(profiles.agentSave(draft, threadId)),
    },
    person: {
      confirm: (
        id: string,
        reviewed: {
          readonly revision: HostedProgramProfileRevision;
          readonly program: string | undefined;
        },
      ) => within(person.confirm(id, reviewed)),
    },
    launched,
    sent,
    programs,
    setupThreads,
    /** Waits for the profile write `until` names. */
    written: (until: (written: HostedProgramsSettings) => boolean) =>
      Queue.take(writes).pipe(Effect.repeat({ until })),
    /** The thread's current turn ends. */
    endTurn: (threadId: ThreadId) => Deferred.succeed(turnOf(threadId), undefined),
    /** The person archives or deletes the thread. */
    removeThread: (threadId: ThreadId) => Effect.sync(() => gone.add(threadId)),
  };
});

describe("HostedProgramSetup", () => {
  it.live(
    "Install with agent starts one thread per profile in the scratch project, as a new thread with the person's defaults, and a second request reopens it",
    () =>
      Effect.gen(function* () {
        const { setup, launched, setupThreads, removeThread } = yield* harness;
        const first = yield* setup.installWithAgent("fakeview");
        expect(launched).toHaveLength(1);
        expect(launched[0]).toMatchObject({
          threadId: first.threadId,
          projectId: scratch,
          title: "Install FakeView",
          // The person's default mode, never raised to Full access for setup.
          runtimeMode: "approval-required",
        });
        // Arch's own steps, not the generic ones.
        expect(launched[0]?.text).toContain("sudo pacman -S fakeview");
        expect(launched[0]?.text).not.toContain("curl -sSL fake");
        expect((yield* setupThreads).fakeview).toEqual({
          threadId: first.threadId,
          kind: "install",
        });
        // Another device's request, or a second click: the same thread.
        expect(yield* setup.installWithAgent("fakeview")).toEqual(first);
        expect(launched).toHaveLength(1);
        // Once that thread is gone, a request starts a new one.
        yield* removeThread(first.threadId);
        const second = yield* setup.installWithAgent("fakeview");
        expect(second.threadId).not.toBe(first.threadId);
        expect(launched).toHaveLength(2);
      }).pipe(Effect.scoped),
  );

  it.live("refuses to install a program that is installed, or a profile that isn't there", () =>
    Effect.gen(function* () {
      const { setup, launched, programs } = yield* harness;
      programs.set("fakeview", "/usr/bin/fakeview");
      expect(yield* setup.installWithAgent("fakeview").pipe(Effect.flip)).toMatchObject({
        reason: "programInstalled",
      });
      expect(yield* setup.installWithAgent("nope").pipe(Effect.flip)).toMatchObject({
        _tag: "HostedProgramUnknownProfileError",
      });
      expect(launched).toHaveLength(0);
    }).pipe(Effect.scoped),
  );

  it.live("checks the program again as the setup thread's turn ends", () =>
    Effect.gen(function* () {
      const { setup, setupThreads, endTurn, profiles, programs, written } = yield* harness;
      const { threadId } = yield* setup.installWithAgent("fakeview");
      expect((yield* setupThreads).fakeview?.checkedAt).toBeUndefined();
      // The agent installed it during its turn.
      programs.set("fakeview", "/usr/bin/fakeview");
      yield* endTurn(threadId);
      const checked = yield* written(
        (next) => next.setupThreads?.fakeview?.checkedAt !== undefined,
      );
      expect(checked.setupThreads?.fakeview).toMatchObject({ threadId, kind: "install" });
      expect((yield* profiles.get("fakeview"))?.program).toBe("/usr/bin/fakeview");
    }).pipe(Effect.scoped),
  );

  it.live(
    "Create with agent names the profile from the program, never over one already there, and its thread goes on to test once the person confirms",
    () =>
      Effect.gen(function* () {
        const { setup, launched, sent, profiles, person, programs } = yield* harness;
        // Someone else's "krita" is already there: the new one gets its own id.
        programs.set("krita", "/usr/bin/krita");
        yield* profiles.agentSave(KRITA, ThreadId.make("another-thread"));
        const { threadId } = yield* setup.createWithAgent({
          name: "Krita",
          notes: "The Flatpak, please.",
        });
        expect(launched[0]).toMatchObject({
          threadId,
          title: "Add Krita",
          runtimeMode: "approval-required",
        });
        expect(launched[0]?.text).toContain("id `krita-2`");
        expect(launched[0]?.text).toContain("The Flatpak, please.");
        expect(yield* setup.createWithAgent({ name: "Krita", notes: "" })).toEqual({ threadId });
        // Below Full access the agent saves it and waits for the person.
        const saved = yield* profiles.agentSave({ ...KRITA, id: "krita-2" }, threadId);
        // Nothing is sent until a person confirms it.
        yield* setup.confirmed("krita-2");
        expect(sent).toHaveLength(0);
        yield* person.confirm("krita-2", { revision: saved.revision, program: saved.program });
        yield* setup.confirmed("krita-2");
        expect(sent).toEqual([
          { threadId, mode: "auto", text: expect.stringContaining("program_open") },
        ]);
        // An install thread never waits on a confirmation.
        yield* setup.confirmed("fakeview");
        expect(sent).toHaveLength(1);
      }).pipe(Effect.scoped),
  );
});
