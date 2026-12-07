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
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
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

/** Ends the event stream's wait: everything offered before it has been handled. */
const SETTLED = Symbol("settled");

/**
 * An Arch host (its os-release in memory), programs found where `programs` says, and fake threads:
 * each launch is recorded, a turn ends in any thread when the test says, and a thread can go.
 */
const harness = Effect.gen(function* () {
  const programs = new Map<string, string>();
  const launched: Array<Launched> = [];
  const sent: Array<{ readonly threadId: ThreadId; readonly text: string; readonly key: string }> =
    [];
  const gone = new Set<ThreadId>();
  const writes = yield* Queue.unbounded<HostedProgramsSettings>();
  const events = yield* Queue.unbounded<
    { readonly threadId: ThreadId } | { readonly [SETTLED]: Deferred.Deferred<void> }
  >();
  const system = Layer.mergeAll(
    FileSystem.layerNoop({
      readFileString: (file) =>
        file === "/etc/os-release"
          ? Effect.succeed('ID=arch\nPRETTY_NAME="Arch Linux"\n')
          : Effect.fail(
              PlatformError.systemError({
                _tag: "NotFound",
                module: "FileSystem",
                method: "readFileString",
                pathOrDescriptor: file,
              }),
            ),
    }),
    Path.layer,
  );
  const settings = Layer.effect(
    ServerSettings.ServerSettingsService,
    Effect.map(ServerSettings.ServerSettingsService, (base) =>
      ServerSettings.ServerSettingsService.of({
        ...base,
        // Each profile write, as a turn's end makes it from the service's own fiber.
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
        defaultModelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-cheap" },
      }),
    ),
  );
  const fakes = Layer.mergeAll(
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/unused",
      ensureScratchProject: Effect.succeed({ projectId: scratch }),
    }),
    Layer.mock(ProjectService.ProjectService)({
      getById: (projectId) =>
        Effect.succeedSome({
          id: projectId,
          workspaceRoot: "/scratch",
          title: "No project",
        } as never),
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
      sendToThread: (input) =>
        Effect.sync(() => {
          sent.push({ threadId: input.threadId, text: input.text, key: input.commandId });
          return {} as never;
        }),
    }),
    // One element per pull: the sentinel is taken only once every turn before it was handled.
    Layer.mock(Orchestrator.OrchestratorV2)({
      streamDomainEvents: Stream.fromEffectRepeat(Queue.take(events)).pipe(
        Stream.mapEffect((event) =>
          SETTLED in event
            ? Deferred.succeed(event[SETTLED], undefined).pipe(
                Effect.as({ type: "settled" } as never),
              )
            : Effect.succeed({
                type: "run.updated",
                threadId: event.threadId,
                payload: { startedAt: "started", completedAt: "completed" },
              } as never),
        ),
      ),
    }),
    Layer.succeed(ShippedProfiles, [BLENDER_PROFILE, FAKEVIEW]),
    Layer.succeed(SpawnExecutableResolution, (command) => programs.get(command)),
    SecureRandom.layerWebCrypto,
  );
  const setupLayer = Layer.effect(
    HostedProgramSetup.HostedProgramSetup,
    HostedProgramSetup.makeWith({ systemRoot: "/" }),
  );
  const context = yield* Layer.build(
    HostedProgramProfileConfirmations.layer.pipe(
      Layer.provideMerge(setupLayer),
      Layer.provideMerge(HostedProgramProfiles.layer),
      Layer.provideMerge(settings),
      Layer.provideMerge(Layer.merge(fakes, system)),
    ),
  );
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
    },
    profiles: {
      get: (id: string) => within(profiles.get(id)),
      agentSave: (draft: HostedProgramProfileDraft, threadId: ThreadId) =>
        within(profiles.agentSave(draft, threadId)),
    },
    /** A person confirms the profile as it is, which is what lets a waiting thread go on. */
    confirm: (id: string) =>
      within(
        Effect.gen(function* () {
          const resolved = yield* profiles.get(id);
          return yield* person.confirm(id, {
            revision: resolved?.revision as HostedProgramProfileRevision,
            program: resolved?.program,
          });
        }),
      ),
    launched,
    sent,
    programs,
    setupThreads: Effect.flatMap(ServerSettings.ServerSettingsService, (current) =>
      current.getSettings.pipe(Effect.map((value) => value.hostedPrograms.setupThreads ?? {})),
    ).pipe(Effect.provideContext(context)),
    writes,
    /** A turn ends in the thread, whoever started it, and T3 has handled it. */
    endTurn: (threadId: ThreadId) =>
      Effect.gen(function* () {
        const settled = yield* Deferred.make<void>();
        yield* Queue.offer(events, { threadId });
        yield* Queue.offer(events, { [SETTLED]: settled });
        yield* Deferred.await(settled);
      }),
    /** The person archives or deletes the thread. */
    removeThread: (threadId: ThreadId) => Effect.sync(() => gone.add(threadId)),
  };
});

