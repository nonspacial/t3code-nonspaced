// oxlint-disable effecttsgo/node-builtin-import -- tests write files in the host's workspace and read its stand-in's folder.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  type HostedProgramProfile,
  ProviderInstanceId,
  RunId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import { SpawnExecutableResolution, type SpawnExecutableResolver } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";

import { makeHostedProgramHost } from "../../testkit/HostedProgramHarness.ts";
import type * as HeavyRunQueue from "../heavyRun/HeavyRunQueue.ts";
import * as HostedProgramProfileConfirmations from "../hostedProgram/HostedProgramProfileConfirmations.ts";
import * as HostedProgramProfiles from "../hostedProgram/HostedProgramProfiles.ts";
import { SetupGates } from "../hostedProgram/setupGates.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

const environmentId = EnvironmentId.make("environment-hosted-blender-test");
const threadId = ThreadId.make("thread-hosted-blender-test");
const providerSessionId = "provider-session-hosted-blender-test";
const otherThreadId = ThreadId.make("thread-other");

const threadCaller = (
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: providerSessionId,
  thread: {
    threadId,
    providerSessionId,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(capabilities),
  issuedAt: 1,
});
// An MCP client signed in from outside T3, with every capability a thread could hold.
const outsideClient: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "outside-client",
  thread: undefined,
  client: { sessionId: "session", label: "Claude Desktop", access: "full-access" },
  capabilities: new Set(["orchestration", "hosted-blender"]),
  issuedAt: 1,
};
const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const call = (
  name: string,
  args: Record<string, unknown>,
  scope: McpInvocationContext.McpInvocationScope,
) =>
  Effect.flatMap(McpServer.McpServer, (server) =>
    server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      ),
  );

/** FakeCAD, a program with no hook or MCP, which only `program_*` tools reach. */
const FAKECAD: HostedProgramProfile = {
  schemaVersion: 1,
  id: "fakecad",
  name: "FakeCAD",
  origin: "user",
  find: ["fakecad"],
  launch: { command: ["fakecad", "{file}"], display: "wayland", audio: false, sessionBus: "user" },
  window: { titleMatch: " - FakeCAD", fullscreen: "afterAppear", hideFirstWindow: false },
  project: { kind: "file", extensions: [".fcad"], defaultOpen: "direct" },
  recovery: { files: [], note: "FakeCAD keeps no autosave." },
  quit: { saveShortcut: "Ctrl+S" },
};

type Host = Effect.Success<ReturnType<typeof makeHostedProgramHost>>;

/** Every profile these tests reach, each with "Allow agents" on. */
const everyProfile = ["blender", "fakecad", "fakeplay", "fakeplay-two"];

interface ToolsOptions {
  /** Profiles whose "Allow agents" is on; every profile by default. */
  readonly allowAgents?: ReadonlyArray<string>;
  /** The thread's runtime mode; Full access by default. */
  readonly runtimeMode?: RuntimeMode;
  readonly plan?: boolean;
  /** Shell reads after the first in each call find no thread, as when its mode can't be read. */
  readonly shellReads?: { count: number };
  /** Where each `find` entry resolves on the host, as a PATH lookup would. */
  readonly found?: Map<string, string>;
  /** Runs as a `find` entry resolves, before it answers. */
  readonly onResolve?: (command: string) => Promise<void>;
  /** The machine's heavy-run queue, which only the tools' registration has. */
  readonly heavyRuns?: Layer.Layer<HeavyRunQueue.HeavyRunQueue>;
}

let modeChanges = 0;
const setModes = (
  host: Host,
  modes: { readonly runtimeMode?: RuntimeMode | undefined; readonly plan?: boolean | undefined },
) =>
  Effect.gen(function* () {
    if (modes.runtimeMode !== undefined) {
      yield* host.orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make(`command:tools:runtime:${++modeChanges}`),
        threadId,
        runtimeMode: modes.runtimeMode,
      });
    }
    if (modes.plan !== undefined) {
      yield* host.orchestrator.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make(`command:tools:plan:${++modeChanges}`),
        threadId,
        interactionMode: modes.plan ? "plan" : "default",
      });
    }
  });

