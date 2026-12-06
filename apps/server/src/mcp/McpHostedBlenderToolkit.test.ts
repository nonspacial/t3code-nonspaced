// @effect-diagnostics nodeBuiltinImport:off - fixtures make a symlinked workspace root.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type HeavyRunQueueStatus,
  type HostedBlenderMasterState,
  type HostedBlenderOpenFileInput,
  type HostedBlenderOpenInput,
  type HostedBlenderQuitInput,
  type HostedBlenderKeptCopy,
  type HostedBlenderThreadState,
  type HostedProgramProfile,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer } from "effect/ai";

import * as HeavyRunQueue from "../heavyRun/HeavyRunQueue.ts";
import * as HostedBlender from "../hostedBlender/HostedBlender.ts";
import * as HostedBlenderAgents from "../hostedBlender/HostedBlenderAgents.ts";
import * as HostedBlenderMcpProxy from "../hostedBlender/HostedBlenderMcpProxy.ts";
import { BLENDER_PROFILE } from "../hostedBlender/blenderProfile.ts";
import { AgentProfiles } from "../hostedBlender/profileRoute.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";

const environmentId = EnvironmentId.make("environment-hosted-blender-test");
const threadId = ThreadId.make("thread-hosted-blender-test");
const workspace = "/home/user/acme/app";

