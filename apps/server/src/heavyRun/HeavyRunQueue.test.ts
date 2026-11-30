import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as HeavyRunHost from "./HeavyRunHost.ts";
import * as HeavyRunQueue from "./HeavyRunQueue.ts";

const GiB = 1024 ** 3;

interface FakeRun {
  readonly pid: number;
  readonly exit: Deferred.Deferred<number>;
  memory: HeavyRunHost.RunMemory;
  stopped: boolean;
}

/** One machine that several queue instances (T3 homes) share. Runs are keyed by command. */
class FakeMachine {
  available = 100 * GiB;
  readonly dead = new Set<number>();
  readonly runs = new Map<string, FakeRun>();
  private nextPid = 5000;

  host(pid: number): HeavyRunHost.HeavyRunHost["Service"] {
    const machine = this;
    return HeavyRunHost.HeavyRunHost.of({
      scopes: true,
      totalMemory: 125 * GiB,
      availableMemory: Effect.sync(() => this.available),
      self: { pid, startTime: "boot" },
      isAlive: (process) => Effect.sync(() => !this.dead.has(process.pid)),
      readMemory: (controlGroup) =>
        Effect.sync(() => this.runs.get(controlGroup.split(":")[1]!)?.memory ?? {}),
      launch: (input) =>
        Effect.gen(function* () {
          const run: FakeRun = {
            pid: machine.nextPid++,
            exit: yield* Deferred.make<number>(),
            memory: {},
            stopped: false,
          };
          machine.runs.set(input.command, run);
          return {
            process: { pid: run.pid, startTime: "boot" },
            controlGroup: Effect.succeed(`${input.unit}:${input.command}`),
            exitCode: Deferred.await(run.exit),
            stop: Effect.suspend(() => {
              run.stopped = true;
              return Deferred.succeed(run.exit, 143);
            }).pipe(Effect.asVoid),
          };
        }),
    });
  }

  run(command: string): FakeRun {
    const run = this.runs.get(command);
    if (run === undefined) throw new Error(`${command} was never launched`);
    return run;
  }

  exit(command: string, code: number) {
    return Deferred.succeed(this.run(command).exit, code);
  }
}

const settings = (stateDir: string): HeavyRunQueue.HeavyRunSettings => ({
  stateDir,
  floorBytes: 20 * GiB,
  unmeasuredBytes: 64 * GiB,
});

const makeQueue = (machine: FakeMachine, stateDir: string, pid: number) =>
  Layer.build(
    HeavyRunQueue.layer(settings(stateDir)).pipe(
      Layer.provide(Layer.succeed(HeavyRunHost.HeavyRunHost, machine.host(pid))),
      Layer.provide(SecureRandom.layerWebCrypto),
    ),
  ).pipe(Effect.map(Context.get(HeavyRunQueue.HeavyRunQueue)));

const withState = <A, E, R>(body: (stateDir: string) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-heavy-run-test-" });
    return yield* body(stateDir);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

type Queued = HeavyRunQueue.HeavyRunQueue["Service"];

const start = (queue: Queued, request: HeavyRunQueue.HeavyRunRequest) =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<HeavyRunQueue.HeavyRunProgress>();
    yield* queue.request(request).pipe(
      Stream.runForEach((event) => Queue.offer(events, event)),
      Effect.forkScoped,
    );
    return { next: Queue.take(events) };
  });

const job = (holder: string, command: string, budgetBytes?: number) => ({
  holder,
  command,
  args: [],
  ...(budgetBytes === undefined ? {} : { budgetBytes }),
});

