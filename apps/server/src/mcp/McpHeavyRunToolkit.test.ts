// @effect-diagnostics nodeBuiltinImport:off - fixtures make a real workspace folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type HeavyRun,
  ProviderInstanceId,
  type ProviderInteractionMode,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer } from "effect/ai";

import * as HeavyRunQueue from "../heavyRun/HeavyRunQueue.ts";
import type * as ThreadManagementTypes from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";

const threadId = ThreadId.make("thread-heavy-run-test");
const GiB = 1024 ** 3;
const now = Date.parse("2026-11-30T12:00:00.000Z");

const caller: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment-heavy-run-test"),
  requestNamespace: "provider-session-heavy-run-test",
  thread: {
    threadId,
    providerSessionId: "provider-session-heavy-run-test",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(),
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

/** The thread's worktree, a real folder with a `sub` folder in it. */
const workspace = Effect.acquireRelease(
  Effect.sync(() => {
    const root = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-heavy-run-")),
    );
    NodeFS.mkdirSync(NodePath.join(root, "sub"));
    return root;
  }),
  (root) => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
);

type Emit = (event: HeavyRunQueue.HeavyRunProgress) => Effect.Effect<void>;
type Script = (input: HeavyRunQueue.HeavyRunRequest, emit: Emit) => Effect.Effect<void>;

const layerFor = (input: {
  readonly root: string;
  readonly script: Script;
  readonly requests: Array<HeavyRunQueue.HeavyRunRequest>;
  readonly sent: Deferred.Deferred<ThreadManagementTypes.ThreadManagementSendInput>;
  readonly runtimeMode?: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
}) =>
  McpHttpServer.layerHeavyRunToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(
      Layer.mock(HeavyRunQueue.HeavyRunQueue)({
        request: (request) =>
          Stream.callback<HeavyRunQueue.HeavyRunProgress>((queue) =>
            Effect.sync(() => input.requests.push(request)).pipe(
              Effect.andThen(input.script(request, (event) => Queue.offer(queue, event))),
              Effect.andThen(Queue.end(queue)),
            ),
          ),
      }),
    ),
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (id) =>
            Effect.succeed({
              ...McpToolAccessTestkit.liveThreadShell(id, {
                ...(input.runtimeMode === undefined ? {} : { runtimeMode: input.runtimeMode }),
                ...(input.interactionMode === undefined
                  ? {}
                  : { interactionMode: input.interactionMode }),
              }),
              worktreePath: input.root,
            }),
          sendToThread: (send) =>
            Deferred.succeed(input.sent, send).pipe(
              Effect.andThen(Effect.die("the test reads only what was sent")),
            ),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(ServerSettings.ServerSettingsService)({ managedPolicy: undefined }),
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
  );