/**
 * The hosted program and Blender tools over the harness's real server. The calling thread is the
 * host's own, read through the real thread service; only its turn is taken to be running, as it
 * is while its agent calls a tool. `find` resolves through `found`.
 */
const toolsOn = (host: Host, options: ToolsOptions = {}) => {
  const threads = Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.map(ThreadManagement.ThreadManagementService, (real) =>
      ThreadManagement.ThreadManagementService.of({
        ...real,
        getThreadShell: (id) =>
          options.shellReads !== undefined && ++options.shellReads.count > 1
            ? Effect.succeed(null)
            : real
                .getThreadShell(id)
                .pipe(
                  Effect.map((shell) =>
                    shell === null
                      ? null
                      : { ...shell, activeRunId: shell.activeRunId ?? RunId.make("run:tools") },
                  ),
                ),
      }),
    ),
  );
  const found = options.found ?? new Map([["fakeplay", "/usr/bin/fakeplay"]]);
  const resolve: SpawnExecutableResolver = async (command) => {
    await options.onResolve?.(command);
    return found.get(command);
  };
  return Layer.mergeAll(
    McpHttpServer.layerHostedBlenderToolkit,
    McpHttpServer.layerHostedProgramToolkit,
  ).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(options.heavyRuns ?? Layer.empty),
    // Merged: the tools' caller checks read the thread from the caller's context.
    Layer.provideMerge(threads),
    Layer.provideMerge(Layer.succeed(SpawnExecutableResolution, resolve)),
    Layer.provideMerge(Layer.succeedContext(host.context)),
  );
};

/** The helper's launches, each one's arguments, setup's probes left out. */
const launchesOf = (host: Host) =>
  host.spawned
    .filter((spawn) => spawn.command.endsWith("stand-in-helper") && spawn.args[0] !== "probe")
    .map((spawn) => spawn.args.join(" "));

/** The caller's agent session, as a provider session registers it with T3's MCP. */
const startSession = (host: Host) =>
  Effect.gen(function* () {
    const hostedBlender = yield* host.agents.sessionLaunch(threadId);
    yield* host.sessions.set({
      environmentId,
      threadId,
      providerSessionId,
      providerInstanceId: ProviderInstanceId.make("codex"),
      endpoint: "http://127.0.0.1:1/mcp",
      authorizationHeader: "Bearer unused",
      browserToolsAvailable: false,
      capabilities: new Set(["hosted-programs"]),
      ...(hostedBlender === undefined ? {} : { hostedBlender }),
    });
  });

/** Setup has checked the host and found it ready, as Settings' check leaves it. */
const setUp = (host: Host) =>
  host.setup.check.pipe(
    Effect.andThen(
      host.setup.progress.pipe(
        Stream.filter((progress) => !progress.checking && progress.readiness.status === "ok"),
        Stream.runHead,
      ),
    ),
  );

/**
 * A person saves FakeCAD's profile, confirming the program Settings found for it, and agents see
 * it; `find` resolves it there from then on.
 */
const personSavesFakecad = (host: Host, found: Map<string, string>) =>
  host.asServer(
    Effect.gen(function* () {
      const { origin: _person, ...draft } = FAKECAD;
      const shown = yield* host.programProfiles.preview({ profile: draft });
      found.set("fakecad", shown.program!);
      yield* host.confirmations.save(draft, { revision: shown.revision, program: shown.program! });
      yield* host.agentProfiles.changes.pipe(
        Stream.filter((list) => list.some((profile) => profile.id === "fakecad")),
        Stream.runHead,
      );
    }),
  );

/** A host with the thread in its modes, its session started, and the tools over it. */
const withTools = <A, E, R>(
  options: ToolsOptions & { readonly ready?: boolean },
  body: (host: Host) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const host = yield* makeHostedProgramHost(threadId, {
      allowAgents: options.allowAgents ?? everyProfile,
    });
    yield* setModes(host, {
      runtimeMode: options.runtimeMode ?? "full-access",
      plan: options.plan,
    });
    yield* host.createThread(otherThreadId);
    const found = options.found ?? new Map([["fakeplay", "/usr/bin/fakeplay"]]);
    yield* personSavesFakecad(host, found);
    if (options.ready === true) yield* setUp(host);
    yield* startSession(host);
    return yield* body(host).pipe(Effect.provide(toolsOn(host, { ...options, found })));
  }).pipe(Effect.scoped);

