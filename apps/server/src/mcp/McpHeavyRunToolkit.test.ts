// @effect-diagnostics nodeBuiltinImport:off - fixtures make a real workspace folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type HeavyRun,
  type HeavyRunQueueStatus,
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

/** Several events at once arrive in one chunk, as a fast queue can deliver them. */
type Emit = (...events: ReadonlyArray<HeavyRunQueue.HeavyRunProgress>) => Effect.Effect<unknown>;
type Script = (input: HeavyRunQueue.HeavyRunRequest, emit: Emit) => Effect.Effect<void>;

/** The calling thread as the server reads it, changed by tests while a run goes on. */
interface ThreadNow {
  runtimeMode?: RuntimeMode;
  interactionMode?: ProviderInteractionMode;
  archived?: boolean;
}

const layerFor = (input: {
  readonly root: string;
  readonly script: Script;
  readonly requests: Array<HeavyRunQueue.HeavyRunRequest>;
  readonly sent: Deferred.Deferred<ThreadManagementTypes.ThreadManagementSendInput>;
  readonly thread?: ThreadNow;
  readonly status?: HeavyRunQueueStatus;
  readonly cancels?: Array<string>;
}) =>
  McpHttpServer.layerHeavyRunToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(
      Layer.mock(HeavyRunQueue.HeavyRunQueue)({
        request: (request) =>
          Stream.callback<HeavyRunQueue.HeavyRunProgress>((queue) =>
            Effect.sync(() => input.requests.push(request)).pipe(
              Effect.andThen(input.script(request, (...events) => Queue.offerAll(queue, events))),
              Effect.andThen(Queue.end(queue)),
            ),
          ),
        status: Effect.sync(
          () =>
            input.status ?? {
              queueing: true,
              availableBytes: 0,
              floorBytes: 0,
              running: [],
              waiting: [],
            },
        ),
        cancel: (id) => Effect.sync(() => input.cancels?.push(id) !== undefined),
      }),
    ),
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (id) =>
            Effect.sync(() => {
              const thread = input.thread ?? {};
              return {
                ...McpToolAccessTestkit.liveThreadShell(id, {
                  ...(thread.runtimeMode === undefined ? {} : { runtimeMode: thread.runtimeMode }),
                  ...(thread.interactionMode === undefined
                    ? {}
                    : { interactionMode: thread.interactionMode }),
                }),
                worktreePath: input.root,
                archivedAt: thread.archived === true ? DateTime.makeUnsafe(now) : null,
              };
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
const structured = (result: { readonly structuredContent?: unknown }) =>
  result.structuredContent as Record<string, unknown>;

const holder: HeavyRun = {
  id: "other1",
  holder: "thread-other",
  job: "rig_chain.py",
  state: "running",
  budgetBytes: 63 * GiB,
  usedBytes: 58 * GiB,
  since: DateTime.formatIso(DateTime.makeUnsafe(now - 12 * 60_000)),
};

type Progress<T extends HeavyRunQueue.HeavyRunProgress["type"]> = Extract<
  HeavyRunQueue.HeavyRunProgress,
  { readonly type: T }
>;
const waiting = (id: string): Progress<"waiting"> => ({
  type: "waiting",
  id,
  reason: "memory",
  budgetBytes: 66 * GiB,
  spareBytes: 4 * GiB,
  floorBytes: 20 * GiB,
  holders: [holder],
  ahead: undefined,
});
const started = (id: string): Progress<"started"> => ({
  type: "started",
  id,
  budgetBytes: 4 * GiB,
  waitedMs: 0,
  measured: true,
});
const finished = (id: string, exitCode = 0): Progress<"finished"> => ({
  type: "finished",
  id,
  exitCode,
  waitedMs: 0,
  ranMs: 1500,
  budgetBytes: 4 * GiB,
  peakBytes: 2 * GiB,
  cancelled: false,
});

/** Lets forked work that the clock has already released run to its next wait. */
const settle = Effect.gen(function* () {
  for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow;
});

describe("heavy_run", () => {
  it.effect("runs a command that fits at once and returns its exit code and output tail", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const requests: Array<HeavyRunQueue.HeavyRunRequest> = [];
      const sent = yield* Deferred.make<ThreadManagementTypes.ThreadManagementSendInput>();
      const script: Script = (request, emit) =>
        Effect.gen(function* () {
          yield* emit(started("run1"));
          const lines = Array.from({ length: 60 }, (_, index) => `line ${index + 1}`);
          yield* request.onOutput!(text(`\u001b[32m${lines.join("\n")}\u001b[0m\n`));
          yield* request.onOutput!(text("progress 10%\rprogress 100%\n"));
          yield* emit(finished("run1", 3));
        });
      const result = yield* call({
        command: "blender -b 'models/hero rig.blend' --python scripts/rig.py",
        cwd: "sub",
      }).pipe(Effect.provide(layerFor({ root, script, requests, sent })));

      expect(result.isError).toBe(false);
      expect(structured(result)).toMatchObject({
        id: "run1",
        status: "finished",
        exitCode: 3,
        waited: "0.0 s",
        ran: "1.5 s",
        peak: "2.0 GB of a 4.0 GB budget",
      });
      const output = String(structured(result).output).split("\n");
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
            yield* emit(waiting("run2"));
            yield* Deferred.await(freed);
            yield* emit({ ...started("run2"), waitedMs: 40 * 60_000 });
            yield* request.onOutput!(text("15 checks passed\n"));
            yield* emit({
              ...finished("run2"),
              waitedMs: 40 * 60_000,
              ranMs: 12 * 60_000,
              budgetBytes: 66 * GiB,
              peakBytes: 61 * GiB,
            });
          });
        yield* Effect.gen(function* () {
          const pending = yield* call({
            command: "scripts/check_rigs.sh hero && echo done",
            mem: "66G",
          }).pipe(Effect.forkChild);
          yield* TestClock.adjust("31 seconds");
          const handed = yield* Fiber.join(pending);

          expect(handed.isError).toBe(false);
          expect(structured(handed)).toMatchObject({ id: "run2", status: "waiting" });
          expect(structured(handed).waiting).toBe(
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
        }).pipe(Effect.provide(layerFor({ root, script, requests, sent })));
      }),
  );

  // The call hands off once its budget passes and the run has a first event. Ending the run
  // a few scheduler turns later lands its end on each side of that handoff.
  it.effect.each([-1, 0, 1, 4, 12].map((turns) => ({ turns })))(
    "reports a run that ends as the call hands it off exactly once ($turns turns apart)",
    ({ turns }) =>
      Effect.gen(function* () {
        const root = yield* workspace;
        const sent = yield* Deferred.make<ThreadManagementTypes.ThreadManagementSendInput>();
        const script: Script = (_request, emit) =>
          Effect.gen(function* () {
            yield* Effect.sleep("31 seconds");
            // -1: the end comes with the first event, before the call can hand off.
            if (turns < 0) return yield* emit(started("run3"), finished("run3"));
            yield* emit(started("run3"));
            for (let turn = 0; turn < turns; turn++) yield* Effect.yieldNow;
            yield* emit(finished("run3"));
          });
        yield* Effect.gen(function* () {
          const pending = yield* call({ command: "make render" }).pipe(Effect.forkChild);
          yield* TestClock.adjust("31 seconds");
          const answered = structured(yield* Fiber.join(pending));
          yield* settle;
          expect(["finished", "running"]).toContain(answered.status);
          expect(Deferred.isDoneUnsafe(sent)).toBe(answered.status === "running");
        }).pipe(Effect.provide(layerFor({ root, script, requests: [], sent })));
      }),
  );

  it.effect("cancels the thread's own run by its id, and no other thread's", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const sent = yield* Deferred.make<ThreadManagementTypes.ThreadManagementSendInput>();
      const stop = yield* Deferred.make<void>();
      const cancels: Array<string> = [];
      const script: Script = (_request, emit) =>
        Effect.gen(function* () {
          yield* emit(waiting("run4"));
          yield* Deferred.await(stop);
          yield* emit({ type: "cancelled", id: "run4", waitedMs: 60_000 });
        });
      const status: HeavyRunQueueStatus = {
        queueing: true,
        availableBytes: 0,
        floorBytes: 0,
        running: [holder],
        waiting: [
          {
            id: "run4",
            holder: threadId,
            job: "make",
            state: "waiting",
            budgetBytes: GiB,
            since: holder.since,
          },
        ],
      };
      yield* Effect.gen(function* () {
        const pending = yield* call({ command: "make check" }).pipe(Effect.forkChild);
        yield* TestClock.adjust("31 seconds");
        expect(structured(yield* Fiber.join(pending)).status).toBe("waiting");

        const refused = yield* call({ cancel: "other1" });
        expect(refused.isError).toBe(true);
        expect(JSON.stringify(refused.content)).toContain("no waiting or running heavy run");

        const cancelling = yield* call({ cancel: "run4" }).pipe(Effect.forkChild);
        yield* settle;
        expect(cancels).toEqual(["run4"]);
        yield* Deferred.succeed(stop, undefined);
        const cancelled = yield* Fiber.join(cancelling);
        expect(structured(cancelled)).toMatchObject({ id: "run4", status: "cancelled" });
        yield* settle;
        // The cancelling call answered, so the thread isn't told again.
        expect(Deferred.isDoneUnsafe(sent)).toBe(false);
      }).pipe(Effect.provide(layerFor({ root, script, requests: [], sent, status, cancels })));
    }),
  );

  it.effect("cancels a waiting run when its call is interrupted", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const sent = yield* Deferred.make<ThreadManagementTypes.ThreadManagementSendInput>();
      const dropped = yield* Deferred.make<void>();
      const script: Script = (_request, emit) =>
        emit(waiting("run5")).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(dropped, undefined)),
        );
      yield* Effect.gen(function* () {
        const pending = yield* call({ command: "make check" }).pipe(Effect.forkChild);
        yield* TestClock.adjust("5 seconds");
        yield* Fiber.interrupt(pending);
        expect(Deferred.isDoneUnsafe(dropped)).toBe(true);
        expect(Deferred.isDoneUnsafe(sent)).toBe(false);
      }).pipe(Effect.provide(layerFor({ root, script, requests: [], sent })));
    }),
  );

  it.effect("checks access again before a waiting run starts, and tells the thread", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const sent = yield* Deferred.make<ThreadManagementTypes.ThreadManagementSendInput>();
      const freed = yield* Deferred.make<void>();
      const thread: ThreadNow = {};
      const ran: Array<string> = [];
      const script: Script = (request, emit) =>
        Effect.gen(function* () {
          yield* emit(waiting("run6"));
          yield* Deferred.await(freed);
          const refused = yield* request.mayStart!;
          if (refused !== undefined) {
            return yield* emit({ type: "cancelled", id: "run6", waitedMs: 120_000, refused });
          }
          ran.push("run6");
        });
      yield* Effect.gen(function* () {
        const pending = yield* call({ command: "make check" }).pipe(Effect.forkChild);
        yield* TestClock.adjust("31 seconds");
        yield* Fiber.join(pending);
        thread.interactionMode = "plan";
        yield* Deferred.succeed(freed, undefined);
        const report = yield* Deferred.await(sent);
        expect(report.text).toBe(
          "heavy_run run6 (make check) was cancelled before it started, after waiting 2.0 min: heavy_run runs a command, and Plan mode is read-only. Ask the user to leave Plan mode first.",
        );
        expect(ran).toEqual([]);
      }).pipe(Effect.provide(layerFor({ root, script, requests: [], sent, thread })));
    }),
  );

  it.effect("stops a running run once its thread is archived", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const sent = yield* Deferred.make<ThreadManagementTypes.ThreadManagementSendInput>();
      const stopped = yield* Deferred.make<void>();
      const thread: ThreadNow = {};
      const script: Script = (_request, emit) =>
        emit(started("run7")).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
        );
      yield* Effect.gen(function* () {
        const pending = yield* call({ command: "make render" }).pipe(Effect.forkChild);
        yield* TestClock.adjust("31 seconds");
        expect(structured(yield* Fiber.join(pending)).status).toBe("running");
        expect(Deferred.isDoneUnsafe(stopped)).toBe(false);
        thread.archived = true;
        yield* TestClock.adjust("30 seconds");
        yield* Deferred.await(stopped);
        yield* settle;
        expect(Deferred.isDoneUnsafe(sent)).toBe(false);
      }).pipe(Effect.provide(layerFor({ root, script, requests: [], sent, thread })));
    }),
  );

  it.effect.each([
    { name: "Plan mode", thread: { interactionMode: "plan" }, refusal: "Plan mode is read-only" },
    {
      name: "a thread below Full access",
      thread: { runtimeMode: "approval-required" },
      refusal: "needs Full access",
    },
    { name: "an archived thread", thread: { archived: true }, refusal: undefined },
    {
      name: "a cwd outside the workspace",
      thread: {},
      args: { cwd: ".." },
      refusal: "inside the thread's workspace",
    },
    {
      name: "both a command and a cancel",
      thread: {},
      args: { cancel: "run1" },
      refusal: "not both",
    },
  ] as const)("refuses $name and runs nothing", ({ thread, args, refusal }) =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const requests: Array<HeavyRunQueue.HeavyRunRequest> = [];
      const sent = yield* Deferred.make<ThreadManagementTypes.ThreadManagementSendInput>();
      const refused = yield* call({ command: "make check", ...args }).pipe(
        Effect.provide(
          layerFor({ root, script: () => Effect.void, requests, sent, thread: { ...thread } }),
        ),
      );
      expect(refused.isError).toBe(true);
      if (refusal !== undefined) expect(JSON.stringify(refused.content)).toContain(refusal);
      expect(requests).toEqual([]);
    }),
  );
});
