// @effect-diagnostics nodeBuiltinImport:off -- Checks for a systemd user manager before the suite runs, and makes real folders.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Deferred from "effect/Deferred";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../config.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import type * as ThreadManagementTypes from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { agentSliceMemoryLimits } from "../process/agentScope.ts";
import * as AgentHeavyRuns from "./AgentHeavyRuns.ts";
import * as HeavyRunHost from "./HeavyRunHost.ts";
import * as HeavyRunQueue from "./HeavyRunQueue.ts";
import { cleanUpSlices, removeSlice, testSlice, userScopes } from "./realScopes.testkit.ts";
import { watchedFiles } from "./watchedFiles.testkit.ts";

const threadId = ThreadId.make("thread-heavy-run-restart");

const systemPath = process.env.PATH ?? "";

const TEST_SLICE = testSlice("agentruns");
const LIMITS_SLICE = testSlice("limits");
cleanUpSlices(TEST_SLICE, LIMITS_SLICE);
const hostOn = (slice: string, env: NodeJS.ProcessEnv = {}) =>
  HeavyRunHost.layer.pipe(
    Layer.provide(
      Layer.succeed(HostProcess.Environment, {
        ...process.env,
        T3CODE_HEAVY_RUN_SLICE: slice,
        ...env,
      }),
    ),
  );

const folders = Effect.acquireRelease(
  Effect.sync(() =>
    NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-heavy-restart-"))),
  ),
  (root) => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
);

/**
 * One T3 server of one home: the real queue and host, the thread and its messages faked.
 * `agentBin` is T3's folder of commands for agents, such as its `blender` shim.
 */
const server = (
  root: string,
  sends: Array<ThreadManagementTypes.ThreadManagementSendInput>,
  agentBin?: string,
  /** Told of each journal this server removes, once it is gone. */
  forgotten?: Queue.Queue<string>,
  host: ReturnType<typeof hostOn> = hostOn(TEST_SLICE),
) =>
  AgentHeavyRuns.layer.pipe(
    Layer.provideMerge(
      HeavyRunQueue.layer({
        stateDir: NodePath.join(root, "queue"),
        floorBytes: 0,
        unmeasuredBytes: 1024 ** 2,
      }).pipe(Layer.provide(host), Layer.provide(SecureRandom.layerWebCrypto)),
    ),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (id) => Effect.succeed({ ...liveThreadShell(id), worktreePath: root }),
          // No turn is ever stopped here.
          getThreadRecords: () => Effect.succeed({ turnItems: [] } as never),
          // The test reads only what was sent, not what a landed send returns.
          sendToThread: (send) =>
            Effect.sync(() => {
              sends.push(send);
              return {} as ThreadManagementTypes.ThreadManagementSendResult;
            }),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(ServerSettings.ServerSettingsService)({ managedPolicy: undefined }),
        ServerConfig.layerTest(root, NodePath.join(root, "home")),
        SecureRandom.layerWebCrypto,
        Layer.succeed(AgentScope, {
          ...AgentScope.defaultValue(),
          agentBin: Effect.succeed(agentBin),
        }),
      ),
    ),
    Layer.provideMerge(
      forgotten === undefined
        ? Layer.empty
        : watchedFiles((op, path) =>
            op === "remove" && path.endsWith(".json")
              ? Queue.offer(forgotten, NodePath.basename(path, ".json"))
              : Effect.void,
          ),
    ),
    Layer.provideMerge(NodeServices.layer),
  );

/**
 * A real process's file, such as the log its wrapper opens or the exit code it leaves, within
 * `seconds`. Only for what a process outside the test writes: what T3 does is waited on.
 */
const eventually = (check: () => boolean, seconds = 30) =>
  Effect.promise(() => expect.poll(check, { timeout: seconds * 1000 }).toBe(true)).pipe(
    Effect.as(true),
  );

/** What T3 does in reply to a real process, such as reporting it once it ends, within `seconds`. */
const within = <A, E, R>(seconds: number, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.timeoutOrElse({
      duration: `${seconds} seconds`,
      orElse: () => Effect.die(`not done within ${seconds} s`),
    }),
  );