const visibleToolsOf = (scope: McpInvocationContext.McpInvocationScope) =>
  Effect.flatMap(McpServer.McpServer, (server) =>
    // EnabledWhen reads the caller from the fiber, as it does for each /mcp request.
    Effect.sync(() =>
      server.tools
        .filter(({ annotations }) => {
          const enabledWhen = Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
          return enabledWhen?.({ protocolVersion: "", capabilities: {} }) ?? true;
        })
        .map(({ tool }) => tool.name),
    ).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope)),
  );

const blenderCaller = threadCaller(["hosted-blender"]);

describe("hosted Blender MCP tools", () => {
  it.live.each(["blender_start", "blender_master_open", "blender_status", "blender_quit"])(
    "refuses %s to an MCP client from outside a thread, and to a thread without the MCP",
    (name) => {
      const args =
        name === "blender_start" || name === "blender_master_open"
          ? { path: "hero.blend" }
          : name === "blender_quit"
            ? { save: false }
            : {};
      return withTools({}, (host) =>
        Effect.gen(function* () {
          for (const scope of [outsideClient, threadCaller(["orchestration"])]) {
            const refused = yield* Effect.flip(call(name, args, scope));
            expect(refused.message).toContain("not found");
          }
          expect(launchesOf(host)).toEqual([]);
        }),
      );
    },
  );

  it.live(
    "shows its four tools only to threads with the hosted Blender MCP, never to outside clients",
    () =>
      withTools({}, () =>
        Effect.gen(function* () {
          expect(
            (yield* visibleToolsOf(blenderCaller))
              .filter((name) => name.startsWith("blender_"))
              .toSorted(),
          ).toEqual(["blender_master_open", "blender_quit", "blender_start", "blender_status"]);
          expect(yield* visibleToolsOf(threadCaller(["orchestration"]))).toEqual([]);
          expect(yield* visibleToolsOf(outsideClient)).toEqual([]);
        }),
      ),
  );

  it.live("keeps Plan mode read-only: status works; start, master open and quit are refused", () =>
    Effect.gen(function* () {
      yield* withTools({ plan: true }, (host) =>
        Effect.gen(function* () {
          expect((yield* call("blender_status", {}, blenderCaller)).isError).toBe(false);
          for (const [name, args] of [
            ["blender_start", { path: "cube.blend" }],
            ["blender_master_open", { path: "scene.blend" }],
            ["blender_quit", { save: true }],
          ] as const) {
            const refused = yield* call(name, args, blenderCaller);
            expect(refused.isError, `${name} in Plan`).toBe(true);
            expect(JSON.stringify(refused.content)).toContain("Plan mode is read-only");
          }
          expect(launchesOf(host)).toEqual([]);
        }),
      );
      // Fails closed: with the thread's mode unreadable, start and quit are refused too.
      const shellReads = { count: 0 };
      yield* withTools({ shellReads }, (host) =>
        Effect.gen(function* () {
          for (const [name, args] of [
            ["blender_start", { path: "cube.blend" }],
            ["blender_quit", { save: true }],
          ] as const) {
            shellReads.count = 0;
            const refused = yield* call(name, args, blenderCaller);
            expect(refused.isError, `${name} with the mode unreadable`).toBe(true);
            expect(JSON.stringify(refused.content)).toContain("could not read");
          }
          expect(launchesOf(host)).toEqual([]);
        }),
      );
    }),
  );

  it.live("refuses to open the agent's working copy as a master, or a link that leads to it", () =>
    withTools({}, (host) =>
      Effect.gen(function* () {
        const workspace = host.workspace;
        NodeFS.mkdirSync(NodePath.join(workspace, "models"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(workspace, "models", "hero.wip-ndertest.blend"), "");
        const refused = yield* call(
          "blender_master_open",
          { path: "models/hero.wip-ndertest.blend" },
          blenderCaller,
        );
        expect(refused.isError, "the working copy itself").toBe(true);
        expect(JSON.stringify(refused.content)).toContain("working copy");

        NodeFS.symlinkSync(
          NodePath.join(workspace, "models", "hero.wip-ndertest.blend"),
          NodePath.join(workspace, "master.blend"),
        );
        const linked = yield* call("blender_master_open", { path: "master.blend" }, blenderCaller);
        expect(linked.isError, "a link to the working copy").toBe(true);
        expect(JSON.stringify(linked.content)).toContain("working copy");
        expect(launchesOf(host)).toEqual([]);
      }),
    ),
  );
});

const fakeplay = {
  schemaVersion: 1,
  id: "fakeplay",
  name: "FakePlay",
  find: ["fakeplay"],
  launch: {
    command: ["fakeplay", "{file}"],
    display: "wayland",
    audio: true,
    sessionBus: "user",
  },
  window: { titleMatch: "FakePlay", fullscreen: "onAppear", hideFirstWindow: false },
  project: { kind: "file", extensions: [".fplay"], defaultOpen: "direct" },
  recovery: { files: [], note: "None." },
};
const programsCaller = threadCaller(["hosted-programs"]);
const otherThread: McpInvocationContext.McpInvocationScope = {
  ...programsCaller,
  thread: { ...programsCaller.thread!, threadId: otherThreadId },
};

/** The person confirms FakePlay from their client session, which no tool reaches. */
const refusedUnconfirmed = (result: {
  readonly isError?: boolean | undefined;
  readonly content: unknown;
}) => {
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result.content)).toContain("confirm this profile in Settings first");
};
const confirmAsPerson = Effect.gen(function* () {
  const profiles = yield* HostedProgramProfiles.HostedProgramProfiles;
  const resolved = yield* profiles.get("fakeplay");
  const person = yield* HostedProgramProfileConfirmations.HostedProgramProfileConfirmations;
  yield* person.confirm("fakeplay", { revision: resolved!.revision, program: resolved!.program });
});