const threadCaller = (
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: "provider-session-hosted-blender-test",
  thread: {
    threadId,
    providerSessionId: "provider-session-hosted-blender-test",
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

const layerFor = (input: {
  readonly state: HostedBlenderThreadState;
  readonly allowed?: boolean;
  /** Why the session's Blender servers take no calls, as the proxy says; none by default. */
  readonly unavailable?: string;
  readonly quits?: Array<HostedBlenderQuitInput>;
  readonly plan?: boolean;
  /** Shell reads after the first in each call, which the live-caller check makes, return null. */
  readonly shellReads?: { count: number };
  readonly listener?: HostedBlender.AgentListenerState;
  readonly ended?: HostedBlender.AgentAccessEnded;
  readonly openFile?: string | null;
  readonly workspace?: string;
  /** The thread's kept copies; by default those of a closed or crashed `state`. */
  readonly copies?: ReadonlyArray<HostedBlenderKeptCopy>;
  /** The thread's working copies held outside the project. */
  readonly held?: ReadonlyArray<string>;
  readonly master?: HostedBlenderMasterState;
  readonly opened?:
    | { readonly _tag: "desktop" }
    | { readonly _tag: "hosted"; readonly desktopUnchecked: boolean };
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
        Layer.mock(HostedBlender.HostedBlender)({
          threadState: () => Stream.succeed(input.state),
          keptCopies: () =>
            Effect.succeed(input.copies ?? ("copies" in input.state ? input.state.copies : [])),
          heldWorkingCopies: () => Effect.succeed(input.held ?? []),
          masterState: () => Stream.succeed(input.master ?? { status: "none" }),
          openMaster: (open, options) =>
            Effect.sync(() => {
              input.opens?.push([open, options]);
              return input.opened ?? { _tag: "hosted", desktopUnchecked: false };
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
        Layer.mock(HostedBlenderAgents.HostedBlenderAgents)({
          agentsAllowed: Effect.succeed(input.allowed ?? true),
          revocations: Stream.never,
        }),
        Layer.mock(HostedBlenderMcpProxy.HostedBlenderMcpProxy)({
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
                  worktreePath: input.workspace ?? workspace,
                }),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
  );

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

const running: HostedBlenderThreadState = {
  status: "running",
  relativePath: "models/hero.wip-41cbc0de.blend",
  dirty: true,
};

type LayerInput = Parameters<typeof layerFor>[0];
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
      file: `${workspace}/models/hero.wip-41cbc0de.blend`,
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
          "[a1] this thread (rig_chain.py) uses 12.0 GB of its 30.0 GB budget, running 14 min, about 26 min left",
          "[b2] thread-other (render.py) uses 40.0 GB of its 48.0 GB budget, running 5 min",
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
      held: [`${workspace}/models/hero.wip-3c4d5e6f.blend`],
    }),
    check: (result) =>
      expect(result.structuredContent).toEqual({
        blenders: [
          { role: "working", status: "held", file: `${workspace}/models/hero.wip-3c4d5e6f.blend` },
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
            file: `${workspace}/models/hero.wip-41cbc0de.blend`,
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
          file: `${workspace}/models/part.blend`,
          recovery: true,
        },
        {
          role: "master",
          status: "crashed",
          file: `${workspace}/models/hero.blend`,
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
          file: `${workspace}/models/other.blend`,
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
            agentAccessHelp: expect.stringContaining("blender_master_open again"),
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
            file: `${workspace}/models/hero.blend`,
            unsavedChanges: true,
            agentAccess: true,
          },
        ],
      }),
  },
];

describe("hosted Blender MCP tools", () => {
  it.effect.each(statusRows)("blender_status reports $name", ({ given, check }) =>
    Effect.gen(function* () {
      const input = yield* given;
      const status = yield* call("blender_status", {}, threadCaller(["hosted-blender"])).pipe(
        Effect.provide(layerFor(input)),
      );
      expect(status.isError).toBe(false);
      check(status, input);
    }).pipe(Effect.scoped),
  );

  it.effect.each(["blender_start", "blender_master_open", "blender_status", "blender_quit"])(
    "refuses %s to an MCP client from outside a thread, and to a thread without the MCP",
    (name) => {
      const quits: Array<HostedBlenderQuitInput> = [];
      const args =
        name === "blender_start" || name === "blender_master_open"
          ? { path: "hero.blend" }
          : name === "blender_quit"
            ? { save: false }
            : {};
      return Effect.gen(function* () {
        for (const scope of [outsideClient, threadCaller(["orchestration"])]) {
          const refused = yield* Effect.flip(call(name, args, scope));
          expect(refused.message).toContain("not found");
        }
        expect(quits).toEqual([]);
      }).pipe(Effect.provide(layerFor({ state: running, quits })));
    },
  );

  it.effect(
    "shows its four tools only to threads with the hosted Blender MCP, never to outside clients",
    () =>
      Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        // EnabledWhen reads the caller from the fiber, as it does for each /mcp request.
        const visibleTo = (scope: McpInvocationContext.McpInvocationScope) =>
          Effect.sync(() =>
            server.tools
              .filter(({ annotations }) => {
                const enabledWhen = Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
                return enabledWhen?.({ protocolVersion: "", capabilities: {} }) ?? true;
              })
              .map(({ tool }) => tool.name),
          ).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope));
        expect((yield* visibleTo(threadCaller(["hosted-blender"]))).toSorted()).toEqual([
          "blender_master_open",
          "blender_quit",
          "blender_start",
          "blender_status",
        ]);
        expect(yield* visibleTo(threadCaller(["orchestration"]))).toEqual([]);
        expect(yield* visibleTo(outsideClient)).toEqual([]);
      }).pipe(Effect.provide(layerFor({ state: running }))),
  );

  it.effect(
    "shows its four tools only to threads with the hosted Blender MCP, never to outside clients",
    () =>
      Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        // EnabledWhen reads the caller from the fiber, as it does for each /mcp request.
        const visibleTo = (scope: McpInvocationContext.McpInvocationScope) =>
          Effect.sync(() =>
            server.tools
              .filter(({ annotations }) => {
                const enabledWhen = Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
                return enabledWhen?.({ protocolVersion: "", capabilities: {} }) ?? true;
              })
              .map(({ tool }) => tool.name),
          ).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope));
        expect((yield* visibleTo(threadCaller(["hosted-blender"]))).toSorted()).toEqual([
          "blender_master_open",
          "blender_quit",
          "blender_start",
          "blender_status",
        ]);
        expect(yield* visibleTo(threadCaller(["orchestration"]))).toEqual([]);
        expect(yield* visibleTo(outsideClient)).toEqual([]);
      }).pipe(Effect.provide(layerFor({ state: running }))),
  );

  it.effect("stops once the user switches agents off", () =>
    Effect.gen(function* () {
      const result = yield* call("blender_status", {}, threadCaller(["hosted-blender"]));
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("switched off");
    }).pipe(Effect.provide(layerFor({ state: running, allowed: false }))),
  );

  it.effect(
    "keeps Plan mode read-only: status works; start, master open and quit are refused",
    () => {
      const quits: Array<HostedBlenderQuitInput> = [];
      const shellReads = { count: 0 };
      return Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const scope = threadCaller(["hosted-blender"]);
          expect((yield* call("blender_status", {}, scope)).isError).toBe(false);
          for (const [name, args] of [
            ["blender_start", { path: "hero.blend" }],
            ["blender_master_open", { path: "hero.blend" }],
            ["blender_quit", { save: true }],
          ] as const) {
            const refused = yield* call(name, args, scope);
            expect(refused.isError, `${name} in Plan`).toBe(true);
            expect(JSON.stringify(refused.content)).toContain("Plan mode is read-only");
          }
        }).pipe(Effect.provide(layerFor({ state: running, quits, plan: true })));

        // Fails closed: with the thread's mode unreadable, start and quit are refused too.
        yield* Effect.gen(function* () {
          for (const [name, args] of [
            ["blender_start", { path: "hero.blend" }],
            ["blender_quit", { save: true }],
          ] as const) {
            shellReads.count = 0;
            const refused = yield* call(name, args, threadCaller(["hosted-blender"]));
            expect(refused.isError, `${name} with the mode unreadable`).toBe(true);
            expect(JSON.stringify(refused.content)).toContain("could not read");
          }
        }).pipe(Effect.provide(layerFor({ state: running, quits, shellReads })));
        expect(quits).toEqual([]);
      });
    },
  );

  it.effect.each([
    {
      name: "names blender-master for a master Blender, and a desktop Blender it couldn't ask",
      given: {
        state: running,
        opened: { _tag: "hosted", desktopUnchecked: true },
        master,
      } satisfies LayerInput,
      check: (opened: {
        readonly isError?: boolean | undefined;
        readonly structuredContent?: unknown;
        readonly content: unknown;
      }) =>
        expect(opened.structuredContent).toEqual({
          master: `${workspace}/models/hero.blend`,
          status: "running",
          mcpServer: "blender-master",
          desktopUnchecked: true,
        }),
    },
    {
      name: "tells the agent when the master Blender doesn't take its calls",
      given: { state: running, listener: "off" } satisfies LayerInput,
      check: (opened: { readonly isError?: boolean | undefined; readonly content: unknown }) =>
        expect(opened.isError).toBe(true),
    },
    {
      name: "tells the agent an untested Blender Lab version refused its master access",
      given: { state: running, listener: "untested" } satisfies LayerInput,
      check: (opened: { readonly isError?: boolean | undefined; readonly content: unknown }) => {
        expect(opened.isError).toBe(true);
        const text = JSON.stringify(opened.content);
        expect(text).toContain("blender_master_open");
        expect(text).not.toContain("blender_start");
      },
    },
  ])("blender_master_open $name", ({ given, check }) =>
    Effect.gen(function* () {
      const opened = yield* call(
        "blender_master_open",
        { path: "models/hero.blend" },
        threadCaller(["hosted-blender"]),
      );
      check(opened);
    }).pipe(Effect.provide(layerFor(given))),
  );

  it.effect(
    "refuses to open the agent's working copy as a master, or a link that leads to it",
    () => {
      const opens: Array<readonly [HostedBlenderOpenInput, unknown]> = [];
      return Effect.gen(function* () {
        const refused = yield* call(
          "blender_master_open",
          { path: "models/hero.wip-ndertest.blend" },
          threadCaller(["hosted-blender"]),
        ).pipe(Effect.provide(layerFor({ state: running, opens })));
        expect(refused.isError, "the working copy itself").toBe(true);
        expect(JSON.stringify(refused.content)).toContain("working copy");

        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-master-link-")),
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
        );
        NodeFS.writeFileSync(NodePath.join(root, "hero.wip-ndertest.blend"), "");
        NodeFS.symlinkSync(
          NodePath.join(root, "hero.wip-ndertest.blend"),
          NodePath.join(root, "master.blend"),
        );
        const linked = yield* call(
          "blender_master_open",
          { path: "master.blend" },
          threadCaller(["hosted-blender"]),
        ).pipe(Effect.provide(layerFor({ state: running, opens, workspace: root })));
        expect(linked.isError, "a link to the working copy").toBe(true);
        expect(JSON.stringify(linked.content)).toContain("working copy");
        expect(opens).toEqual([]);
      }).pipe(Effect.scoped);
    },
  );
});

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
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const programLayerFor = (input: {
  readonly state: HostedBlenderThreadState;
  readonly programs?: ReadonlyArray<HostedBlender.RunningProgram>;
  /** Profiles whose "Allow agents" is on; every profile by default. */
  readonly allowed?: ReadonlyArray<string>;
  readonly plan?: boolean;
  readonly opens?: Array<readonly [HostedBlenderOpenFileInput, unknown]>;
  readonly inputs?: Array<HostedBlender.ProgramTarget & { readonly actions: unknown }>;
  readonly quits?: Array<HostedBlenderQuitInput>;
  /** What the thread's programs are after a quit. */
  readonly afterQuit?: ReadonlyArray<HostedBlender.RunningProgram>;
}) => {
  let programs = input.programs ?? [];
  return McpHttpServer.layerHostedProgramToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.mock(HostedBlender.HostedBlender)({
          threadState: () => Stream.succeed(input.state),
          keptCopies: () => Effect.succeed([]),
          heldWorkingCopies: () => Effect.succeed([]),
          masterState: () => Stream.succeed({ status: "none" }),
          agentListener: () =>
            Effect.succeed({
              state: "ready",
              ended: null,
              openFile: undefined,
              mcpVersion: "1.0.3",
            }),
          programs: () => Effect.sync(() => programs),
          open: (open, options) =>
            Effect.sync(() => {
              input.opens?.push([open, options?.profile?.id]);
            }),
          screenshot: () => Effect.succeed({ png: PNG, width: 640, height: 360 }),
          input: (target) =>
            Effect.sync(() => {
              input.inputs?.push(target);
              return { png: PNG, width: 640, height: 360 };
            }),
          quit: (quit) =>
            Effect.sync(() => {
              input.quits?.push(quit);
              programs = input.afterQuit ?? [];
            }),
        }),
        Layer.mock(HostedBlenderAgents.HostedBlenderAgents)({
          agentsAllowed: Effect.succeed(true),
          programAllowsAgents: (profile) =>
            Effect.succeed(input.allowed === undefined || input.allowed.includes(profile)),
          revocations: Stream.never,
        }),
        Layer.mock(HostedBlenderMcpProxy.HostedBlenderMcpProxy)({
          unavailable: () => Effect.succeed(null),
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (id) =>
            Effect.succeed({
              ...McpToolAccessTestkit.liveThreadShell(
                id,
                input.plan === true ? { interactionMode: "plan" } : {},
              ),
              worktreePath: workspace,
            }),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(Layer.succeed(AgentProfiles, [BLENDER_PROFILE, FAKECAD])),
  );
};

const fakecadRunning: HostedBlender.RunningProgram = {
  role: "working",
  profile: FAKECAD,
  status: "running",
  file: `${workspace}/drawing.fcad`,
  folder: workspace,
  unsaved: "unknown",
  waitingAtPrompt: false,
  instanceId: "instance-1",
  port: null,
};
const fakecadState: HostedBlenderThreadState = {
  status: "running",
  relativePath: "drawing.fcad",
  dirty: false,
};
const programsCaller = threadCaller(["hosted-programs"]);

describe("program_* tools", () => {
  it.effect("are shown only to threads given hosted programs, never to outside clients", () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const visibleTo = (scope: McpInvocationContext.McpInvocationScope) =>
        Effect.sync(() =>
          server.tools
            .filter(({ annotations }) => {
              const enabledWhen = Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
              return enabledWhen?.({ protocolVersion: "", capabilities: {} }) ?? true;
            })
            .map(({ tool }) => tool.name),
        ).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope));
      expect((yield* visibleTo(programsCaller)).toSorted()).toEqual([
        "program_input",
        "program_master_open",
        "program_open",
        "program_quit",
        "program_screenshot",
        "program_status",
      ]);
      expect(yield* visibleTo(threadCaller(["orchestration"]))).toEqual([]);
      expect(yield* visibleTo(outsideClient)).toEqual([]);
    }).pipe(Effect.provide(programLayerFor({ state: fakecadState }))),
  );

  it.effect("answer a screenshot as an image of the program's display", () =>
    Effect.gen(function* () {
      const result = yield* call("program_screenshot", { profile: "fakecad" }, programsCaller);
      expect(result.isError).toBe(false);
      expect(result.structuredContent).toEqual({
        profile: "fakecad",
        screenshot: { mimeType: "image/png", width: 640, height: 360 },
      });
      expect(result.content.at(-1)).toMatchObject({ type: "image", mimeType: "image/png" });
    }).pipe(Effect.provide(programLayerFor({ state: fakecadState, programs: [fakecadRunning] }))),
  );

  it.effect("refuse a profile this host lacks, or one whose agents the user switched off", () =>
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
    }).pipe(Effect.provide(programLayerFor({ state: fakecadState, allowed: ["blender"] }))),
  );

  it.effect(
    "send input in screenshot pixels and answer a new screenshot, never in Plan mode",
    () => {
      const inputs: Array<HostedBlender.ProgramTarget & { readonly actions: unknown }> = [];
      const actions = [
        { type: "click", x: 12, y: 30 },
        { type: "key", keys: "Ctrl+S" },
      ];
      return Effect.gen(function* () {
        const sent = yield* call(
          "program_input",
          { profile: "fakecad", actions },
          programsCaller,
        ).pipe(Effect.provide(programLayerFor({ state: fakecadState, inputs })));
        expect(sent.isError).toBe(false);
        expect(sent.content.at(-1)).toMatchObject({ type: "image" });
        expect(inputs).toEqual([{ threadId, profile: "fakecad", actions }]);
        const planned = yield* call(
          "program_input",
          { profile: "fakecad", actions },
          programsCaller,
        ).pipe(Effect.provide(programLayerFor({ state: fakecadState, inputs, plan: true })));
        expect(planned.isError).toBe(true);
        expect(JSON.stringify(planned.content)).toContain("Plan mode");
        expect(inputs).toHaveLength(1);
      });
    },
  );

  it.effect("open a program in its profile's default way, or a working copy when asked", () => {
    const opens: Array<readonly [HostedBlenderOpenFileInput, unknown]> = [];
    return Effect.gen(function* () {
      const direct = yield* call(
        "program_open",
        { profile: "fakecad", path: "drawing.fcad" },
        programsCaller,
      );
      expect(direct.structuredContent).toEqual({
        profile: "fakecad",
        opened: "direct",
        file: `${workspace}/drawing.fcad`,
        status: "running",
      });
      yield* call(
        "program_open",
        { profile: "fakecad", path: `${workspace}/drawing.fcad`, workingCopy: true },
        programsCaller,
      );
      const empty = yield* call("program_open", { profile: "fakecad" }, programsCaller);
      expect(empty.structuredContent).toMatchObject({ opened: "empty" });
      expect(opens).toEqual([
        [{ threadId, relativePath: "drawing.fcad", workingCopy: false }, "fakecad"],
        [{ threadId, relativePath: "drawing.fcad", workingCopy: true }, "fakecad"],
        [{ threadId, workingCopy: false }, "fakecad"],
      ]);
    }).pipe(Effect.provide(programLayerFor({ state: fakecadState, opens })));
  });

  it.effect("say what each program is, and what T3 can't tell, in status", () =>
    Effect.gen(function* () {
      const result = yield* call("program_status", {}, programsCaller);
      expect(result.structuredContent).toEqual({
        programs: [
          {
            profile: "fakecad",
            role: "working",
            status: "running",
            file: `${workspace}/drawing.fcad`,
            folder: workspace,
            unsaved: "unknown",
            hook: [],
            instanceId: "instance-1",
            agentAccess: true,
          },
        ],
      });
    }).pipe(Effect.provide(programLayerFor({ state: fakecadState, programs: [fakecadRunning] }))),
  );

  it.effect("report Blender's hook, MCP server and port beside its agent access", () =>
    Effect.gen(function* () {
      const result = yield* call("program_status", {}, programsCaller);
      expect(result.structuredContent).toEqual({
        programs: [
          {
            profile: "blender",
            role: "working",
            status: "running",
            file: `${workspace}/models/hero.wip-41cbc0de.blend`,
            folder: `${workspace}/models`,
            unsaved: "yes",
            hook: ["state", "save", "quit", "reload", "restore", "agentAccess"],
            mcpServer: "blender-hosted",
            port: 41234,
            instanceId: "instance-2",
            agentAccess: true,
          },
        ],
      });
    }).pipe(
      Effect.provide(
        programLayerFor({
          state: running,
          programs: [
            {
              role: "working",
              profile: BLENDER_PROFILE,
              status: "running",
              file: `${workspace}/models/hero.wip-41cbc0de.blend`,
              folder: `${workspace}/models`,
              unsaved: "yes",
              waitingAtPrompt: false,
              instanceId: "instance-2",
              port: 41234,
            },
          ],
        }),
      ),
    ),
  );

  it.effect("quit, and say when the program waits at its own save prompt", () => {
    const quits: Array<HostedBlenderQuitInput> = [];
    return Effect.gen(function* () {
      const result = yield* call("program_quit", { profile: "fakecad" }, programsCaller);
      expect(result.structuredContent).toEqual({ waitingAtPrompt: true });
      expect(quits).toEqual([{ threadId, save: false }]);
      const none = yield* call("program_quit", { profile: "blender", save: true }, programsCaller);
      expect(none.isError).toBe(false);
    }).pipe(
      Effect.provide(
        programLayerFor({
          state: fakecadState,
          programs: [fakecadRunning],
          afterQuit: [{ ...fakecadRunning, waitingAtPrompt: true }],
          quits,
        }),
      ),
    );
  });
});