it.live.skipIf(!userScopes)(
  "a tool run outlives its server, and the next server of its home reports it once",
  () =>
    Effect.gen(function* () {
      const root = yield* folders;
      const sends: Array<ThreadManagementTypes.ThreadManagementSendInput> = [];

      // The first server starts a run longer than a call's budget, hands it to the thread, and
      // stops while it runs.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(server(root, sends));
          const runs = Context.get(context, AgentHeavyRuns.AgentHeavyRuns);
          const handed = yield* runs.run({ threadId, command: "sleep 35; echo survived; exit 5" });
          expect(handed.status).toBe("running");
        }),
      );
      expect(sends).toEqual([]);

      // The next server adopts it and reports it once the command has really ended: its files
      // go once the thread has the report. The run sleeps 35 s, so this waits up to 60 s.
      const forgotten = yield* Queue.unbounded<string>();
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(server(root, sends, undefined, forgotten));
          yield* within(60, Queue.take(forgotten));
        }),
      );
      expect(sends).toHaveLength(1);
      // Adopted, it also has its times and peak; reported from its files alone, only these.
      expect(sends[0]!.text).toMatch(/finished with exit code 5\b/);
      expect(sends[0]!.text).toContain("survived");
      expect(NodeFS.readdirSync(NodePath.join(root, "queue", "output"))).toEqual([]);
    }),
);

/** A server of another process on a machine it finds without scopes, such as a sandboxed one. */
const scopelessHost = Layer.effect(
  HeavyRunHost.HeavyRunHost,
  Effect.gen(function* () {
    const host = yield* HeavyRunHost.HeavyRunHost;
    return HeavyRunHost.HeavyRunHost.of({
      ...host,
      scopes: false,
      self: { pid: 1, startTime: "scope-less" },
    });
  }),
).pipe(Layer.provide(hostOn(TEST_SLICE)));

it.live.skipIf(!userScopes)(
  "a server without scopes never takes or removes a run its live server holds",
  () =>
    Effect.gen(function* () {
      const root = yield* folders;
      const sends: Array<ThreadManagementTypes.ThreadManagementSendInput> = [];
      const runs = Context.get(
        yield* Layer.build(server(root, sends)),
        AgentHeavyRuns.AgentHeavyRuns,
      );
      const go = NodePath.join(root, "go");
      const call = yield* runs
        .run({
          threadId,
          command: `sh -c 'echo started; while [ ! -e ${go} ]; do sleep 0.1; done; echo done'`,
        })
        .pipe(Effect.forkChild);
      const output = NodePath.join(root, "queue", "output");
      const log = () =>
        NodeFS.existsSync(output)
          ? NodeFS.readdirSync(output).find((name) => name.endsWith(".log"))
          : undefined;
      yield* eventually(
        () =>
          log() !== undefined &&
          NodeFS.readFileSync(NodePath.join(output, log()!), "utf8").includes("started"),
        20,
      );
      const id = log()!.replace(/\.log$/, "");
      // Another server of the home starts without scopes while the run goes on.
      yield* Layer.build(server(root, sends, undefined, undefined, scopelessHost));
      expect(NodeFS.readdirSync(output).toSorted()).toEqual([`${id}.json`, `${id}.log`]);
      NodeFS.writeFileSync(go, "");
      const ended = yield* within(30, Fiber.join(call));
      expect(ended).toMatchObject({ id, status: "finished", exitCode: 0 });
      expect(ended.output).toContain("done");
      expect(sends).toEqual([]);
    }).pipe(Effect.scoped),
);

/** The last record in a queue's run log. */
const lastRecord = (root: string) =>
  JSON.parse(
    NodeFS.readFileSync(NodePath.join(root, "queue", "runs.jsonl"), "utf8")
      .trim()
      .split("\n")
      .at(-1)!,
  ) as { readonly outcome: string; readonly exitCode: number | null };

it.live.skipIf(!userScopes)(
  "cancelling a started tool run ends it as cancelled with exit code 143, and records it",
  () =>
    Effect.gen(function* () {
      const root = yield* folders;
      const sends: Array<ThreadManagementTypes.ThreadManagementSendInput> = [];
      yield* Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(server(root, sends));
          const runs = Context.get(context, AgentHeavyRuns.AgentHeavyRuns);
          const call = yield* runs.run({ threadId, command: "sleep 60" }).pipe(Effect.forkChild);
          const output = NodePath.join(root, "queue", "output");
          const logs = () =>
            NodeFS.existsSync(output)
              ? NodeFS.readdirSync(output).filter((name) => name.endsWith(".log"))
              : [];
          // The wrapper, a real process, opens the run's log once the command is launched.
          yield* eventually(() => logs().length > 0, 20);
          const id = logs()[0]!.replace(/\.log$/, "");
          const asked = yield* runs.cancel({ threadId, id });
          expect(asked.next).toContain("Cancel requested");
          const ended = yield* Fiber.join(call);
          expect(ended).toMatchObject({ id, status: "cancelled", exitCode: 143 });
        }),
      );
      expect(lastRecord(root)).toMatchObject({ outcome: "cancelled", exitCode: 143 });
      expect(sends).toEqual([]);
    }),
);

