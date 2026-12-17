// oxlint-disable effecttsgo/node-builtin-import -- tests write files in the host's workspace and read its stand-in's folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  type HostedBlenderThreadState,
  type HostedProgramProfile,
  type MessageId,
  ProviderInstanceId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import { SpawnExecutableResolution, type SpawnExecutableResolver } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";

import { HeavyRunMachine, type MachineRun } from "../../testkit/HeavyRunMachine.ts";
import { makeHostedProgramHost } from "../../testkit/HostedProgramHarness.ts";
import { ServerConfig } from "../config.ts";
import { watchedFiles } from "../heavyRun/watchedFiles.testkit.ts";
import * as HeavyRunHost from "../heavyRun/HeavyRunHost.ts";
import * as HeavyRunQueue from "../heavyRun/HeavyRunQueue.ts";
import * as HostedProgramProfileConfirmations from "../hostedProgram/HostedProgramProfileConfirmations.ts";
import * as HostedProgramProfiles from "../hostedProgram/HostedProgramProfiles.ts";
import { SetupGates } from "../hostedProgram/setupGates.ts";
import { AgentWaitTimings } from "../hostedProgram/ProgramAgents.ts";
import { OrchestratorCommandPreviouslyRejectedError } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

const GiB = 1024 ** 3;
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
  readonly heavyRuns?: Layer.Layer<HeavyRunQueue.HeavyRunQueue, HeavyRunQueue.HeavyRunStateError>;
  /** How long a call waits on its program before it answers; 30 seconds by default. */
  readonly callBudget?: Duration.Input;
  /** Each message T3 has sent the thread. */
  readonly sends?: Queue.Queue<Told>;
  /** Offered as a restart's claim on a copy-back's journal goes, told or handed back. */
  readonly claimsGone?: Queue.Queue<void>;
  /** T3 holds the first message id it is sent as rejected, as it does a spent one. */
  readonly spentFirstId?: { first?: string };
  /** The server stops as it clears a copy-back's journal: `stopsAt` opens, the journal stays. */
  readonly stopsAt?: Deferred.Deferred<void>;
}

interface Told {
  readonly commandId: string;
  readonly messageId: MessageId;
  readonly text: string;
}

/** Each host's mode changes, counted so each command's id is its own. */
const modeChanges = new WeakMap<Host, number>();
const nextModeChange = (host: Host) => {
  const next = (modeChanges.get(host) ?? 0) + 1;
  modeChanges.set(host, next);
  return next;
};
const setModes = (
  host: Host,
  modes: { readonly runtimeMode?: RuntimeMode | undefined; readonly plan?: boolean | undefined },
) =>
  Effect.gen(function* () {
    if (modes.runtimeMode !== undefined) {
      yield* host.orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make(`command:tools:runtime:${nextModeChange(host)}`),
        threadId,
        runtimeMode: modes.runtimeMode,
      });
    }
    if (modes.plan !== undefined) {
      yield* host.orchestrator.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make(`command:tools:plan:${nextModeChange(host)}`),
        threadId,
        interactionMode: modes.plan ? "plan" : "default",
      });
    }
  });

/**
 * The hosted program and Blender tools over the harness's real server. The calling thread is the
 * host's own, read through the real thread service, its turn running as `startTurn` left it.
 * `find` resolves through `found`.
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
            : real.getThreadShell(id),
        sendToThread: (send) => {
          const spent = options.spentFirstId;
          if (spent !== undefined) {
            spent.first ??= send.commandId;
            if (spent.first === send.commandId) {
              return Effect.fail(
                new OrchestratorCommandPreviouslyRejectedError({
                  commandId: send.commandId,
                  commandType: "thread.send",
                  detail: "spent",
                }),
              );
            }
          }
          const sends = options.sends;
          return sends === undefined
            ? real.sendToThread(send)
            : real.sendToThread(send).pipe(
                Effect.tap(() =>
                  Queue.offer(sends, {
                    commandId: send.commandId,
                    messageId: send.messageId,
                    text: send.text,
                  }),
                ),
              );
        },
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
    Layer.provideMerge(
      Layer.succeed(AgentWaitTimings, {
        callBudget: options.callBudget ?? Duration.seconds(30),
        recheck: Duration.seconds(10),
      }),
    ),
    Layer.provideMerge(claimsWatched(options.claimsGone)),
    Layer.provideMerge(journalsUntil(options.stopsAt)),
    Layer.provideMerge(Layer.succeedContext(host.context)),
  );
};

/** A restart's claim on a journal is removed once told, or renamed back to its journal if not. */
const claimsWatched = (gone: Queue.Queue<void> | undefined) =>
  gone === undefined
    ? Layer.empty
    : watchedFiles((op, path) =>
        (op === "remove" && NodePath.basename(path).includes(".reporting-")) ||
        (op === "rename" &&
          NodePath.basename(NodePath.dirname(path)) === "copy-backs" &&
          path.endsWith(".json"))
          ? Queue.offer(gone, undefined)
          : Effect.void,
      );