describe("HostedProgramSetup", () => {
  it.effect(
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
        // Once that thread is gone, its entry goes and a request starts a new one.
        yield* removeThread(first.threadId);
        const second = yield* setup.installWithAgent("fakeview");
        expect(second.threadId).not.toBe(first.threadId);
        expect(launched).toHaveLength(2);
      }).pipe(Effect.scoped),
  );

  it.effect("refuses to install a program that is installed, or a profile that isn't there", () =>
    Effect.gen(function* () {
      const { setup, launched, programs } = yield* harness;
      programs.set("fakeview", "/usr/bin/fakeview");
      expect(yield* setup.installWithAgent("fakeview").pipe(Effect.flip)).toMatchObject({
        _tag: "HostedProgramSetupError",
        reason: "programInstalled",
      });
      expect(yield* setup.installWithAgent("nope").pipe(Effect.flip)).toMatchObject({
        _tag: "HostedProgramUnknownProfileError",
      });
      expect(launched).toHaveLength(0);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "checks the program again as any of the setup thread's turns ends, the person's too",
    () =>
      Effect.gen(function* () {
        const { setup, setupThreads, endTurn, profiles, programs, writes } = yield* harness;
        const { threadId } = yield* setup.installWithAgent("fakeview");
        yield* Queue.clear(writes);
        // A turn that installed nothing: nothing to tell clients, so nothing is written.
        yield* endTurn(threadId);
        expect(yield* Queue.size(writes)).toBe(0);
        // The person's "go ahead" turn installs it: its end finds the program, and the thread is
        // done, which has every client read the listing again.
        programs.set("fakeview", "/usr/bin/fakeview");
        yield* endTurn(ThreadId.make("someone-elses-thread"));
        expect((yield* setupThreads).fakeview).toBeDefined();
        yield* endTurn(threadId);
        expect((yield* setupThreads).fakeview).toBeUndefined();
        expect((yield* profiles.get("fakeview"))?.program).toBe("/usr/bin/fakeview");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "Create with agent names the profile from the program, never over one already there, and its thread goes on to test once, only after it handed back for a person's confirmation",
    () =>
      Effect.gen(function* () {
        const { setup, launched, sent, profiles, confirm, programs, endTurn } = yield* harness;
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
        // Confirmed while the thread is still working: it hears nothing, then or later.
        yield* profiles.agentSave({ ...KRITA, id: "krita-2" }, threadId);
        yield* confirm("krita-2");
        yield* endTurn(threadId);
        yield* confirm("krita-2");
        expect(sent).toEqual([]);
        // Another thread saves its profile and hands back unconfirmed: the confirmation goes on.
        programs.set("gimp", "/usr/bin/gimp");
        const gimp = yield* setup.createWithAgent({ name: "GIMP", notes: "" });
        yield* profiles.agentSave(
          { ...KRITA, id: "gimp", name: "GIMP", find: ["gimp"] },
          gimp.threadId,
        );
        yield* endTurn(gimp.threadId);
        yield* confirm("gimp");
        expect(sent).toEqual([
          {
            threadId: gimp.threadId,
            key: expect.stringMatching(/^hosted-program-confirmed:gimp:/),
            text: expect.stringContaining("program_open"),
          },
        ]);
        // Once: confirming it again, or a later turn's end, sends nothing more.
        yield* confirm("gimp");
        yield* endTurn(gimp.threadId);
        yield* confirm("gimp");
        expect(sent).toHaveLength(1);
      }).pipe(Effect.scoped),
  );

  it.effect("an install thread never waits on a confirmation", () =>
    Effect.gen(function* () {
      const { setup, sent, profiles, confirm, endTurn } = yield* harness;
      const { threadId } = yield* setup.installWithAgent("fakeview");
      yield* profiles.agentSave({ ...KRITA, id: "fakeview-extra" }, threadId);
      yield* endTurn(threadId);
      yield* confirm("fakeview-extra");
      expect(sent).toEqual([]);
      expect(yield* setup.installWithAgent("fakeview")).toEqual({ threadId });
    }).pipe(Effect.scoped),
  );
});