it.live.skipIf(!userScopes)(
  "cancelling a started run that shares this process's output ends it with exit code 143",
  () =>
    Effect.gen(function* () {
      const root = yield* folders;
      const context = yield* Layer.build(
        HeavyRunQueue.layer({ stateDir: NodePath.join(root, "queue") }).pipe(
          Layer.provide(hostOn(TEST_SLICE)),
          Layer.provide(SecureRandom.layerWebCrypto),
          Layer.provideMerge(NodeServices.layer),
        ),
      );
      const queue = Context.get(context, HeavyRunQueue.HeavyRunQueue);
      const events: Array<HeavyRunQueue.HeavyRunProgress> = [];
      const started = yield* Deferred.make<void>();
      const run = yield* queue
        .request({ id: "attached1", holder: "cancel test", command: "sleep", args: ["60"] })
        .pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => events.push(event)).pipe(
              Effect.andThen(
                event.type === "started" ? Deferred.succeed(started, undefined) : Effect.void,
              ),
            ),
          ),
          Effect.forkChild,
        );
      // A real launch through systemd, which takes a while on a loaded machine.
      yield* within(30, Deferred.await(started));
      expect(yield* queue.cancel("attached1")).toBe(true);
      yield* Fiber.join(run);
      expect(events.at(-1)).toMatchObject({ type: "finished", cancelled: true, exitCode: 143 });
      expect(lastRecord(root)).toMatchObject({ outcome: "cancelled", exitCode: 143 });
    }).pipe(Effect.scoped),
);

it.live.skipIf(!userScopes)(
  "a run that writes files measures what it held, not the file cache it left",
  () =>
    Effect.gen(function* () {
      const root = yield* folders;
      const context = yield* Layer.build(
        HeavyRunQueue.layer({ stateDir: NodePath.join(root, "queue") }).pipe(
          Layer.provide(hostOn(TEST_SLICE)),
          Layer.provide(SecureRandom.layerWebCrypto),
          Layer.provideMerge(NodeServices.layer),
        ),
      );
      const queue = Context.get(context, HeavyRunQueue.HeavyRunQueue);
      const written = NodePath.join(root, "written");
      // It stays a moment after writing, so the queue samples it while it runs.
      const ended = yield* queue
        .request({
          holder: "cache test",
          command: "sh",
          args: ["-c", `dd if=/dev/zero of='${written}' bs=1M count=256 status=none; sleep 2`],
          onOutput: () => Effect.void,
        })
        .pipe(Stream.runLast);
      const finished = ended._tag === "Some" ? ended.value : undefined;
      expect(finished).toMatchObject({ type: "finished", exitCode: 0 });
      const peak = finished?.type === "finished" ? finished.peakBytes : undefined;
      expect(peak).toBeGreaterThan(0);
      expect(peak).toBeLessThan(64 * 1024 ** 2);
    }).pipe(Effect.scoped),
);

it.live.skipIf(!userScopes)(
  "other threads and the run log see a shell line's name, never its arguments",
  () =>
    Effect.gen(function* () {
      const root = yield* folders;
      const context = yield* Layer.build(server(root, []));
      const runs = Context.get(context, AgentHeavyRuns.AgentHeavyRuns);
      const ended = yield* runs.run({ threadId, command: "HF_TOKEN=secret123 sh -c 'exit 3'" });
      expect(ended).toMatchObject({ status: "finished", exitCode: 3 });
      yield* runs.run({ threadId, command: "sleep 0 secret456" });
      const log = NodeFS.readFileSync(NodePath.join(root, "queue", "runs.jsonl"), "utf8");
      expect(log).not.toMatch(/secret/);
      const jobs = log
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).job);
      expect(jobs).toEqual(["shell command", "sleep"]);
    }).pipe(Effect.scoped),
);

