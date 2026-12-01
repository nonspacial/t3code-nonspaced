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
  ProjectId,
  ProviderInstanceId,
  type ProviderInteractionMode,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer } from "effect/ai";

import { ServerConfig } from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as HeavyRunQueue from "../heavyRun/HeavyRunQueue.ts";
import { type FileOp, watchedFiles } from "../heavyRun/watchedFiles.testkit.ts";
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

/** The thread's worktree, with a `sub` folder, the queue's folder and the home's state folder. */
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
const queueDir = (root: string) => NodePath.join(root, ".queue");
const homeDir = (root: string) => NodePath.join(root, ".home");
/** The state folder of the T3 home the test server runs as. */
const homeStateDir = (root: string) =>
  ServerConfig.pipe(
    Effect.map((config) => config.stateDir),
    Effect.provide(
      ServerConfig.layerTest(root, homeDir(root)).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  );
const outputDir = (root: string) => NodePath.join(queueDir(root), "output");

/** Several events at once arrive in one chunk, as a fast queue can deliver them. */
type Emit = (...events: ReadonlyArray<HeavyRunQueue.HeavyRunProgress>) => Effect.Effect<unknown>;
type Script = (input: HeavyRunQueue.HeavyRunRequest, emit: Emit) => Effect.Effect<void>;

/** The calling thread as the server reads it, changed by tests while a run goes on. */
interface ThreadNow {
  runtimeMode?: RuntimeMode;
  interactionMode?: ProviderInteractionMode;
  archived?: boolean;
  /** The turn that made the call was stopped: its run has an interrupt request. */
  stopped?: boolean;
  /** Reads of the turn's stop record that fail before one succeeds. */
  unreadableRecords?: number;
}

type Sent = ThreadManagementTypes.ThreadManagementSendInput;

/** What the fakes did, in the order they did it: a test waits on these, never on a poll. */
type Seen =
  | { readonly kind: "requested"; readonly request: HeavyRunQueue.HeavyRunRequest }
  | { readonly kind: "sent"; readonly send: Sent }
  /** A file write, rename (to `path`) or removal, once it has succeeded or failed. */
  | { readonly kind: "file"; readonly op: FileOp; readonly path: string }
  /** A read of the turn's stop record failed. */
  | { readonly kind: "unreadable" };
type Watch = Queue.Queue<Seen>;
type SendFailure = Effect.Error<
  ReturnType<ThreadManagement.ThreadManagementService["Service"]["sendToThread"]>
>;
const watching = Queue.unbounded<Seen>();

/** The next thing the fakes did that `matches`, passing over what came before it. */
const until = <A>(watch: Watch, matches: (seen: Seen) => A | undefined) =>
  Effect.gen(function* () {
    while (true) {
      const found = matches(yield* Queue.take(watch));
      if (found !== undefined) return found;
    }
  });
const untilRequested = (watch: Watch) =>
  until(watch, (seen) => (seen.kind === "requested" ? seen.request : undefined));
const untilSent = (watch: Watch) =>
  until(watch, (seen) => (seen.kind === "sent" ? seen.send : undefined));
/** A file whose name ends in `name` has been written, renamed into place, or removed. */
const untilFile = (watch: Watch, op: FileOp, name: string) =>
  until(watch, (seen) =>
    seen.kind === "file" && seen.op === op && seen.path.endsWith(`/${name}`) ? true : undefined,
  );
/** A run's files are gone: its journal is removed last. */
const untilForgotten = (watch: Watch, id: string) => untilFile(watch, "remove", `${id}.json`);

/** The real file system, holding up the first read of one file once it has been read. */
const pausedRead = (pause: {
  readonly name: string;
  readonly reached: Deferred.Deferred<void>;
  readonly resume: Deferred.Deferred<void>;
}) =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      let paused = false;
      return {
        ...fs,
        readFileString: (path, encoding) =>
          fs.readFileString(path, encoding).pipe(
            Effect.tap(() => {
              if (paused || !path.endsWith(`/${pause.name}`)) return Effect.void;
              paused = true;
              return Deferred.succeed(pause.reached, undefined).pipe(
                Effect.andThen(Deferred.await(pause.resume)),
              );
            }),
          ),
      } satisfies FileSystem.FileSystem;
    }),
  );

const defaultOwners = new WeakMap<object, Map<string, number>>();
/** A test's shared owners, or one map for each layer that has none. */
const ownersOf = (input: { readonly owners?: Map<string, number> }) => {
  if (input.owners !== undefined) return input.owners;
  const found = defaultOwners.get(input) ?? new Map<string, number>();
  defaultOwners.set(input, found);
  return found;
};