const journalsUntil = (stopsAt: Deferred.Deferred<void> | undefined) =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, (fs) =>
      stopsAt === undefined
        ? fs
        : ({
            ...fs,
            remove: (path, options) =>
              NodePath.basename(NodePath.dirname(path)) === "copy-backs" && path.endsWith(".json")
                ? Deferred.succeed(stopsAt, undefined).pipe(Effect.andThen(Effect.never))
                : fs.remove(path, options),
          } satisfies FileSystem.FileSystem),
    ),
  );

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
        Stream.filter(
          (progress) =>
            !progress.checking &&
            progress.readiness.status === "ok" &&
            progress.readiness.blenderMcpCapture !== null,
        ),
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
      turns: true,
      ...(options.ready === true ? { blenderMcp: { install: "blenderLab" as const } } : {}),
    });
    yield* setModes(host, {
      runtimeMode: options.runtimeMode ?? "full-access",
      plan: options.plan,
    });
    yield* host.createThread(otherThreadId);
    yield* host.startTurn(threadId);
    yield* host.startTurn(otherThreadId);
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
/** Every hosted Blender and program tool, as a thread given them lists them. */
const hostedTools = [
  "blender_master_open",
  "blender_quit",
  "blender_start",
  "blender_status",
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
];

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
          // One server registers both toolkits: the hosted Blender MCP is hosted programs too.
          expect((yield* visibleToolsOf(blenderCaller)).toSorted()).toEqual(hostedTools);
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
        expect((yield* visibleToolsOf(programsCaller)).toSorted()).toEqual(hostedTools);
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
        // An open's own checks look FakePlay up five times; the sixth is the launch-time check,
        // which waits there while the test makes its change.
        const reached = yield* Queue.unbounded<() => void>();
        let armed = false;
        let lookups = 0;
        const onResolve = (command: string) =>
          new Promise<void>((resume) => {
            if (armed && command === "fakeplay" && ++lookups === 6) {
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

const inWorkspace = (host: Host, file: string) => NodePath.join(host.workspace, file);
const wip = (stem: string) => `${stem}.wip-ndertest.blend`;
const blendersOf = (result: { readonly structuredContent?: unknown }) =>
  (result.structuredContent as { blenders: ReadonlyArray<object> }).blenders;
const blenderStatus = call("blender_status", {}, blenderCaller);

/** The agent starts its Blender on `file`, as `blender_start` opens it. */
const startBlender = (file: string) =>
  call("blender_start", { path: file }, blenderCaller).pipe(
    Effect.tap((started) =>
      Effect.sync(() => expect(started.isError, JSON.stringify(started.content)).not.toBe(true)),
    ),
  );
/** The thread's working Blender reaches a state that `matches`. */
const working = (host: Host, matches: (state: HostedBlenderThreadState) => boolean) =>
  host.service.threadState(threadId).pipe(Stream.filter(matches), Stream.runHead);
/** Blender with `file` open crashes, and T3 has kept what it left. */
const crash = (host: Host, file: string, role: "working" | "master" = "working") =>
  Effect.gen(function* () {
    process.kill(
      Number(NodeFS.readFileSync(NodePath.join(host.standIn, `pid-${file}`), "utf8")),
      "SIGUSR1",
    );
    if (role === "working") {
      yield* working(host, (state) => state.status === "crashed");
    } else {
      yield* host.service.masterState(threadId).pipe(
        Stream.filter((state) => state.status === "crashed"),
        Stream.runHead,
      );
    }
  });
/**
 * The thread's turn ends and the thread settles, and T3 closes its Blender as the thread
 * settlement service does: what Blender says as it quits decides what is kept.
 */
const settle = (host: Host) =>
  host.finishTurn(threadId).pipe(
    Effect.andThen(
      host.orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("command:tools:settle"),
        threadId,
      }),
    ),
    Effect.andThen(host.service.closeOnSettle({ threadId })),
    Effect.andThen(working(host, (state) => state.status !== "running")),
    // Settled once its working copy is held out of the project, a moment after Blender ends.
    Effect.andThen(
      host.service.heldCopies.pipe(
        Stream.filter((held) => held.some((copy) => copy.threadId === threadId)),
        Stream.runHead,
      ),
    ),
  );
/** The person opens the thread's master in the pane, and the agent's session reaches it. */
const openMaster = (host: Host, file = "scene.blend") =>
  host.service
    .openMaster({ threadId, relativePath: file }, { agentSession: providerSessionId })
    .pipe(
      Effect.andThen(
        host.service.masterState(threadId).pipe(
          Stream.filter((state) => state.status === "running"),
          Stream.runHead,
        ),
      ),
      Effect.andThen(host.service.agentListener(threadId, { role: "master" })),
    );

/** The machine's real queue, on a fake machine: only the tools' registration reads it. */
const machineQueue = (dir: string, machine: HeavyRunMachine) =>
  HeavyRunQueue.layer({ stateDir: dir, floorBytes: 20 * GiB, unmeasuredBytes: 4 * GiB }).pipe(
    Layer.provide(Layer.succeed(HeavyRunHost.HeavyRunHost, machine.host(4321))),
    Layer.provide(SecureRandom.layerWebCrypto),
    Layer.provide(NodeServices.layer),
  );

describe("blender_status", () => {
  it.live("reports a failed start beside the recovery copy an earlier Blender left", () =>
    withTools({ ready: true }, (host) =>
      Effect.gen(function* () {
        yield* startBlender("cube.blend");
        yield* crash(host, wip("cube"));
        // Another file's start fails before Blender shows.
        host.marker("fail", {});
        const failed = yield* call("blender_start", { path: "other.blend" }, blenderCaller);
        expect(failed.isError, JSON.stringify(failed.content)).toBe(true);
        // The failed start is kept as its Blender leaves starting.
        yield* working(host, (state) => state.status !== "starting");
        const shown = yield* blenderStatus;
        expect(blendersOf(shown)).toEqual([
          { role: "working", status: "failed" },
          {
            role: "working",
            status: "crashed",
            file: inWorkspace(host, wip("cube")),
            recovery: true,
          },
        ]);
      }),
    ),
  );

  it.live("reports the thread's working Blender", () =>
    withTools({ ready: true }, (host) =>
      Effect.gen(function* () {
        host.marker("state.json", { dirty: true });
        yield* startBlender("cube.blend");
        expect((yield* blenderStatus).structuredContent).toEqual({
          blenders: [
            {
              role: "working",
              status: "running",
              file: inWorkspace(host, wip("cube")),
              unsavedChanges: true,
              agentAccess: true,
            },
          ],
        });
      }),
    ),
  );

  it.live("reports the machine's heavy runs, this thread's and others', running and waiting", () =>
    Effect.gen(function* () {
      const launches = yield* Queue.unbounded<string>();
      const machine = yield* HeavyRunMachine.make((run) => Queue.offer(launches, run.id));
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-status-queue-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      const queue = machineQueue(dir, machine);
      yield* withTools({ ready: true, heavyRuns: queue }, () =>
        Effect.gen(function* () {
          yield* startBlender("cube.blend");
          const runs = yield* Layer.build(queue).pipe(
            Effect.map(Context.get(HeavyRunQueue.HeavyRunQueue)),
          );
          // The queue reads the time from each run's fiber: these run on a clock `ago` behind, so
          // each is asked for that long before the status read, and moving `ago` on moves time on.
          const real = yield* Clock.Clock;
          let ago = 0;
          const behind: Clock.Clock = {
            monotonicTimeNanos: real.monotonicTimeNanos,
            monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
            sleep: (duration) => real.sleep(duration),
            currentTimeMillisUnsafe: () => real.currentTimeMillisUnsafe() - ago,
            currentTimeMillis: Effect.sync(() => real.currentTimeMillisUnsafe() - ago),
            currentTimeNanosUnsafe: () => real.currentTimeNanosUnsafe() - BigInt(ago) * 1_000_000n,
            currentTimeNanos: Effect.sync(
              () => real.currentTimeNanosUnsafe() - BigInt(ago) * 1_000_000n,
            ),
          };
          // Each one that fits has started, holding what it holds, before the next is asked for.
          const run = (
            input: HeavyRunQueue.HeavyRunRequest,
            holding: number | undefined,
            minutesAgo: number,
          ) =>
            Effect.gen(function* () {
              ago = minutesAgo * 60_000;
              if (holding !== undefined) {
                machine.holding = { unreclaimable: holding, current: holding };
              }
              const waits = yield* Deferred.make<void>();
              const asked = yield* runs.request(input).pipe(
                Stream.runForEach((progress) =>
                  progress.type === "waiting" ? Deferred.succeed(waits, undefined) : Effect.void,
                ),
                Effect.ignore,
                Effect.provideService(Clock.Clock, behind),
                Effect.forkScoped,
              );
              if (holding !== undefined) yield* Queue.take(launches);
              else yield* Deferred.await(waits);
              return asked;
            });
          // An earlier rig_chain.py of this thread's ran 40 minutes, so the queue expects as much.
          const earlier = yield* run(
            {
              id: "a0",
              holder: threadId,
              command: "python3",
              args: ["rig_chain.py"],
              budgetBytes: 30 * GiB,
            },
            12 * GiB,
            54,
          );
          ago = 14 * 60_000;
          yield* machine.end(machine.runs.get("heavy/a0")!, 0);
          yield* Fiber.join(earlier);
          yield* run(
            {
              id: "a1",
              holder: threadId,
              command: "python3",
              args: ["rig_chain.py"],
              budgetBytes: 30 * GiB,
            },
            12 * GiB,
            14,
          );
          yield* run(
            {
              id: "b2",
              holder: "thread-other",
              command: "python3",
              args: ["render.py"],
              budgetBytes: 48 * GiB,
            },
            40 * GiB,
            5,
          );
          // A label from another T3 home's shell, as long as `--who` was given, waiting for room.
          machine.available = 30 * GiB;
          yield* run(
            {
              id: "c3",
              holder: `check-suite ${"x".repeat(200)}`,
              command: "python3",
              args: ["check_all.py"],
              budgetBytes: 64 * GiB,
            },
            undefined,
            3,
          );
          ago = 0;
          const shown = yield* blenderStatus;
          expect(shown.structuredContent).toEqual({
            blenders: [expect.objectContaining({ role: "working", status: "running" })],
            heavyRuns: [
              "[a1] this thread (rig_chain.py) uses 12.0 GB, running 14 min, about 26 min left",
              "[b2] thread-other (render.py) uses 40.0 GB, running 5 min",
              `[c3] check-suite ${"x".repeat(47)}… (check_all.py) needs 64.0 GB, waiting 3 min`,
            ],
          });
        }),
      );
    }).pipe(Effect.scoped),
  );

  it.live.each([
    { why: "no heavy runs", scopes: true, unreadable: false },
    { why: "a machine where heavy runs aren't queued", scopes: false, unreadable: false },
    { why: "a heavy-run queue it can't read", scopes: true, unreadable: true },
  ])("reports only its Blenders for $why", ({ scopes, unreadable }) =>
    Effect.gen(function* () {
      const machine = yield* HeavyRunMachine.make(undefined, { scopes });
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-status-queue-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      const queue = machineQueue(dir, machine);
      yield* withTools({ ready: true, heavyRuns: queue }, (host) =>
        Effect.gen(function* () {
          yield* startBlender("cube.blend");
          // Something else wrote over the queue's file: it is no database now.
          if (unreadable)
            NodeFS.writeFileSync(NodePath.join(dir, "queue.sqlite"), "x".repeat(4096));
          expect((yield* blenderStatus).structuredContent).toEqual({
            blenders: [
              {
                role: "working",
                status: "running",
                file: inWorkspace(host, wip("cube")),
                unsavedChanges: false,
                agentAccess: true,
              },
            ],
          });
        }),
      );
    }).pipe(Effect.scoped),
  );

  it.live("reports no agent access until Blender Lab's listener is ready", () =>
    withTools({ ready: true }, (host) =>
      Effect.gen(function* () {
        host.marker("state.json", { agentListener: "starting", holdGrant: true });
        yield* host.service.open(
          { threadId, relativePath: "cube.blend", workingCopy: true },
          { agentWorkingCopy: true },
        );
        yield* working(host, (state) => state.status === "running");
        const status = yield* blenderStatus;
        expect(status.structuredContent).toMatchObject({ blenders: [{ agentAccess: false }] });
        // Nothing to do yet but wait.
        expect(JSON.stringify(status.structuredContent)).not.toContain("agentAccessHelp");
      }),
    ),
  );

  it.live("reports no agent access, and why, while setup has no current read of the server", () =>
    withTools({ ready: true }, (host) =>
      Effect.gen(function* () {
        yield* startBlender("cube.blend");
        yield* openMaster(host);
        // Blender Lab changes after setup read it.
        const packages = NodePath.join(
          host.workspace,
          "..",
          "blender-lab",
          "lib",
          "python3.12",
          "site-packages",
        );
        NodeFS.writeFileSync(
          NodePath.join(packages, "blender_mcp-1.0.3.dist-info", "METADATA"),
          "Name: blender-mcp\nVersion: 1.0.4\n",
        );
        NodeFS.renameSync(
          NodePath.join(packages, "blender_mcp-1.0.3.dist-info"),
          NodePath.join(packages, "blender_mcp-1.0.4.dist-info"),
        );
        const why = yield* host.proxy.unavailable({ threadId, providerSessionId });
        expect(why).toContain("changed since T3 Code checked it");
        expect((yield* blenderStatus).structuredContent).toMatchObject({
          blenders: [
            { role: "working", agentAccess: false, agentAccessHelp: why },
            { role: "master", agentAccess: false, agentAccessHelp: why },
          ],
        });
      }),
    ),
  );

  it.live("reports a working copy held outside the project, which blender_start puts back", () =>
    withTools({ ready: true }, (host) =>
      Effect.gen(function* () {
        yield* startBlender("cube.blend");
        // The agent's work is in its copy when the thread settles: the copy leaves the project.
        NodeFS.writeFileSync(inWorkspace(host, wip("cube")), "the agent's work");
        yield* settle(host);
        const held = yield* blenderStatus;
        expect(held.structuredContent).toEqual({
          blenders: [{ role: "working", status: "held", file: inWorkspace(host, wip("cube")) }],
        });
        expect(NodeFS.existsSync(inWorkspace(host, wip("cube")))).toBe(false);
      }),
    ),
  );

  it.live("reports the file Blender has open and why access ended", () =>
    withTools({ ready: true }, (host) =>
      Effect.gen(function* () {
        yield* startBlender("cube.blend");
        host.marker("next-state.json", { filepath: inWorkspace(host, "other.blend") });
        yield* working(
          host,
          (state) =>
            state.status === "running" &&
            state.openFile?.kind === "workspace" &&
            state.openFile.relativePath === "other.blend",
        );
        expect((yield* blenderStatus).structuredContent).toMatchObject({
          blenders: [
            {
              file: inWorkspace(host, "other.blend"),
              agentAccess: false,
              agentAccessEnded: "otherFile",
              // What blender_start would say, so an agent that only asks for status knows the way back.
              agentAccessHelp: expect.stringContaining(
                "call blender_quit with save: true, then blender_start",
              ),
            },
          ],
        });
      }),
    ),
  );

  it.live.each(["crashed", "closed"] as const)(
    "reports a %s working Blender, and whether its recovery copy can be restored",
    (status) =>
      withTools({ ready: true }, (host) =>
        Effect.gen(function* () {
          host.marker("state.json", { dirty: true });
          yield* startBlender("cube.blend");
          if (status === "crashed") yield* crash(host, wip("cube"));
          else yield* settle(host);
          const blenders = blendersOf(yield* blenderStatus);
          expect(blenders).toContainEqual({
            role: "working",
            status,
            file: inWorkspace(host, wip("cube")),
            recovery: true,
          });
          expect(blenders).not.toContainEqual(expect.objectContaining({ status: "running" }));
        }),
      ),
  );

  it.live(
    "reports the master's one copy under the master role, and working copies under theirs",
    () =>
      withTools({ ready: true }, (host) =>
        Effect.gen(function* () {
          host.marker("state.json", { dirty: true });
          yield* startBlender("cube.blend");
          yield* settle(host);
          yield* openMaster(host);
          yield* crash(host, "scene.blend", "master");
          const blenders = blendersOf(yield* blenderStatus);
          expect(blenders).toContainEqual({
            role: "working",
            status: "closed",
            file: inWorkspace(host, wip("cube")),
            recovery: true,
          });
          // The master's own copy, under its role and after every working entry.
          expect(blenders.at(-1)).toEqual({
            role: "master",
            status: "crashed",
            file: inWorkspace(host, "scene.blend"),
            recovery: true,
          });
          expect(
            blenders.filter((blender) => "role" in blender && blender.role === "master"),
          ).toHaveLength(1);
        }),
      ),
  );

  it.live("reports each file's waiting copy under its own file, beside the running Blender", () =>
    withTools({ ready: true }, (host) =>
      Effect.gen(function* () {
        // Three Blenders crashed before this one started, newest first: one with its working copy
        // open, one after the person opened a file from outside the workspace, and one on an
        // untitled scene before its first autosave.
        const elsewhere = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-elsewhere-"));
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(elsewhere, { recursive: true, force: true })),
        );
        const outside = NodePath.join(elsewhere, "outside.blend");
        NodeFS.writeFileSync(outside, "");
        yield* startBlender("other.blend");
        yield* crash(host, wip("other"));
        yield* startBlender("scene.blend");
        host.marker("next-state.json", { filepath: outside, dirty: true });
        yield* working(
          host,
          (state) => state.status === "running" && state.openFile?.kind === "outside",
        );
        yield* crash(host, wip("scene"));
        NodeFS.writeFileSync(inWorkspace(host, "sketch.blend"), "");
        yield* startBlender("sketch.blend");
        host.marker("next-state.json", { filepath: "", dirty: true, autosaved: false });
        yield* working(
          host,
          (state) => state.status === "running" && state.openFile?.kind === "untitled",
        );
        yield* crash(host, wip("sketch"));
        yield* startBlender("cube.blend");
        expect(blendersOf(yield* blenderStatus)).toEqual([
          expect.objectContaining({ role: "working", status: "running" }),
          { role: "working", status: "crashed", recovery: false },
          { role: "working", status: "crashed", file: outside, recovery: true },
          {
            role: "working",
            status: "crashed",
            file: inWorkspace(host, wip("other")),
            recovery: true,
          },
        ]);
      }),
    ),
  );

  it.live("reports no file for an untitled scene", () =>
    withTools({ ready: true }, (host) =>
      Effect.gen(function* () {
        host.marker("state.json", { filepath: "" });
        yield* call("blender_start", { path: "cube.blend" }, blenderCaller);
        yield* working(
          host,
          (state) => state.status === "running" && state.openFile?.kind === "untitled",
        );
        expect(blendersOf(yield* blenderStatus)[0]).not.toHaveProperty("file");
      }),
    ),
  );

  it.live(
    "reports Blender's file under the workspace as configured, through a symlinked root",
    () =>
      withTools({ ready: true }, (host) =>
        Effect.gen(function* () {
          // A thread whose worktree is reached through a link to the project's folder.
          const linked = `${host.workspace}-link`;
          NodeFS.symlinkSync(host.workspace, linked);
          yield* Effect.addFinalizer(() => Effect.sync(() => NodeFS.rmSync(linked)));
          const linkedThread = ThreadId.make("thread-linked");
          yield* host.orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:tools:linked-thread"),
            threadId: linkedThread,
            projectId: (yield* host.orchestrator.getThreadShell(threadId))!.projectId,
            title: "linked",
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: linked,
          });
          yield* host.startTurn(linkedThread);
          const caller = {
            ...blenderCaller,
            thread: { ...blenderCaller.thread!, threadId: linkedThread },
          };
          const hostedBlender = yield* host.agents.sessionLaunch(linkedThread);
          yield* host.sessions.set({
            environmentId,
            threadId: linkedThread,
            providerSessionId,
            providerInstanceId: ProviderInstanceId.make("codex"),
            endpoint: "http://127.0.0.1:1/mcp",
            authorizationHeader: "Bearer unused",
            browserToolsAvailable: false,
            ...(hostedBlender === undefined ? {} : { hostedBlender }),
          });
          // Blender names its file by the real path, not the link the thread's worktree uses.
          const copy = "cube.wip-adlinked.blend";
          host.marker("state.json", {
            filepath: NodePath.join(NodeFS.realpathSync(host.workspace), copy),
          });
          expect((yield* call("blender_start", { path: "cube.blend" }, caller)).isError).toBe(
            false,
          );
          expect((yield* call("blender_status", {}, caller)).structuredContent).toMatchObject({
            blenders: [{ file: NodePath.join(linked, copy) }],
          });
        }).pipe(Effect.scoped),
      ),
  );

  it.live("reports an untested Blender Lab version's refusal", () =>
    withTools({ ready: true }, (host) =>
      Effect.gen(function* () {
        host.marker("state.json", { agentListener: "untested" });
        yield* call("blender_start", { path: "cube.blend" }, blenderCaller);
        yield* working(host, (state) => state.status === "running");
        yield* openMaster(host);
        expect((yield* blenderStatus).structuredContent).toMatchObject({
          blenders: [
            {
              role: "working",
              agentAccess: false,
              agentAccessRefused: "untestedBlenderLab",
              agentAccessHelp: expect.stringContaining("blender_start"),
            },
            {
              role: "master",
              agentAccess: false,
              agentAccessRefused: "untestedBlenderLab",
              agentAccessHelp: expect.stringContaining("then call program_copy_back"),
            },
          ],
        });
      }),
    ),
  );

  it.live("reports the master Blender beside the working one", () =>
    withTools({ ready: true }, (host) =>
      Effect.gen(function* () {
        yield* startBlender("cube.blend");
        host.marker("state.json", { dirty: true });
        yield* openMaster(host);
        expect((yield* blenderStatus).structuredContent).toMatchObject({
          blenders: [
            { role: "working", status: "running" },
            {
              role: "master",
              status: "running",
              file: inWorkspace(host, "scene.blend"),
              unsavedChanges: true,
              agentAccess: true,
            },
          ],
        });
      }),
    ),
  );
});