it.live.skipIf(!userScopes)("keeps a tool run's journal, output and exit code to its user", () =>
  Effect.gen(function* () {
    const root = yield* folders;
    const context = yield* Layer.build(server(root, []));
    const runs = Context.get(context, AgentHeavyRuns.AgentHeavyRuns);
    const queue = Context.get(context, HeavyRunQueue.HeavyRunQueue);
    const output = NodePath.join(root, "queue", "output");
    const modeOf = (file: string) => NodeFS.statSync(file).mode & 0o777;
    const files = () => (NodeFS.existsSync(output) ? NodeFS.readdirSync(output) : []);
    const call = yield* runs.run({ threadId, command: "sleep 60" }).pipe(Effect.forkChild);
    // The wrapper, a real process, opens the run's log once the command is launched.
    yield* eventually(() => files().some((name) => name.endsWith(".log")), 20);
    const id = files()
      .find((name) => name.endsWith(".log"))!
      .replace(/\.log$/, "");
    expect(modeOf(output)).toBe(0o700);
    expect([
      modeOf(NodePath.join(output, `${id}.json`)),
      modeOf(NodePath.join(output, `${id}.log`)),
    ]).toEqual([0o600, 0o600]);
    yield* runs.cancel({ threadId, id });
    yield* Fiber.join(call);

    // The exit code a detached run leaves, which the tool forgets once reported.
    const detached = {
      output: NodePath.join(output, "x.log"),
      exit: NodePath.join(output, "x.exit"),
    };
    yield* queue
      .request({ holder: "mode test", command: "true", args: [], detached })
      .pipe(Stream.runDrain);
    expect([modeOf(detached.output), modeOf(detached.exit)]).toEqual([0o600, 0o600]);
  }).pipe(Effect.scoped),
);

it.live.skipIf(!userScopes)(
  "a tool run that ended, and that another home swept, is recorded once by its next server",
  () =>
    Effect.gen(function* () {
      const root = yield* folders;
      const sends: Array<ThreadManagementTypes.ThreadManagementSendInput> = [];
      const output = NodePath.join(root, "queue", "output");
      const named = (suffix: string) =>
        NodeFS.existsSync(output)
          ? NodeFS.readdirSync(output).filter((name) => name.endsWith(suffix))
          : [];
      // The run ends once the test says so, after its server has stopped.
      const go = NodePath.join(root, "go");
      // The first server starts a run, its call goes away while it runs, and the server stops.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(server(root, sends));
          const runs = Context.get(context, AgentHeavyRuns.AgentHeavyRuns);
          const call = yield* runs
            .run({
              threadId,
              // Bounded, should the test fail before it writes the file.
              command: `timeout 120 sh -c "until [ -e '${go}' ]; do sleep 0.2; done"; exit 5`,
            })
            .pipe(Effect.forkChild);
          // Launched, though the tool may not have seen it start: the run is the thread's now.
          // The wrapper, a real process, opens the log; systemd can be slow to start it here.
          yield* eventually(() => named(".log").length > 0, 60);
          yield* Fiber.interrupt(call);
        }),
      );
      NodeFS.writeFileSync(go, "");
      // The real process sees the file within its 0.2 s loop and leaves its exit code.
      yield* eventually(() => named(".exit").length > 0, 30);
      const id = named(".exit")[0]!.replace(/\.exit$/, "");
      // Another home reads the queue: the run is over, so its row goes.
      const other = yield* Layer.build(
        HeavyRunQueue.layer({ stateDir: NodePath.join(root, "queue") }).pipe(
          Layer.provide(hostOn(TEST_SLICE)),
          Layer.provide(SecureRandom.layerWebCrypto),
          Layer.provideMerge(NodeServices.layer),
        ),
      );
      expect((yield* Context.get(other, HeavyRunQueue.HeavyRunQueue).status).running).toEqual([]);

      // Its files go once the thread has the report.
      const forgotten = yield* Queue.unbounded<string>();
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(server(root, sends, undefined, forgotten));
          expect(yield* within(30, Queue.take(forgotten))).toBe(id);
        }),
      );
      expect(sends[0]!.text).toMatch(/finished with exit code 5\b/);
      const records = NodeFS.readFileSync(NodePath.join(root, "queue", "runs.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter((record) => record.id === id);
      expect(records).toEqual([
        expect.objectContaining({
          holder: threadId,
          job: "shell command",
          exitCode: 5,
          outcome: "finished",
        }),
      ]);
    }).pipe(Effect.scoped),
);