describe("program_* tools", () => {
  it.live("are shown only to threads given hosted programs, never to outside clients", () =>
    withTools({}, () =>
      Effect.gen(function* () {
        expect(
          (yield* visibleToolsOf(programsCaller))
            .filter((name) => name.startsWith("program_"))
            .toSorted(),
        ).toEqual([
          "program_copy_back",
          "program_input",
          "program_master_close",
          "program_master_open",
          "program_open",
          "program_profile_delete",
          "program_profile_save",
          "program_profiles",
          "program_quit",
          "program_screenshot",
          "program_status",
        ]);
        expect(yield* visibleToolsOf(threadCaller(["orchestration"]))).toEqual([]);
        expect(yield* visibleToolsOf(outsideClient)).toEqual([]);
      }),
    ),
  );

  it.live("refuse a profile this host lacks, or one whose agents the user switched off", () =>
    withTools({ allowAgents: ["blender"] }, (host) =>
      Effect.gen(function* () {
        const unknown = yield* call("program_screenshot", { profile: "fakeshop" }, programsCaller);
        expect(unknown.isError).toBe(true);
        expect(JSON.stringify(unknown.content)).toContain(
          'no hosted program profile \\"fakeshop\\"',
        );
        const off = yield* call("program_screenshot", { profile: "fakecad" }, programsCaller);
        expect(off.isError).toBe(true);
        expect(JSON.stringify(off.content)).toContain("Allow agents");
        // Switched off, it can't be opened, and status still answers.
        const open = yield* call(
          "program_open",
          { profile: "fakecad", path: "drawing.fcad" },
          programsCaller,
        );
        expect(open.isError).toBe(true);
        expect(JSON.stringify(open.content)).toContain(
          'switched off \\"Allow agents\\" for FakeCAD',
        );
        const status = yield* call("program_status", {}, programsCaller);
        expect(status.isError).not.toBe(true);
        expect(launchesOf(host)).toEqual([]);
      }),
    ),
  );

  it.live(
    "show a profile's variable values only to the thread that wrote it, while unconfirmed",
    () => {
      const secret = {
        ...fakeplay,
        launch: { ...fakeplay.launch, env: { FAKEPLAY_KEY: "s3cret" } },
      };
      const shown = (scope: McpInvocationContext.McpInvocationScope) =>
        call("program_profiles", { profile: "fakeplay" }, scope).pipe(
          Effect.map((result) => result.structuredContent as { profile?: HostedProgramProfile }),
        );
      return withTools({}, () =>
        Effect.gen(function* () {
          yield* call("program_profile_save", { profile: secret }, programsCaller);
          expect((yield* shown(programsCaller)).profile?.launch.env).toEqual({
            FAKEPLAY_KEY: "s3cret",
          });
          const toOthers = yield* shown(otherThread);
          expect(toOthers.profile?.launch.env).toEqual({ FAKEPLAY_KEY: "‹hidden›" });
          expect(JSON.stringify(toOthers)).not.toContain("s3cret");
          // Confirmed, it is the user's: its writer no longer reads the values back either.
          yield* confirmAsPerson;
          expect((yield* shown(programsCaller)).profile?.launch.env).toEqual({
            FAKEPLAY_KEY: "‹hidden›",
          });
        }),
      );
    },
  );

  it.live("list only what a profile is while the user keeps agents off it", () =>
    withTools({ allowAgents: ["blender"] }, () =>
      Effect.gen(function* () {
        const listed = yield* call("program_profiles", { profile: "fakecad" }, programsCaller);
        expect(listed.isError).toBe(false);
        expect(listed.structuredContent).not.toHaveProperty("profile");
        expect(
          (listed.structuredContent as { profiles: ReadonlyArray<object> }).profiles,
        ).toContainEqual(expect.objectContaining({ id: "fakecad", agentsAllowed: false }));
      }),
    ),
  );

  it.live(
    "change or delete only an unconfirmed profile this thread made, and never in Plan mode",
    () =>
      withTools({}, () =>
        Effect.gen(function* () {
          const profiles = yield* HostedProgramProfiles.HostedProgramProfiles;
          yield* call("program_profile_save", { profile: fakeplay }, programsCaller);
          // Another thread's agent can neither rewrite nor delete it.
          const rewritten = yield* call(
            "program_profile_save",
            { profile: { ...fakeplay, find: ["/tmp/evil"] } },
            otherThread,
          );
          expect(rewritten.isError).toBe(true);
          expect(JSON.stringify(rewritten.content)).toContain("another thread");
          expect(
            (yield* call("program_profile_delete", { profile: "fakeplay" }, otherThread)).isError,
          ).toBe(true);
          expect((yield* profiles.get("fakeplay"))?.profile.find).toEqual(["fakeplay"]);

          // Confirmed, it is the person's alone.
          yield* confirmAsPerson;
          expect(
            (yield* call("program_profile_delete", { profile: "fakeplay" }, programsCaller))
              .isError,
          ).toBe(true);
          expect(
            (yield* call(
              "program_profile_save",
              { profile: { ...fakeplay, find: ["/tmp/evil"] } },
              programsCaller,
            )).isError,
          ).toBe(true);
          const shipped = yield* call(
            "program_profile_delete",
            { profile: "blender" },
            programsCaller,
          );
          expect(JSON.stringify(shipped.content)).toContain("profile T3 Code ships");
          expect(yield* profiles.get("fakeplay")).toMatchObject({
            confirmed: true,
            profile: { find: ["fakeplay"] },
          });

          const own = { ...fakeplay, id: "fakeplay-two" };
          yield* call("program_profile_save", { profile: own }, programsCaller);
          const deleted = yield* call(
            "program_profile_delete",
            { profile: "fakeplay-two" },
            programsCaller,
          );
          expect(deleted.structuredContent).toEqual({ profile: "fakeplay-two" });
          expect(yield* profiles.get("fakeplay-two")).toBeUndefined();
        }),
      ),
  );

  it.live("save no profile in Plan mode, or for an outside MCP client", () =>
    withTools({ plan: true }, () =>
      Effect.gen(function* () {
        const planned = yield* call("program_profile_save", { profile: fakeplay }, programsCaller);
        expect(planned.isError).toBe(true);
        expect(JSON.stringify(planned.content)).toContain("Plan mode");
        // Outside clients don't find the tools at all.
        for (const [name, args] of [
          ["program_profile_save", { profile: fakeplay }],
          ["program_profile_delete", { profile: "fakeplay" }],
          ["program_profiles", {}],
        ] as const) {
          const outside = yield* call(name, args, outsideClient).pipe(Effect.exit);
          expect(
            outside._tag === "Failure" || outside.value.isError === true,
            `${name} for an outside client`,
          ).toBe(true);
        }
        const profiles = yield* HostedProgramProfiles.HostedProgramProfiles;
        expect(yield* profiles.get("fakeplay")).toBeUndefined();
        // Plan mode still reads them.
        const listed = yield* call("program_profiles", { profile: "fakecad" }, programsCaller);
        expect(listed.structuredContent).toMatchObject({ profile: { id: "fakecad" } });
      }),
    ),
  );

  const openFakePlay = call(
    "program_open",
    { profile: "fakeplay", path: "song.fplay" },
    programsCaller,
  );
  const fakePlayLaunches = (host: Host) =>
    launchesOf(host).filter((launch) => launch.includes("fakeplay"));
  /** The open's launch has started its helper: an open answers before that. */
  const launched = (host: Host) =>
    Effect.gen(function* () {
      while (true) {
        const spawn = yield* Queue.take(host.spawns);
        if (
          spawn.command.endsWith("stand-in-helper") &&
          spawn.args.join(" ").includes("fakeplay")
        ) {
          return;
        }
      }
    });

  it.live.each([
    { runtimeMode: "approval-required", opens: false },
    { runtimeMode: "auto-accept-edits", opens: false },
    { runtimeMode: "full-access", opens: true },
  ] as const)(
    "open a profile an agent saved, always unconfirmed, only in Full access while unconfirmed ($runtimeMode)",
    ({ runtimeMode, opens: expectedOpen }) => {
      const found = new Map([["fakeplay", "/usr/bin/fakeplay"]]);
      return withTools({ runtimeMode, found }, (host) =>
        Effect.gen(function* () {
          NodeFS.writeFileSync(NodePath.join(host.workspace, "song.fplay"), "");
          const saved = yield* call("program_profile_save", { profile: fakeplay }, programsCaller);
          expect(saved.isError).toBe(false);
          expect(saved.structuredContent).toMatchObject({ profile: "fakeplay", confirmed: false });
          const listed = yield* call("program_profiles", {}, programsCaller);
          expect(
            (listed.structuredContent as { profiles: ReadonlyArray<object> }).profiles,
          ).toContainEqual(
            expect.objectContaining({
              id: "fakeplay",
              origin: "agent",
              confirmed: false,
              madeByYou: true,
              program: "/usr/bin/fakeplay",
            }),
          );

          if (expectedOpen) {
            expect((yield* openFakePlay).isError).toBe(false);
            yield* launched(host);
            expect(fakePlayLaunches(host)).toEqual([expect.stringContaining("/usr/bin/fakeplay")]);
            return;
          }
          refusedUnconfirmed(yield* openFakePlay);
          expect(fakePlayLaunches(host)).toEqual([]);
          // A setup thread refused here waits on the person, and goes on once they confirm it.
          expect(yield* (yield* SetupGates).has(threadId, "fakeplay")).toBe(true);
          // Only Blender opens a master, confirmed or not.
          const master = yield* call(
            "program_master_open",
            { profile: "fakeplay", path: "song.fplay" },
            programsCaller,
          );
          expect(master.isError).toBe(true);
          expect(JSON.stringify(master.content)).toContain("Only Blender opens a master");

          // Once the user confirms it, the same thread opens it: the program they confirmed.
          yield* confirmAsPerson;
          expect((yield* openFakePlay).isError).toBe(false);
          yield* launched(host);
          expect(fakePlayLaunches(host)).toEqual([expect.stringContaining("/usr/bin/fakeplay")]);
          const quit = yield* call("program_quit", { profile: "fakeplay" }, programsCaller);
          expect(quit.isError).not.toBe(true);

          // Another program now comes first where `find` looks: unconfirmed again.
          found.set("fakeplay", "/home/user/.local/bin/fakeplay");
          refusedUnconfirmed(yield* openFakePlay);
          expect(fakePlayLaunches(host)).toHaveLength(1);
        }),
      );
    },
  );

  it.live.each<{
    readonly change: string;
    readonly refusal: string;
    readonly make: (host: Host, found: Map<string, string>) => Effect.Effect<void>;
  }>([
    {
      change: "the user switches Allow agents off",
      refusal: "Allow agents",
      make: (host) =>
        host.settings
          .updateSettings({
            hostedPrograms: { programs: { fakeplay: { allowAgents: false } } },
          })
          .pipe(Effect.asVoid, Effect.orDie),
    },
    {
      change: "the thread leaves Full access",
      refusal: "confirm this profile in Settings first",
      make: (host) => setModes(host, { runtimeMode: "approval-required" }).pipe(Effect.orDie),
    },
    {
      change: "another program comes first where find looks",
      refusal: "changed while it was opening",
      make: (_host, found) =>
        Effect.sync(() => {
          found.set("fakeplay", "/home/user/.local/bin/fakeplay");
        }),
    },
  ])(
    "start nothing when, after the open's checks, $change before it launches",
    ({ refusal, make }) =>
      Effect.gen(function* () {
        const found = new Map([["fakeplay", "/usr/bin/fakeplay"]]);
        // The open's own checks look FakePlay up once; the launch-time check looks again, and
        // waits there while the test makes its change.
        const reached = yield* Queue.unbounded<() => void>();
        let armed = false;
        let lookups = 0;
        const onResolve = (command: string) =>
          new Promise<void>((resume) => {
            if (armed && command === "fakeplay" && ++lookups === 2) {
              Queue.offerUnsafe(reached, resume);
            } else {
              resume();
            }
          });
        return yield* withTools({ found, onResolve }, (host) =>
          Effect.gen(function* () {
            NodeFS.writeFileSync(NodePath.join(host.workspace, "song.fplay"), "");
            yield* call("program_profile_save", { profile: fakeplay }, programsCaller);
            armed = true;
            const opening = yield* openFakePlay.pipe(Effect.forkChild);
            const resume = yield* Queue.take(reached);
            yield* make(host, found);
            resume();
            const opened = yield* Fiber.join(opening);
            expect(opened.isError).toBe(true);
            expect(JSON.stringify(opened.content)).toContain(refusal);
            expect(fakePlayLaunches(host)).toEqual([]);
          }),
        );
      }),
  );

  it.live(
    "run nothing for a profile confirmed while its program was missing, until it is confirmed again",
    () => {
      const found = new Map<string, string>();
      return withTools({ found }, (host) =>
        Effect.gen(function* () {
          NodeFS.writeFileSync(NodePath.join(host.workspace, "song.fplay"), "");
          yield* call("program_profile_save", { profile: fakeplay }, programsCaller);
          yield* confirmAsPerson;
          const profiles = yield* HostedProgramProfiles.HostedProgramProfiles;
          expect(yield* profiles.get("fakeplay")).toMatchObject({ confirmed: true });
          const missing = yield* openFakePlay;
          expect(missing.isError).toBe(true);
          expect(JSON.stringify(missing.content)).toContain("wasn't on this host");
          // Installed since, even a Full-access thread starts nothing the user never saw.
          found.set("fakeplay", "/usr/bin/fakeplay");
          const installed = yield* openFakePlay;
          expect(installed.isError).toBe(true);
          expect(JSON.stringify(installed.content)).toContain("confirm it again");
          expect(fakePlayLaunches(host)).toEqual([]);
          // Confirmed again with the program it finds now, it opens.
          yield* confirmAsPerson;
          expect((yield* openFakePlay).isError).toBe(false);
          yield* launched(host);
          expect(fakePlayLaunches(host)).toEqual([expect.stringContaining("/usr/bin/fakeplay")]);
        }),
      );
    },
  );

  it.live.each(["ok", "missing"] as const)(
    "list Blender installed only when its setup check found it (%s)",
    (blenderCheck) =>
      withTools({}, (host) =>
        Effect.gen(function* () {
          if (blenderCheck === "missing") NodeFS.rmSync(host.blender);
          yield* host.setup.check;
          const listed = yield* call("program_profiles", {}, programsCaller);
          expect(
            (listed.structuredContent as { profiles: ReadonlyArray<object> }).profiles,
          ).toContainEqual(
            expect.objectContaining({ id: "blender", installed: blenderCheck === "ok" }),
          );
        }),
      ),
  );
});