const layerFor = (input: {
  readonly root: string;
  readonly script?: Script;
  readonly requests?: Array<HeavyRunQueue.HeavyRunRequest>;
  /** Every send to a thread, the failed ones included. */
  readonly sends: Array<Sent>;
  readonly thread?: ThreadNow;
  readonly status?: HeavyRunQueueStatus;
  readonly onCancel?: (
    id: string,
    options?: { readonly waitingOnly?: boolean },
  ) => Effect.Effect<void>;
  readonly adopt?: HeavyRunQueue.HeavyRunQueue["Service"]["adopt"];
  /** Sends that fail before one lands. */
  readonly failingSends?: number;
  /** How a send is answered in place of the default; `undefined` lands it. */
  readonly answer?: (send: Sent) => Effect.Effect<void, SendFailure> | undefined;
  /** Held until the server is ready for commands. */
  readonly ready?: Deferred.Deferred<void>;
  /** This server's process, and the processes still alive besides it. */
  readonly self?: { readonly pid: number; readonly startTime: string };
  readonly alive?: ReadonlySet<number>;
  /** Who has claimed which run, shared by servers of one test, as the queue's store would be. */
  readonly owners?: Map<string, number>;
  /** Claims whose write fails. */
  readonly claimFails?: boolean;
  /** What the queue's cancel answers: false once the run is gone. */
  readonly cancelFinds?: boolean;
  /** Told what the fakes do, as they do it. */
  readonly watch?: Watch;
  /** Told when the server waits to be ready for commands. */
  readonly readyAsked?: Deferred.Deferred<void>;
  /** No queue, as on a server whose queue folder couldn't be opened. */
  readonly noQueue?: boolean;
  /** The first read of a file named `name` says so, then waits until told to go on. */
  readonly pauseRead?: {
    readonly name: string;
    readonly reached: Deferred.Deferred<void>;
    readonly resume: Deferred.Deferred<void>;
  };
}) =>
  McpHttpServer.layerHeavyRunToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(
      input.noQueue === true
        ? Layer.empty
        : Layer.mock(HeavyRunQueue.HeavyRunQueue)({
            stateDir: queueDir(input.root),
            // The queue's compare-and-set: taken when unowned, ours, or its owner is dead.
            claim: (id) =>
              Effect.sync(() => {
                if (input.claimFails === true) return false;
                const self = input.self?.pid ?? 1;
                const owners = ownersOf(input);
                const owner = owners.get(id);
                if (owner !== undefined && owner !== self && input.alive?.has(owner) === true) {
                  return false;
                }
                owners.set(id, self);
                return true;
              }),
            release: (id) =>
              Effect.sync(() => {
                const owners = ownersOf(input);
                if (owners.get(id) === (input.self?.pid ?? 1)) owners.delete(id);
              }),
            request: (request) =>
              Stream.callback<HeavyRunQueue.HeavyRunProgress>((queue) =>
                Effect.sync(() => input.requests?.push(request)).pipe(
                  Effect.andThen(
                    input.watch === undefined
                      ? Effect.void
                      : Queue.offer(input.watch, { kind: "requested", request }),
                  ),
                  Effect.andThen(
                    (input.script ?? (() => Effect.never))(request, (...events) =>
                      Queue.offerAll(queue, events),
                    ),
                  ),
                  Effect.andThen(Queue.end(queue)),
                ),
              ),
            status: Effect.sync(
              () =>
                input.status ?? {
                  queueing: false,
                  availableBytes: 0,
                  floorBytes: 0,
                  running: [],
                  waiting: [],
                },
            ),
            cancel: (id, options) =>
              (input.onCancel?.(id, options) ?? Effect.void).pipe(
                Effect.as(input.cancelFinds ?? true),
              ),
            adopt: input.adopt ?? (() => Stream.empty),
          }),
    ),
    Layer.provide(
      input.ready === undefined
        ? Layer.empty
        : Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({
            awaitCommandReady: (input.readyAsked === undefined
              ? Effect.void
              : Deferred.succeed(input.readyAsked, undefined)
            ).pipe(Effect.andThen(Deferred.await(input.ready))),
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
          // Only stop requests are asked for, of the caller's turn.
          getThreadRecords: (threadId) =>
            Effect.suspend(() => {
              const thread = input.thread;
              if (thread !== undefined && (thread.unreadableRecords ?? 0) > 0) {
                thread.unreadableRecords! -= 1;
                return (
                  input.watch === undefined
                    ? Effect.void
                    : Queue.offer(input.watch, { kind: "unreadable" })
                ).pipe(
                  Effect.andThen(
                    Effect.fail(new Orchestrator.OrchestratorProjectionError({ threadId })),
                  ),
                );
              }
              return Effect.succeed({
                turnItems: thread?.stopped === true ? [{ type: "run_interrupt_request" }] : [],
              } as never);
            }),
          sendToThread: (send) =>
            Effect.suspend(() => {
              input.sends.push(send);
              if (input.watch !== undefined) Queue.offerUnsafe(input.watch, { kind: "sent", send });
              const answered = input.answer?.(send);
              const failed =
                answered ??
                (input.sends.length <= (input.failingSends ?? 0)
                  ? Effect.fail(
                      new ThreadManagement.ThreadManagementThreadNotFoundError({
                        projectId: ProjectId.make("project:mcp-test"),
                        threadId: send.threadId,
                      }),
                    )
                  : Effect.void);
              // The test reads only what was sent, not what a landed send returns.
              return failed.pipe(Effect.as({} as ThreadManagementTypes.ThreadManagementSendResult));
            }),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(ServerSettings.ServerSettingsService)({ managedPolicy: undefined }),
        ServerConfig.layerTest(input.root, homeDir(input.root)),
        SecureRandom.layerWebCrypto,
      ),
    ),
    Layer.provideMerge(
      input.watch === undefined
        ? Layer.empty
        : watchedFiles((op, path) => Queue.offer(input.watch!, { kind: "file", op, path })),
    ),
    Layer.provideMerge(input.pauseRead === undefined ? Layer.empty : pausedRead(input.pauseRead)),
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

describe("heavy_run", () => {
  it.effect("runs a command that fits at once and returns its exit code and output tail", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const requests: Array<HeavyRunQueue.HeavyRunRequest> = [];
      const sends: Array<Sent> = [];
      const script: Script = (request, emit) =>
        Effect.gen(function* () {
          yield* emit(started(request.id!));
          const lines = Array.from({ length: 60 }, (_, index) => `line ${index + 1}`);
          yield* request.onOutput!(text(`\u001b[32m${lines.join("\n")}\u001b[0m\n`));
          yield* request.onOutput!(text("progress 10%\rprogress 100%\n"));
          yield* emit(finished(request.id!, 3));
        });
      const result = yield* call({
        command: "blender -b 'models/hero rig.blend' --python scripts/rig.py",
        cwd: "sub",
      }).pipe(Effect.provide(layerFor({ root, script, requests, sends })));

      expect(result.isError).toBe(false);
      const id = requests[0]!.id!;
      expect(structured(result)).toMatchObject({
        id,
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
          detached: {
            output: NodePath.join(outputDir(root), `${id}.log`),
            exit: NodePath.join(outputDir(root), `${id}.exit`),
          },
        },
      ]);
      expect(requests[0]?.label).toBeUndefined();
      expect(sends).toEqual([]);
      // Reported, so nothing is left for a later server to adopt: the call answers once it's gone.
      expect(NodeFS.readdirSync(outputDir(root))).toEqual([]);
    }),
  );

  it.effect.each([
    { name: "a newline", command: "echo one\necho two" },
    { name: "a pipe", command: "make check | tee log" },
  ])("runs a command line with $name through a shell", ({ command }) =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const requests: Array<HeavyRunQueue.HeavyRunRequest> = [];
      const script: Script = (request, emit) => emit(finished(request.id!)).pipe(Effect.asVoid);
      yield* call({ command }).pipe(
        Effect.provide(layerFor({ root, script, requests, sends: [] })),
      );
      expect(requests).toMatchObject([{ command: "sh", args: ["-c", command] }]);
    }),
  );

  it.effect(
    "says why a run waits and who holds the memory, then reports the finished run to the thread",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const root = yield* workspace;
        const requests: Array<HeavyRunQueue.HeavyRunRequest> = [];
        const sends: Array<Sent> = [];
        const freed = yield* Deferred.make<void>();
        const watch = yield* watching;
        const script: Script = (request, emit) =>
          Effect.gen(function* () {
            yield* emit(waiting(request.id!));
            yield* Deferred.await(freed);
            yield* emit({ ...started(request.id!), waitedMs: 40 * 60_000 });
            yield* emit({
              ...finished(request.id!),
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
          yield* untilRequested(watch);
          yield* TestClock.adjust("31 seconds");
          const handed = yield* Fiber.join(pending);
          const id = requests[0]!.id!;

          expect(handed.isError).toBe(false);
          expect(structured(handed)).toMatchObject({ id, status: "waiting" });
          expect(structured(handed).waiting).toBe(
            "Waiting: needs 66.0 GB, and 4.0 GB is spare above the 20.0 GB floor. Holding the memory: thread-other (rig_chain.py) uses 58.0 GB of its 63.0 GB budget, running 12 min.",
          );
          // A shell line runs through a shell; other threads see only that it is one.
          expect(requests).toMatchObject([
            {
              command: "sh",
              args: ["-c", "scripts/check_rigs.sh hero && echo done"],
              budgetBytes: 66 * GiB,
              label: "shell command",
            },
          ]);
          expect(sends).toEqual([]);

          // A detached run's output is in its file.
          NodeFS.writeFileSync(NodePath.join(outputDir(root), `${id}.log`), "15 checks passed\n");
          yield* Deferred.succeed(freed, undefined);
          yield* untilSent(watch);
          expect(sends).toHaveLength(1);
          expect(sends[0]).toMatchObject({
            threadId,
            mode: "auto",
            createdBy: "system",
            creationSource: "server",
            commandId: `heavy-run:${id}`,
            messageId: `heavy-run-message:${id}`,
          });
          expect(sends[0]!.text).toBe(
            `heavy_run ${id} (scripts/check_rigs.sh hero && echo done) finished with exit code 0: waited 40.0 min, ran 12.0 min, peak 61.0 GB of a 66.0 GB budget.\n\nEnd of its output:\n\`\`\`\n15 checks passed\n\`\`\``,
          );
        }).pipe(Effect.provide(layerFor({ root, script, requests, sends, watch })));
      }),
  );

  it.effect("fences the output it reports with more backticks than the output holds", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const requests: Array<HeavyRunQueue.HeavyRunRequest> = [];
      const sends: Array<Sent> = [];
      const freed = yield* Deferred.make<void>();
      const watch = yield* watching;
      const script: Script = (request, emit) =>
        Effect.gen(function* () {
          yield* emit(started(request.id!));
          yield* Deferred.await(freed);
          yield* emit(finished(request.id!));
        });
      yield* Effect.gen(function* () {
        const pending = yield* call({ command: "make docs" }).pipe(Effect.forkChild);
        yield* untilRequested(watch);
        yield* TestClock.adjust("31 seconds");
        yield* Fiber.join(pending);
        const id = requests[0]!.id!;
        NodeFS.writeFileSync(
          NodePath.join(outputDir(root), `${id}.log`),
          "built:\n````md\n```js\nx\n```\n````\n",
        );
        yield* Deferred.succeed(freed, undefined);
        const sent = yield* untilSent(watch);
        expect(sent.text).toContain(
          "End of its output:\n`````\nbuilt:\n````md\n```js\nx\n```\n````\n`````",
        );
      }).pipe(Effect.provide(layerFor({ root, script, requests, sends, watch })));
    }),
  );

  it.effect("hands back the run's id at the deadline even before the queue has answered", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const requests: Array<HeavyRunQueue.HeavyRunRequest> = [];
      const watch = yield* watching;
      yield* Effect.gen(function* () {
        const pending = yield* call({ command: "make check" }).pipe(Effect.forkChild);
        yield* untilRequested(watch);
        yield* TestClock.adjust("31 seconds");
        const handed = structured(yield* Fiber.join(pending));
        expect(handed).toMatchObject({ id: requests[0]!.id, status: "waiting" });
      }).pipe(Effect.provide(layerFor({ root, requests, sends: [], watch })));
    }),
  );

  // The call hands off once its budget passes. Ending the run a few scheduler turns after its
  // first event lands its end on each side of that handoff.
  it.effect.each([-1, 0, 1, 4, 12].map((turns) => ({ turns })))(
    "reports a run that ends as the call hands it off exactly once ($turns turns apart)",
    ({ turns }) =>
      Effect.gen(function* () {
        const root = yield* workspace;
        const requests: Array<HeavyRunQueue.HeavyRunRequest> = [];
        const sends: Array<Sent> = [];
        const watch = yield* watching;
        const script: Script = (request, emit) =>
          Effect.gen(function* () {
            yield* Effect.sleep("31 seconds");
            // -1: the end comes with the first event.
            if (turns < 0) return yield* emit(started(request.id!), finished(request.id!));
            yield* emit(started(request.id!));
            for (let turn = 0; turn < turns; turn++) yield* Effect.yieldNow;
            yield* emit(finished(request.id!));
          });
        yield* Effect.gen(function* () {
          const pending = yield* call({ command: "make render" }).pipe(Effect.forkChild);
          yield* untilRequested(watch);
          yield* TestClock.adjust("31 seconds");
          const answered = structured(yield* Fiber.join(pending));
          expect(["finished", "running", "waiting"]).toContain(answered.status);
          // Handed off, it is told to the thread, once its files are gone; answered, never.
          const id = String(answered.id);
          if (answered.status !== "finished") yield* untilSent(watch);
          yield* untilForgotten(watch, id);
          expect(sends).toHaveLength(answered.status === "finished" ? 0 : 1);
        }).pipe(Effect.provide(layerFor({ root, script, requests, sends, watch })));
      }),
  );

  it.effect(
    "only asks a run to stop when cancelled, even where the queue can't list it, and refuses another thread's",
    () =>
      Effect.gen(function* () {
        const root = yield* workspace;
        const requests: Array<HeavyRunQueue.HeavyRunRequest> = [];
        const sends: Array<Sent> = [];
        const stop = yield* Deferred.make<void>();
        const cancels: Array<string> = [];
        const watch = yield* watching;
        const script: Script = (request, emit) =>
          Effect.gen(function* () {
            yield* emit(waiting(request.id!));
            yield* Deferred.await(stop);
            yield* emit({ type: "cancelled", id: request.id!, waitedMs: 60_000 });
          });
        const status: HeavyRunQueueStatus = {
          queueing: true,
          availableBytes: 0,
          floorBytes: 0,
          running: [holder],
          waiting: [],
        };
        const onCancel = (id: string) =>
          Effect.sync(() => cancels.push(id)).pipe(
            Effect.andThen(Deferred.succeed(stop, undefined)),
          );
        yield* Effect.gen(function* () {
          const pending = yield* call({ command: "make check" }).pipe(Effect.forkChild);
          yield* untilRequested(watch);
          yield* TestClock.adjust("31 seconds");
          expect(structured(yield* Fiber.join(pending)).status).toBe("waiting");
          const id = requests[0]!.id!;

          const refused = yield* call({ cancel: "other1" });
          expect(refused.isError).toBe(true);
          expect(JSON.stringify(refused.content)).toContain("no waiting or running heavy run");

          // The queue's status doesn't list this run (no scopes here), but this server follows it.
          const cancelled = yield* call({ cancel: id });
          expect(structured(cancelled)).toMatchObject({
            id,
            status: "waiting",
            next: "Cancel requested. T3 sends this run's result to this thread once it has stopped.",
          });
          expect(cancels).toEqual([id]);
          yield* untilSent(watch);
          // How it ended goes to the thread, once.
          expect(sends.map((send) => send.text)).toEqual([
            `heavy_run ${id} (make check) was cancelled before it started, after waiting 1.0 min`,
          ]);
        }).pipe(
          Effect.provide(layerFor({ root, script, requests, sends, status, onCancel, watch })),
        );
      }),
  );

  it.effect("lets a thread in Plan mode, or below Full access, cancel its own run", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const requests: Array<HeavyRunQueue.HeavyRunRequest> = [];
      const cancels: Array<string> = [];
      const thread: ThreadNow = {};
      const watch = yield* watching;
      const script: Script = (request, emit) =>
        emit(waiting(request.id!)).pipe(Effect.andThen(Effect.never));
      const onCancel = (id: string) => Effect.sync(() => cancels.push(id)).pipe(Effect.asVoid);
      yield* Effect.gen(function* () {
        const pending = yield* call({ command: "make check" }).pipe(Effect.forkChild);
        yield* untilRequested(watch);
        yield* TestClock.adjust("31 seconds");
        yield* Fiber.join(pending);
        const id = requests[0]!.id!;
        thread.interactionMode = "plan";
        thread.runtimeMode = "approval-required";
        const cancelled = yield* call({ cancel: id });
        expect(cancelled.isError).toBe(false);
        expect(structured(cancelled)).toMatchObject({ id, status: "waiting" });
        expect(cancels).toEqual([id]);
        // Starting still needs Full access, outside Plan mode.
        expect((yield* call({ command: "make check" })).isError).toBe(true);
      }).pipe(
        Effect.provide(layerFor({ root, script, requests, sends: [], thread, onCancel, watch })),
      );
    }),
  );

  it.effect("refuses to cancel a run that ended between the look and the cancel", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const status = {
        queueing: true,
        availableBytes: 0,
        floorBytes: 0,
        running: [{ ...holder, id: "ended1", holder: threadId }],
        waiting: [],
      };
      const result = yield* call({ cancel: "ended1" }).pipe(
        Effect.provide(layerFor({ root, sends: [], status, cancelFinds: false })),
      );
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("no waiting or running heavy run");
    }),
  );

  it.effect("cancels a waiting run when its call is interrupted", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const requests: Array<HeavyRunQueue.HeavyRunRequest> = [];
      const sends: Array<Sent> = [];
      const dropped = yield* Deferred.make<void>();
      const watch = yield* watching;
      const script: Script = (request, emit) =>
        emit(waiting(request.id!)).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(dropped, undefined)),
        );
      const cancels: Array<string> = [];
      const onCancel = (id: string) => Effect.sync(() => cancels.push(id)).pipe(Effect.asVoid);
      yield* Effect.gen(function* () {
        const pending = yield* call({ command: "make check" }).pipe(Effect.forkChild);
        yield* untilRequested(watch);
        yield* TestClock.adjust("5 seconds");
        yield* Fiber.interrupt(pending);
        expect(Deferred.isDoneUnsafe(dropped)).toBe(true);
        expect(sends).toEqual([]);
        expect(NodeFS.readdirSync(outputDir(root))).toEqual([]);
        // Gone with its call, it is no longer this thread's to cancel.
        expect((yield* call({ cancel: requests[0]!.id! })).isError).toBe(true);
        expect(cancels).toEqual([]);
      }).pipe(Effect.provide(layerFor({ root, script, requests, sends, watch, onCancel })));
    }),
  );

  it.effect.each([
    {
      name: "keeps a run whose call goes as it launches, and tells the thread",
      leavesFirst: false,
    },
    { name: "never launches a run whose call went just before", leavesFirst: true },
  ])("$name", ({ leavesFirst }) =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const requests: Array<HeavyRunQueue.HeavyRunRequest> = [];
      const sends: Array<Sent> = [];
      const admitted = yield* Deferred.make<void>();
      const asked = yield* Deferred.make<string | undefined>();
      const launched = yield* Deferred.make<void>();
      const ran: Array<string> = [];
      const watch = yield* watching;
      // As the queue does: once admitted it asks, then launches without yielding to an interrupt.
      const script: Script = (request, emit) =>
        Effect.gen(function* () {
          yield* emit(waiting(request.id!));
          yield* Deferred.await(admitted);
          const refused = yield* request.mayStart!({
            budgetBytes: 4 * GiB,
            startedAt: now,
            jobKey: null,
          });
          yield* Deferred.succeed(asked, refused);
          if (refused !== undefined) {
            return yield* emit({ type: "cancelled", id: request.id!, waitedMs: 5_000, refused });
          }
          yield* Effect.uninterruptible(
            Deferred.await(launched).pipe(Effect.tap(() => Effect.sync(() => ran.push("x")))),
          );
          yield* emit(started(request.id!), finished(request.id!));
        });
      yield* Effect.gen(function* () {
        const pending = yield* call({ command: "make check" }).pipe(Effect.forkChild);
        yield* untilRequested(watch);
        yield* TestClock.adjust("5 seconds");
        if (leavesFirst) {
          yield* Fiber.interrupt(pending);
          yield* Deferred.succeed(admitted, undefined);
          expect(ran).toEqual([]);
          expect(sends).toEqual([]);
          expect(NodeFS.readdirSync(outputDir(root))).toEqual([]);
          return;
        }
        yield* Deferred.succeed(admitted, undefined);
        expect(yield* Deferred.await(asked)).toBeUndefined();
        // The call goes while the run is being launched, before anything says it started.
        const left = yield* Fiber.interrupt(pending).pipe(Effect.forkChild);
        yield* Deferred.succeed(launched, undefined);
        yield* Fiber.join(left);
        yield* untilSent(watch);
        expect(ran).toEqual(["x"]);
        expect(sends.map((send) => send.text.split(":")[0])).toEqual([
          `heavy_run ${requests[0]!.id} (make check) finished with exit code 0`,
        ]);
        yield* untilForgotten(watch, requests[0]!.id!);
      }).pipe(Effect.provide(layerFor({ root, script, requests, sends, watch })));
    }),
  );

  it.effect("checks access again before a waiting run starts, and tells the thread", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const requests: Array<HeavyRunQueue.HeavyRunRequest> = [];
      const sends: Array<Sent> = [];
      const freed = yield* Deferred.make<void>();
      const thread: ThreadNow = {};
      const ran: Array<string> = [];
      const watch = yield* watching;
      const script: Script = (request, emit) =>
        Effect.gen(function* () {
          yield* emit(waiting(request.id!));
          yield* Deferred.await(freed);
          const refused = yield* request.mayStart!({
            budgetBytes: 4 * GiB,
            startedAt: now,
            jobKey: null,
          });
          if (refused !== undefined) {
            return yield* emit({ type: "cancelled", id: request.id!, waitedMs: 120_000, refused });
          }
          ran.push(request.id!);
        });
      yield* Effect.gen(function* () {
        const pending = yield* call({ command: "make check" }).pipe(Effect.forkChild);
        yield* untilRequested(watch);
        yield* TestClock.adjust("31 seconds");
        yield* Fiber.join(pending);
        thread.interactionMode = "plan";
        yield* Deferred.succeed(freed, undefined);
        yield* untilSent(watch);
        expect(sends.map((send) => send.text)).toEqual([
          `heavy_run ${requests[0]!.id} (make check) was cancelled before it started, after waiting 2.0 min: heavy_run runs a command, and Plan mode is read-only. Ask the user to leave Plan mode first.`,
        ]);
        expect(ran).toEqual([]);
      }).pipe(Effect.provide(layerFor({ root, script, requests, sends, thread, watch })));
    }),
  );

  it.effect("drops a waiting run whose turn was stopped, and tells the thread nothing", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const requests: Array<HeavyRunQueue.HeavyRunRequest> = [];
      const sends: Array<Sent> = [];
      const thread: ThreadNow = {};
      const asked: Array<boolean | undefined> = [];
      const dropped = yield* Deferred.make<void>();
      const watch = yield* watching;
      const script: Script = (request, emit) =>
        Effect.gen(function* () {
          yield* emit(waiting(request.id!));
          yield* Deferred.await(dropped);
          yield* emit({ type: "cancelled", id: request.id!, waitedMs: 90_000 });
        });
      const onCancel = (_id: string, options?: { readonly waitingOnly?: boolean }) =>
        Effect.sync(() => asked.push(options?.waitingOnly)).pipe(
          Effect.andThen(Deferred.succeed(dropped, undefined)),
          Effect.asVoid,
        );
      yield* Effect.gen(function* () {
        const pending = yield* call({ command: "make render" }).pipe(Effect.forkChild);
        yield* untilRequested(watch);
        yield* TestClock.adjust("31 seconds");
        expect(structured(yield* Fiber.join(pending)).status).toBe("waiting");
        // The watcher looks, reading only fakes, before the clock's move returns.
        yield* TestClock.adjust("30 seconds");
        expect(asked).toEqual([]);

        thread.stopped = true;
        yield* TestClock.adjust("30 seconds");
        yield* Deferred.await(dropped);
        // Only while it waits: one that has started by then goes on.
        expect(asked).toEqual([true]);
        yield* untilForgotten(watch, requests[0]!.id!);
        expect(sends).toEqual([]);
      }).pipe(Effect.provide(layerFor({ root, script, requests, sends, thread, onCancel, watch })));
    }),
  );

  it.effect.each([
    { name: "stopped, so it never starts", stopped: true, unreadable: 0, told: [] },
    {
      name: "ended normally, so it starts and reports",
      stopped: false,
      unreadable: 0,
      told: ["finished with exit code 0"],
    },
    {
      name: "stopped, read only once a failed read is tried again",
      stopped: true,
      unreadable: 1,
      told: [],
    },
    {
      name: "never readable, so it never starts",
      stopped: false,
      unreadable: 5,
      told: ["was cancelled before it started, after waiting 20.0 s"],
    },
  ])("asks at admission whether the run's turn was $name", ({ stopped, unreadable, told }) =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const requests: Array<HeavyRunQueue.HeavyRunRequest> = [];
      const sends: Array<Sent> = [];
      const freed = yield* Deferred.make<void>();
      const thread: ThreadNow = {};
      const launches: Array<string> = [];
      const watch = yield* watching;
      const script: Script = (request, emit) =>
        Effect.gen(function* () {
          yield* emit(waiting(request.id!));
          yield* Deferred.await(freed);
          const refused = yield* request.mayStart!({
            budgetBytes: 4 * GiB,
            startedAt: now,
            jobKey: null,
          });
          if (refused !== undefined) {
            return yield* emit({ type: "cancelled", id: request.id!, waitedMs: 20_000, refused });
          }
          launches.push(request.id!);
          yield* emit(started(request.id!), finished(request.id!));
        });
      yield* Effect.gen(function* () {
        const pending = yield* call({ command: "make check" }).pipe(Effect.forkChild);
        yield* untilRequested(watch);
        yield* TestClock.adjust("31 seconds");
        yield* Fiber.join(pending);
        // Stopped, or over, before the watcher's next look: admission still sees it.
        thread.stopped = stopped;
        thread.unreadableRecords = unreadable;
        yield* Deferred.succeed(freed, undefined);
        // Each failed read is tried again a moment later, within the admission deadline.
        for (let read = 0; read < unreadable; read++) {
          yield* until(watch, (seen) => (seen.kind === "unreadable" ? true : undefined));
          yield* TestClock.adjust("4 seconds");
        }
        yield* untilForgotten(watch, requests[0]!.id!);
        expect(sends.map((send) => send.text.split(":")[0])).toEqual(
          told.map((ending) => `heavy_run ${requests[0]!.id} (make check) ${ending}`),
        );
        expect(launches).toHaveLength(stopped || unreadable > 4 ? 0 : 1);
      }).pipe(Effect.provide(layerFor({ root, script, requests, sends, thread, watch })));
    }),
  );

  it.effect("cancels a running run once its thread is archived", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const requests: Array<HeavyRunQueue.HeavyRunRequest> = [];
      const sends: Array<Sent> = [];
      const stop = yield* Deferred.make<void>();
      const thread: ThreadNow = {};
      const watch = yield* watching;
      const script: Script = (request, emit) =>
        Effect.gen(function* () {
          yield* emit(started(request.id!));
          yield* Deferred.await(stop);
          yield* emit({ ...finished(request.id!, 143), cancelled: true });
        });
      const onCancel = () => Deferred.succeed(stop, undefined).pipe(Effect.asVoid);
      yield* Effect.gen(function* () {
        const pending = yield* call({ command: "make render" }).pipe(Effect.forkChild);
        yield* untilRequested(watch);
        yield* TestClock.adjust("31 seconds");
        expect(structured(yield* Fiber.join(pending)).status).toBe("running");
        expect(Deferred.isDoneUnsafe(stop)).toBe(false);
        thread.archived = true;
        yield* TestClock.adjust("30 seconds");
        yield* Deferred.await(stop);
        // An archived thread takes no messages: its files go untold.
        yield* untilForgotten(watch, requests[0]!.id!);
        expect(sends).toEqual([]);
      }).pipe(Effect.provide(layerFor({ root, script, requests, sends, thread, onCancel, watch })));
    }),
  );

  it.effect("tries a failed report again with the same ids", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const requests: Array<HeavyRunQueue.HeavyRunRequest> = [];
      const sends: Array<Sent> = [];
      const freed = yield* Deferred.make<void>();
      const watch = yield* watching;
      const script: Script = (request, emit) =>
        Effect.gen(function* () {
          yield* emit(started(request.id!));
          yield* Deferred.await(freed);
          yield* emit(finished(request.id!));
        });
      yield* Effect.gen(function* () {
        const pending = yield* call({ command: "make render" }).pipe(Effect.forkChild);
        yield* untilRequested(watch);
        yield* TestClock.adjust("31 seconds");
        yield* Fiber.join(pending);
        yield* Deferred.succeed(freed, undefined);
        // A thread it can't find isn't a spent id: the retry waits with no file work first.
        yield* untilSent(watch);
        expect(sends).toHaveLength(1);
        yield* TestClock.adjust("2 seconds");
        yield* untilSent(watch);
        expect(sends).toHaveLength(2);
        expect(sends[1]).toEqual(sends[0]);
      }).pipe(Effect.provide(layerFor({ root, script, requests, sends, failingSends: 1, watch })));
    }),
  );

  it.effect("says on one plain line that it has no queue, and runs nothing unqueued", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const refused = yield* call({ command: "make check" }).pipe(
        Effect.provide(layerFor({ root, sends: [], noQueue: true })),
      );
      expect(refused.isError).toBe(true);
      const said = refused.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
      expect(said.join("")).toContain("has no heavy-run queue");
      expect(said.join("")).not.toMatch(/\n|\s{2}|at \w+ \(/);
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
      const refused = yield* call({ command: "make check", ...args }).pipe(
        Effect.provide(layerFor({ root, requests, sends: [], thread: { ...thread } })),
      );
      expect(refused.isError).toBe(true);
      if (refusal !== undefined) expect(JSON.stringify(refused.content)).toContain(refusal);
      expect(requests).toEqual([]);
    }),
  );
});