it.live.skipIf(!userScopes)("a tool run finds T3's commands first, as the agent's shell does", () =>
  Effect.gen(function* () {
    const root = yield* folders;
    const agentBin = NodePath.join(root, "agent-bin");
    NodeFS.mkdirSync(agentBin);
    NodeFS.writeFileSync(NodePath.join(agentBin, "blender"), '#!/bin/sh\necho "T3 blender $*"\n', {
      mode: 0o755,
    });
    const context = yield* Layer.build(server(root, [], agentBin));
    const runs = Context.get(context, AgentHeavyRuns.AgentHeavyRuns);
    for (const command of ["blender -b scene.blend", "blender -b scene.blend && true"]) {
      const ended = yield* runs.run({ threadId, command });
      expect(ended).toMatchObject({ status: "finished", exitCode: 0 });
      expect(ended.output).toBe("T3 blender -b scene.blend");
    }
  }).pipe(Effect.scoped),
);

it.live.skipIf(!userScopes)(
  "holds heavy runs to the agents' memory limits, on a slice of their own",
  () =>
    Effect.gen(function* () {
      const slice = LIMITS_SLICE;
      // Its limits go with it, whether the test passes or not.
      yield* Effect.addFinalizer(() => Effect.sync(() => removeSlice(slice)));
      // A systemctl that notes each call before running the real one.
      const root = yield* folders;
      const bin = NodePath.join(root, "bin");
      const calls = NodePath.join(root, "calls");
      NodeFS.mkdirSync(bin);
      const real = NodeChildProcess.spawnSync("sh", ["-c", "command -v systemctl"], {
        encoding: "utf8",
      }).stdout.trim();
      NodeFS.writeFileSync(
        NodePath.join(bin, "systemctl"),
        `#!/bin/sh\necho "$*" >> '${calls}'\nexec '${real}' "$@"\n`,
        { mode: 0o755 },
      );
      const env = { PATH: `${bin}:${systemPath}` };
      // Each start: the second finds the limits in place and leaves them.
      for (let start = 0; start < 2; start++) {
        yield* Effect.scoped(
          Layer.build(hostOn(slice, env).pipe(Layer.provideMerge(NodeServices.layer))),
        );
      }
      const setProperty = NodeFS.readFileSync(calls, "utf8")
        .split("\n")
        .filter((call) => call.includes("set-property"));
      expect(setProperty).toHaveLength(1);
      const shown = NodeChildProcess.spawnSync(
        "systemctl",
        ["--user", "show", slice, "--property=MemoryHigh,MemoryMax"],
        { encoding: "utf8" },
      ).stdout;
      const hasSwap = !/^SwapTotal:\s*0 kB$/m.test(NodeFS.readFileSync("/proc/meminfo", "utf8"));
      const limits = agentSliceMemoryLimits(NodeOS.totalmem(), hasSwap);
      expect(shown).toContain(`MemoryHigh=${limits.high}`);
      expect(shown).toContain(`MemoryMax=${limits.max}`);
    }).pipe(Effect.scoped),
);

it.live.skipIf(!userScopes)("runs a relative command as the shell would, through a symlink", () =>
  Effect.gen(function* () {
    const root = yield* folders;
    const work = NodePath.join(root, "work");
    NodeFS.mkdirSync(NodePath.join(root, "real", "sub"), { recursive: true });
    NodeFS.mkdirSync(work);
    NodeFS.symlinkSync(NodePath.join(root, "real", "sub"), NodePath.join(work, "alias"));
    const script = (said: string) => `#!/bin/sh\necho ${said}\n`;
    NodeFS.writeFileSync(NodePath.join(root, "real", "job"), script("real"), { mode: 0o755 });
    NodeFS.writeFileSync(NodePath.join(work, "job"), script("wrong"), { mode: 0o755 });
    const context = yield* Layer.build(
      HeavyRunQueue.layer({ stateDir: NodePath.join(root, "queue") }).pipe(
        Layer.provide(hostOn(TEST_SLICE)),
        Layer.provide(SecureRandom.layerWebCrypto),
        Layer.provideMerge(NodeServices.layer),
      ),
    );
    const chunks: Array<Uint8Array> = [];
    yield* Context.get(context, HeavyRunQueue.HeavyRunQueue)
      .request({
        holder: "spelling test",
        command: "./alias/../job",
        args: [],
        cwd: work,
        onOutput: (chunk) => Effect.sync(() => chunks.push(chunk)),
      })
      .pipe(Stream.runDrain);
    expect(Buffer.concat(chunks).toString()).toBe("real\n");
  }).pipe(Effect.scoped),
);

