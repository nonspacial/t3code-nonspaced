// oxlint-disable effecttsgo/node-builtin-import -- fixtures make a real workspace folder, and the machine writes its runs' files.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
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
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer } from "effect/ai";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { ServerConfig } from "../config.ts";
import * as HeavyRunHost from "../heavyRun/HeavyRunHost.ts";
import * as HeavyRunQueue from "../heavyRun/HeavyRunQueue.ts";
import { jobKeyOf } from "../heavyRun/heavyRunState.ts";
import { type FileOp, watchedFiles } from "../heavyRun/watchedFiles.testkit.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import type * as ThreadManagementTypes from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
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
/** The state folder of the T3 home the test servers run as. */
const homeStateDir = (root: string) =>
  ServerConfig.pipe(
    Effect.map((config) => config.stateDir),
    Effect.provide(
      ServerConfig.layerTest(root, homeDir(root)).pipe(
        Layer.provideMerge(McpToolkitSupport.makeMcpTestBaseLayer({ prefix: "t3-heavy-home-" })),
      ),
    ),
  );
const outputDir = (root: string) => NodePath.join(queueDir(root), "output");
const filesOf = (root: string, id: string) => ({
  journal: NodePath.join(outputDir(root), `${id}.json`),
  output: NodePath.join(outputDir(root), `${id}.log`),
  exit: NodePath.join(outputDir(root), `${id}.exit`),
});

type LaunchInput = Parameters<HeavyRunHost.HeavyRunHost["Service"]["launch"]>[0];

/** A command the machine runs: it holds memory until it ends, as the wrapper leaves it. */
interface MachineRun {
  readonly id: string;
  readonly pid: number;
  readonly input: LaunchInput;
  readonly exit: Deferred.Deferred<number>;
  memory: HeavyRunHost.RunMemory;
}

type Sent = ThreadManagementTypes.ThreadManagementSendInput;

/** What the machine, the files and the thread saw, in order: a test waits on these, never on a poll. */
type Seen =
  | { readonly kind: "launched"; readonly run: MachineRun }
  | { readonly kind: "sent"; readonly send: Sent }
  /** A server asked its queue to adopt a run. */
  | { readonly kind: "adopted"; readonly id: string }
  /** A file write, rename (to `path`) or removal, once it has succeeded or failed. */
  | { readonly kind: "file"; readonly op: FileOp; readonly path: string }
  /** A read of the turn's stop record failed. */
  | { readonly kind: "unreadable" };
type Watch = Queue.Queue<Seen>;
const watching = Queue.unbounded<Seen>();

/** The next thing seen that `matches`, passing over what came before it. */
const until = <A>(watch: Watch, matches: (seen: Seen) => A | undefined) =>
  Effect.gen(function* () {
    while (true) {
      const found = matches(yield* Queue.take(watch));
      if (found !== undefined) return found;
    }
  });
const untilLaunched = (watch: Watch) =>
  until(watch, (seen) => (seen.kind === "launched" ? seen.run : undefined));
const untilSent = (watch: Watch) =>
  until(watch, (seen) => (seen.kind === "sent" ? seen.send : undefined));
/** A file whose name ends in `name` has been written, renamed into place, or removed. */
const untilFile = (watch: Watch, op: FileOp, name: string) =>
  until(watch, (seen) =>
    seen.kind === "file" && seen.op === op && seen.path.endsWith(`/${name}`) ? true : undefined,
  );
/** A new run's journal is in place, the run's id: the call has handed it to the queue. */
const untilJournal = (watch: Watch, known: ReadonlyArray<string> = []) =>
  until(watch, (seen) => {
    if (seen.kind !== "file" || seen.op !== "rename" || !seen.path.endsWith(".json")) return;
    const id = NodePath.basename(seen.path, ".json");
    return known.includes(id) ? undefined : id;
  });
/** A run's files are gone: its journal is removed last. */
const untilForgotten = (watch: Watch, id: string) => untilFile(watch, "remove", `${id}.json`);

/**
 * The machine every queue of a test runs on, the one boundary faked here: its free memory, which
 * processes are alive, and the commands it runs in their scopes. A run holds `holding` from its
 * start and ends only when the test ends it, writing its output and exit code to its files as
 * the real wrapper does; its process outlives the server that started it.
 */
class Machine {
  available = 100 * GiB;
  holding: HeavyRunHost.RunMemory = { unreclaimable: 2 * GiB, current: 2 * GiB };
  readonly dead = new Set<number>();
  readonly runs = new Map<string, MachineRun>();
  /** How each command runs once launched: what it prints and how it ends; never ends by default. */
  onLaunch: ((run: MachineRun) => Effect.Effect<void>) | undefined;
  /** Held open just after a launch has started its run, until the test opens it. */
  launchGate: Deferred.Deferred<void> | undefined;
  /** Runs as the queue asks whether a process is alive, before it answers. */
  onAlive: ((process: HeavyRunHost.ProcessRef) => Effect.Effect<void>) | undefined;
  /** Holds every read of free memory, as a machine too loaded to answer would. */
  memoryGate: Deferred.Deferred<void> | undefined;
  private nextPid = 5000;
  private readonly processes: FiberSet.FiberSet<unknown, unknown>;
  private readonly watch: Watch | undefined;

  constructor(processes: FiberSet.FiberSet<unknown, unknown>, watch: Watch | undefined) {
    this.processes = processes;
    this.watch = watch;
  }

  static make = (watch?: Watch) =>
    Effect.map(FiberSet.make(), (processes) => new Machine(processes, watch));

  /** The run's command ends: what it printed and its exit code land in its files, then it exits. */
  end(run: MachineRun, code: number, output = "") {
    return Effect.sync(() => {
      const files = run.input.files;
      if (files !== undefined) {
        NodeFS.appendFileSync(files.output, output);
        NodeFS.writeFileSync(files.exit, `${code}\n`);
      }
      this.dead.add(run.pid);
    }).pipe(Effect.andThen(Deferred.succeed(run.exit, code)), Effect.asVoid);
  }

  host(pid: number): HeavyRunHost.HeavyRunHost["Service"] {
    const machine = this;
    const groupOf = (unit: string) => unit.replace(/^t3-heavy-run-(.+)\.scope$/, "heavy/$1");
    return HeavyRunHost.HeavyRunHost.of({
      scopes: true,
      insideHeavyRun: false,
      totalMemory: 125 * GiB,
      availableMemory: Effect.suspend(() =>
        machine.memoryGate === undefined ? Effect.void : Deferred.await(machine.memoryGate),
      ).pipe(Effect.map(() => machine.available)),
      self: { pid, startTime: "boot" },
      isAlive: (process) =>
        (machine.onAlive?.(process) ?? Effect.void).pipe(
          Effect.map(() => !machine.dead.has(process.pid)),
        ),
      isStopped: () => Effect.succeed(false),
      readMemory: (group) => Effect.sync(() => machine.runs.get(group)?.memory ?? {}),
      findScope: (unit) =>
        Effect.sync(() => {
          const run = machine.runs.get(groupOf(unit));
          return run === undefined || machine.dead.has(run.pid) ? undefined : groupOf(unit);
        }),
      stopScope: (unit) =>
        Effect.suspend(() => {
          const run = machine.runs.get(groupOf(unit));
          return run === undefined || machine.dead.has(run.pid)
            ? Effect.void
            : machine.end(run, 143);
        }).pipe(Effect.as(true)),
      launch: (input) =>
        Effect.gen(function* () {
          const group = groupOf(input.unit);
          const run: MachineRun = {
            id: group.slice("heavy/".length),
            pid: machine.nextPid++,
            input,
            exit: yield* Deferred.make<number>(),
            memory: { ...machine.holding },
          };
          machine.runs.set(group, run);
          // As the wrapper does, the output file is there from the start.
          if (input.files !== undefined) NodeFS.appendFileSync(input.files.output, "");
          if (machine.watch !== undefined) {
            yield* Queue.offer(machine.watch, { kind: "launched", run });
          }
          if (machine.launchGate !== undefined) yield* Deferred.await(machine.launchGate);
          if (machine.onLaunch !== undefined) {
            yield* FiberSet.run(machine.processes)(machine.onLaunch(run));
          }
          return {
            process: { pid: run.pid, startTime: "boot" },
            controlGroup: Effect.succeed(group),
            exitCode: Deferred.await(run.exit),
            stop: Deferred.isDone(run.exit).pipe(
              Effect.flatMap((done) => (done ? Effect.void : machine.end(run, 143))),
            ),
          };
        }),
    });
  }
}