describe("heavy runs after a restart", () => {
  it.effect("reports this home's runs from before a restart, and leaves other homes' alone", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const home = yield* homeStateDir(root);
      const dir = outputDir(root);
      NodeFS.mkdirSync(dir, { recursive: true });
      const journal = (id: string, home: string, times: object = {}) =>
        NodeFS.writeFileSync(
          NodePath.join(dir, `${id}.json`),
          JSON.stringify({ id, home, threadId, shownAs: `job ${id}`, ...times }),
        );
      // Still running: the queue adopts it.
      journal("adopted", home);
      NodeFS.writeFileSync(NodePath.join(dir, "adopted.log"), "rig done\n");
      // Ended while no server was up: only its files are left.
      // Its row was swept by another home, so its times come from its journal and exit file.
      journal("ended", home, { askedAt: 1_000, startedAt: 3_000 });
      NodeFS.writeFileSync(NodePath.join(dir, "ended.exit"), "4\n");
      NodeFS.utimesSync(NodePath.join(dir, "ended.exit"), 63, 63);
      NodeFS.writeFileSync(NodePath.join(dir, "ended.log"), "it failed\n");
      // Swept too, after its owner saw it hold 3 GB.
      journal("measured", home, { budgetBytes: 4 * GiB, peakBytes: 3 * GiB });
      NodeFS.writeFileSync(NodePath.join(dir, "measured.exit"), "0\n");
      // Left neither a row nor an exit code.
      journal("lost", home);
      // Another T3 home's run, a home that still exists.
      const elsewhere = NodePath.join(root, "other-home");
      NodeFS.mkdirSync(elsewhere);
      journal("theirs", elsewhere);

      const sends: Array<Sent> = [];
      const watch = yield* watching;
      const adopt: HeavyRunQueue.HeavyRunQueue["Service"]["adopt"] = ({ id }) =>
        id === "adopted"
          ? Stream.make({ ...finished(id, 0), waitedMs: 0, ranMs: 9 * 60_000 })
          : Stream.empty;
      yield* Effect.gen(function* () {
        // Each is told to its thread, then forgotten; the runs go in any order.
        const told = new Set<string>();
        while (told.size < 4) {
          told.add(
            yield* until(watch, (seen) =>
              seen.kind === "file" && seen.op === "remove" && seen.path.endsWith(".json")
                ? NodePath.basename(seen.path)
                : undefined,
            ),
          );
        }
      }).pipe(Effect.provide(layerFor({ root, sends, adopt, watch })));

      expect(new Map(sends.map((send) => [String(send.commandId), send.text]))).toEqual(
        new Map([
          [
            "heavy-run:adopted",
            "heavy_run adopted (job adopted) finished with exit code 0: waited 0.0 s, ran 9.0 min, peak 2.0 GB of a 4.0 GB budget.\n\nEnd of its output:\n```\nrig done\n```",
          ],
          [
            "heavy-run:ended",
            "heavy_run ended (job ended) finished with exit code 4: waited 2.0 s, ran 1.0 min, peak unknown.\n\nEnd of its output:\n```\nit failed\n```",
          ],
          [
            "heavy-run:measured",
            "heavy_run measured (job measured) finished with exit code 0: peak 3.0 GB of a 4.0 GB budget.\n\nIt printed nothing.",
          ],
          [
            "heavy-run:lost",
            "heavy_run lost (job lost) ended without a result: T3 restarted, and the run left no exit code: it was stopped, or never started. Run it again if it is still needed.",
          ],
        ]),
      );
      expect(NodeFS.readdirSync(dir)).toEqual(["theirs.json"]);
    }),
  );

  it.effect("leaves a live server's runs to it, and only one of two starting servers adopts", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const home = yield* homeStateDir(root);
      const dir = outputDir(root);
      NodeFS.mkdirSync(dir, { recursive: true });
      const journal = (id: string) =>
        NodeFS.writeFileSync(
          NodePath.join(dir, `${id}.json`),
          JSON.stringify({ id, home, threadId, shownAs: `job ${id}` }),
        );
      // Another server on the same home still runs this one; this one's server died.
      journal("live");
      journal("orphan");
      const owners = new Map([
        ["live", 7],
        ["orphan", 8],
      ]);
      const adopted: Array<string> = [];
      const adopt: HeavyRunQueue.HeavyRunQueue["Service"]["adopt"] = ({ id }) => {
        adopted.push(id);
        return Stream.never;
      };
      // Two servers of the home start at once.
      const server = (pid: number) =>
        Layer.build(
          layerFor({
            root,
            sends: [],
            adopt,
            self: { pid, startTime: "s" },
            alive: new Set([1, 2, 7]),
            owners,
          }),
        );
      yield* Effect.all([server(1), server(2)], { concurrency: "unbounded" });
      expect(adopted).toEqual(["orphan"]);
      expect(owners.get("live")).toBe(7);
      expect([1, 2]).toContain(owners.get("orphan"));
      expect(NodeFS.readdirSync(dir).toSorted()).toEqual(["live.json", "orphan.json"]);
    }).pipe(Effect.scoped),
  );

  it.effect("adopts a run once when a second server read it before the first took it", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const home = yield* homeStateDir(root);
      const dir = outputDir(root);
      NodeFS.mkdirSync(dir, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(dir, "orphan.json"),
        JSON.stringify({
          id: "orphan",
          home,
          threadId,
          shownAs: "job orphan",
        }),
      );
      const owners = new Map([["orphan", 8]]);
      const adopted: Array<number> = [];
      const adopt =
        (pid: number): HeavyRunQueue.HeavyRunQueue["Service"]["adopt"] =>
        () => {
          adopted.push(pid);
          return Stream.never;
        };
      const alive = new Set([1, 2]);
      const reached = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      // The second server reads the journal, its owner dead, and stops there.
      const second = yield* Layer.build(
        layerFor({
          root,
          sends: [],
          adopt: adopt(2),
          self: { pid: 2, startTime: "s" },
          alive,
          owners,
          pauseRead: { name: "orphan.json", reached, resume },
        }),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(reached);
      // The first takes it meanwhile, then the second goes on from what it read.
      yield* Layer.build(
        layerFor({
          root,
          sends: [],
          adopt: adopt(1),
          self: { pid: 1, startTime: "s" },
          alive,
          owners,
        }),
      );
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(second);
      expect(adopted).toEqual([1]);
      expect(NodeFS.readdirSync(dir)).toEqual(["orphan.json"]);
    }).pipe(Effect.scoped),
  );

  // Each server is built on its own: one built inside another's context would share its services.
  it.effect("leaves a run to its live server between publishing its journal and queueing it", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const requests: Array<HeavyRunQueue.HeavyRunRequest> = [];
      const sends: Array<Sent> = [];
      const watch = yield* watching;
      const queued = yield* Deferred.make<void>();
      // The queue has no row for it until told to go on.
      const script: Script = (request, emit) =>
        Deferred.await(queued).pipe(Effect.andThen(emit(finished(request.id!, 7))), Effect.asVoid);
      const owners = new Map<string, number>();
      const alive = new Set([1, 2]);
      const adopted: Array<string> = [];
      const adopt: HeavyRunQueue.HeavyRunQueue["Service"]["adopt"] = ({ id }) => {
        adopted.push(id);
        return Stream.empty;
      };
      const first = yield* Layer.build(
        layerFor({
          root,
          script,
          requests,
          sends,
          watch,
          self: { pid: 1, startTime: "x" },
          alive,
          owners,
        }),
      );
      const pending = yield* call({ command: "make render" }).pipe(
        Effect.provide(first),
        Effect.forkChild,
      );
      const { id } = yield* untilRequested(watch);
      // A second live server of the home starts, and finds the journal.
      yield* Layer.build(
        layerFor({ root, sends, adopt, self: { pid: 2, startTime: "y" }, alive, owners }),
      );
      expect(adopted).toEqual([]);
      expect(owners.get(id!)).toBe(1);
      yield* Deferred.succeed(queued, undefined);
      const result = yield* Fiber.join(pending);
      expect(structured(result)).toMatchObject({ id, status: "finished", exitCode: 7 });
      expect(sends).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves a run to its live server between its end and its report landing", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const requests: Array<HeavyRunQueue.HeavyRunRequest> = [];
      const sends: Array<Sent> = [];
      const watch = yield* watching;
      const freed = yield* Deferred.make<void>();
      const sending = yield* Deferred.make<void>();
      const land = yield* Deferred.make<void>();
      const script: Script = (request, emit) =>
        Effect.gen(function* () {
          yield* emit(started(request.id!));
          yield* Deferred.await(freed);
          yield* emit(finished(request.id!, 7));
        });
      // Its report waits to land, its queue row already gone.
      const answer = () =>
        Deferred.succeed(sending, undefined).pipe(Effect.andThen(Deferred.await(land)));
      const owners = new Map<string, number>();
      const alive = new Set([1, 2]);
      const adopted: Array<string> = [];
      const adopt: HeavyRunQueue.HeavyRunQueue["Service"]["adopt"] = ({ id }) => {
        adopted.push(id);
        return Stream.empty;
      };
      const first = yield* Layer.build(
        layerFor({
          root,
          script,
          requests,
          sends,
          watch,
          answer,
          self: { pid: 1, startTime: "x" },
          alive,
          owners,
        }),
      );
      const pending = yield* call({ command: "make render" }).pipe(
        Effect.provide(first),
        Effect.forkChild,
      );
      const { id } = yield* untilRequested(watch);
      yield* TestClock.adjust("31 seconds");
      expect(structured(yield* Fiber.join(pending))).toMatchObject({ id, status: "running" });
      yield* Deferred.succeed(freed, undefined);
      yield* Deferred.await(sending);
      yield* Layer.build(
        layerFor({ root, sends, adopt, self: { pid: 2, startTime: "y" }, alive, owners }),
      );
      expect(owners.get(id!)).toBe(1);
      yield* Deferred.succeed(land, undefined);
      yield* untilForgotten(watch, id!);
      expect(adopted).toEqual([]);
      expect(sends).toHaveLength(1);
      expect(sends[0]!.text).toContain("finished with exit code 7");
    }).pipe(Effect.scoped),
  );

  it.effect("acts on a journal read again once claimed, not on the copy read before", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const requests: Array<HeavyRunQueue.HeavyRunRequest> = [];
      const sends: Array<Sent> = [];
      const watch = yield* watching;
      const done = yield* Deferred.make<void>();
      const script: Script = (request, emit) =>
        Deferred.await(done).pipe(Effect.andThen(emit(finished(request.id!, 7))), Effect.asVoid);
      const owners = new Map<string, number>();
      const alive = new Set([1, 2]);
      const adopted: Array<string> = [];
      const adopt: HeavyRunQueue.HeavyRunQueue["Service"]["adopt"] = ({ id }) => {
        adopted.push(id);
        return Stream.empty;
      };
      const first = yield* Layer.build(
        layerFor({
          root,
          script,
          requests,
          sends,
          watch,
          self: { pid: 1, startTime: "x" },
          alive,
          owners,
        }),
      );
      const pending = yield* call({ command: "make render" }).pipe(
        Effect.provide(first),
        Effect.forkChild,
      );
      const { id } = yield* untilRequested(watch);
      // A second server reads the journal, then stops there while the run ends and is told.
      const reached = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const second = yield* Layer.build(
        layerFor({
          root,
          sends,
          adopt,
          self: { pid: 2, startTime: "y" },
          alive,
          owners,
          pauseRead: { name: `${id}.json`, reached, resume },
        }),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(reached);
      yield* Deferred.succeed(done, undefined);
      expect(structured(yield* Fiber.join(pending))).toMatchObject({ exitCode: 7 });
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(second);
      expect(adopted).toEqual([]);
      expect(sends).toEqual([]);
      expect(owners.has(id!)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves a run for the next look when the queue can't be read to adopt it", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const home = yield* homeStateDir(root);
      const dir = outputDir(root);
      NodeFS.mkdirSync(dir, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(dir, "orphan.json"),
        JSON.stringify({ id: "orphan", home, threadId, shownAs: "job orphan" }),
      );
      NodeFS.writeFileSync(NodePath.join(dir, "orphan.log"), "rig done\n");
      const sends: Array<Sent> = [];
      const owners = new Map<string, number>();
      const watch = yield* watching;
      let looks = 0;
      const adopt: HeavyRunQueue.HeavyRunQueue["Service"]["adopt"] = ({ id }) => {
        looks += 1;
        return looks === 1
          ? Stream.fail(
              new HeavyRunQueue.HeavyRunStateError({ stateDir: queueDir(root), cause: "locked" }),
            )
          : Stream.make(finished(id, 0));
      };
      yield* Layer.build(layerFor({ root, sends, adopt, owners, watch }));
      expect(looks).toBe(1);
      expect(sends).toEqual([]);
      expect(owners.has("orphan")).toBe(false);
      expect(NodeFS.readdirSync(dir).toSorted()).toEqual(["orphan.json", "orphan.log"]);
      // The next look, a minute on, adopts and reports it.
      yield* TestClock.adjust("61 seconds");
      yield* untilForgotten(watch, "orphan");
      expect(sends.map((send) => send.text.split(":")[0])).toEqual([
        "heavy_run orphan (job orphan) finished with exit code 0",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("adopts nothing whose claim couldn't be written", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const home = yield* homeStateDir(root);
      const dir = outputDir(root);
      NodeFS.mkdirSync(dir, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(dir, "orphan.json"),
        JSON.stringify({ id: "orphan", home, threadId, shownAs: "job orphan" }),
      );
      const adopted: Array<string> = [];
      const adopt: HeavyRunQueue.HeavyRunQueue["Service"]["adopt"] = ({ id }) => {
        adopted.push(id);
        return Stream.never;
      };
      yield* Layer.build(layerFor({ root, sends: [], adopt, claimFails: true }));
      expect(adopted).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("takes a run whose server dies while it runs, without a restart", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const home = yield* homeStateDir(root);
      const dir = outputDir(root);
      NodeFS.mkdirSync(dir, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(dir, "theirs.json"),
        JSON.stringify({ id: "theirs", home, threadId, shownAs: "job theirs" }),
      );
      // Another server of the home claimed it, and is alive when this one starts.
      const owners = new Map([["theirs", 7]]);
      const alive = new Set([1, 7]);
      const adopted: Array<string> = [];
      const taken = yield* Deferred.make<void>();
      const adopt: HeavyRunQueue.HeavyRunQueue["Service"]["adopt"] = ({ id }) => {
        adopted.push(id);
        return Stream.fromEffect(Deferred.succeed(taken, undefined)).pipe(
          Stream.drain,
          Stream.concat(Stream.never),
        );
      };
      yield* Layer.build(layerFor({ root, sends: [], adopt, owners, alive }));
      expect(adopted).toEqual([]);
      // It dies, say mid-claim; the next look, a minute on, takes the run.
      alive.delete(7);
      yield* TestClock.adjust("61 seconds");
      yield* Deferred.await(taken);
      expect(adopted).toEqual(["theirs"]);
      expect(owners.get("theirs")).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the most a run held in its journal, and hands it to the run's adopter", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const requests: Array<HeavyRunQueue.HeavyRunRequest> = [];
      const watch = yield* watching;
      const kept = yield* Deferred.make<void>();
      const script: Script = (request, emit) =>
        Effect.gen(function* () {
          yield* request.mayStart!({
            budgetBytes: 13 * GiB,
            startedAt: now,
            jobKey: "T :: /w/x.py",
          });
          yield* emit(started(request.id!));
          yield* request.onPeak!(12 * GiB);
          yield* Deferred.succeed(kept, undefined);
          return yield* Effect.never;
        });
      const passed: Array<readonly [number | undefined, string | null | undefined]> = [];
      const adopt: HeavyRunQueue.HeavyRunQueue["Service"]["adopt"] = (input) => {
        passed.push([input.peakBytes, input.facts?.jobKey]);
        return Stream.never;
      };
      // The first server sees the run hold 12 GB, then stops while it runs.
      yield* Effect.gen(function* () {
        yield* call({ command: "make render" }).pipe(Effect.forkChild);
        yield* untilRequested(watch);
        yield* Deferred.await(kept);
      }).pipe(
        Effect.provide(
          layerFor({ root, script, requests, sends: [], watch, self: { pid: 1, startTime: "x" } }),
        ),
      );
      const id = requests[0]!.id!;
      expect(
        JSON.parse(NodeFS.readFileSync(NodePath.join(outputDir(root), `${id}.json`), "utf8")),
      ).toMatchObject({ peakBytes: 12 * GiB, jobKey: "T :: /w/x.py" });
      // The next server of the home resumes from it.
      yield* Layer.build(
        layerFor({ root, sends: [], adopt, self: { pid: 2, startTime: "y" } }),
      ).pipe(Effect.scoped);
      // With what a swept run needs to have its peak learned.
      expect(passed).toEqual([[12 * GiB, "T :: /w/x.py"]]);
    }),
  );

  it.effect("never learns a peak an adopter first saw, through two restarts in a row", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const home = yield* homeStateDir(root);
      const dir = outputDir(root);
      NodeFS.mkdirSync(dir, { recursive: true });
      // Its server died before it saw the run hold anything.
      NodeFS.writeFileSync(
        NodePath.join(dir, "orphan.json"),
        JSON.stringify({ id: "orphan", home, threadId, shownAs: "job orphan" }),
      );
      const passed: Array<readonly [number | undefined, boolean | undefined]> = [];
      const adopt: HeavyRunQueue.HeavyRunQueue["Service"]["adopt"] = (input) => {
        passed.push([input.peakBytes, input.partialPeak]);
        return Stream.fromEffect(input.onPeak!(1 * GiB)).pipe(
          Stream.drain,
          Stream.concat(Stream.never),
        );
      };
      const watch = yield* watching;
      // The first adopter sees it hold 1 GiB, then its server stops too.
      yield* untilFile(watch, "rename", "orphan.json").pipe(
        Effect.provide(
          layerFor({ root, sends: [], adopt, watch, self: { pid: 1, startTime: "x" } }),
        ),
      );
      yield* Layer.build(
        layerFor({ root, sends: [], adopt, self: { pid: 2, startTime: "y" } }),
      ).pipe(Effect.scoped);
      expect(passed).toEqual([
        [undefined, true],
        [1 * GiB, true],
      ]);
    }),
  );

  it.effect.each([
    { name: "is dropped once the turn that asked was stopped, unless it ran", stopped: true },
    { name: "still reaches a turn that ended normally", stopped: false },
  ])("a report found at a start $name", ({ stopped }) =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const home = yield* homeStateDir(root);
      const dir = outputDir(root);
      NodeFS.mkdirSync(dir, { recursive: true });
      const journal = (id: string, extra: object) =>
        NodeFS.writeFileSync(
          NodePath.join(dir, `${id}.json`),
          JSON.stringify({ id, home, threadId, shownAs: `job ${id}`, turn: "run-1", ...extra }),
        );
      // One ran, ended and was kept to tell; one waited when T3 stopped, and is dropped at
      // adoption. A run that started reports as it would have without the restart.
      journal("told", {
        report: "heavy_run told (job told) finished with exit code 0.",
        startedAt: 2_000,
        ran: true,
      });
      journal("waited", { askedAt: 1_000 });
      const adopt: HeavyRunQueue.HeavyRunQueue["Service"]["adopt"] = ({ id }) =>
        Stream.make({ type: "cancelled", id, waitedMs: 1_000 });
      const sends: Array<Sent> = [];
      const watch = yield* watching;
      yield* Effect.gen(function* () {
        const forgotten = new Set<string>();
        while (forgotten.size < 2) {
          forgotten.add(
            yield* until(watch, (seen) =>
              seen.kind === "file" && seen.op === "remove" && seen.path.endsWith(".json")
                ? NodePath.basename(seen.path)
                : undefined,
            ),
          );
        }
      }).pipe(Effect.provide(layerFor({ root, sends, adopt, watch, thread: { stopped } })));
      expect(sends.map((send) => String(send.commandId)).toSorted()).toEqual(
        stopped ? ["heavy-run:told"] : ["heavy-run:told", "heavy-run:waited"],
      );
      expect(NodeFS.readdirSync(dir)).toEqual([]);
    }),
  );

  it.effect.each([
    { name: "says nothing once its turn is stopped between tries", unreadable: 0 },
    { name: "tries again when its turn's stop record can't be read", unreadable: 1 },
  ])("a recovered report of a run that never started $name", ({ unreadable }) =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const home = yield* homeStateDir(root);
      const dir = outputDir(root);
      NodeFS.mkdirSync(dir, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(dir, "dropped.json"),
        JSON.stringify({
          id: "dropped",
          home,
          threadId,
          shownAs: "job dropped",
          turn: "run-1",
          report: "heavy_run dropped (job dropped) was cancelled before it started.",
          ran: false,
        }),
      );
      const thread: ThreadNow = { unreadableRecords: unreadable };
      const sends: Array<Sent> = [];
      const watch = yield* watching;
      // The first try fails without saying whether it landed, as the user presses Stop.
      const answer = (send: Sent) =>
        unreadable === 0 && sends.length === 1
          ? Effect.sync(() => {
              thread.stopped = true;
            }).pipe(
              Effect.andThen(
                Effect.fail(
                  new Orchestrator.OrchestratorDispatchError({
                    commandId: send.commandId,
                    commandType: "message.dispatch",
                  }),
                ),
              ),
            )
          : undefined;
      yield* Effect.gen(function* () {
        // The unreadable record fails the first try before any send, as a send would.
        if (unreadable === 0) yield* untilSent(watch);
        yield* TestClock.adjust("2 seconds");
        yield* untilForgotten(watch, "dropped");
      }).pipe(Effect.provide(layerFor({ root, sends, answer, thread, watch })));
      // Stopped: only the try before the stop. Unreadable: the one try after the failed read.
      expect(sends).toHaveLength(1);
    }),
  );

  it.effect("clears journals whose home is gone or that are over a week old, and no others", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const root = yield* workspace;
      const home = yield* homeStateDir(root);
      const dir = outputDir(root);
      NodeFS.mkdirSync(dir, { recursive: true });
      const journal = (id: string, of: string) => {
        NodeFS.writeFileSync(
          NodePath.join(dir, `${id}.json`),
          JSON.stringify({ id, home: of, threadId, shownAs: `job ${id}`, report: "done" }),
        );
        NodeFS.writeFileSync(NodePath.join(dir, `${id}.log`), "output\n");
        NodeFS.writeFileSync(NodePath.join(dir, `${id}.exit`), "0\n");
      };
      journal("orphaned", NodePath.join(root, "deleted-home"));
      journal("old", home);
      const eightDaysAgo = (now - 8 * 24 * 60 * 60_000) / 1000;
      NodeFS.utimesSync(NodePath.join(dir, "old.json"), eightDaysAgo, eightDaysAgo);
      // Another home that still exists keeps its own.
      journal("theirs", root);
      yield* Layer.build(layerFor({ root, sends: [] })).pipe(Effect.scoped);
      expect(NodeFS.readdirSync(dir).toSorted()).toEqual([
        "theirs.exit",
        "theirs.json",
        "theirs.log",
      ]);
    }),
  );

  it.effect("never clears a stale journal whose run is still queued, and follows this home's", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const root = yield* workspace;
      const home = yield* homeStateDir(root);
      const dir = outputDir(root);
      NodeFS.mkdirSync(dir, { recursive: true });
      const journal = (id: string, of: string) =>
        NodeFS.writeFileSync(
          NodePath.join(dir, `${id}.json`),
          JSON.stringify({ id, home: of, threadId, shownAs: `job ${id}` }),
        );
      journal("orphaned", NodePath.join(root, "deleted-home"));
      journal("old", home);
      const eightDaysAgo = (now - 8 * 24 * 60 * 60_000) / 1000;
      NodeFS.utimesSync(NodePath.join(dir, "old.json"), eightDaysAgo, eightDaysAgo);
      const adopted: Array<string> = [];
      const adopt: HeavyRunQueue.HeavyRunQueue["Service"]["adopt"] = ({ id }) => {
        adopted.push(id);
        return Stream.never;
      };
      const status = {
        queueing: true,
        availableBytes: 0,
        floorBytes: 0,
        running: [
          { ...holder, id: "orphaned" },
          { ...holder, id: "old" },
        ],
        waiting: [],
      };
      yield* Layer.build(layerFor({ root, sends: [], adopt, status })).pipe(Effect.scoped);
      expect(adopted).toEqual(["old"]);
      expect(NodeFS.readdirSync(dir).toSorted()).toEqual(["old.json", "orphaned.json"]);
    }),
  );

  // An ambiguous failure may follow an accepted send, so only a confirmed rejection moves on.
  it.effect.each([
    { name: "an ambiguous failure, with the same ids", confirmed: false },
    { name: "a confirmed rejection, under a fresh id", confirmed: true },
  ])("reports again after $name", ({ confirmed }) =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const requests: Array<HeavyRunQueue.HeavyRunRequest> = [];
      const sends: Array<Sent> = [];
      const freed = yield* Deferred.make<void>();
      const watch = yield* watching;
      const script: Script = (request, emit) =>
        Effect.gen(function* () {
          yield* emit(started(request.id!));
          yield* Deferred.await(freed);
          yield* emit(finished(request.id!));
        });
      // As at a start before the orchestrator had recovered: the dispatch fails, and then, if
      // T3 kept the id as rejected, says so.
      const answer = (send: Sent) =>
        sends.length === 1
          ? Effect.fail(
              new Orchestrator.OrchestratorDispatchError({
                commandId: send.commandId,
                commandType: "message.dispatch",
              }),
            )
          : sends.length === 2 && confirmed
            ? Effect.fail(
                new Orchestrator.OrchestratorCommandPreviouslyRejectedError({
                  commandId: send.commandId,
                  commandType: "message.dispatch",
                  detail: "rejected",
                }),
              )
            : undefined;
      yield* Effect.gen(function* () {
        const pending = yield* call({ command: "make render" }).pipe(Effect.forkChild);
        yield* untilRequested(watch);
        yield* TestClock.adjust("31 seconds");
        yield* Fiber.join(pending);
        yield* Deferred.succeed(freed, undefined);
        const id = requests[0]!.id!;
        // An ambiguous failure: the retry waits with no file work first.
        yield* untilSent(watch);
        yield* TestClock.adjust("2 seconds");
        yield* untilSent(watch);
        // A confirmed rejection rewrites the journal before the next try waits.
        if (confirmed) {
          yield* untilFile(watch, "rename", `${id}.json`);
          expect(
            JSON.parse(NodeFS.readFileSync(NodePath.join(outputDir(root), `${id}.json`), "utf8")),
          ).toMatchObject({ attempt: 1 });
          yield* TestClock.adjust("4 seconds");
        }
        yield* untilForgotten(watch, id);
        expect(sends.map((send) => String(send.commandId))).toEqual(
          confirmed
            ? [`heavy-run:${id}`, `heavy-run:${id}`, `heavy-run:${id}:1`]
            : [`heavy-run:${id}`, `heavy-run:${id}`],
        );
        expect(new Set(sends.map((send) => send.text)).size).toBe(1);
      }).pipe(Effect.provide(layerFor({ root, script, requests, sends, answer, watch })));
    }),
  );

  it.effect("moves to a fresh id only once the journal keeps it", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const home = yield* homeStateDir(root);
      const dir = outputDir(root);
      NodeFS.mkdirSync(dir, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(dir, "stuck.json"),
        JSON.stringify({
          id: "stuck",
          home,
          threadId,
          shownAs: "job stuck",
          report: "done",
          attempt: 1,
        }),
      );
      // The journal can't be rewritten: a folder stands where its new copy would go.
      NodeFS.mkdirSync(NodePath.join(dir, "stuck.json.part"));
      const sends: Array<Sent> = [];
      const watch = yield* watching;
      const answer = (send: Sent) =>
        Effect.fail(
          new Orchestrator.OrchestratorCommandPreviouslyRejectedError({
            commandId: send.commandId,
            commandType: "message.dispatch",
            detail: "rejected",
          }),
        );
      yield* Effect.gen(function* () {
        // Each try waits for its failed write before it waits for the next one; the clock moves
        // only once that write is done, so the wait has begun.
        for (const wait of ["2 seconds", "4 seconds", undefined] as const) {
          yield* untilSent(watch);
          yield* untilFile(watch, "write", "stuck.json.part");
          if (wait !== undefined) yield* TestClock.adjust(wait);
        }
      }).pipe(Effect.provide(layerFor({ root, sends, answer, watch })));
      expect(new Set(sends.map((send) => String(send.commandId)))).toEqual(
        new Set(["heavy-run:stuck:1"]),
      );
      expect(
        JSON.parse(NodeFS.readFileSync(NodePath.join(dir, "stuck.json"), "utf8")),
      ).toMatchObject({
        attempt: 1,
        report: "done",
      });
    }),
  );

  it.effect(
    "keeps a report the thread couldn't take, and the next start sends it once, after readiness",
    () =>
      Effect.gen(function* () {
        const root = yield* workspace;
        const home = yield* homeStateDir(root);
        const dir = outputDir(root);
        NodeFS.mkdirSync(dir, { recursive: true });
        // A server reported once under `:1`, was rejected again, and stopped.
        NodeFS.writeFileSync(
          NodePath.join(dir, "kept.json"),
          JSON.stringify({
            id: "kept",
            home,
            threadId,
            shownAs: "job kept",
            report: "heavy_run kept (job kept) finished with exit code 0.",
            attempt: 1,
          }),
        );
        NodeFS.writeFileSync(NodePath.join(dir, "kept.log"), "done\n");

        // This start can't reach the thread at all: the report stays for the next one.
        const failing: Array<Sent> = [];
        const first = yield* watching;
        yield* Effect.gen(function* () {
          // A thread it can't find isn't a spent id: each retry waits with no file work first,
          // so one move of the clock runs them all.
          yield* untilSent(first);
          yield* TestClock.adjust("10 minutes");
          expect(failing).toHaveLength(9);
        }).pipe(
          Effect.provide(layerFor({ root, sends: failing, failingSends: 100, watch: first })),
        );
        expect(NodeFS.readdirSync(dir).toSorted()).toEqual(["kept.json", "kept.log"]);

        const sends: Array<Sent> = [];
        const ready = yield* Deferred.make<void>();
        const readyAsked = yield* Deferred.make<void>();
        const watch = yield* watching;
        const answer = (send: Sent) =>
          String(send.commandId) === "heavy-run:kept:1"
            ? Effect.fail(
                new Orchestrator.OrchestratorCommandPreviouslyRejectedError({
                  commandId: send.commandId,
                  commandType: "message.dispatch",
                  detail: "rejected",
                }),
              )
            : undefined;
        yield* Effect.gen(function* () {
          // Nothing goes out before the orchestrator is ready for commands.
          yield* Deferred.await(readyAsked);
          expect(sends).toEqual([]);
          yield* Deferred.succeed(ready, undefined);
          yield* untilSent(watch);
          yield* untilFile(watch, "rename", "kept.json");
          expect(
            JSON.parse(NodeFS.readFileSync(NodePath.join(dir, "kept.json"), "utf8")),
          ).toMatchObject({ attempt: 2 });
          yield* TestClock.adjust("2 seconds");
          yield* untilForgotten(watch, "kept");
        }).pipe(Effect.provide(layerFor({ root, sends, answer, ready, readyAsked, watch })));
        expect(sends.map((send) => [String(send.commandId), send.text])).toEqual([
          ["heavy-run:kept:1", "heavy_run kept (job kept) finished with exit code 0."],
          ["heavy-run:kept:2", "heavy_run kept (job kept) finished with exit code 0."],
        ]);
      }),
  );
});