describe("program_* tools on running programs", () => {
  it.live("never name Blender's private listener port in status", () =>
    withTools({ ready: true }, () =>
      Effect.gen(function* () {
        yield* startBlender("cube.blend");
        const result = yield* call("program_status", {}, programsCaller);
        const [blender] = (result.structuredContent as { programs: ReadonlyArray<object> })
          .programs;
        expect(blender).toMatchObject({ profile: "blender", agentAccess: true });
        expect(blender).not.toHaveProperty("port");
        expect(JSON.stringify(result.structuredContent)).not.toMatch(/"port"/);
      }),
    ),
  );

  it.live("send input in screenshot pixels and answer a new screenshot, never in Plan mode", () =>
    withTools({}, (host) =>
      Effect.gen(function* () {
        const actions = [
          { type: "click", x: 12, y: 30 },
          { type: "key", keys: "Ctrl+S" },
        ];
        const opened = yield* call(
          "program_open",
          { profile: "fakecad", path: "drawing.fcad" },
          programsCaller,
        );
        expect(opened.isError, JSON.stringify(opened.content)).not.toBe(true);
        yield* host.service.runningPrograms.pipe(
          Stream.filter((running) =>
            running.some(
              (program) =>
                program.threadId === threadId &&
                program.program?.id === "fakecad" &&
                program.status === "running",
            ),
          ),
          Stream.runHead,
        );
        const sent = yield* call("program_input", { profile: "fakecad", actions }, programsCaller);
        expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
        expect(sent.content.at(-1)).toMatchObject({ type: "image" });
        const commands = host.helperCommands("drawing.fcad");
        expect(commands.map((command) => command.type)).toEqual(
          expect.arrayContaining(["pointerButton", "key", "captureFrame"]),
        );
        yield* setModes(host, { plan: true });
        const planned = yield* call(
          "program_input",
          { profile: "fakecad", actions },
          programsCaller,
        );
        expect(planned.isError).toBe(true);
        expect(JSON.stringify(planned.content)).toContain("Plan mode");
        expect(host.helperCommands("drawing.fcad")).toHaveLength(commands.length);
      }),
    ),
  );
});