const queueSettings = (root: string): HeavyRunQueue.HeavyRunSettings => ({
  stateDir: queueDir(root),
  floorBytes: 20 * GiB,
  unmeasuredBytes: 4 * GiB,
});

/** The machine's real queue, as one server process (`pid`) opens it. */
const layerQueue = (root: string, machine: Machine, pid: number) =>
  HeavyRunQueue.layer(queueSettings(root)).pipe(
    Layer.provide(Layer.succeed(HeavyRunHost.HeavyRunHost, machine.host(pid))),
    Layer.provide(SecureRandom.layerWebCrypto),
  );
/** The queue on its own, as a process that is no T3 server opens it. */
const layerQueueAlone = (root: string, machine: Machine, pid: number) =>
  layerQueue(root, machine, pid).pipe(Layer.provide(NodeServices.layer));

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

type SendFailure = Effect.Error<
  ReturnType<ThreadManagement.ThreadManagementService["Service"]["sendToThread"]>
>;

/** The real file system, holding up the first `op` on one file once it has happened. */
interface Pause {
  readonly op: "read" | "rename";
  /** The file's name, or `.json` for the first journal of any run. */
  readonly name: string;
  /** Which of its reads or renames is held, the first by default. */
  readonly nth?: number;
  readonly reached: Deferred.Deferred<void>;
  readonly resume: Deferred.Deferred<void>;
}
const pausedFile = (pause: Pause) =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      let seen = 0;
      const hold = (path: string) => {
        if (!path.endsWith(pause.name.startsWith(".") ? pause.name : `/${pause.name}`)) {
          return Effect.void;
        }
        seen += 1;
        if (seen !== (pause.nth ?? 1)) return Effect.void;
        return Deferred.succeed(pause.reached, undefined).pipe(
          Effect.andThen(Deferred.await(pause.resume)),
        );
      };
      return {
        ...fs,
        readFileString: (path, encoding) =>
          fs
            .readFileString(path, encoding)
            .pipe(Effect.tap(() => (pause.op === "read" ? hold(path) : Effect.void))),
        rename: (from, to) =>
          fs
            .rename(from, to)
            .pipe(Effect.tap(() => (pause.op === "rename" ? hold(to) : Effect.void))),
      } satisfies FileSystem.FileSystem;
    }),
  );

/** The server's command gate, opened by the test; `asked` is told when the server waits on it. */
const startupFrom = (
  gate: Effect.Success<typeof ServerRuntimeStartup.makeCommandGate>,
  asked: Deferred.Deferred<void>,
) =>
  Layer.succeed(
    ServerRuntimeStartup.ServerRuntimeStartup,
    ServerRuntimeStartup.ServerRuntimeStartup.of({
      awaitCommandReady: Deferred.succeed(asked, undefined).pipe(
        Effect.andThen(gate.awaitCommandReady),
      ),
      markHttpListening: Effect.void,
      enqueueCommand: gate.enqueueCommand,
    }),
  );

interface ServerInput {
  readonly root: string;
  readonly machine: Machine;
  /** This server's process; the machine's other processes are alive unless a test kills them. */
  readonly pid?: number;
  /** Every send to a thread, the failed ones included. */
  readonly sends: Array<Sent>;
  readonly thread?: ThreadNow;
  /** Sends that fail before one lands. */
  readonly failingSends?: number;
  /** How a send is answered in place of landing; `undefined` lands it. */
  readonly answer?: (send: Sent) => Effect.Effect<void, SendFailure> | undefined;
  /** Told what the server does, as it does it. */
  readonly watch?: Watch;
  /** Each run this server's queue is asked to adopt, as the queue is asked. */
  readonly adopted?: Array<Parameters<HeavyRunQueue.HeavyRunQueue["Service"]["adopt"]>[0]>;
  readonly startup?: Layer.Layer<ServerRuntimeStartup.ServerRuntimeStartup>;
  readonly pause?: Pause;
  /** A queue already opened, as by a test that locks its files once it has. */
  readonly queue?: Layer.Layer<HeavyRunQueue.HeavyRunQueue>;
}

/** The server's queue: the machine's real one, telling `adopted` each run it is asked to adopt. */
const serverQueue = (input: ServerInput) => {
  const queue = input.queue ?? layerQueue(input.root, input.machine, input.pid ?? 1);
  const adopted = input.adopted;
  return adopted === undefined
    ? queue
    : Layer.effect(
        HeavyRunQueue.HeavyRunQueue,
        Effect.map(HeavyRunQueue.HeavyRunQueue, (real) =>
          HeavyRunQueue.HeavyRunQueue.of({
            ...real,
            adopt: (run) => {
              adopted.push(run);
              if (input.watch !== undefined) {
                Queue.offerUnsafe(input.watch, { kind: "adopted", id: run.id });
              }
              return real.adopt(run);
            },
          }),
        ),
      ).pipe(Layer.provide(queue));
};

/**
 * One T3 server of the test's home: the real heavy-run tool over `queue`, with the thread it
 * reads and the sends it makes as `thread` and `answer` say, over the real thread service.
 */
const serverWith = <A, E, R>(input: ServerInput, queue: Layer.Layer<A, E, R>) => {
  const threads = Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.map(ThreadManagement.ThreadManagementService, (real) =>
      ThreadManagement.ThreadManagementService.of({
        ...real,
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
        getThreadRecords: (id) =>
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
                  Effect.fail(new Orchestrator.OrchestratorProjectionError({ threadId: id })),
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
            const failed =
              input.answer?.(send) ??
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
    ),
  );
  const watch = input.watch;
  return McpHttpServer.layerHeavyRunToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(queue),
    Layer.provide(input.startup ?? Layer.empty),
    // Merged: the tool's caller checks read the thread from the caller's context.
    Layer.provideMerge(threads),
    Layer.provide(ServerConfig.layerTest(input.root, homeDir(input.root))),
    Layer.provide(
      watch === undefined
        ? Layer.empty
        : watchedFiles((op, path) => Queue.offer(watch, { kind: "file", op, path })),
    ),
    Layer.provide(input.pause === undefined ? Layer.empty : pausedFile(input.pause)),
    Layer.provideMerge(McpToolkitSupport.makeMcpTestBaseLayer({ prefix: "t3-heavy-run-test-" })),
  );
};
const serverLayer = (input: ServerInput) => serverWith(input, serverQueue(input));
/** A server whose queue folder couldn't be opened, so it has no queue. */
const serverWithoutQueue = (input: ServerInput) => serverWith(input, Layer.empty);