const call = (args: Record<string, unknown>) =>
  Effect.flatMap(McpServer.McpServer, (server) =>
    server
      .callTool({ name: "heavy_run", arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      ),
  );

const text = (bytes: string) => new TextEncoder().encode(bytes);

const holder: HeavyRun = {
  id: "other1",
  holder: "thread-other",
  job: "rig_chain.py",
  state: "running",
  budgetBytes: 63 * GiB,
  usedBytes: 58 * GiB,
  since: DateTime.formatIso(DateTime.makeUnsafe(now - 12 * 60_000)),
};

describe("heavy_run", () => {
  it.effect("runs a command that fits at once and returns its exit code and output tail", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const requests: Array<HeavyRunQueue.HeavyRunRequest> = [];
      const sent = yield* Deferred.make<ThreadManagementTypes.ThreadManagementSendInput>();
      const script: Script = (request, emit) =>
        Effect.gen(function* () {
          yield* emit({
            type: "started",
            id: "run1",
            budgetBytes: 4 * GiB,
            waitedMs: 0,
            measured: true,
          });
          const lines = Array.from({ length: 60 }, (_, index) => `line ${index + 1}`);
          yield* request.onOutput!(text(`\u001b[32m${lines.join("\n")}\u001b[0m\n`));
          yield* request.onOutput!(text("progress 10%\rprogress 100%\n"));
          yield* emit({
            type: "finished",
            id: "run1",
            exitCode: 3,
            waitedMs: 0,
            ranMs: 1500,
            budgetBytes: 4 * GiB,
            peakBytes: 2 * GiB,
            cancelled: false,
          });
        });
      const result = yield* call({
        command: "blender -b 'models/hero rig.blend' --python scripts/rig.py",
        cwd: "sub",
      }).pipe(Effect.provide(layerFor({ root, script, requests, sent })));

      expect(result.isError).toBe(false);
      const finished = result.structuredContent as Record<string, unknown>;
      expect(finished).toMatchObject({
        id: "run1",
        status: "finished",
        exitCode: 3,
        waited: "0.0 s",
        ran: "1.5 s",
        peak: "2.0 GB of a 4.0 GB budget",
      });
      const output = String(finished.output).split("\n");
      expect(output).toHaveLength(40);
      expect(output.at(-2)).toBe("line 60");
      expect(output.at(-1)).toBe("progress 100%");
      // A plain command runs without a shell, so its script names the job.
      expect(requests).toMatchObject([
        {
          holder: threadId,
          command: "blender",
          args: ["-b", "models/hero rig.blend", "--python", "scripts/rig.py"],
          cwd: NodePath.join(root, "sub"),
        },
      ]);
      expect(requests[0]?.label).toBeUndefined();
      expect(Deferred.isDoneUnsafe(sent)).toBe(false);
    }),
  );

  it.effect(
    "says why a run waits and who holds the memory, then reports the finished run to the thread",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const root = yield* workspace;
        const requests: Array<HeavyRunQueue.HeavyRunRequest> = [];
        const sent = yield* Deferred.make<ThreadManagementTypes.ThreadManagementSendInput>();
        const freed = yield* Deferred.make<void>();
        const script: Script = (request, emit) =>
          Effect.gen(function* () {
            yield* emit({
              type: "waiting",
              id: "run2",
              reason: "memory",
              budgetBytes: 66 * GiB,
              spareBytes: 4 * GiB,
              floorBytes: 20 * GiB,
              holders: [holder],
              ahead: undefined,
            });
            yield* Deferred.await(freed);
            yield* emit({
              type: "started",
              id: "run2",
              budgetBytes: 66 * GiB,
              waitedMs: 40 * 60_000,
              measured: true,
            });
            yield* request.onOutput!(text("15 checks passed\n"));
            yield* emit({
              type: "finished",
              id: "run2",
              exitCode: 0,
              waitedMs: 40 * 60_000,
              ranMs: 12 * 60_000,
              budgetBytes: 66 * GiB,
              peakBytes: 61 * GiB,
              cancelled: false,
            });
          });
        const layer = layerFor({ root, script, requests, sent });
        yield* Effect.gen(function* () {
          const pending = yield* call({
            command: "scripts/check_rigs.sh hero && echo done",
            mem: "66G",
          }).pipe(Effect.forkChild);
          yield* TestClock.adjust("31 seconds");
          const handed = yield* Fiber.join(pending);

          expect(handed.isError).toBe(false);
          expect(handed.structuredContent).toMatchObject({ id: "run2", status: "waiting" });
          const waiting = String((handed.structuredContent as { waiting: string }).waiting);
          expect(waiting).toBe(
            "Waiting: needs 66.0 GB, and 4.0 GB is spare above the 20.0 GB floor. Holding the memory: thread-other (rig_chain.py) uses 58.0 of its 63.0 GB, running 12 min.",
          );
          // A shell line runs through a shell and is shown as itself.
          expect(requests).toMatchObject([
            {
              command: "sh",
              args: ["-c", "scripts/check_rigs.sh hero && echo done"],
              budgetBytes: 66 * GiB,
              label: "scripts/check_rigs.sh hero && echo done",
            },
          ]);
          expect(Deferred.isDoneUnsafe(sent)).toBe(false);

          yield* Deferred.succeed(freed, undefined);
          const report = yield* Deferred.await(sent);
          expect(report).toMatchObject({
            threadId,
            mode: "auto",
            createdBy: "system",
            creationSource: "server",
            commandId: "heavy-run:run2",
            messageId: "heavy-run-message:run2",
          });
          expect(report.text).toBe(
            "heavy_run run2 (scripts/check_rigs.sh hero && echo done) finished with exit code 0: waited 40.0 min, ran 12.0 min, peak 61.0 GB of a 66.0 GB budget.\n\nEnd of its output:\n```\n15 checks passed\n```",
          );
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each([
    {
      name: "Plan mode",
      modes: { interactionMode: "plan" },
      refusal: "Plan mode is read-only",
    },
    {
      name: "a thread below Full access",
      modes: { runtimeMode: "approval-required" },
      refusal: "needs Full access",
    },
    {
      name: "a cwd outside the workspace",
      modes: {},
      cwd: "..",
      refusal: "inside the thread's workspace",
    },
  ] as const)("refuses $name and runs nothing", ({ modes, cwd, refusal }) =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const requests: Array<HeavyRunQueue.HeavyRunRequest> = [];
      const sent = yield* Deferred.make<ThreadManagementTypes.ThreadManagementSendInput>();
      const refused = yield* call({
        command: "make check",
        ...(cwd === undefined ? {} : { cwd }),
      }).pipe(
        Effect.provide(layerFor({ root, script: () => Effect.void, requests, sent, ...modes })),
      );
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused.content)).toContain(refusal);
      expect(requests).toEqual([]);
    }),
  );
});