/**
 * Blender on the machine, as its copy-back script runs in it: the merged master is the working
 * copy, and it reports the objects it replaced as the script prints them.
 */
const mergesInBlender = (machine: HeavyRunMachine) => (run: MachineRun) =>
  Effect.gen(function* () {
    const { copy, objects, out } = JSON.parse(run.input.args.at(-1)!) as {
      readonly copy: string;
      readonly objects: ReadonlyArray<string>;
      readonly out: string;
    };
    NodeFS.copyFileSync(copy, out);
    const report = {
      status: "copied",
      replaced: objects,
      added: [],
      alsoReplaced: [],
      sceneCollection: [],
    };
    yield* (
      run.input.onOutput?.(
        new TextEncoder().encode(`T3_COPY_BACK_RESULT ${JSON.stringify(report)}\n`),
      ) ?? Effect.void
    );
    yield* machine.end(run, 0);
  });

const copyBack = (args: Record<string, unknown>) =>
  call("program_copy_back", { profile: "blender", ...args }, programsCaller);
const copiedBy = (result: { readonly structuredContent?: unknown }) =>
  result.structuredContent as { readonly status: string; readonly masterRevision?: string };

describe("program_copy_back", () => {
  it.live(
    "copy back without opening a master Blender, and leave a master a Blender has open to it",
    () =>
      Effect.gen(function* () {
        const merges = yield* Queue.unbounded<MachineRun>();
        const machine = yield* HeavyRunMachine.make((run) => Queue.offer(merges, run));
        machine.onLaunch = mergesInBlender(machine);
        const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-copy-back-queue-"));
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
        );
        yield* withTools({ ready: true, heavyRuns: machineQueue(dir, machine) }, (host) =>
          Effect.gen(function* () {
            const master = inWorkspace(host, "cube.blend");
            NodeFS.writeFileSync(master, "master\n");
            yield* startBlender("cube.blend");
            const blenders = () => launchesOf(host).filter((launch) => launch.includes(".blend"));
            // The copy mirrors the master: the whole file goes over it, and no Blender starts.
            const copied = yield* copyBack({ objects: ["Cube", "Cube"] });
            expect(copied.structuredContent).toMatchObject({ status: "copied", mode: "wholeFile" });
            expect(copied.structuredContent).not.toHaveProperty("replaced");
            expect(NodeFS.existsSync(`${master}1`), "the master's last version").toBe(true);
            expect(yield* Queue.size(merges)).toBe(0);

            // The master changed since: T3 asks first, then merges the objects in Blender.
            NodeFS.writeFileSync(master, "the person's edit\n");
            const asked = yield* copyBack({ objects: ["Cube"] });
            expect(copiedBy(asked).status).toBe("masterChanged");
            const merged = yield* copyBack({
              objects: ["Cube"],
              masterRevision: copiedBy(asked).masterRevision,
            });
            expect(merged.structuredContent).toMatchObject({
              status: "copied",
              mode: "objects",
              replaced: ["Cube"],
            });
            expect((yield* Queue.take(merges)).input.args).toEqual(
              expect.arrayContaining(["-b", master]),
            );
            // The merge keeps the master's last version beside it too.
            expect(merged.structuredContent).toMatchObject({ backup: `${master}1` });
            expect(NodeFS.readFileSync(`${master}1`, "utf8")).toBe("the person's edit\n");

            // The whole file on request, over a master that changed: kept by time.
            NodeFS.writeFileSync(master, "edited again\n");
            const wholeAsked = yield* copyBack({ wholeFile: true });
            expect(copiedBy(wholeAsked).status).toBe("masterChanged");
            const whole = yield* copyBack({
              wholeFile: true,
              masterRevision: copiedBy(wholeAsked).masterRevision,
            });
            expect(whole.structuredContent).toMatchObject({ status: "copied", mode: "wholeFile" });
            expect(
              NodeFS.readdirSync(host.workspace).some((name) =>
                /^cube\.backup-.+\.blend$/.test(name),
              ),
            ).toBe(true);

            // Only deletions or settings: `[]` copies the whole file while the copy mirrors the
            // master, and says so where T3 would have to merge, since nothing merges by name.
            const deletedOnly = yield* copyBack({ objects: [] });
            expect(deletedOnly.structuredContent).toMatchObject({
              status: "copied",
              mode: "wholeFile",
            });
            NodeFS.writeFileSync(master, "and again\n");
            const changed = yield* copyBack({ objects: [] });
            const nothingToMerge = yield* copyBack({
              objects: [],
              masterRevision: copiedBy(changed).masterRevision,
            });
            expect(nothingToMerge.isError).toBe(true);
            expect(JSON.stringify(nothingToMerge.content)).toContain("nothing to merge by name");
            expect(JSON.stringify(nothingToMerge.content)).toContain("wholeFile");
            expect(blenders(), "no master Blender opened for any of them").toHaveLength(1);

            // A Blender has the master open: the copy-back goes inside it.
            yield* openMaster(host, "cube.blend");
            const open = yield* copyBack({ objects: ["Cube"] });
            expect(open.structuredContent).toMatchObject({ status: "masterOpen" });
            expect(JSON.stringify(open.structuredContent)).toContain("program_master_open");

            yield* setModes(host, { plan: true });
            expect((yield* copyBack({ objects: ["Cube"] })).isError).toBe(true);
            expect(yield* Queue.size(merges)).toBe(0);
          }),
        );
      }).pipe(Effect.scoped),
  );

  it.live(
    "tell the thread how a copy-back a server stop ended went, and clear what it staged",
    () =>
      Effect.gen(function* () {
        const merges = yield* Queue.unbounded<MachineRun>();
        // Blender takes its time merging: the server stops first.
        const machine = yield* HeavyRunMachine.make((run) => Queue.offer(merges, run));
        const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-copy-back-queue-"));
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
        );
        const sends = yield* Queue.unbounded<Told>();
        const host = yield* makeHostedProgramHost(threadId, {
          allowAgents: everyProfile,
          blenderMcp: { install: "blenderLab" },
          turns: true,
        });
        yield* setModes(host, { runtimeMode: "full-access" });
        yield* host.startTurn(threadId);
        yield* setUp(host);
        yield* startSession(host);
        const master = inWorkspace(host, "cube.blend");
        NodeFS.writeFileSync(master, "master\n");
        const tools = (options: ToolsOptions) =>
          toolsOn(host, { heavyRuns: machineQueue(dir, machine), sends, ...options });
        const journals = NodePath.join(
          Context.get(host.context, ServerConfig).stateDir,
          "hosted-programs",
          "copy-backs",
        );
        /**
         * The next start, open until its claim on the journal has gone, and what it told the
         * thread: the thread has the message, and no journal or claim is left to tell again.
         */
        const restart = (options: ToolsOptions = {}) =>
          Effect.gen(function* () {
            const claimsGone = yield* Queue.unbounded<void>();
            yield* Queue.take(claimsGone).pipe(
              Effect.provide(tools({ ...options, claimsGone })),
              Effect.scoped,
            );
            const told = yield* Queue.poll(sends);
            expect(Option.isSome(told), "the thread was told").toBe(true);
            const message = Option.getOrThrow(told);
            const kept = yield* host.orchestrator.getMessagesById(threadId, [message.messageId]);
            expect(kept.get(message.messageId)?.text).toBe(message.text);
            expect(NodeFS.readdirSync(journals), "what is left to tell").toEqual([]);
            return message;
          });

        yield* startBlender("cube.blend").pipe(Effect.provide(tools({})), Effect.scoped);
        // Refused within the call (its copy unsaved): the call said so, and nothing is left to tell.
        host.marker("next-state.json", { dirty: true });
        yield* working(host, (state) => state.status === "running" && state.dirty === true);
        const unsaved = yield* copyBack({ objects: ["Torus"] }).pipe(
          Effect.provide(tools({})),
          Effect.scoped,
        );
        expect(unsaved.isError).toBe(true);
        expect(JSON.stringify(unsaved.content)).toContain("unsaved changes");
        host.marker("next-state.json", { dirty: false });
        yield* working(host, (state) => state.status === "running" && state.dirty === false);
        // Its master changed, so the copy-back merges in Blender; the server dies meanwhile, so
        // nothing of it finishes: its scope never closes.
        const died = yield* Scope.make();
        // Once the test is over, what the dead server left running goes too.
        yield* Effect.addFinalizer(() => Scope.close(died, Exit.void));
        const dying = yield* Layer.buildWithScope(
          tools({ callBudget: Duration.millis(200) }),
          died,
        );
        yield* Effect.gen(function* () {
          NodeFS.writeFileSync(master, "the person's edit\n");
          const asked = yield* copyBack({ objects: ["Cape"] });
          const running = yield* copyBack({
            objects: ["Cape"],
            masterRevision: copiedBy(asked).masterRevision,
          });
          expect(running.structuredContent).toMatchObject({ status: "running" });
          yield* Queue.take(merges);
        }).pipe(Effect.provide(dying));
        const staged = NodeFS.readdirSync(host.workspace).filter((name) =>
          name.startsWith(".t3-copy-back"),
        );
        expect(staged, "what the merge staged beside the master").not.toEqual([]);

        // The next start tells the thread, under a fresh id where its first was spent.
        const spent: { first?: string } = {};
        const stopped = yield* restart({ spentFirstId: spent });
        expect(stopped.commandId).not.toBe(spent.first);
        expect(stopped.text).toContain("before it replaced the master, so the master is as it was");
        expect(stopped.text).toContain("Cape");
        expect(
          NodeFS.readdirSync(host.workspace).filter((name) => name.startsWith(".t3-copy-back")),
        ).toEqual([]);
        expect(NodeFS.readFileSync(master, "utf8")).toBe("the person's edit\n");

        // A server that stopped just after it put the whole working copy over the master: its own
        // journal says it was installing, and it never cleared it.
        const whole = yield* copyBack({ wholeFile: true }).pipe(
          Effect.provide(tools({})),
          Effect.scoped,
        );
        const stopsAt = yield* Deferred.make<void>();
        yield* copyBack({ wholeFile: true, masterRevision: copiedBy(whole).masterRevision }).pipe(
          Effect.provide(yield* Layer.buildWithScope(tools({ stopsAt }), died)),
          Effect.forkIn(died),
        );
        yield* Deferred.await(stopsAt);
        const copied = NodeFS.readFileSync(inWorkspace(host, wip("cube")), "utf8");
        expect(NodeFS.readFileSync(master, "utf8")).toBe(copied);
        const landed = yield* restart();
        // No merge came before the rename: the master has the whole working copy.
        expect(landed.text).toContain("the master has your working copy now");
        expect(
          NodeFS.readdirSync(host.workspace).filter((name) => name.startsWith(".t3-copy-back")),
        ).toEqual([]);
        // Told once: a later start finds nothing left to tell.
        yield* Effect.void.pipe(Effect.provide(tools({})), Effect.scoped);
        expect(yield* Queue.size(sends)).toBe(0);
      }).pipe(Effect.scoped),
  );
});