const call = (args: Record<string, unknown>) =>
  Effect.flatMap(McpServer.McpServer, (server) =>
    server
      .callTool({ name: "heavy_run", arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      ),
  );

const structured = (result: { readonly structuredContent?: unknown }) =>
  result.structuredContent as Record<string, unknown>;

/**
 * Another thread's run holding `usedBytes`, so a run that doesn't fit beside it waits: with
 * nothing of T3's running, any run starts. Ended by the test to free the memory.
 */
const holdMemory = (
  machine: Machine,
  watch: Watch,
  options: { readonly usedBytes: number; readonly budgetBytes: number; readonly free: number },
): Effect.Effect<MachineRun, never, HeavyRunQueue.HeavyRunQueue | Scope.Scope> =>
  Effect.gen(function* () {
    const queue = yield* HeavyRunQueue.HeavyRunQueue;
    machine.holding = { unreclaimable: options.usedBytes, current: options.usedBytes };
    yield* queue
      .request({
        id: "other1",
        holder: "thread-other",
        command: "python3",
        args: ["rig_chain.py"],
        budgetBytes: options.budgetBytes,
      })
      .pipe(Stream.runDrain, Effect.ignore, Effect.forkScoped);
    const run = yield* untilLaunched(watch);
    machine.available = options.free;
    machine.holding = { unreclaimable: 2 * GiB, current: 2 * GiB };
    return run;
  });

describe("heavy_run", () => {
  it.effect("runs a command that fits at once and returns its exit code and output tail", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const watch = yield* watching;
      const machine = yield* Machine.make(watch);
      const sends: Array<Sent> = [];
      yield* Effect.gen(function* () {
        const pending = yield* call({
          command: "blender -b 'models/hero rig.blend' --python scripts/rig.py",
          cwd: "sub",
        }).pipe(Effect.forkChild);
        const run = yield* untilLaunched(watch);
        yield* TestClock.adjust("1500 millis");
        const lines = Array.from({ length: 60 }, (_, index) => `line ${index + 1}`);
        yield* machine.end(
          run,
          3,
          `\u001b[32m${lines.join("\n")}\u001b[0m\nprogress 10%\rprogress 100%\n`,
        );
        const result = yield* Fiber.join(pending);

        expect(result.isError).toBe(false);
        expect(structured(result)).toMatchObject({
          id: run.id,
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
        expect(run.input).toMatchObject({
          command: "blender",
          args: ["-b", "models/hero rig.blend", "--python", "scripts/rig.py"],
          cwd: NodePath.join(root, "sub"),
          files: {
            output: filesOf(root, run.id).output,
            exit: filesOf(root, run.id).exit,
          },
        });
        expect(run.input).not.toHaveProperty("label", expect.anything());
        expect(sends).toEqual([]);
        // Reported, so nothing is left for a later server to adopt: the call answers once it's gone.
        expect(NodeFS.readdirSync(outputDir(root))).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(serverLayer({ root, machine, sends, watch })));
    }),
  );

  it.effect.each([
    { name: "a newline", command: "echo one\necho two" },
    { name: "a pipe", command: "make check | tee log" },
  ])("runs a command line with $name through a shell", ({ command }) =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const watch = yield* watching;
      const machine = yield* Machine.make(watch);
      machine.onLaunch = (run) => machine.end(run, 0);
      yield* call({ command }).pipe(
        Effect.scoped,
        Effect.provide(serverLayer({ root, machine, sends: [], watch })),
      );
      const run = yield* untilLaunched(watch);
      expect(run.input).toMatchObject({ command: "sh", args: ["-c", command] });
    }),
  );

  it.effect(
    "says why a run waits and who holds the memory, then reports the finished run to the thread",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const root = yield* workspace;
        const sends: Array<Sent> = [];
        const watch = yield* watching;
        const machine = yield* Machine.make(watch);
        yield* Effect.gen(function* () {
          const other = yield* holdMemory(machine, watch, {
            usedBytes: 58 * GiB,
            budgetBytes: 63 * GiB,
            free: 24 * GiB,
          });
          yield* TestClock.adjust("3 minutes");
          const pending = yield* call({
            command: "scripts/check_rigs.sh hero && echo done",
            mem: "66G",
          }).pipe(Effect.forkChild);
          const id = yield* untilJournal(watch);
          yield* TestClock.adjust("31 seconds");
          const handed = yield* Fiber.join(pending);

          expect(handed.isError).toBe(false);
          expect(structured(handed)).toMatchObject({ id, status: "waiting" });
          expect(structured(handed).waiting).toBe(
            "Waiting: needs 66.0 GB, and 4.0 GB is spare above the 20.0 GB floor. Holding the memory: thread-other (rig_chain.py) uses 58.0 GB, running 3 min.",
          );
          expect(sends).toEqual([]);

          // The other run ends; this one starts at the queue's next look and holds 61 GB.
          machine.holding = { unreclaimable: 61 * GiB, current: 61 * GiB };
          yield* machine.end(other, 0);
          yield* TestClock.adjust("2 seconds");
          const run = yield* untilLaunched(watch);
          // A shell line runs through a shell; other threads see only that it is one.
          expect(run.input).toMatchObject({
            command: "sh",
            args: ["-c", "scripts/check_rigs.sh hero && echo done"],
            label: "shell command",
          });
          yield* TestClock.adjust("1 minute");
          yield* machine.end(run, 0, "15 checks passed\n");
          const sent = yield* untilSent(watch);
          expect(sends).toHaveLength(1);
          expect(sent).toMatchObject({
            threadId,
            mode: "auto",
            createdBy: "system",
            creationSource: "server",
            commandId: `heavy-run:${id}`,
            messageId: `heavy-run-message:${id}`,
          });
          expect(sent.text).toBe(
            `heavy_run ${id} (scripts/check_rigs.sh hero && echo done) finished with exit code 0: waited 32.0 s, ran 1.0 min, peak 61.0 GB of a 66.0 GB budget.\n\nEnd of its output:\n\`\`\`\n15 checks passed\n\`\`\``,
          );
        }).pipe(Effect.scoped, Effect.provide(serverLayer({ root, machine, sends, watch })));
      }).pipe(Effect.scoped),
  );

  it.effect("fences the output it reports with more backticks than the output holds", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const watch = yield* watching;
      const machine = yield* Machine.make(watch);
      yield* Effect.gen(function* () {
        const pending = yield* call({ command: "make docs" }).pipe(Effect.forkChild);
        const run = yield* untilLaunched(watch);
        yield* TestClock.adjust("31 seconds");
        yield* Fiber.join(pending);
        yield* machine.end(run, 0, "built:\n````md\n```js\nx\n```\n````\n");
        const sent = yield* untilSent(watch);
        expect(sent.text).toContain(
          "End of its output:\n`````\nbuilt:\n````md\n```js\nx\n```\n````\n`````",
        );
      }).pipe(Effect.scoped, Effect.provide(serverLayer({ root, machine, sends: [], watch })));
    }),
  );

  it.effect("hands back the run's id at the deadline even before the queue has answered", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const watch = yield* watching;
      const machine = yield* Machine.make(watch);
      machine.memoryGate = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const pending = yield* call({ command: "make check" }).pipe(Effect.forkChild);
        const id = yield* untilJournal(watch);
        yield* TestClock.adjust("31 seconds");
        expect(structured(yield* Fiber.join(pending))).toMatchObject({ id, status: "waiting" });
      }).pipe(Effect.scoped, Effect.provide(serverLayer({ root, machine, sends: [], watch })));
    }),
  );

  // The call hands off once its budget passes; the run ends on either side of that, or with it
  // a few scheduler turns apart.
  it.effect.each([
    { endsAfter: "29 seconds", turns: 0 },
    ...[0, 1, 4, 12].map((turns) => ({ endsAfter: "30 seconds" as const, turns })),
    { endsAfter: "31 seconds", turns: 0 },
  ] as const)(
    "reports a run that ends as the call hands it off exactly once ($endsAfter, $turns turns)",
    ({ endsAfter, turns }) =>
      Effect.gen(function* () {
        const root = yield* workspace;
        const sends: Array<Sent> = [];
        const watch = yield* watching;
        const machine = yield* Machine.make(watch);
        machine.onLaunch = (run) =>
          Effect.gen(function* () {
            yield* Effect.sleep(endsAfter);
            for (let turn = 0; turn < turns; turn++) yield* Effect.yieldNow;
            yield* machine.end(run, 0);
          });
        yield* Effect.gen(function* () {
          const pending = yield* call({ command: "make render" }).pipe(Effect.forkChild);
          const run = yield* untilLaunched(watch);
          yield* TestClock.adjust("31 seconds");
          const answered = structured(yield* Fiber.join(pending));
          expect(["finished", "running"]).toContain(answered.status);
          // Handed off, it is told to the thread, once its files are gone; answered, never.
          if (answered.status !== "finished") yield* untilSent(watch);
          yield* untilForgotten(watch, run.id);
          expect(sends).toHaveLength(answered.status === "finished" ? 0 : 1);
        }).pipe(Effect.scoped, Effect.provide(serverLayer({ root, machine, sends, watch })));
      }),
  );

  it.effect("cancels only its own run, and tells the thread once how a cancelled run ended", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const sends: Array<Sent> = [];
      const watch = yield* watching;
      const machine = yield* Machine.make(watch);
      yield* Effect.gen(function* () {
        yield* holdMemory(machine, watch, {
          usedBytes: 50 * GiB,
          budgetBytes: 60 * GiB,
          free: 22 * GiB,
        });
        const pending = yield* call({ command: "make check" }).pipe(Effect.forkChild);
        const id = yield* untilJournal(watch);
        yield* TestClock.adjust("31 seconds");
        expect(structured(yield* Fiber.join(pending)).status).toBe("waiting");

        // Another thread's run, which the queue lists, is not this thread's to cancel.
        const refused = yield* call({ cancel: "other1" });
        expect(refused.isError).toBe(true);
        expect(JSON.stringify(refused.content)).toContain("no waiting or running heavy run");

        const cancelled = yield* call({ cancel: id });
        expect(structured(cancelled)).toMatchObject({
          id,
          status: "waiting",
          next: "Cancel requested. T3 sends this run's result to this thread once it has stopped.",
        });
        yield* untilForgotten(watch, id);
        // How it ended goes to the thread, once, and it never ran.
        expect(sends.map((send) => send.text)).toEqual([
          `heavy_run ${id} (make check) was cancelled before it started, after waiting 31.0 s`,
        ]);
        expect([...machine.runs.values()].map((run) => run.id)).toEqual(["other1"]);
      }).pipe(Effect.scoped, Effect.provide(serverLayer({ root, machine, sends, watch })));
    }).pipe(Effect.scoped),
  );

  it.effect("lets a thread in Plan mode, or below Full access, cancel its own run", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const thread: ThreadNow = {};
      const watch = yield* watching;
      const machine = yield* Machine.make(watch);
      yield* Effect.gen(function* () {
        yield* holdMemory(machine, watch, {
          usedBytes: 50 * GiB,
          budgetBytes: 60 * GiB,
          free: 22 * GiB,
        });
        const pending = yield* call({ command: "make check" }).pipe(Effect.forkChild);
        const id = yield* untilJournal(watch);
        yield* TestClock.adjust("31 seconds");
        yield* Fiber.join(pending);
        thread.interactionMode = "plan";
        thread.runtimeMode = "approval-required";
        const cancelled = yield* call({ cancel: id });
        expect(cancelled.isError).toBe(false);
        expect(structured(cancelled)).toMatchObject({ id, status: "waiting" });
        yield* untilForgotten(watch, id);
        // Starting still needs Full access, outside Plan mode.
        expect((yield* call({ command: "make check" })).isError).toBe(true);
      }).pipe(
        Effect.scoped,
        Effect.provide(serverLayer({ root, machine, sends: [], thread, watch })),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("refuses to cancel a run that ended between the look and the cancel", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const watch = yield* watching;
      const machine = yield* Machine.make(watch);
      yield* Effect.gen(function* () {
        const queue = yield* HeavyRunQueue.HeavyRunQueue;
        // This thread's run, which another server of the home follows.
        const ended = yield* Deferred.make<void>();
        yield* queue
          .request({ id: "ended1", holder: threadId, command: "make", args: ["render"] })
          .pipe(
            Stream.runForEach((event) =>
              event.type === "finished" ? Deferred.succeed(ended, undefined) : Effect.void,
            ),
            Effect.forkScoped,
          );
        const run = yield* untilLaunched(watch);
        // It ends just after the cancel's look found it running.
        let looked = false;
        machine.onAlive = (process) => {
          if (looked || process.pid !== run.pid) return Effect.void;
          looked = true;
          return machine.end(run, 0).pipe(Effect.andThen(Deferred.await(ended)));
        };
        const result = yield* call({ cancel: "ended1" });
        expect(looked).toBe(true);
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result.content)).toContain("no waiting or running heavy run");
      }).pipe(Effect.scoped, Effect.provide(serverLayer({ root, machine, sends: [], watch })));
    }).pipe(Effect.scoped),
  );

  it.effect("cancels a waiting run when its call is interrupted", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const sends: Array<Sent> = [];
      const watch = yield* watching;
      const machine = yield* Machine.make(watch);
      yield* Effect.gen(function* () {
        yield* holdMemory(machine, watch, {
          usedBytes: 50 * GiB,
          budgetBytes: 60 * GiB,
          free: 22 * GiB,
        });
        const pending = yield* call({ command: "make check" }).pipe(Effect.forkChild);
        const id = yield* untilJournal(watch);
        yield* TestClock.adjust("5 seconds");
        yield* Fiber.interrupt(pending);
        const { waiting } = yield* (yield* HeavyRunQueue.HeavyRunQueue).status;
        expect(waiting).toEqual([]);
        expect(sends).toEqual([]);
        expect(NodeFS.readdirSync(outputDir(root))).toEqual([]);
        // Gone with its call, it is no longer this thread's to cancel.
        expect((yield* call({ cancel: id })).isError).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(serverLayer({ root, machine, sends, watch })));
    }).pipe(Effect.scoped),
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
      const sends: Array<Sent> = [];
      const watch = yield* watching;
      const machine = yield* Machine.make(watch);
      yield* Effect.gen(function* () {
        const other = yield* holdMemory(machine, watch, {
          usedBytes: 50 * GiB,
          budgetBytes: 60 * GiB,
          free: 22 * GiB,
        });
        const launched = yield* Deferred.make<void>();
        machine.launchGate = launched;
        machine.onLaunch = (run) => machine.end(run, 0);
        const pending = yield* call({ command: "make check" }).pipe(Effect.forkChild);
        const id = yield* untilJournal(watch);
        yield* TestClock.adjust("5 seconds");
        if (leavesFirst) {
          yield* Fiber.interrupt(pending);
          yield* machine.end(other, 0);
          yield* TestClock.adjust("2 seconds");
          expect([...machine.runs.keys()]).toEqual(["heavy/other1"]);
          expect(sends).toEqual([]);
          expect(NodeFS.readdirSync(outputDir(root))).toEqual([]);
          return;
        }
        yield* machine.end(other, 0);
        yield* TestClock.adjust("2 seconds");
        // The queue launches it, without yielding to an interrupt until the launch is done.
        expect((yield* untilLaunched(watch)).id).toBe(id);
        // The call goes while the run is being launched, before anything says it started.
        const left = yield* Fiber.interrupt(pending).pipe(Effect.forkChild);
        yield* Deferred.succeed(launched, undefined);
        yield* Fiber.join(left);
        yield* untilSent(watch);
        expect(sends.map((send) => send.text.split(":")[0])).toEqual([
          `heavy_run ${id} (make check) finished with exit code 0`,
        ]);
        yield* untilForgotten(watch, id);
      }).pipe(Effect.scoped, Effect.provide(serverLayer({ root, machine, sends, watch })));
    }).pipe(Effect.scoped),
  );

  it.effect("checks access again before a waiting run starts, and tells the thread", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const sends: Array<Sent> = [];
      const thread: ThreadNow = {};
      const watch = yield* watching;
      const machine = yield* Machine.make(watch);
      yield* Effect.gen(function* () {
        const other = yield* holdMemory(machine, watch, {
          usedBytes: 50 * GiB,
          budgetBytes: 60 * GiB,
          free: 22 * GiB,
        });
        const pending = yield* call({ command: "make check" }).pipe(Effect.forkChild);
        const id = yield* untilJournal(watch);
        yield* TestClock.adjust("31 seconds");
        yield* Fiber.join(pending);
        thread.interactionMode = "plan";
        yield* machine.end(other, 0);
        yield* TestClock.adjust("2 seconds");
        yield* untilSent(watch);
        expect(sends.map((send) => send.text)).toEqual([
          `heavy_run ${id} (make check) was cancelled before it started, after waiting 32.0 s: heavy_run runs a command, and Plan mode is read-only. Ask the user to leave Plan mode first.`,
        ]);
        expect([...machine.runs.keys()]).toEqual(["heavy/other1"]);
      }).pipe(Effect.scoped, Effect.provide(serverLayer({ root, machine, sends, thread, watch })));
    }).pipe(Effect.scoped),
  );

  it.effect(
    "drops a waiting run whose turn was stopped, and tells the thread nothing, while one that started goes on",
    () =>
      Effect.gen(function* () {
        const root = yield* workspace;
        const sends: Array<Sent> = [];
        const thread: ThreadNow = {};
        const watch = yield* watching;
        const machine = yield* Machine.make(watch);
        yield* Effect.gen(function* () {
          // The first run starts and holds the memory the second needs.
          machine.holding = { unreclaimable: 50 * GiB, current: 50 * GiB };
          const first = yield* call({ command: "make render" }).pipe(Effect.forkChild);
          const running = yield* untilLaunched(watch);
          machine.available = 22 * GiB;
          const second = yield* call({ command: "make check" }).pipe(Effect.forkChild);
          const waiting = yield* untilJournal(watch, [running.id]);
          yield* TestClock.adjust("31 seconds");
          expect(structured(yield* Fiber.join(first)).status).toBe("running");
          expect(structured(yield* Fiber.join(second)).status).toBe("waiting");
          // The watcher looks, reading only the thread, before the clock's move returns.
          yield* TestClock.adjust("30 seconds");
          thread.stopped = true;
          yield* TestClock.adjust("30 seconds");
          yield* untilForgotten(watch, waiting);
          expect(sends).toEqual([]);
          // Only while it waits: the one that has started goes on, and reports.
          yield* machine.end(running, 0);
          yield* TestClock.adjust("1 second");
          yield* untilForgotten(watch, running.id);
          expect(sends.map((send) => send.text.split(":")[0])).toEqual([
            `heavy_run ${running.id} (make render) finished with exit code 0`,
          ]);
        }).pipe(
          Effect.scoped,
          Effect.provide(serverLayer({ root, machine, sends, thread, watch })),
        );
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
      told: ["was cancelled before it started, after waiting 32.0 s"],
    },
  ])("asks at admission whether the run's turn was $name", ({ stopped, unreadable, told }) =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const sends: Array<Sent> = [];
      const thread: ThreadNow = {};
      const watch = yield* watching;
      const machine = yield* Machine.make(watch);
      yield* Effect.gen(function* () {
        const other = yield* holdMemory(machine, watch, {
          usedBytes: 50 * GiB,
          budgetBytes: 60 * GiB,
          free: 22 * GiB,
        });
        machine.onLaunch = (run) => machine.end(run, 0);
        const pending = yield* call({ command: "make check" }).pipe(Effect.forkChild);
        const id = yield* untilJournal(watch);
        yield* TestClock.adjust("31 seconds");
        yield* Fiber.join(pending);
        // Stopped, or over, before the watcher's next look: admission still sees it.
        thread.stopped = stopped;
        thread.unreadableRecords = unreadable;
        yield* machine.end(other, 0);
        yield* TestClock.adjust("2 seconds");
        // Each failed read is tried again a moment later, within the admission deadline.
        for (let read = 0; read < unreadable; read++) {
          yield* until(watch, (seen) => (seen.kind === "unreadable" ? true : undefined));
          yield* TestClock.adjust("4 seconds");
        }
        yield* untilForgotten(watch, id);
        expect(sends.map((send) => send.text.split(":")[0])).toEqual(
          told.map((ending) => `heavy_run ${id} (make check) ${ending}`),
        );
        expect(machine.runs.size - 1).toBe(stopped || unreadable > 4 ? 0 : 1);
      }).pipe(Effect.scoped, Effect.provide(serverLayer({ root, machine, sends, thread, watch })));
    }).pipe(Effect.scoped),
  );

  it.effect("stops a running run once its thread is archived, and tells it nothing", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const sends: Array<Sent> = [];
      const thread: ThreadNow = {};
      const watch = yield* watching;
      const machine = yield* Machine.make(watch);
      yield* Effect.gen(function* () {
        const pending = yield* call({ command: "make render" }).pipe(Effect.forkChild);
        const run = yield* untilLaunched(watch);
        yield* TestClock.adjust("31 seconds");
        expect(structured(yield* Fiber.join(pending)).status).toBe("running");
        expect(yield* Deferred.isDone(run.exit)).toBe(false);
        thread.archived = true;
        yield* TestClock.adjust("30 seconds");
        expect(yield* Deferred.await(run.exit)).toBe(143);
        // An archived thread takes no messages: its files go untold.
        yield* untilForgotten(watch, run.id);
        expect(sends).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(serverLayer({ root, machine, sends, thread, watch })));
    }),
  );

  it.effect("says on one plain line that it has no queue, and runs nothing unqueued", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const machine = yield* Machine.make();
      const refused = yield* call({ command: "make check" }).pipe(
        Effect.scoped,
        Effect.provide(serverWithoutQueue({ root, machine, sends: [] })),
      );
      expect(refused.isError).toBe(true);
      const said = refused.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
      expect(said.join("")).toContain("has no heavy-run queue");
      expect(said.join("")).not.toMatch(/\n|\s{2}|at \w+ \(/);
      expect(machine.runs.size).toBe(0);
    }).pipe(Effect.scoped),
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
      const machine = yield* Machine.make();
      const refused = yield* call({ command: "make check", ...args }).pipe(
        Effect.scoped,
        Effect.provide(serverLayer({ root, machine, sends: [], thread: { ...thread } })),
      );
      expect(refused.isError).toBe(true);
      if (refusal !== undefined) expect(JSON.stringify(refused.content)).toContain(refusal);
      expect(machine.runs.size).toBe(0);
    }).pipe(Effect.scoped),
  );
});