describe("HeavyRunQueue", () => {
  it.effect("admits against the floor, counting what running runs may still grow into", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        const queue = yield* makeQueue(machine, stateDir, 1001);

        const a = yield* start(queue, job("A", "job-a", 40 * GiB));
        expect(yield* a.next).toMatchObject({ type: "started", budgetBytes: 40 * GiB });
        machine.run("job-a").memory = { current: 10 * GiB, peak: 10 * GiB };
        machine.available = 90 * GiB;

        // 90 free - 30 that A may still take - 40 = 20: exactly the floor.
        const b = yield* start(queue, job("B", "job-b", 40 * GiB));
        expect(yield* b.next).toMatchObject({ type: "started" });
        machine.run("job-b").memory = { current: 10 * GiB };
        machine.available = 80 * GiB;

        // 80 - 30 - 30 - 10 = 10, below the floor.
        const c = yield* start(queue, job("C", "job-c", 10 * GiB));
        const waiting = yield* c.next;
        expect(waiting).toMatchObject({ type: "waiting", reason: "memory", spareBytes: 0 });
        expect(waiting.type === "waiting" && waiting.holders.map((run) => run.holder)).toEqual([
          "A",
          "B",
        ]);

        yield* machine.exit("job-a", 0);
        expect(yield* a.next).toMatchObject({ type: "finished", exitCode: 0, peakBytes: 10 * GiB });
        machine.available = 90 * GiB;
        yield* TestClock.adjust("2 seconds");
        expect(yield* c.next).toMatchObject({ type: "started", budgetBytes: 10 * GiB });
      }),
    ),
  );

  it.effect("runs a job larger than free memory when nothing else runs", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        machine.available = 30 * GiB;
        const queue = yield* makeQueue(machine, stateDir, 1001);

        const big = yield* start(queue, job("A", "check-suite"));
        expect(yield* big.next).toMatchObject({ type: "started", budgetBytes: 64 * GiB });
      }),
    ),
  );

  it.effect(
    "budgets explicitly, from the job's last good peak, or cautiously when unmeasured",
    () =>
      withState((stateDir) =>
        Effect.gen(function* () {
          const machine = new FakeMachine();
          const queue = yield* makeQueue(machine, stateDir, 1001);
          const blender = (holder: string, script: string, budgetBytes?: number) => ({
            holder,
            command: "blender",
            args: ["-b", "model.blend", "--python", script, "--", "--fast"],
            ...(budgetBytes === undefined ? {} : { budgetBytes }),
          });

          const first = yield* start(queue, blender("T", "/work/rig_fix.py"));
          expect(yield* first.next).toMatchObject({ type: "started", budgetBytes: 64 * GiB });
          machine.run("blender").memory = { current: 2 * GiB, peak: 10 * GiB };
          yield* machine.exit("blender", 0);
          expect(yield* first.next).toMatchObject({ type: "finished", peakBytes: 10 * GiB });

          // A failed run's peak is not learned.
          const failed = yield* start(queue, blender("T", "/work/rig_fix.py"));
          expect(yield* failed.next).toMatchObject({ budgetBytes: Math.round(11 * GiB) });
          machine.run("blender").memory = { peak: 30 * GiB };
          yield* machine.exit("blender", 1);
          expect(yield* failed.next).toMatchObject({ type: "finished", exitCode: 1 });

          const learned = yield* start(queue, blender("T", "/elsewhere/rig_fix.py"));
          expect(yield* learned.next).toMatchObject({ budgetBytes: Math.round(11 * GiB) });
          yield* machine.exit("blender", 0);
          yield* learned.next;

          const otherThread = yield* start(queue, blender("U", "/work/rig_fix.py"));
          expect(yield* otherThread.next).toMatchObject({ budgetBytes: 64 * GiB });
          yield* machine.exit("blender", 0);
          yield* otherThread.next;

          const explicit = yield* start(queue, blender("T", "/work/rig_fix.py", 5 * GiB));
          expect(yield* explicit.next).toMatchObject({ budgetBytes: 5 * GiB });
        }),
      ),
  );

  it.effect("lets a run that has waited past the aging limit go before newer runs", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        const queue = yield* makeQueue(machine, stateDir, 1001);

        const a = yield* start(queue, job("A", "job-a", 50 * GiB));
        yield* a.next;
        const b = yield* start(queue, job("B", "job-b", 40 * GiB));
        expect(yield* b.next).toMatchObject({ type: "waiting", reason: "memory" });

        yield* TestClock.adjust("21 minutes");
        // C would fit beside A, but B has waited too long.
        const c = yield* start(queue, job("C", "job-c", 5 * GiB));
        const waiting = yield* c.next;
        expect(waiting).toMatchObject({ type: "waiting", reason: "aging" });
        expect(waiting.type === "waiting" && waiting.ahead?.holder).toBe("B");

        yield* machine.exit("job-a", 0);
        yield* a.next;
        yield* TestClock.adjust("2 seconds");
        expect(yield* b.next).toMatchObject({ type: "started" });
        yield* TestClock.adjust("2 seconds");
        expect(yield* c.next).toMatchObject({ type: "started" });
      }),
    ),
  );

  it.effect("drops entries whose owner died, but counts a running run until its process ends", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        const home = yield* makeQueue(machine, stateDir, 1001);
        const other = yield* makeQueue(machine, stateDir, 2002);

        const running = yield* start(other, job("A", "job-a", 90 * GiB));
        yield* running.next;
        const waiting = yield* start(other, job("B", "job-b", 50 * GiB));
        yield* waiting.next;
        // The other home's process dies without cleaning up.
        machine.dead.add(2002);

        const status = yield* home.status;
        expect(status.running.map((run) => run.holder)).toEqual(["A"]);
        expect(status.waiting).toEqual([]);

        machine.dead.add(machine.run("job-a").pid);
        expect((yield* home.status).running).toEqual([]);
      }),
    ),
  );

  it.effect("cancels a waiting run, and a running run from another instance", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        const home = yield* makeQueue(machine, stateDir, 1001);
        const other = yield* makeQueue(machine, stateDir, 2002);

        const a = yield* start(home, job("A", "job-a", 90 * GiB));
        const started = yield* a.next;
        const b = yield* start(home, job("B", "job-b", 50 * GiB));
        const waiting = yield* b.next;

        expect(yield* home.cancel(waiting.id)).toBe(true);
        expect(yield* b.next).toMatchObject({ type: "cancelled" });
        expect((yield* home.status).waiting).toEqual([]);

        expect(yield* other.cancel(started.id)).toBe(true);
        yield* TestClock.adjust("1 second");
        expect(yield* a.next).toMatchObject({ type: "finished", exitCode: 143, cancelled: true });
        expect(machine.run("job-a").stopped).toBe(true);
        expect((yield* home.status).running).toEqual([]);
        expect(yield* home.cancel(started.id)).toBe(false);
      }),
    ),
  );

  it.effect("never lets two instances sharing a state folder both admit past the floor", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        const home = yield* makeQueue(machine, stateDir, 1001);
        const other = yield* makeQueue(machine, stateDir, 2002);

        const [x, y] = yield* Effect.all(
          [start(home, job("X", "job-x", 50 * GiB)), start(other, job("Y", "job-y", 50 * GiB))],
          { concurrency: "unbounded" },
        );
        const first = yield* Effect.all([x.next, y.next], { concurrency: "unbounded" });
        expect(first.map((event) => event.type).sort()).toEqual(["started", "waiting"]);
        const statuses = yield* Effect.all([home.status, other.status]);
        for (const status of statuses) {
          expect(status.running).toHaveLength(1);
          expect(status.waiting).toHaveLength(1);
        }
      }),
    ),
  );

  it.effect("records every run in the run log", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        const queue = yield* makeQueue(machine, stateDir, 1001);

        const a = yield* start(queue, job("A", "job-a", 90 * GiB));
        yield* a.next;
        const b = yield* start(queue, job("B", "job-b", 40 * GiB));
        const waiting = yield* b.next;
        yield* TestClock.adjust("4 seconds");
        machine.run("job-a").memory = { current: 3 * GiB, peak: 4 * GiB };
        yield* machine.exit("job-a", 2);
        yield* a.next;
        yield* queue.cancel(waiting.id);
        yield* b.next;

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const lines = (yield* fs.readFileString(path.join(stateDir, "runs.jsonl")))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        expect(lines).toEqual([
          expect.objectContaining({
            holder: "A",
            job: "job-a",
            outcome: "finished",
            waitedMs: 0,
            ranMs: 4000,
            budgetBytes: 90 * GiB,
            peakBytes: 4 * GiB,
            exitCode: 2,
          }),
          expect.objectContaining({
            holder: "B",
            job: "job-b",
            outcome: "cancelled",
            waitedMs: 4000,
            ranMs: null,
            exitCode: null,
          }),
        ]);
      }),
    ),
  );
});

describe("describeHolders", () => {
  it("says who holds the memory, how much, and roughly until when", () => {
    const now = Date.parse("2026-11-30T12:00:00Z");
    expect(
      HeavyRunQueue.describeHolders(
        [
          {
            id: "1",
            holder: "rig thread",
            job: "rig_fix.py",
            state: "running",
            budgetBytes: 14 * GiB,
            usedBytes: Math.round(10.24 * GiB),
            since: "2026-11-30T11:48:00.000Z",
            expectedEnd: "2026-11-30T12:30:00.000Z",
          },
          {
            id: "2",
            holder: "checks",
            job: "check.py",
            state: "running",
            budgetBytes: 64 * GiB,
            since: "2026-11-30T11:59:00.000Z",
          },
        ],
        now,
      ),
    ).toBe(
      "rig thread (rig_fix.py) uses 10.2 of its 14.0 GB, running 12 min, about 30 min left; checks (check.py) uses 0.0 of its 64.0 GB, running 1 min",
    );
  });
});
