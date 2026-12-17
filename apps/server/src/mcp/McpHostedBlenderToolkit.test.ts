// oxlint-disable effecttsgo/node-builtin-import -- fixtures make a workspace, a T3 home and a PATH of stand-in tools.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type HeavyRunQueueStatus,
  HostedBlenderError,
  type HostedBlenderKeptCopy,
  type HostedBlenderMasterState,
  type HostedBlenderOpenInput,
  type HostedBlenderQuitInput,
  type HostedBlenderThreadState,
  type HostedProgramProfile,
  ProviderInstanceId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer } from "effect/ai";

import * as HostedProgramServices from "../../testkit/HostedProgramServices.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { readFileRevision } from "../assets/MediaFile.ts";
import * as ServerConfig from "../config.ts";
import * as HeavyRunQueue from "../heavyRun/HeavyRunQueue.ts";
import type { BlenderCopyBackReport } from "../hostedProgram/blenderCopyBack.ts";
import { BLENDER_PROFILE } from "../hostedProgram/blenderProfile.ts";
import * as HostedBlenderAgents from "../hostedProgram/HostedBlenderAgents.ts";
import * as HostedBlenderSetup from "../hostedProgram/HostedBlenderSetup.ts";
import type { CopyBackPhase } from "../hostedProgram/HostedProgram.ts";
import * as HostedProgram from "../hostedProgram/HostedProgram.ts";
import * as HostedProgramProfileConfirmations from "../hostedProgram/HostedProgramProfileConfirmations.ts";
import * as HostedProgramProfiles from "../hostedProgram/HostedProgramProfiles.ts";
import * as HostedProgramSetup from "../hostedProgram/HostedProgramSetup.ts";
import * as ProgramAgentSettings from "../hostedProgram/ProgramAgentSettings.ts";
import { AgentWaitTimings } from "../hostedProgram/ProgramAgents.ts";
import * as ProgramMcpProxy from "../hostedProgram/ProgramMcpProxy.ts";
import {
  AgentProfiles,
  fixedProfiles,
  layerAgentProfiles,
  ShippedProfiles,
} from "../hostedProgram/profileRoute.ts";
import { SetupGates } from "../hostedProgram/setupGates.ts";
import { OrchestratorCommandPreviouslyRejectedError } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";

const environmentId = EnvironmentId.make("environment-hosted-blender-test");
const threadId = ThreadId.make("thread-hosted-blender-test");
const providerSessionId = "provider-session-hosted-blender-test";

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

const script = (file: string, body: string) => {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
};

/**
 * A Linux host the real setup check passes on, with stand-ins for what it runs: labwc 0.9,
 * GStreamer with an encoder and glupload, Blender 5.0 and T3's display helper. The helper logs
 * each launch's arguments to `launches.log`, then waits until T3 asks it to quit, as one waiting
 * on its program does; none of them starts a program.
 */
const fakeHost = (dir: string) => {
  const bin = NodePath.join(dir, "bin");
  const launches = NodePath.join(dir, "launches.log");
  script(NodePath.join(bin, "labwc"), 'echo "labwc 0.9.2 (+xwayland)"');
  script(
    NodePath.join(bin, "gst-inspect-1.0"),
    '[ "$1" = --version ] && { echo "gst-inspect-1.0 version 1.26.5"; echo "GStreamer 1.26.5"; }; exit 0',
  );
  script(NodePath.join(bin, "blender"), 'echo "Blender 5.0.1"');
  const helper = script(
    NodePath.join(dir, "helper"),
    [
      `[ "$1" = probe ] && { echo '{"encoder":"x264enc"}'; exit 0; }`,
      `printf '%s\\n' "$*" >> "${launches}"`,
      'while read line; do case "$line" in *quit*) exit 0;; esac; done',
    ].join("\n"),
  );
  return {
    bin,
    helper,
    /** Each launch's arguments, as the helper was given them. */
    launches: () =>
      NodeFS.existsSync(launches) ? NodeFS.readFileSync(launches, "utf8").trim().split("\n") : [],
  };
};

/** A temp folder, removed with the test's scope. */
const tempDir = (prefix: string) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), `t3-${prefix}-`))),
    ),
    (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
  );

/** The calling thread as T3 reads it, changed by tests while a call goes on. */
interface ThreadNow {
  plan?: boolean;
  runtimeMode?: RuntimeMode;
  /** Reads after the first in each call, which the live-caller check makes, find no thread. */
  shellReads?: { count: number };
}

interface HostedInput {
  readonly dir: string;
  readonly host: ReturnType<typeof fakeHost>;
  /** The thread's worktree; `dir/workspace` by default. */
  readonly workspace?: string;
  readonly thread?: ThreadNow;
  /** Profiles whose "Allow agents" is on; every profile by default. */
  readonly allowed?: ReadonlyArray<string>;
  /** Where each `find` entry resolves on the host, as a PATH lookup would. */
  readonly found?: Map<string, string>;
}

const workspaceOf = (input: Pick<HostedInput, "dir" | "workspace">) =>
  input.workspace ?? NodePath.join(input.dir, "workspace");

/**
 * A T3 server with the hosted program tools over the real hosted program services, profiles,
 * setup and provider sessions, on a host of stand-in tools. The calling thread is read as
 * `thread` says, over the real thread service, and its agent session holds hosted programs.
 */
const hostedServer = (input: HostedInput) => {
  const workspace = workspaceOf(input);
  NodeFS.mkdirSync(workspace, { recursive: true });
  const thread = input.thread ?? {};
  const allowed = (profile: string) =>
    input.allowed === undefined || input.allowed.includes(profile);
  const threads = Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.map(ThreadManagement.ThreadManagementService, (real) =>
      ThreadManagement.ThreadManagementService.of({
        ...real,
        getThreadShell: (id) =>
          thread.shellReads !== undefined && ++thread.shellReads.count > 1
            ? Effect.succeed(null)
            : Effect.succeed({
                ...McpToolAccessTestkit.liveThreadShell(id, {
                  ...(thread.plan === true ? { interactionMode: "plan" as const } : {}),
                  ...(thread.runtimeMode === undefined ? {} : { runtimeMode: thread.runtimeMode }),
                }),
                worktreePath: workspace,
              }),
      }),
    ),
  );
  // The caller's agent session, as a provider session registers it with T3's MCP.
  const session = Layer.effectDiscard(
    Effect.flatMap(McpProviderSessions.McpProviderSessions, (sessions) =>
      sessions.set({
        environmentId,
        threadId,
        providerSessionId,
        providerInstanceId: ProviderInstanceId.make("codex"),
        endpoint: "http://127.0.0.1/mcp",
        authorizationHeader: "Bearer test",
        browserToolsAvailable: false,
        capabilities: new Set(["hosted-programs"]),
      }),
    ),
  );
  const programs = Object.fromEntries(
    [BLENDER_PROFILE.id, FAKECAD.id, "fakeplay", "fakeplay-two"].map((id) => [
      id,
      { allowAgents: allowed(id) },
    ]),
  );
  return Layer.mergeAll(
    McpHttpServer.layerHostedBlenderToolkit,
    McpHttpServer.layerHostedProgramToolkit,
  ).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(session),
    Layer.provideMerge(
      HostedProgramProfileConfirmations.layer.pipe(Layer.provideMerge(HostedProgramSetup.layer)),
    ),
    Layer.provideMerge(
      HostedProgramProfiles.layerFeedingAgentProfiles.pipe(
        Layer.provideMerge(HostedProgramServices.layerHostedProgramServices),
      ),
    ),
    Layer.provideMerge(layerAgentProfiles([BLENDER_PROFILE, FAKECAD])),
    Layer.provideMerge(McpProviderSessions.layer),
    // Merged: the tools' caller checks read the thread from the caller's context.
    Layer.provideMerge(threads),
    Layer.provideMerge(ServerConfig.layerTest(workspace, NodePath.join(input.dir, "t3"))),
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(ShippedProfiles, [BLENDER_PROFILE, FAKECAD]),
        Layer.succeed(HostProcess.Platform, "linux"),
        Layer.succeed(HostProcess.Environment, {
          PATH: input.host.bin,
          T3CODE_HIDDEN_DISPLAY_PATH: input.host.helper,
        }),
        Layer.succeed(HostProcess.HomeDirectory, input.dir),
        Layer.succeed(SpawnExecutableResolution, (command) =>
          (input.found ?? new Map([["fakeplay", "/usr/bin/fakeplay"]])).get(command),
        ),
      ),
    ),
    Layer.provideMerge(
      McpToolkitSupport.makeMcpTestBaseLayer({
        prefix: "t3-hosted-blender-test-",
        settings: { hostedPrograms: { enabled: true, programs } },
      }),
    ),
  );
};