/**
 * A server of this home (`pid`) that started `command` and stopped while it ran, as T3 does on
 * a restart: the run goes on, with its journal, its claim and its queue row; the server is gone.
 */
const leftRunning = (input: {
  readonly root: string;
  readonly machine: Machine;
  readonly watch: Watch;
  readonly pid: number;
  readonly command: string;
  /** The server stays alive, only its follower gone, as when another server of the home runs. */
  readonly alive?: boolean;
}) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(
      serverLayer({
        root: input.root,
        machine: input.machine,
        pid: input.pid,
        sends: [],
        watch: input.watch,
      }),
    );
    const pending = yield* call({ command: input.command }).pipe(
      Effect.provide(context),
      Effect.forkChild,
    );
    const run = yield* untilLaunched(input.watch);
    yield* TestClock.adjust("31 seconds");
    expect(structured(yield* Fiber.join(pending)).status).toBe("running");
    return run;
  }).pipe(
    Effect.scoped,
    Effect.tap(() =>
      Effect.sync(() => {
        if (input.alive !== true) input.machine.dead.add(input.pid);
      }),
    ),
  );

/** A journal as a server of a home leaves it beside the queue. */
const writeJournal = (root: string, journal: { readonly id: string } & Record<string, unknown>) => {
  NodeFS.mkdirSync(outputDir(root), { recursive: true });
  NodeFS.writeFileSync(
    filesOf(root, journal.id).journal,
    JSON.stringify({ threadId, shownAs: `job ${journal.id}`, ...journal }),
  );
};