it.live.skipIf(!userScopes)(
  "keeps a detached run's output to its last part once it grows past the cap",
  () =>
    Effect.gen(function* () {
      const root = yield* folders;
      const context = yield* Layer.build(
        HeavyRunQueue.layer({ stateDir: NodePath.join(root, "queue") }).pipe(
          Layer.provide(hostOn(TEST_SLICE)),
          Layer.provide(SecureRandom.layerWebCrypto),
          Layer.provideMerge(NodeServices.layer),
        ),
      );
      const files = {
        output: NodePath.join(root, "run.log"),
        exit: NodePath.join(root, "run.exit"),
      };
      // 70 MB, then a pause long enough for the queue's once-a-second look, then a last line.
      const inodes: Array<number> = [];
      yield* Context.get(context, HeavyRunQueue.HeavyRunQueue)
        .request({
          holder: "log cap test",
          command: "sh",
          args: [
            "-c",
            `yes 0123456789abcdef | head -c 70000000; stat -c %i '${files.output}' > '${root}/ino'; sleep 3; echo END-MARKER`,
          ],
          detached: files,
        })
        .pipe(Stream.runDrain);
      inodes.push(Number(NodeFS.readFileSync(NodePath.join(root, "ino"), "utf8")));
      inodes.push(NodeFS.statSync(files.output).ino);
      const kept = NodeFS.readFileSync(files.output);
      expect(kept.byteLength).toBeLessThanOrEqual(1024 ** 2 + 64);
      // head stops mid-line, so the marker follows what's left of it.
      expect(kept.toString().endsWith("0123456789abcdef\n0END-MARKER\n")).toBe(true);
      // Cut in place: the same file, and the run's next line went to its new end, leaving no hole.
      expect(kept.includes(0)).toBe(false);
      expect(inodes[1]).toBe(inodes[0]);
    }).pipe(Effect.scoped),
);

it.live.skipIf(!userScopes)(
  "finds a command on an empty or relative PATH entry in the run's folder",
  () =>
    Effect.gen(function* () {
      const root = yield* folders;
      const tool = (folder: string, said: string) => {
        for (const at of [folder, NodePath.join(folder, "bin")]) {
          NodeFS.mkdirSync(at, { recursive: true });
          NodeFS.writeFileSync(NodePath.join(at, "tool"), `#!/bin/sh\necho ${said}\n`, {
            mode: 0o755,
          });
        }
      };
      const work = NodePath.join(root, "work");
      tool(work, "run folder");
      // The server's own folder has a tool of that name too.
      const server = NodePath.join(root, "server");
      tool(server, "server folder");
      const before = process.cwd();
      process.chdir(server);
      yield* Effect.addFinalizer(() => Effect.sync(() => process.chdir(before)));
      const context = yield* Layer.build(
        HeavyRunQueue.layer({ stateDir: NodePath.join(root, "queue") }).pipe(
          Layer.provide(hostOn(TEST_SLICE)),
          Layer.provide(SecureRandom.layerWebCrypto),
          Layer.provideMerge(NodeServices.layer),
        ),
      );
      // An empty entry is the folder itself; a relative one, a folder under it.
      for (const entries of [`:${systemPath}`, `bin:${systemPath}`]) {
        const chunks: Array<Uint8Array> = [];
        yield* Context.get(context, HeavyRunQueue.HeavyRunQueue)
          .request({
            holder: "path test",
            command: "tool",
            args: [],
            cwd: work,
            env: { PATH: entries },
            onOutput: (chunk) => Effect.sync(() => chunks.push(chunk)),
          })
          .pipe(Stream.runDrain);
        expect([entries.split(":")[0], Buffer.concat(chunks).toString()]).toEqual([
          entries.split(":")[0],
          "run folder\n",
        ]);
      }
    }).pipe(Effect.scoped),
);