/** A host, a workspace and a server over them, for a test that needs only the defaults. */
const withServer = <A, E, R>(
  options: Omit<HostedInput, "dir" | "host">,
  body: (world: {
    readonly dir: string;
    readonly host: ReturnType<typeof fakeHost>;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const dir = yield* tempDir("hosted-blender");
    const host = fakeHost(dir);
    return yield* body({ dir, host }).pipe(Effect.provide(hostedServer({ dir, host, ...options })));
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
  it.effect.each(["blender_start", "blender_master_open", "blender_status", "blender_quit"])(
    "refuses %s to an MCP client from outside a thread, and to a thread without the MCP",
    (name) => {
      const args =
        name === "blender_start" || name === "blender_master_open"
          ? { path: "hero.blend" }
          : name === "blender_quit"
            ? { save: false }
            : {};
      return withServer({}, ({ host }) =>
        Effect.gen(function* () {
          for (const scope of [outsideClient, threadCaller(["orchestration"])]) {
            const refused = yield* Effect.flip(call(name, args, scope));
            expect(refused.message).toContain("not found");
          }
          expect(host.launches()).toEqual([]);
        }),
      );
    },
  );

  it.effect(
    "shows its four tools only to threads with the hosted Blender MCP, never to outside clients",
    () =>
      withServer({}, () =>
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

  it.effect(
    "keeps Plan mode read-only: status works; start, master open and quit are refused",
    () =>
      Effect.gen(function* () {
        const dir = yield* tempDir("hosted-blender");
        const host = fakeHost(dir);
        NodeFS.mkdirSync(NodePath.join(dir, "workspace"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(dir, "workspace", "hero.blend"), "");
        yield* Effect.gen(function* () {
          expect((yield* call("blender_status", {}, blenderCaller)).isError).toBe(false);
          for (const [name, args] of [
            ["blender_start", { path: "hero.blend" }],
            ["blender_master_open", { path: "hero.blend" }],
            ["blender_quit", { save: true }],
          ] as const) {
            const refused = yield* call(name, args, blenderCaller);
            expect(refused.isError, `${name} in Plan`).toBe(true);
            expect(JSON.stringify(refused.content)).toContain("Plan mode is read-only");
          }
        }).pipe(Effect.provide(hostedServer({ dir, host, thread: { plan: true } })));

        // Fails closed: with the thread's mode unreadable, start and quit are refused too.
        const shellReads = { count: 0 };
        yield* Effect.gen(function* () {
          for (const [name, args] of [
            ["blender_start", { path: "hero.blend" }],
            ["blender_quit", { save: true }],
          ] as const) {
            shellReads.count = 0;
            const refused = yield* call(name, args, blenderCaller);
            expect(refused.isError, `${name} with the mode unreadable`).toBe(true);
            expect(JSON.stringify(refused.content)).toContain("could not read");
          }
        }).pipe(Effect.provide(hostedServer({ dir, host, thread: { shellReads } })));
        expect(host.launches()).toEqual([]);
        expect(NodeFS.readdirSync(NodePath.join(dir, "workspace"))).toEqual(["hero.blend"]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "refuses to open the agent's working copy as a master, or a link that leads to it",
    () =>
      withServer({}, ({ dir, host }) =>
        Effect.gen(function* () {
          const workspace = NodePath.join(dir, "workspace");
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
          const linked = yield* call(
            "blender_master_open",
            { path: "master.blend" },
            blenderCaller,
          );
          expect(linked.isError, "a link to the working copy").toBe(true);
          expect(JSON.stringify(linked.content)).toContain("working copy");
          expect(host.launches()).toEqual([]);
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
  thread: { ...programsCaller.thread!, threadId: ThreadId.make("thread-other") },
};

/** The person confirms FakePlay from their client session, which no tool reaches. */
const confirmAsPerson = Effect.gen(function* () {
  const profiles = yield* HostedProgramProfiles.HostedProgramProfiles;
  const resolved = yield* profiles.get("fakeplay");
  const person = yield* HostedProgramProfileConfirmations.HostedProgramProfileConfirmations;
  yield* person.confirm("fakeplay", { revision: resolved!.revision, program: resolved!.program });
});

describe("program_* tools", () => {
  it.effect("are shown only to threads given hosted programs, never to outside clients", () =>
    withServer({}, () =>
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

  it.effect("refuse a profile this host lacks, or one whose agents the user switched off", () =>
    withServer({ allowed: ["blender"] }, ({ host }) =>
      Effect.gen(function* () {
        const unknown = yield* call(
          "program_screenshot",
          { profile: "touchdesigner" },
          programsCaller,
        );
        expect(unknown.isError).toBe(true);
        expect(JSON.stringify(unknown.content)).toContain(
          'no hosted program profile \\"touchdesigner\\"',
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
        expect(host.launches()).toEqual([]);
      }),
    ),
  );

  it.effect(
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
      return withServer({}, () =>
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

  it.effect("list only what a profile is while the user keeps agents off it", () =>
    withServer({ allowed: ["blender"] }, () =>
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

  it.effect(
    "change or delete only an unconfirmed profile this thread made, and never in Plan mode",
    () =>
      withServer({}, () =>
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

  it.effect("save no profile in Plan mode, or for an outside MCP client", () =>
    withServer({ thread: { plan: true } }, () =>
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
});

/** The stand-in services' workspace, which no test needs to exist. */
const legacyWorkspace = "/home/user/acme/app";

const runningBlender = (
  role: "working" | "master",
  status: "starting" | "running",
): HostedProgram.RunningProgram => ({
  role,
  profile: BLENDER_PROFILE,
  status,
  file: null,
  folder: null,
  unsaved: "no",
  waitingAtPrompt: false,
  instanceId: `instance-${role}`,
  softwareEncode: false,
  port: null,
  memoryBytes: null,
  gpuMemoryBytes: null,
});

/** The fixture's running Blenders, as the service lists them. */
const blenderPrograms = (
  state: HostedBlenderThreadState,
  master: HostedBlenderMasterState | undefined,
) => [
  ...(state.status === "starting" || state.status === "running"
    ? [runningBlender("working", state.status)]
    : []),
  ...(master?.status === "starting" || master?.status === "running"
    ? [runningBlender("master", master.status)]
    : []),
];

/** What the fixture's Blenders left, as the service lists it. */
const blenderLeft = (
  state: HostedBlenderThreadState,
  copies: ReadonlyArray<HostedBlenderKeptCopy>,
  held: ReadonlyArray<string>,
  master: HostedBlenderMasterState | undefined,
): ReadonlyArray<HostedProgram.KeptProgram> => [
  ...(state.status === "failed"
    ? [{ role: "working" as const, status: "failed" as const, profile: "blender" }]
    : []),
  ...copies.map((copy) => ({
    role: "working" as const,
    status: copy.kind,
    profile: "blender",
    file: copy.file,
    recovery: copy.recovery,
  })),
  ...held.map((path) => ({
    role: "working" as const,
    status: "held" as const,
    profile: "blender",
    path,
  })),
  ...(master?.status === "failed"
    ? [{ role: "master" as const, status: "failed" as const, profile: "blender" }]
    : master?.status === "closed" || master?.status === "crashed"
      ? master.copies.map((copy) => ({
          role: "master" as const,
          status: copy.kind,
          profile: "blender",
          file: copy.file,
          recovery: copy.recovery,
        }))
      : []),
];

const legacyLayerFor = (input: {
  readonly state: HostedBlenderThreadState;
  readonly allowed?: boolean;
  /** Why the session's Blender servers take no calls, as the proxy says; none by default. */
  readonly unavailable?: string;
  readonly quits?: Array<HostedBlenderQuitInput>;
  readonly plan?: boolean;
  /** Shell reads after the first in each call, which the live-caller check makes, return null. */
  readonly shellReads?: { count: number };
  readonly listener?: HostedProgram.AgentListenerState;
  readonly ended?: HostedProgram.AgentAccessEnded;
  readonly openFile?: string | null;
  readonly workspace?: string;
  /** The thread's kept copies; by default those of a closed or crashed `state`. */
  readonly copies?: ReadonlyArray<HostedBlenderKeptCopy>;
  /** The thread's working copies held outside the project. */
  readonly held?: ReadonlyArray<string>;
  readonly master?: HostedBlenderMasterState;
  readonly opened?:
    | { readonly _tag: "desktop" }
    | { readonly _tag: "hosted"; readonly desktopUnchecked: boolean; readonly shown: boolean };
  readonly opens?: Array<readonly [HostedBlenderOpenInput, unknown]>;
  /** The machine's heavy-run queue; the server has none by default. */
  readonly heavyRuns?: HeavyRunQueueStatus | "unreadable";
}) =>
  McpHttpServer.layerHostedBlenderToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    // Only to the registration, as the server provides it: the caller's context never has it.
    Layer.provide(
      input.heavyRuns === undefined
        ? Layer.empty
        : Layer.mock(HeavyRunQueue.HeavyRunQueue)({
            stateDir: "/state",
            status:
              input.heavyRuns === "unreadable"
                ? Effect.fail(
                    new HeavyRunQueue.HeavyRunStateError({ stateDir: "/state", cause: "locked" }),
                  )
                : Effect.succeed(input.heavyRuns),
          }),
    ),
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.mock(HostedProgram.HostedProgram)({
          threadState: () => Stream.succeed(input.state),
          // The same fixture as the service names it: every program here is Blender.
          programs: () => Effect.succeed(blenderPrograms(input.state, input.master)),
          keptPrograms: () =>
            Effect.succeed(
              blenderLeft(
                input.state,
                input.copies ?? ("copies" in input.state ? input.state.copies : []),
                input.held ?? [],
                input.master,
              ),
            ),
          keptCopies: () =>
            Effect.succeed(input.copies ?? ("copies" in input.state ? input.state.copies : [])),
          heldWorkingCopies: () => Effect.succeed(input.held ?? []),
          masterState: () => Stream.succeed(input.master ?? { status: "none" }),
          openMaster: (open, options) =>
            Effect.sync(() => {
              input.opens?.push([open, options]);
              return input.opened ?? { _tag: "hosted", desktopUnchecked: false, shown: false };
            }),
          agentListener: () =>
            Effect.succeed({
              state: input.listener ?? "ready",
              ended: input.ended ?? null,
              openFile: input.openFile,
              mcpVersion: "1.0.3",
            }),
          quit: (quit) =>
            Effect.sync(() => {
              input.quits?.push(quit);
            }),
        }),
        // blender_start and blender_master_open go through the program tools' checks.
        Layer.mock(ProgramAgentSettings.ProgramAgentSettings)({
          programAllowsAgents: () => Effect.succeed(input.allowed ?? true),
        }),
        Layer.mock(HostedBlenderAgents.HostedBlenderAgents)({
          agentsAllowed: Effect.succeed(input.allowed ?? true),
          revocations: Stream.never,
        }),
        Layer.mock(ProgramMcpProxy.ProgramMcpProxy)({
          unavailable: () => Effect.succeed(input.unavailable ?? null),
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (id) =>
            input.shellReads !== undefined && ++input.shellReads.count > 1
              ? Effect.succeed(null)
              : Effect.succeed({
                  ...McpToolAccessTestkit.liveThreadShell(
                    id,
                    input.plan === true ? { interactionMode: "plan" } : {},
                  ),
                  worktreePath: input.workspace ?? legacyWorkspace,
                }),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
      ),
    ),
    Layer.provideMerge(HostedProgramProfiles.layer),
    Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest()),
    Layer.provideMerge(NodeServices.layer),
  );

const running: HostedBlenderThreadState = {
  status: "running",
  relativePath: "models/hero.wip-41cbc0de.blend",
  dirty: true,
};

type LayerInput = Parameters<typeof legacyLayerFor>[0];
const master = { status: "running", relativePath: "models/hero.blend", dirty: false } as const;
const blendersOf = (result: { readonly structuredContent?: unknown }) =>
  (result.structuredContent as { blenders: ReadonlyArray<object> }).blenders;

/** A workspace path reached through a symlinked root, removed with the test's scope. */
const symlinkedWorkspace = Effect.acquireRelease(
  Effect.sync(() => {
    const real = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-status-")),
    );
    const linked = `${real}-link`;
    NodeFS.symlinkSync(real, linked);
    return { real, linked };
  }),
  ({ real, linked }) =>
    Effect.sync(() => {
      NodeFS.rmSync(linked);
      NodeFS.rmSync(real, { recursive: true, force: true });
    }),
);

const GiB = 1024 ** 3;
const now = Date.parse("2026-11-30T12:00:00.000Z");
const minutesAgo = (minutes: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(now - minutes * 60_000));
const noHeavyRuns: HeavyRunQueueStatus = {
  queueing: true,
  availableBytes: 90 * GiB,
  floorBytes: 20 * GiB,
  running: [],
  waiting: [],
};
const workingOnly = {
  blenders: [
    {
      role: "working",
      status: "running",
      file: `${legacyWorkspace}/models/hero.wip-41cbc0de.blend`,
      unsavedChanges: true,
      agentAccess: true,
    },
  ],
};

const statusRows: ReadonlyArray<{
  readonly name: string;
  readonly given: Effect.Effect<LayerInput & { readonly linked?: string }, never, Scope.Scope>;
  readonly check: (
    result: { readonly structuredContent?: unknown },
    given: { readonly linked?: string },
  ) => void;
}> = [
  {
    name: "a failed start beside the recovery copy an earlier Blender left",
    given: Effect.succeed({
      state: { status: "failed" },
      copies: [
        {
          key: "models/hero.wip-41cbc0de.blend",
          kind: "crashed",
          file: { kind: "workspace", relativePath: "models/hero.wip-41cbc0de.blend" },
          recovery: true,
          keptAt: 1,
        },
      ],
    }),
    check: (result) =>
      expect(blendersOf(result)).toEqual([
        { role: "working", status: "failed" },
        {
          role: "working",
          status: "crashed",
          file: `${legacyWorkspace}/models/hero.wip-41cbc0de.blend`,
          recovery: true,
        },
      ]),
  },
  {
    name: "the thread's working Blender",
    given: Effect.succeed({ state: running }),
    check: (result) => expect(result.structuredContent).toEqual(workingOnly),
  },
  {
    name: "the machine's heavy runs, this thread's and others', running and waiting",
    given: Effect.as(TestClock.setTime(now), {
      state: running,
      heavyRuns: {
        ...noHeavyRuns,
        running: [
          {
            id: "a1",
            holder: threadId,
            job: "rig_chain.py",
            state: "running",
            budgetBytes: 30 * GiB,
            usedBytes: 12 * GiB,
            since: minutesAgo(14),
            expectedEnd: minutesAgo(-26),
          },
          {
            id: "b2",
            holder: "thread-other",
            job: "render.py",
            state: "running",
            budgetBytes: 48 * GiB,
            usedBytes: 40 * GiB,
            since: minutesAgo(5),
          },
        ],
        // A label from another T3 home's shell, as long as `--who` was given.
        waiting: [
          {
            id: "c3",
            holder: `check-suite ${"x".repeat(200)}`,
            job: "check_all.py",
            state: "waiting",
            budgetBytes: 64 * GiB,
            since: minutesAgo(3),
          },
        ],
      },
    } satisfies LayerInput),
    check: (result) =>
      expect(result.structuredContent).toEqual({
        ...workingOnly,
        heavyRuns: [
          "[a1] this thread (rig_chain.py) uses 12.0 GB, running 14 min, about 26 min left",
          "[b2] thread-other (render.py) uses 40.0 GB, running 5 min",
          `[c3] check-suite ${"x".repeat(47)}… (check_all.py) needs 64.0 GB, waiting 3 min`,
        ],
      }),
  },
  ...(
    [
      ["no heavy runs", noHeavyRuns],
      ["a machine where heavy runs aren't queued", { ...noHeavyRuns, queueing: false }],
      ["a heavy-run queue it can't read", "unreadable"],
    ] as const
  ).map(([why, heavyRuns]) => ({
    name: `only its Blenders for ${why}`,
    given: Effect.succeed({ state: running, heavyRuns } satisfies LayerInput),
    check: (result: { readonly structuredContent?: unknown }) =>
      expect(result.structuredContent).toEqual(workingOnly),
  })),
  {
    name: "no agent access until Blender Lab's listener is ready",
    given: Effect.succeed({ state: running, listener: "starting" }),
    check: (result) => {
      expect(result.structuredContent).toMatchObject({ blenders: [{ agentAccess: false }] });
      // Nothing to do yet but wait.
      expect(JSON.stringify(result.structuredContent)).not.toContain("agentAccessHelp");
    },
  },
  {
    name: "no agent access, and why, while setup has no current read of the server",
    given: Effect.succeed({ state: running, master, unavailable: "No current read." }),
    check: (result) =>
      expect(result.structuredContent).toMatchObject({
        blenders: [
          { role: "working", agentAccess: false, agentAccessHelp: "No current read." },
          { role: "master", agentAccess: false, agentAccessHelp: "No current read." },
        ],
      }),
  },
  {
    name: "a working copy held outside the project, which blender_start puts back",
    given: Effect.succeed({
      state: { status: "stopped" },
      held: [`${legacyWorkspace}/models/hero.wip-3c4d5e6f.blend`],
    }),
    check: (result) =>
      expect(result.structuredContent).toEqual({
        blenders: [
          {
            role: "working",
            status: "held",
            file: `${legacyWorkspace}/models/hero.wip-3c4d5e6f.blend`,
          },
        ],
      }),
  },
  {
    name: "the file Blender has open and why access ended",
    given: Effect.succeed({
      state: running,
      listener: "off",
      ended: "otherFile",
      openFile: "/home/user/acme/app/models/bracket-4.blend",
    }),
    check: (result) =>
      expect(result.structuredContent).toMatchObject({
        blenders: [
          {
            file: "/home/user/acme/app/models/bracket-4.blend",
            agentAccess: false,
            agentAccessEnded: "otherFile",
            // What blender_start would say, so an agent that only asks for status knows the way back.
            agentAccessHelp: expect.stringContaining(
              "call blender_quit with save: true, then blender_start",
            ),
          },
        ],
      }),
  },
  ...(["crashed", "closed"] as const).map((status) => ({
    name: `a ${status} working Blender, and whether its recovery copy can be restored`,
    given: Effect.succeed({
      state: {
        status,
        copies: [
          {
            key: "workspace:models/hero.wip-41cbc0de.blend",
            kind: status,
            file: { kind: "workspace", relativePath: "models/hero.wip-41cbc0de.blend" },
            recovery: true,
          },
        ],
      },
    } satisfies LayerInput),
    check: (result: { readonly structuredContent?: unknown }) =>
      expect(result.structuredContent).toEqual({
        blenders: [
          {
            role: "working",
            status,
            file: `${legacyWorkspace}/models/hero.wip-41cbc0de.blend`,
            recovery: true,
          },
        ],
      }),
  })),
  {
    name: "the master's one copy under the master role, and working copies under theirs",
    given: Effect.succeed({
      state: {
        status: "closed",
        copies: [
          {
            key: "workspace:models/part.blend",
            kind: "closed",
            file: { kind: "workspace", relativePath: "models/part.blend" },
            recovery: true,
          },
        ],
      },
      master: {
        status: "crashed",
        relativePath: "models/hero.blend",
        copies: [
          {
            key: "outside:/real/models/hero.blend",
            kind: "crashed",
            file: { kind: "workspace", relativePath: "models/hero.blend" },
            recovery: true,
          },
        ],
      },
    }),
    check: (result) =>
      expect(blendersOf(result)).toEqual([
        {
          role: "working",
          status: "closed",
          file: `${legacyWorkspace}/models/part.blend`,
          recovery: true,
        },
        {
          role: "master",
          status: "crashed",
          file: `${legacyWorkspace}/models/hero.blend`,
          recovery: true,
        },
      ]),
  },
  {
    name: "each file's waiting copy under its own file, beside the running Blender",
    given: Effect.succeed({
      state: running,
      copies: [
        {
          key: "workspace:models/other.blend",
          kind: "crashed",
          file: { kind: "workspace", relativePath: "models/other.blend" },
          recovery: true,
        },
        {
          key: "outside:/elsewhere/outside.blend",
          kind: "closed",
          file: { kind: "outside", path: "/elsewhere/outside.blend" },
          recovery: true,
          copyPath: "/state/copy.blend",
        },
        { key: "untitled", kind: "closed", file: { kind: "untitled" }, recovery: false },
      ],
    }),
    check: (result) =>
      expect(blendersOf(result).slice(1)).toEqual([
        {
          role: "working",
          status: "crashed",
          file: `${legacyWorkspace}/models/other.blend`,
          recovery: true,
        },
        { role: "working", status: "closed", file: "/elsewhere/outside.blend", recovery: true },
        { role: "working", status: "closed", recovery: false },
      ]),
  },
  {
    name: "no file for an untitled scene",
    given: Effect.succeed({ state: running, listener: "off", openFile: null }),
    check: (result) => expect(blendersOf(result)[0]).not.toHaveProperty("file"),
  },
  {
    name: "Blender's file under the workspace as configured, through a symlinked root",
    given: Effect.map(symlinkedWorkspace, ({ real, linked }) => ({
      state: running,
      openFile: NodePath.join(real, "models", "hero.wip-41cbc0de.blend"),
      workspace: linked,
      linked,
    })),
    check: (result, { linked }) =>
      expect(result.structuredContent).toMatchObject({
        blenders: [{ file: NodePath.join(linked!, "models", "hero.wip-41cbc0de.blend") }],
      }),
  },
  {
    name: "an untested Blender Lab version's refusal",
    given: Effect.succeed({ state: running, listener: "untested", master }),
    check: (result) =>
      expect(result.structuredContent).toMatchObject({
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
      }),
  },
  {
    name: "the master Blender beside the working one",
    given: Effect.succeed({ state: running, master: { ...master, dirty: true } }),
    check: (result) =>
      expect(result.structuredContent).toMatchObject({
        blenders: [
          { role: "working", status: "running" },
          {
            role: "master",
            status: "running",
            file: `${legacyWorkspace}/models/hero.blend`,
            unsavedChanges: true,
            agentAccess: true,
          },
        ],
      }),
  },
];

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const legacyProgramLayerFor = (input: {
  readonly state: HostedBlenderThreadState;
  /** Profiles whose "Allow agents" is on; every profile by default. */
  readonly allowed?: ReadonlyArray<string>;
  readonly plan?: boolean;
  /** The thread's runtime mode, read at each check; Full access by default. */
  readonly runtimeMode?: RuntimeMode | (() => RuntimeMode);
  /** Launches that got past their launch-time check, with the executable each was told to run. */
  readonly opens?: Array<{
    readonly profile: string;
    readonly relativePath?: string;
    readonly program?: string;
  }>;
  /** Runs as a launch begins, before its check under the reservation. */
  readonly beforeLaunch?: () => void;
  /** Where each `find` entry resolves on the host. */
  readonly host?: Map<string, string>;
  readonly inputs?: Array<HostedProgram.ProgramTarget & { readonly actions: unknown }>;
  readonly programs?: ReadonlyArray<HostedProgram.RunningProgram>;
  /** What Blender's setup check found of Blender; unchecked by default. */
  readonly blenderCheck?: "ok" | "missing";
  /** Each copy-back asked of the service, with a heavy-run queue to merge through. */
  readonly copyBacks?: Array<{ readonly merge: boolean; readonly backup: string | undefined }>;
  /** The service refuses each copy-back so; by default it copies. */
  readonly copyBackRefused?: "masterOpen" | "copyUnsaved";
  /** A copy-back that reaches these steps, runs `after`, and never ends, as a server stops it. */
  readonly copyBackStops?: {
    readonly phases: ReadonlyArray<CopyBackPhase>;
    readonly after?: () => void;
  };
  /** The server's own folder, which keeps copy-back journals; none by default. */
  readonly baseDir?: string;
  /** The thread's workspace and its master there. */
  readonly workspace?: string;
  readonly masterPath?: string;
  /** Each message T3 sends a thread. */
  readonly sends?: Queue.Queue<{ readonly commandId: string; readonly text: string }>;
  /** T3 holds the first message id it is sent as rejected, as it does a spent one. */
  readonly spentFirstId?: { first?: string };
}) =>
  McpHttpServer.layerHostedProgramToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(
      input.copyBacks === undefined
        ? Layer.empty
        : Layer.mock(HeavyRunQueue.HeavyRunQueue)({ stateDir: "/state" }),
    ),
    Layer.provide(
      input.baseDir === undefined
        ? Layer.empty
        : ServerConfig.layerTest(process.cwd(), input.baseDir),
    ),
    // A call past its budget answers at once.
    Layer.provide(
      Layer.succeed(AgentWaitTimings, {
        callBudget: input.copyBackStops === undefined ? Duration.seconds(30) : Duration.millis(20),
        recheck: Duration.seconds(10),
      }),
    ),
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.mock(HostedProgram.HostedProgram)({
          threadState: () => Stream.succeed(input.state),
          // As the service does: the launch-time check, then the launch with what it was given.
          open: (open, options) =>
            Effect.sync(() => input.beforeLaunch?.()).pipe(
              Effect.andThen(options?.authorize ?? Effect.void),
              Effect.andThen(
                Effect.sync(() => {
                  input.opens?.push({
                    profile: options?.profile?.id ?? "blender",
                    ...(open.relativePath === undefined ? {} : { relativePath: open.relativePath }),
                    ...(options?.program === undefined ? {} : { program: options.program }),
                  });
                }),
              ),
            ),
          programs: () => Effect.succeed(input.programs ?? []),
          copyBack: <R, E>(
            copy: Parameters<HostedProgram.HostedProgram["Service"]["copyBack"]>[0],
            options?: HostedProgram.CopyBackOptions<R, E>,
          ) =>
            Effect.suspend(
              (): Effect.Effect<HostedProgram.CopyBackResult<R>, HostedBlenderError | E> => {
                const stops = input.copyBackStops;
                if (stops !== undefined) {
                  return Effect.forEach(
                    stops.phases,
                    (phase) => options?.onPhase?.(phase) ?? Effect.void,
                  ).pipe(
                    Effect.andThen(Effect.sync(() => stops.after?.())),
                    Effect.andThen(Effect.never),
                  );
                }
                input.copyBacks?.push({
                  merge: options?.merge !== undefined,
                  backup: options?.backup,
                });
                if (input.copyBackRefused !== undefined) {
                  return Effect.fail(new HostedBlenderError({ reason: input.copyBackRefused }));
                }
                // A stand-in for the service's choice: here a merge runs only with `masterRevision`,
                // and `merges` runs the caller's own merge, as the service would.
                if (options?.merge !== undefined && copy.masterRevision === "merges") {
                  return options
                    .merge({
                      master: "/m.blend",
                      copy: "/c.blend",
                      out: "/o.blend",
                      program: "blender",
                    })
                    .pipe(Effect.map((merged) => ({ status: "copied" as const, merged })));
                }
                return options?.merge === undefined || copy.masterRevision === undefined
                  ? Effect.succeed({
                      status: "copied" as const,
                      backup: `${legacyWorkspace}/hero.blend1`,
                    })
                  : Effect.succeed({
                      status: "copied" as const,
                      backup: `${legacyWorkspace}/hero.blend1`,
                      // Blender's report, the merge result only the agent tools' merge names.
                      merged: {
                        status: "copied",
                        replaced: ["Cube"],
                        added: [],
                        alsoReplaced: [],
                        sceneCollection: [],
                      } satisfies BlenderCopyBackReport as unknown as R,
                    });
              },
            ),
          // The caller's session holds a live grant, as it does while its MCP reaches Blender.
          agentGrant: () => Effect.succeed({ _tag: "granted", grant: "launch-1", port: 41234 }),
          keptPrograms: () => Effect.succeed([]),
          masterState: () =>
            Stream.succeed(
              input.masterPath === undefined
                ? { status: "none" }
                : {
                    profile: "blender",
                    status: "notOpen",
                    relativePath: input.masterPath,
                    desktop: null,
                    desktopDirty: false,
                  },
            ),
          agentListener: () =>
            Effect.succeed({
              state: "ready",
              ended: null,
              openFile: undefined,
              mcpVersion: "1.0.3",
            }),
          screenshot: () => Effect.succeed({ png: PNG, width: 640, height: 360 }),
          input: ({ guard: _guard, ...target }) =>
            Effect.sync(() => {
              input.inputs?.push(target);
              return { png: PNG, width: 640, height: 360 };
            }),
        }),
        Layer.mock(ProgramAgentSettings.ProgramAgentSettings)({
          programAllowsAgents: (profile) =>
            Effect.succeed(input.allowed === undefined || input.allowed.includes(profile)),
          threadMcpSession: () => Effect.succeed("provider-session-hosted-blender-test"),
        }),
        Layer.mock(HostedBlenderSetup.HostedBlenderSetup)({
          state: Stream.succeed({
            result:
              input.blenderCheck === undefined
                ? null
                : {
                    status: "checked",
                    ready: input.blenderCheck === "ok",
                    checks: [{ item: "blender", status: input.blenderCheck }],
                    distro: null,
                    packageManager: null,
                    capture: null,
                    commands: [],
                    checkedAt: 0,
                  },
            checking: false,
            installThreadId: null,
          }),
          readiness: Stream.empty,
        }),
        Layer.mock(HostedBlenderAgents.HostedBlenderAgents)({
          currentSession: () => Effect.succeed("provider-session-hosted-blender-test"),
        }),
        Layer.mock(ProgramMcpProxy.ProgramMcpProxy)({
          unavailable: () => Effect.succeed(null),
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (id) =>
            Effect.succeed({
              ...McpToolAccessTestkit.liveThreadShell(id, {
                ...(input.plan === true ? { interactionMode: "plan" as const } : {}),
                ...(input.runtimeMode === undefined
                  ? {}
                  : {
                      runtimeMode:
                        typeof input.runtimeMode === "function"
                          ? input.runtimeMode()
                          : input.runtimeMode,
                    }),
              }),
              worktreePath: input.workspace ?? legacyWorkspace,
            }),
          sendToThread: (send) => {
            const spent = input.spentFirstId;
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
            return (
              input.sends === undefined
                ? Effect.void
                : Queue.offer(input.sends, { commandId: send.commandId, text: send.text })
            ).pipe(Effect.as({} as ThreadManagement.ThreadManagementSendResult));
          },
        }),
        Layer.mock(ProjectService.ProjectService)({}),
      ),
    ),
    Layer.provideMerge(HostedProgramProfiles.layer),
    Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest()),
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(Layer.succeed(ShippedProfiles, [BLENDER_PROFILE, FAKECAD])),
    Layer.provideMerge(Layer.succeed(AgentProfiles, fixedProfiles([BLENDER_PROFILE, FAKECAD]))),
    Layer.provideMerge(
      Layer.succeed(SpawnExecutableResolution, (command) =>
        (input.host ?? new Map([["fakeplay", "/usr/bin/fakeplay"]])).get(command),
      ),
    ),
  );

const fakecadState: HostedBlenderThreadState = {
  status: "running",
  relativePath: "drawing.fcad",
  dirty: false,
};

// Not yet on real layers: these need a stand-in that speaks the display helper's and Blender
// add-on's protocols, so a hosted program really runs, crashes, quits and copies back.
describe("hosted program tools still on stand-in services", () => {
  it.effect.each(statusRows)("blender_status reports $name", ({ given, check }) =>
    Effect.gen(function* () {
      const input = yield* given;
      const status = yield* call("blender_status", {}, threadCaller(["hosted-blender"])).pipe(
        Effect.provide(legacyLayerFor(input)),
      );
      expect(status.isError).toBe(false);
      check(status, input);
    }).pipe(Effect.scoped),
  );
  it.effect(
    "send input in screenshot pixels and answer a new screenshot, never in Plan mode",
    () => {
      const inputs: Array<HostedProgram.ProgramTarget & { readonly actions: unknown }> = [];
      const actions = [
        { type: "click", x: 12, y: 30 },
        { type: "key", keys: "Ctrl+S" },
      ];
      return Effect.gen(function* () {
        const sent = yield* call(
          "program_input",
          { profile: "fakecad", actions },
          programsCaller,
        ).pipe(Effect.provide(legacyProgramLayerFor({ state: fakecadState, inputs })));
        expect(sent.isError).toBe(false);
        expect(sent.content.at(-1)).toMatchObject({ type: "image" });
        expect(inputs).toEqual([{ threadId, profile: "fakecad", actions }]);
        const planned = yield* call(
          "program_input",
          { profile: "fakecad", actions },
          programsCaller,
        ).pipe(Effect.provide(legacyProgramLayerFor({ state: fakecadState, inputs, plan: true })));
        expect(planned.isError).toBe(true);
        expect(JSON.stringify(planned.content)).toContain("Plan mode");
        expect(inputs).toHaveLength(1);
      });
    },
  );
  it.effect(
    "copy back without opening a master Blender, and leave a master a Blender has open to it",
    () => {
      const copyBacks: Array<{ readonly merge: boolean; readonly backup: string | undefined }> = [];
      const opens: Array<{ readonly profile: string }> = [];
      return Effect.gen(function* () {
        const copied = yield* call(
          "program_copy_back",
          { profile: "blender", objects: ["Cube", "Cube"] },
          programsCaller,
        ).pipe(Effect.provide(legacyProgramLayerFor({ state: fakecadState, copyBacks, opens })));
        // The agent hears which way it copied back: the whole file over an unchanged master.
        expect(copied.structuredContent).toMatchObject({ status: "copied", mode: "wholeFile" });
        expect(copied.structuredContent).not.toHaveProperty("replaced");
        const merged = yield* call(
          "program_copy_back",
          { profile: "blender", objects: ["Cube"], masterRevision: "1:2:3" },
          programsCaller,
        ).pipe(Effect.provide(legacyProgramLayerFor({ state: fakecadState, copyBacks, opens })));
        expect(merged.structuredContent).toMatchObject({
          status: "copied",
          mode: "objects",
          replaced: ["Cube"],
        });
        // Each keeps the master's last version as `<name>1`; the whole file on request, by time.
        const whole = yield* call(
          "program_copy_back",
          { profile: "blender", wholeFile: true },
          programsCaller,
        ).pipe(Effect.provide(legacyProgramLayerFor({ state: fakecadState, copyBacks, opens })));
        expect(whole.structuredContent).toMatchObject({ status: "copied", mode: "wholeFile" });
        expect(copyBacks).toEqual([
          { merge: true, backup: "previous" },
          { merge: true, backup: "previous" },
          { merge: false, backup: "timestamped" },
        ]);
        expect(opens, "no Blender opened for it").toEqual([]);
        // Only deletions or settings: `[]` copies the whole file while the copy mirrors the
        // master, and says so where T3 would have to merge, since nothing merges by name.
        const deletedOnly = yield* call(
          "program_copy_back",
          { profile: "blender", objects: [] },
          programsCaller,
        ).pipe(Effect.provide(legacyProgramLayerFor({ state: fakecadState, copyBacks, opens })));
        expect(deletedOnly.structuredContent).toMatchObject({
          status: "copied",
          mode: "wholeFile",
        });
        const nothingToMerge = yield* call(
          "program_copy_back",
          { profile: "blender", objects: [], masterRevision: "merges" },
          programsCaller,
        ).pipe(Effect.provide(legacyProgramLayerFor({ state: fakecadState, copyBacks, opens })));
        expect(nothingToMerge.isError).toBe(true);
        expect(JSON.stringify(nothingToMerge.content)).toContain("nothing to merge by name");
        expect(JSON.stringify(nothingToMerge.content)).toContain("wholeFile");
        const open = yield* call(
          "program_copy_back",
          { profile: "blender", objects: ["Cube"] },
          programsCaller,
        ).pipe(
          Effect.provide(
            legacyProgramLayerFor({
              state: fakecadState,
              copyBacks,
              copyBackRefused: "masterOpen",
            }),
          ),
        );
        expect(open.structuredContent).toMatchObject({ status: "masterOpen" });
        expect(JSON.stringify(open.structuredContent)).toContain("program_master_open");
        const planned = yield* call(
          "program_copy_back",
          { profile: "blender", objects: ["Cube"] },
          programsCaller,
        ).pipe(
          Effect.provide(legacyProgramLayerFor({ state: fakecadState, copyBacks, plan: true })),
        );
        expect(planned.isError).toBe(true);
        expect(copyBacks).toHaveLength(6);
      });
    },
  );
  it.live(
    "tell the thread how a copy-back a server stop ended went, and clear what it staged",
    () =>
      Effect.gen(function* () {
        const dir = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-copy-back-journal-")),
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
        );
        const master = NodePath.join(dir, "hero.blend");
        NodeFS.writeFileSync(master, "master\n");
        const sends = yield* Queue.unbounded<{
          readonly commandId: string;
          readonly text: string;
        }>();
        const stopping = (phases: ReadonlyArray<CopyBackPhase>, after?: () => void) =>
          legacyProgramLayerFor({
            state: fakecadState,
            copyBacks: [],
            copyBackStops: { phases, ...(after === undefined ? {} : { after }) },
            baseDir: NodePath.join(dir, "server"),
            workspace: dir,
            masterPath: "hero.blend",
            sends,
          });
        const spent: { first?: string } = {};
        const restarted = legacyProgramLayerFor({
          state: fakecadState,
          baseDir: NodePath.join(dir, "server"),
          workspace: dir,
          sends,
          spentFirstId: spent,
        });
        const staging = (name: string) => {
          const folder = NodePath.join(dir, name);
          NodeFS.mkdirSync(folder);
          NodeFS.writeFileSync(NodePath.join(folder, "hero.blend"), "merged\n");
          return folder;
        };
        const before = (yield* readFileRevision(master))!;

        // Refused within the call (its copy unsaved): the call said so, and nothing is left to tell.
        const refused = yield* call(
          "program_copy_back",
          { profile: "blender", objects: ["Torus"] },
          programsCaller,
        ).pipe(
          Effect.provide(
            legacyProgramLayerFor({
              state: fakecadState,
              copyBacks: [],
              copyBackRefused: "copyUnsaved",
              baseDir: NodePath.join(dir, "server"),
              workspace: dir,
              masterPath: "hero.blend",
              sends,
            }),
          ),
        );
        expect(refused.isError).toBe(true);

        // Stopped as Blender merged: the master is as it was, and the staging folder goes.
        const merging = staging(".t3-copy-back-one");
        const running = yield* call(
          "program_copy_back",
          { profile: "blender", objects: ["Cape"] },
          programsCaller,
        ).pipe(Effect.provide(stopping([{ phase: "merging", staging: merging, before }])));
        expect(running.structuredContent).toMatchObject({ status: "running" });
        // Its first id held as rejected, the report goes again under a fresh one.
        const stopped = yield* Effect.provide(Queue.take(sends), restarted);
        expect(stopped.commandId).not.toBe(spent.first);
        expect(stopped.text).toContain("before it replaced the master, so the master is as it was");
        expect(stopped.text).toContain("Cape");
        expect(NodeFS.existsSync(merging)).toBe(false);
        expect(NodeFS.readFileSync(master, "utf8")).toBe("master\n");

        // Stopped just after the rename: the thread hears the copy-back landed.
        const installing = staging(".t3-copy-back-two");
        const staged = NodePath.join(installing, "hero.blend");
        yield* call(
          "program_copy_back",
          { profile: "blender", objects: ["Cape"] },
          programsCaller,
        ).pipe(
          Effect.provide(
            stopping(
              [
                {
                  phase: "installing",
                  staging: installing,
                  before,
                  staged: yield* readFileRevision(staged),
                },
              ],
              () => NodeFS.renameSync(staged, master),
            ),
          ),
        );
        const landed = yield* Effect.provide(Queue.take(sends), restarted);
        // No merge came before the rename: the master has the whole working copy.
        expect(landed.text).toContain("the master has your working copy now");
        expect(NodeFS.existsSync(installing)).toBe(false);
        // Told once: a later start finds nothing left to tell.
        yield* Effect.provide(Effect.void, restarted);
        expect(yield* Queue.size(sends)).toBe(0);
      }).pipe(Effect.scoped),
  );
  it.effect("never name Blender's private listener port in status", () =>
    Effect.gen(function* () {
      const result = yield* call("program_status", {}, programsCaller);
      const [blender] = (result.structuredContent as { programs: ReadonlyArray<object> }).programs;
      expect(blender).toMatchObject({ profile: "blender", agentAccess: true });
      expect(blender).not.toHaveProperty("port");
    }).pipe(
      Effect.provide(
        legacyProgramLayerFor({
          state: running,
          programs: [
            {
              role: "working",
              profile: BLENDER_PROFILE,
              status: "running",
              file: `${legacyWorkspace}/models/hero.wip-41cbc0de.blend`,
              folder: `${legacyWorkspace}/models`,
              unsaved: "no",
              waitingAtPrompt: false,
              instanceId: "instance-1",
              port: 41234,
              memoryBytes: null,
              gpuMemoryBytes: null,
              softwareEncode: false,
            },
          ],
        }),
      ),
    ),
  );
  const legacyConfirmAsPerson = Effect.gen(function* () {
    const profiles = yield* HostedProgramProfiles.HostedProgramProfiles;
    const resolved = yield* profiles.get("fakeplay");
    // The person's client session, which no tool reaches.
    yield* Effect.flatMap(
      HostedProgramProfileConfirmations.HostedProgramProfileConfirmations,
      (person) =>
        person.confirm("fakeplay", { revision: resolved!.revision, program: resolved!.program }),
    ).pipe(
      Effect.provide(
        HostedProgramProfileConfirmations.layer.pipe(
          // No setup thread waits on this profile.
          Layer.provide(
            Layer.mock(HostedProgramSetup.HostedProgramSetup)({ confirmed: () => Effect.void }),
          ),
        ),
      ),
    );
  });
  const refusedUnconfirmed = (result: {
    readonly isError?: boolean | undefined;
    readonly content: unknown;
  }) => {
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("confirm this profile in Settings first");
  };
  it.effect.each([
    { runtimeMode: "approval-required", opens: false },
    { runtimeMode: "auto-accept-edits", opens: false },
    { runtimeMode: "full-access", opens: true },
  ] as const)(
    "open a profile an agent saved, always unconfirmed, only in Full access while unconfirmed ($runtimeMode)",
    ({ runtimeMode, opens: expectedOpen }) => {
      const opens: Array<{ readonly profile: string; readonly program?: string }> = [];
      const host = new Map([["fakeplay", "/usr/bin/fakeplay"]]);
      const openIt = call(
        "program_open",
        { profile: "fakeplay", path: "song.fplay" },
        programsCaller,
      );
      return Effect.gen(function* () {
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
          expect((yield* openIt).isError).toBe(false);
          expect(opens).toMatchObject([{ profile: "fakeplay", program: "/usr/bin/fakeplay" }]);
          return;
        }
        refusedUnconfirmed(yield* openIt);
        expect(opens).toEqual([]);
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
        yield* legacyConfirmAsPerson;
        expect((yield* openIt).isError).toBe(false);
        expect(opens).toMatchObject([{ profile: "fakeplay", program: "/usr/bin/fakeplay" }]);

        // Another program now comes first where `find` looks: unconfirmed again.
        host.set("fakeplay", "/home/user/.local/bin/fakeplay");
        refusedUnconfirmed(yield* openIt);
        expect(opens).toHaveLength(1);
      }).pipe(
        Effect.provide(legacyProgramLayerFor({ state: fakecadState, runtimeMode, opens, host })),
      );
    },
  );
  it.effect.each([
    {
      change: "the user switches Allow agents off",
      refusal: "Allow agents",
      make: (world: { allowed: Array<string>; mode: RuntimeMode; host: Map<string, string> }) => {
        world.allowed.splice(world.allowed.indexOf("fakeplay"), 1);
      },
    },
    {
      change: "the thread leaves Full access",
      refusal: "confirm this profile in Settings first",
      make: (world: { allowed: Array<string>; mode: RuntimeMode; host: Map<string, string> }) => {
        world.mode = "approval-required";
      },
    },
    {
      change: "another program comes first where find looks",
      refusal: "changed while it was opening",
      make: (world: { allowed: Array<string>; mode: RuntimeMode; host: Map<string, string> }) => {
        world.host.set("fakeplay", "/home/user/.local/bin/fakeplay");
      },
    },
  ])(
    "start nothing when, after the open's checks, $change before it launches",
    ({ refusal, make }) => {
      const opens: Array<{ readonly profile: string; readonly program?: string }> = [];
      const world = {
        allowed: ["blender", "fakeplay"],
        mode: "full-access" as RuntimeMode,
        host: new Map([["fakeplay", "/usr/bin/fakeplay"]]),
      };
      let launches = 0;
      return Effect.gen(function* () {
        yield* call("program_profile_save", { profile: fakeplay }, programsCaller);
        const opened = yield* call(
          "program_open",
          { profile: "fakeplay", path: "song.fplay" },
          programsCaller,
        );
        expect(launches).toBe(1);
        expect(opened.isError).toBe(true);
        expect(JSON.stringify(opened.content)).toContain(refusal);
        expect(opens).toEqual([]);
      }).pipe(
        Effect.provide(
          legacyProgramLayerFor({
            state: fakecadState,
            allowed: world.allowed,
            runtimeMode: () => world.mode,
            host: world.host,
            opens,
            beforeLaunch: () => {
              launches += 1;
              make(world);
            },
          }),
        ),
      );
    },
  );
  it.effect(
    "run nothing for a profile confirmed while its program was missing, until it is confirmed again",
    () => {
      const opens: Array<{ readonly profile: string; readonly program?: string }> = [];
      const host = new Map<string, string>();
      const openIt = call(
        "program_open",
        { profile: "fakeplay", path: "song.fplay" },
        programsCaller,
      );
      return Effect.gen(function* () {
        yield* call("program_profile_save", { profile: fakeplay }, programsCaller);
        yield* legacyConfirmAsPerson;
        const profiles = yield* HostedProgramProfiles.HostedProgramProfiles;
        expect(yield* profiles.get("fakeplay")).toMatchObject({ confirmed: true });
        const missing = yield* openIt;
        expect(missing.isError).toBe(true);
        expect(JSON.stringify(missing.content)).toContain("wasn't on this host");
        // Installed since, even a Full-access thread starts nothing the user never saw.
        host.set("fakeplay", "/usr/bin/fakeplay");
        const installed = yield* openIt;
        expect(installed.isError).toBe(true);
        expect(JSON.stringify(installed.content)).toContain("confirm it again");
        expect(opens).toEqual([]);
        // Confirmed again with the program it finds now, it opens.
        yield* legacyConfirmAsPerson;
        expect((yield* openIt).isError).toBe(false);
        expect(opens).toMatchObject([{ profile: "fakeplay", program: "/usr/bin/fakeplay" }]);
      }).pipe(
        Effect.provide(
          legacyProgramLayerFor({ state: fakecadState, runtimeMode: "full-access", host, opens }),
        ),
      );
    },
  );
  it.effect.each(["ok", "missing"] as const)(
    "list Blender installed only when its setup check found it (%s)",
    (blenderCheck) =>
      Effect.gen(function* () {
        const listed = yield* call("program_profiles", {}, programsCaller);
        expect(
          (listed.structuredContent as { profiles: ReadonlyArray<object> }).profiles,
        ).toContainEqual(
          expect.objectContaining({ id: "blender", installed: blenderCheck === "ok" }),
        );
      }).pipe(Effect.provide(legacyProgramLayerFor({ state: fakecadState, blenderCheck }))),
  );
});