/** Another process holds one of the queue's files, so every use of it is busy until unlocked. */
const lockFile = (file: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const db = new NodeSqlite.DatabaseSync(file, { timeout: 0 });
      db.exec("BEGIN EXCLUSIVE");
      let open = true;
      return Effect.sync(() => {
        if (!open) return;
        open = false;
        db.exec("ROLLBACK");
        db.close();
      });
    }),
    (unlock) => unlock,
  );

type Adopted = Parameters<HeavyRunQueue.HeavyRunQueue["Service"]["adopt"]>[0];

describe("heavy runs after a restart", () => {
  it.effect("reports this home's runs from before a restart, and leaves other homes' alone", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const home = yield* homeStateDir(root);
      const watch = yield* watching;
      const machine = yield* Machine.make(watch);
      // Still running when its server stopped: the queue adopts it.
      const adopted = yield* leftRunning({ root, machine, watch, pid: 8, command: "make rig" });
      // Ended while no server was up: only its files are left.
      // Its row was swept by another home, so its times come from its journal and exit file.
      writeJournal(root, { id: "ended", home, askedAt: 1_000, startedAt: 3_000 });
      NodeFS.writeFileSync(filesOf(root, "ended").exit, "4\n");
      NodeFS.utimesSync(filesOf(root, "ended").exit, 63, 63);
      NodeFS.writeFileSync(filesOf(root, "ended").output, "it failed\n");
      // Swept too, after its owner saw it hold 3 GB.
      writeJournal(root, { id: "measured", home, budgetBytes: 4 * GiB, peakBytes: 3 * GiB });
      NodeFS.writeFileSync(filesOf(root, "measured").exit, "0\n");
      // Left neither a row nor an exit code.
      writeJournal(root, { id: "lost", home });
      // Another T3 home's run, a home that still exists.
      const elsewhere = NodePath.join(root, "other-home");
      NodeFS.mkdirSync(elsewhere);
      writeJournal(root, { id: "theirs", home: elsewhere });

      const sends: Array<Sent> = [];
      yield* Effect.gen(function* () {
        yield* machine.end(adopted, 0, "rig done\n");
        yield* TestClock.adjust("1 second");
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
      }).pipe(Effect.scoped, Effect.provide(serverLayer({ root, machine, sends, watch })));

      expect(new Map(sends.map((send) => [String(send.commandId), send.text]))).toEqual(
        new Map([
          [
            `heavy-run:${adopted.id}`,
            `heavy_run ${adopted.id} (make rig) finished with exit code 0: waited 0.0 s, ran 32.0 s, peak 2.0 GB of a 4.0 GB budget.\n\nEnd of its output:\n\`\`\`\nrig done\n\`\`\``,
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
      expect(NodeFS.readdirSync(outputDir(root))).toEqual(["theirs.json"]);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves a live server's runs to it, and only one of two starting servers adopts", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const home = yield* homeStateDir(root);
      const watch = yield* watching;
      const machine = yield* Machine.make(watch);
      // Another server of the home still follows this one; this one's server died.
      const live = yield* leftRunning({
        root,
        machine,
        watch,
        pid: 7,
        command: "make live",
        alive: true,
      });
      const orphan = yield* leftRunning({ root, machine, watch, pid: 8, command: "make orphan" });
      expect(home).toBe(
        JSON.parse(NodeFS.readFileSync(filesOf(root, live.id).journal, "utf8")).home,
      );
      // Two servers of the home start at once.
      const adopted: Record<number, Array<Adopted>> = { 1: [], 2: [] };
      const server = (pid: number) =>
        Layer.build(serverLayer({ root, machine, pid, sends: [], adopted: adopted[pid]!, watch }));
      yield* Effect.all([server(1), server(2)], { concurrency: "unbounded" });
      expect([...adopted[1]!, ...adopted[2]!].map((run) => run.id)).toEqual([orphan.id]);
      expect(NodeFS.readdirSync(outputDir(root)).toSorted()).toEqual(
        [`${live.id}.json`, `${live.id}.log`, `${orphan.id}.json`, `${orphan.id}.log`].toSorted(),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("adopts a run once when a second server read it before the first took it", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const watch = yield* watching;
      const machine = yield* Machine.make(watch);
      const orphan = yield* leftRunning({ root, machine, watch, pid: 8, command: "make orphan" });
      const adopted: Record<number, Array<Adopted>> = { 1: [], 2: [] };
      const reached = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      // The second server reads the journal, its owner dead, and stops there.
      const second = yield* Layer.build(
        serverLayer({
          root,
          machine,
          pid: 2,
          sends: [],
          adopted: adopted[2]!,
          pause: { op: "read", name: `${orphan.id}.json`, reached, resume },
        }),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(reached);
      // The first takes it meanwhile, then the second goes on from what it read.
      yield* Layer.build(serverLayer({ root, machine, pid: 1, sends: [], adopted: adopted[1]! }));
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(second);
      expect(adopted[1]!.map((run) => run.id)).toEqual([orphan.id]);
      expect(adopted[2]).toEqual([]);
    }).pipe(Effect.scoped),
  );

  // Each server is built on its own: one built inside another's context would share its services.
  it.effect("leaves a run to its live server between publishing its journal and queueing it", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const sends: Array<Sent> = [];
      const watch = yield* watching;
      const machine = yield* Machine.make(watch);
      machine.onLaunch = (run) => machine.end(run, 7);
      const reached = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      // Its journal is in place; the queue has no row for it until told to go on.
      const first = yield* Layer.build(
        serverLayer({
          root,
          machine,
          pid: 1,
          sends,
          watch,
          pause: { op: "rename", name: ".json", reached, resume },
        }),
      );
      const pending = yield* call({ command: "make render" }).pipe(
        Effect.provide(first),
        Effect.forkChild,
      );
      yield* Deferred.await(reached);
      // A second live server of the home starts, and finds the journal.
      const adopted: Array<Adopted> = [];
      yield* Layer.build(serverLayer({ root, machine, pid: 2, sends, adopted }));
      expect(adopted).toEqual([]);
      yield* Deferred.succeed(resume, undefined);
      const result = yield* Fiber.join(pending);
      expect(structured(result)).toMatchObject({ status: "finished", exitCode: 7 });
      expect(sends).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves a run to its live server between its end and its report landing", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const sends: Array<Sent> = [];
      const watch = yield* watching;
      const machine = yield* Machine.make(watch);
      const sending = yield* Deferred.make<void>();
      const land = yield* Deferred.make<void>();
      // Its report waits to land, its queue row already gone.
      const answer = () =>
        Deferred.succeed(sending, undefined).pipe(Effect.andThen(Deferred.await(land)));
      const first = yield* Layer.build(
        serverLayer({ root, machine, pid: 1, sends, watch, answer }),
      );
      const pending = yield* call({ command: "make render" }).pipe(
        Effect.provide(first),
        Effect.forkChild,
      );
      const run = yield* untilLaunched(watch);
      yield* TestClock.adjust("31 seconds");
      expect(structured(yield* Fiber.join(pending))).toMatchObject({
        id: run.id,
        status: "running",
      });
      yield* machine.end(run, 7);
      yield* TestClock.adjust("1 second");
      yield* Deferred.await(sending);
      const adopted: Array<Adopted> = [];
      yield* Layer.build(serverLayer({ root, machine, pid: 2, sends, adopted }));
      yield* Deferred.succeed(land, undefined);
      yield* untilForgotten(watch, run.id);
      expect(adopted).toEqual([]);
      expect(sends).toHaveLength(1);
      expect(sends[0]!.text).toContain("finished with exit code 7");
    }).pipe(Effect.scoped),
  );

  it.effect("acts on a journal read again once claimed, not on the copy read before", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const sends: Array<Sent> = [];
      const watch = yield* watching;
      const machine = yield* Machine.make(watch);
      const first = yield* Layer.build(serverLayer({ root, machine, pid: 1, sends, watch }));
      const pending = yield* call({ command: "make render" }).pipe(
        Effect.provide(first),
        Effect.forkChild,
      );
      const run = yield* untilLaunched(watch);
      // A second server reads the journal, then stops there while the run ends and is told.
      const reached = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const adopted: Array<Adopted> = [];
      const second = yield* Layer.build(
        serverLayer({
          root,
          machine,
          pid: 2,
          sends,
          adopted,
          pause: { op: "read", name: `${run.id}.json`, reached, resume },
        }),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(reached);
      yield* machine.end(run, 7);
      yield* TestClock.adjust("1 second");
      expect(structured(yield* Fiber.join(pending))).toMatchObject({ exitCode: 7 });
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(second);
      expect(adopted).toEqual([]);
      expect(sends).toEqual([]);
      expect(NodeFS.readdirSync(outputDir(root))).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves a run for the next look when the queue can't be read to adopt it", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const home = yield* homeStateDir(root);
      const machine = yield* Machine.make();
      writeJournal(root, { id: "orphan", home });
      NodeFS.writeFileSync(filesOf(root, "orphan").output, "rig done\n");
      NodeFS.writeFileSync(filesOf(root, "orphan").exit, "0\n");
      const queue = yield* Layer.build(layerQueueAlone(root, machine, 1));
      const sends: Array<Sent> = [];
      const watch = yield* watching;
      const adopted: Array<Adopted> = [];
      // Claimed and read again, the queue's file is locked before the queue is asked for it.
      const reached = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const building = yield* Layer.build(
        serverLayer({
          root,
          machine,
          sends,
          watch,
          adopted,
          queue: Layer.succeedContext(queue),
          pause: { op: "read", name: "orphan.json", nth: 2, reached, resume },
        }),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(reached);
      const unlock = yield* lockFile(NodePath.join(queueDir(root), "queue.sqlite"));
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(building);
      // Busy past the queue's deadline: the look gives the run up, and says nothing.
      yield* TestClock.adjust("6 seconds");
      expect(adopted.map((run) => run.id)).toEqual(["orphan"]);
      yield* unlock;
      expect(sends).toEqual([]);
      expect(NodeFS.readdirSync(outputDir(root)).toSorted()).toEqual([
        "orphan.exit",
        "orphan.json",
        "orphan.log",
      ]);
      // The next look, a minute on, adopts and reports it.
      yield* TestClock.adjust("61 seconds");
      yield* until(watch, (seen) => (seen.kind === "adopted" ? true : undefined));
      yield* untilForgotten(watch, "orphan");
      expect(adopted.map((run) => run.id)).toEqual(["orphan", "orphan"]);
      expect(sends.map((send) => send.text.split(":")[0])).toEqual([
        "heavy_run orphan (job orphan) finished with exit code 0",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("adopts nothing whose claim couldn't be written", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const home = yield* homeStateDir(root);
      const machine = yield* Machine.make();
      writeJournal(root, { id: "orphan", home });
      NodeFS.writeFileSync(filesOf(root, "orphan").exit, "0\n");
      const queue = yield* Layer.build(layerQueueAlone(root, machine, 1));
      // Its folder turns read-only once the queue is open: a claim's write has nowhere to journal.
      yield* Effect.acquireRelease(
        Effect.sync(() => NodeFS.chmodSync(queueDir(root), 0o500)),
        () => Effect.sync(() => NodeFS.chmodSync(queueDir(root), 0o700)),
      );
      const sends: Array<Sent> = [];
      const adopted: Array<Adopted> = [];
      yield* Layer.build(
        serverLayer({ root, machine, sends, adopted, queue: Layer.succeedContext(queue) }),
      );
      expect(adopted).toEqual([]);
      expect(sends).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("takes a run whose server dies while it runs, without a restart", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const watch = yield* watching;
      const machine = yield* Machine.make(watch);
      // Another server of the home started it, and is alive when this one starts.
      const theirs = yield* leftRunning({
        root,
        machine,
        watch,
        pid: 7,
        command: "make theirs",
        alive: true,
      });
      const sends: Array<Sent> = [];
      const adopted: Array<Adopted> = [];
      yield* Effect.gen(function* () {
        expect(adopted).toEqual([]);
        // It dies; the next look, a minute on, takes the run, and reports it once it ends.
        machine.dead.add(7);
        yield* TestClock.adjust("61 seconds");
        yield* until(watch, (seen) => (seen.kind === "adopted" ? true : undefined));
        expect(adopted.map((run) => run.id)).toEqual([theirs.id]);
        yield* machine.end(theirs, 0);
        yield* TestClock.adjust("1 second");
        yield* untilForgotten(watch, theirs.id);
        expect(sends.map((send) => send.text.split(":")[0])).toEqual([
          `heavy_run ${theirs.id} (make theirs) finished with exit code 0`,
        ]);
      }).pipe(Effect.scoped, Effect.provide(serverLayer({ root, machine, sends, adopted, watch })));
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the most a run held in its journal, and hands it to the run's adopter", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const watch = yield* watching;
      const machine = yield* Machine.make(watch);
      // The first server sees the run hold 12 GB, then stops while it runs.
      machine.holding = { unreclaimable: 12 * GiB, current: 12 * GiB };
      const run = yield* leftRunning({
        root,
        machine,
        watch,
        pid: 1,
        command: "python3 scripts/render.py",
      });
      const jobKey = jobKeyOf(threadId, NodePath.join(root, "scripts", "render.py"));
      expect(JSON.parse(NodeFS.readFileSync(filesOf(root, run.id).journal, "utf8"))).toMatchObject({
        peakBytes: 12 * GiB,
        jobKey,
      });
      // The next server of the home resumes from it.
      const adopted: Array<Adopted> = [];
      yield* Layer.build(serverLayer({ root, machine, pid: 2, sends: [], adopted }));
      // With what a swept run needs to have its peak learned.
      expect(adopted.map((input) => [input.peakBytes, input.facts?.jobKey])).toEqual([
        [12 * GiB, jobKey],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("never learns a peak an adopter first saw, through two restarts in a row", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const watch = yield* watching;
      const machine = yield* Machine.make(watch);
      // Its server died before it saw the run hold anything.
      machine.holding = {};
      const run = yield* leftRunning({ root, machine, watch, pid: 8, command: "make orphan" });
      run.memory = { unreclaimable: 1 * GiB, current: 1 * GiB };
      // The first adopter sees it hold 1 GiB, then its server stops too.
      const first: Array<Adopted> = [];
      yield* untilFile(watch, "rename", `${run.id}.json`).pipe(
        Effect.scoped,
        Effect.provide(serverLayer({ root, machine, pid: 1, sends: [], adopted: first, watch })),
      );
      machine.dead.add(1);
      const second: Array<Adopted> = [];
      yield* Layer.build(serverLayer({ root, machine, pid: 2, sends: [], adopted: second }));
      expect([...first, ...second].map((input) => [input.peakBytes, input.partialPeak])).toEqual([
        [undefined, true],
        [1 * GiB, true],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { name: "is dropped once the turn that asked was stopped, unless it ran", stopped: true },
    { name: "still reaches a turn that ended normally", stopped: false },
  ])("a report found at a start $name", ({ stopped }) =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const home = yield* homeStateDir(root);
      const machine = yield* Machine.make();
      // One ran, ended and was kept to tell; one waited when T3 stopped, and left nothing.
      // A run that started reports as it would have without the restart.
      writeJournal(root, {
        id: "told",
        home,
        turn: "run-1",
        report: "heavy_run told (job told) finished with exit code 0.",
        startedAt: 2_000,
        ran: true,
      });
      writeJournal(root, { id: "waited", home, turn: "run-1", askedAt: 1_000 });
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
      }).pipe(
        Effect.scoped,
        Effect.provide(serverLayer({ root, machine, sends, watch, thread: { stopped } })),
      );
      expect(sends.map((send) => String(send.commandId)).toSorted()).toEqual(
        stopped ? ["heavy-run:told"] : ["heavy-run:told", "heavy-run:waited"],
      );
      expect(NodeFS.readdirSync(outputDir(root))).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { name: "says nothing once its turn is stopped between tries", unreadable: 0 },
    { name: "tries again when its turn's stop record can't be read", unreadable: 1 },
  ])("a recovered report of a run that never started $name", ({ unreadable }) =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const home = yield* homeStateDir(root);
      const machine = yield* Machine.make();
      writeJournal(root, {
        id: "dropped",
        home,
        turn: "run-1",
        report: "heavy_run dropped (job dropped) was cancelled before it started.",
        ran: false,
      });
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
      }).pipe(
        Effect.scoped,
        Effect.provide(serverLayer({ root, machine, sends, answer, thread, watch })),
      );
      // Stopped: only the try before the stop. Unreadable: the one try after the failed read.
      expect(sends).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "clears journals whose home is gone or that are over a week old, and no others, nor any whose run is still queued",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const root = yield* workspace;
        const home = yield* homeStateDir(root);
        const watch = yield* watching;
        const machine = yield* Machine.make(watch);
        const eightDaysAgo = (now - 8 * 24 * 60 * 60_000) / 1000;
        const journal = (id: string, of: string, options: { ended?: boolean; old?: boolean }) => {
          writeJournal(root, {
            id,
            home: of,
            ...(options.ended === true ? { report: "done" } : {}),
          });
          if (options.ended === true) {
            NodeFS.writeFileSync(filesOf(root, id).output, "output\n");
            NodeFS.writeFileSync(filesOf(root, id).exit, "0\n");
          }
          if (options.old === true) {
            NodeFS.utimesSync(filesOf(root, id).journal, eightDaysAgo, eightDaysAgo);
          }
        };
        // Still queued, running on after the server that started them died.
        yield* Effect.gen(function* () {
          const queue = yield* HeavyRunQueue.HeavyRunQueue;
          for (const id of ["queued-orphaned", "queued-old"]) {
            const { exit, output } = filesOf(root, id);
            NodeFS.mkdirSync(outputDir(root), { recursive: true });
            yield* queue
              .request({
                id,
                holder: threadId,
                command: "make",
                args: [id],
                detached: { exit, output },
              })
              .pipe(Stream.runDrain, Effect.ignore, Effect.forkScoped);
            yield* untilLaunched(watch);
          }
        }).pipe(Effect.scoped, Effect.provide(layerQueueAlone(root, machine, 8)));
        machine.dead.add(8);
        const deleted = NodePath.join(root, "deleted-home");
        journal("orphaned", deleted, { ended: true });
        journal("old", home, { ended: true, old: true });
        // Another home that still exists keeps its own.
        journal("theirs", root, { ended: true });
        // Still queued: one stays followed and cancellable, and this home's is adopted.
        journal("queued-orphaned", deleted, {});
        journal("queued-old", home, { old: true });
        const adopted: Array<Adopted> = [];
        yield* Layer.build(serverLayer({ root, machine, sends: [], adopted }));
        expect(adopted.map((run) => run.id)).toEqual(["queued-old"]);
        expect(NodeFS.readdirSync(outputDir(root)).toSorted()).toEqual([
          "queued-old.json",
          "queued-old.log",
          "queued-orphaned.json",
          "queued-orphaned.log",
          "theirs.exit",
          "theirs.json",
          "theirs.log",
        ]);
      }).pipe(Effect.scoped),
  );

  // An ambiguous failure may follow an accepted send, so only a confirmed rejection moves on.
  it.effect.each([
    { name: "an ambiguous failure, with the same ids", confirmed: false },
    { name: "a confirmed rejection, under a fresh id", confirmed: true },
  ])("reports again after $name", ({ confirmed }) =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const sends: Array<Sent> = [];
      const watch = yield* watching;
      const machine = yield* Machine.make(watch);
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
        const run = yield* untilLaunched(watch);
        yield* TestClock.adjust("31 seconds");
        yield* Fiber.join(pending);
        yield* machine.end(run, 0);
        yield* TestClock.adjust("1 second");
        const id = run.id;
        // An ambiguous failure: the retry waits with no file work first.
        yield* untilSent(watch);
        yield* TestClock.adjust("2 seconds");
        yield* untilSent(watch);
        // A confirmed rejection rewrites the journal before the next try waits.
        if (confirmed) {
          yield* untilFile(watch, "rename", `${id}.json`);
          expect(JSON.parse(NodeFS.readFileSync(filesOf(root, id).journal, "utf8"))).toMatchObject({
            attempt: 1,
          });
          yield* TestClock.adjust("4 seconds");
        }
        yield* untilForgotten(watch, id);
        expect(sends.map((send) => String(send.commandId))).toEqual(
          confirmed
            ? [`heavy-run:${id}`, `heavy-run:${id}`, `heavy-run:${id}:1`]
            : [`heavy-run:${id}`, `heavy-run:${id}`],
        );
        expect(new Set(sends.map((send) => send.text)).size).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(serverLayer({ root, machine, sends, answer, watch })));
    }),
  );

  it.effect("moves to a fresh id only once the journal keeps it", () =>
    Effect.gen(function* () {
      const root = yield* workspace;
      const home = yield* homeStateDir(root);
      const machine = yield* Machine.make();
      writeJournal(root, { id: "stuck", home, report: "done", attempt: 1 });
      // The journal can't be rewritten: a folder stands where its new copy would go.
      NodeFS.mkdirSync(`${filesOf(root, "stuck").journal}.part`);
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
      }).pipe(Effect.scoped, Effect.provide(serverLayer({ root, machine, sends, answer, watch })));
      expect(new Set(sends.map((send) => String(send.commandId)))).toEqual(
        new Set(["heavy-run:stuck:1"]),
      );
      expect(JSON.parse(NodeFS.readFileSync(filesOf(root, "stuck").journal, "utf8"))).toMatchObject(
        { attempt: 1, report: "done" },
      );
    }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps a report the thread couldn't take, and the next start sends it once, after readiness",
    () =>
      Effect.gen(function* () {
        const root = yield* workspace;
        const home = yield* homeStateDir(root);
        const machine = yield* Machine.make();
        // A server reported once under `:1`, was rejected again, and stopped.
        writeJournal(root, {
          id: "kept",
          home,
          report: "heavy_run kept (job kept) finished with exit code 0.",
          attempt: 1,
        });
        NodeFS.writeFileSync(filesOf(root, "kept").output, "done\n");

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
          Effect.scoped,
          Effect.provide(
            serverLayer({ root, machine, sends: failing, failingSends: 100, watch: first }),
          ),
        );
        expect(NodeFS.readdirSync(outputDir(root)).toSorted()).toEqual(["kept.json", "kept.log"]);

        const sends: Array<Sent> = [];
        const gate = yield* ServerRuntimeStartup.makeCommandGate;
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
          yield* gate.signalCommandReady;
          yield* untilSent(watch);
          yield* untilFile(watch, "rename", "kept.json");
          expect(
            JSON.parse(NodeFS.readFileSync(filesOf(root, "kept").journal, "utf8")),
          ).toMatchObject({ attempt: 2 });
          yield* TestClock.adjust("2 seconds");
          yield* untilForgotten(watch, "kept");
        }).pipe(
          Effect.scoped,
          Effect.provide(
            serverLayer({
              root,
              machine,
              sends,
              answer,
              watch,
              startup: startupFrom(gate, readyAsked),
            }),
          ),
        );
        expect(sends.map((send) => [String(send.commandId), send.text])).toEqual([
          ["heavy-run:kept:1", "heavy_run kept (job kept) finished with exit code 0."],
          ["heavy-run:kept:2", "heavy_run kept (job kept) finished with exit code 0."],
        ]);
      }).pipe(Effect.scoped),
  );
});
