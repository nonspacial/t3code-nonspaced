import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HeavyRunHost from "./HeavyRunHost.ts";
import * as HeavyRunQueue from "./HeavyRunQueue.ts";
import { HeavyRunState, jobKeyOf } from "./heavyRunState.ts";

const GiB = 1024 ** 3;

interface FakeRun {
  readonly pid: number;
  readonly unit: string;
  readonly exit: Deferred.Deferred<number>;
  memory: HeavyRunHost.RunMemory;
  stopped: boolean;
}

/** One machine that several queue instances (T3 homes) share. Runs are keyed by command. */
class FakeMachine {
  available = 100 * GiB;
  scopes = true;
  stopWorks = true;
  /** Runs whose owner never learns their cgroup: only systemd knows it, by unit name. */
  hideGroups = false;
  /** Launches that never finish, as when the owner dies between admitting and starting. */
  hangLaunch = false;
  /** Launches that fail, as when the run's folder is gone. */
  failLaunch = false;
  /** The queue's own process runs inside a heavy run. */
  insideHeavyRun = false;
  /** Launches asked to stay in the caller's own scope. */
  readonly inPlace: Array<string> = [];
  /** Held open just after a launch has started its run, until the test opens it. */
  launchGate: Deferred.Deferred<void> | undefined;
  /** Told when a launch reaches the gate, with the fiber that launches. */
  launching: Deferred.Deferred<Fiber.Fiber<unknown, unknown>> | undefined;
  /** Its GPUs' reserved and borrowable memory on a unified machine; none beside a graphics card. */
  unifiedGpus: Effect.Success<HeavyRunHost.HeavyRunHost["Service"]["unifiedGpus"]>;
  /** Runs when the queue reads MemAvailable, to move memory between its reads. */
  onAvailableRead: () => void = () => {};
  readonly dead = new Set<number>();
  readonly stopped = new Set<number>();
  readonly runs = new Map<string, FakeRun>();
  private nextPid = 5000;

  host(pid: number): HeavyRunHost.HeavyRunHost["Service"] {
    const machine = this;
    return HeavyRunHost.HeavyRunHost.of({
      scopes: this.scopes,
      insideHeavyRun: this.insideHeavyRun,
      totalMemory: 125 * GiB,
      availableMemory: Effect.sync(() => {
        this.onAvailableRead();
        return this.available;
      }),
      unifiedGpus: Effect.sync(() => this.unifiedGpus),
      self: { pid, startTime: "boot" },
      isAlive: (process) => Effect.sync(() => !this.dead.has(process.pid)),
      isStopped: (process) => Effect.sync(() => this.stopped.has(process.pid)),
      readMemory: (controlGroup) =>
        Effect.sync(() => this.runs.get(controlGroup.split(":")[1]!)?.memory ?? {}),
      findScope: (unit) =>
        Effect.sync(() => {
          for (const [command, run] of machine.runs) {
            if (run.unit === unit) return `${unit}:${command}`;
          }
          return undefined;
        }),
      stopScope: (unit) =>
        Effect.gen(function* () {
          if (!machine.stopWorks) return false;
          for (const run of machine.runs.values()) {
            if (run.unit !== unit) continue;
            run.stopped = true;
            yield* Deferred.succeed(run.exit, 143);
          }
          return true;
        }),
      launch: (input) =>
        Effect.gen(function* () {
          // The owner dies mid-launch; nothing interrupts the launch itself.
          if (machine.hangLaunch) return yield* Effect.interruptible(Effect.never);
          if (machine.failLaunch) {
            return yield* new HeavyRunHost.HeavyRunLaunchError({
              command: input.command,
              cause: "ENOENT",
            });
          }
          if (input.inPlace === true) machine.inPlace.push(input.command);
          const run: FakeRun = {
            pid: machine.nextPid++,
            unit: input.unit,
            exit: yield* Deferred.make<number>(),
            memory: {},
            stopped: false,
          };
          machine.runs.set(input.command, run);
          if (machine.launching !== undefined) {
            yield* Deferred.succeed(machine.launching, yield* Effect.fiber);
          }
          if (machine.launchGate !== undefined) yield* Deferred.await(machine.launchGate);
          return {
            process: { pid: run.pid, startTime: "boot" },
            controlGroup: Effect.succeed(
              machine.hideGroups ? undefined : `${input.unit}:${input.command}`,
            ),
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

const makeQueue = (
  machine: FakeMachine,
  stateDir: string,
  pid: number,
  chosen: HeavyRunQueue.HeavyRunSettings = settings(stateDir),
) =>
  Layer.build(
    HeavyRunQueue.layer(chosen).pipe(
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

/** The run log's records of one run. */
const recordsOf = (stateDir: string, id: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return (yield* fs.readFileString(path.join(stateDir, "runs.jsonl")))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((record) => record.id === id);
  });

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
  it.effect(
    "admits against the floor, counting a running run at its budget until read, then at its use",
    () =>
      withState((stateDir) =>
        Effect.gen(function* () {
          const machine = new FakeMachine();
          const queue = yield* makeQueue(machine, stateDir, 1001);

          const a = yield* start(queue, job("A", "job-a", 40 * GiB));
          expect(yield* a.next).toMatchObject({ type: "started", budgetBytes: 40 * GiB });
          // A isn't read yet: 100 free - its 40 - 50 = 10, below the floor.
          const b = yield* start(queue, job("B", "job-b", 50 * GiB));
          expect(yield* b.next).toMatchObject({
            type: "waiting",
            reason: "memory",
            spareBytes: 40 * GiB,
          });

          // Read at 10 GB, already off free memory: 90 - 50 = 40. What A may still grow into
          // isn't held back.
          machine.run("job-a").memory = {
            current: 10 * GiB,
            unreclaimable: 10 * GiB,
            peak: 10 * GiB,
          };
          machine.available = 90 * GiB;
          yield* TestClock.adjust("2 seconds");
          expect(yield* b.next).toMatchObject({ type: "started" });
          machine.run("job-b").memory = { current: 10 * GiB, unreclaimable: 10 * GiB };
          machine.available = 80 * GiB;

          // 80 - 65 = 15, below the floor.
          const c = yield* start(queue, job("C", "job-c", 65 * GiB));
          const waiting = yield* c.next;
          expect(waiting).toMatchObject({
            type: "waiting",
            reason: "memory",
            spareBytes: 60 * GiB,
          });
          expect(waiting.type === "waiting" && waiting.holders.map((run) => run.holder)).toEqual([
            "A",
            "B",
          ]);

          yield* machine.exit("job-a", 0);
          expect(yield* a.next).toMatchObject({
            type: "finished",
            exitCode: 0,
            peakBytes: 10 * GiB,
          });
          machine.available = 90 * GiB;
          yield* TestClock.adjust("2 seconds");
          expect(yield* c.next).toMatchObject({ type: "started", budgetBytes: 65 * GiB });
        }),
      ),
  );

  it.effect("runs a command from inside a heavy run at once, in that run's scope, unrecorded", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        const outer = yield* start(
          yield* makeQueue(machine, stateDir, 1001),
          job("A", "job-outer", 90 * GiB),
        );
        yield* outer.next;
        // The CLI the outer run starts, unmeasured, which would never fit beside it.
        machine.insideHeavyRun = true;
        const queue = yield* makeQueue(machine, stateDir, 2002);
        const inner = yield* start(queue, job("A", "job-inner"));
        expect(yield* inner.next).toMatchObject({ type: "started", measured: false, inside: true });
        expect(machine.inPlace).toEqual(["job-inner"]);
        expect((yield* queue.status).running.map((run) => run.job)).toEqual(["job-outer"]);
        yield* machine.exit("job-inner", 0);
        expect(yield* inner.next).toMatchObject({ type: "finished", exitCode: 0 });
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const log = yield* fs
          .readFileString(path.join(stateDir, "runs.jsonl"))
          .pipe(Effect.orElseSucceed(() => ""));
        expect(log).not.toContain("job-inner");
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
    "learns a budget only for a script file from its largest recent peak, a failed run only when larger, borrowing another holder's until the holder has its own",
    () =>
      withState((stateDir) =>
        Effect.gen(function* () {
          const machine = new FakeMachine();
          const queue = yield* makeQueue(machine, stateDir, 1001);
          const run = (request: HeavyRunQueue.HeavyRunRequest, peak: number, exitCode = 0) =>
            Effect.gen(function* () {
              const started = yield* start(queue, request);
              const event = yield* started.next;
              machine.run(request.command).memory = { peak };
              yield* machine.exit(request.command, exitCode);
              yield* started.next;
              return event.type === "started" ? event.budgetBytes : undefined;
            });
          const blender = (holder: string, args: ReadonlyArray<string>, cwd?: string) => ({
            holder,
            command: "blender",
            args: ["-b", "model.blend", ...args],
            ...(cwd === undefined ? {} : { cwd }),
          });
          const rigFix = (holder = "T") => blender(holder, ["--python", "/work/rig_fix.py"]);

          // Killed for running out of memory: exactly the peak that matters.
          expect(yield* run(rigFix(), 10 * GiB, 137)).toBe(64 * GiB);
          expect(yield* run(rigFix(), 1 * GiB)).toBe(10 * GiB);
          // A smaller peak since doesn't shrink the budget.
          expect(yield* run(rigFix(), 1 * GiB)).toBe(10 * GiB);
          expect(yield* run(blender("T", ["--python", "rig_fix.py"], "/work"), 1 * GiB)).toBe(
            10 * GiB,
          );
          expect(yield* run(blender("T", ["--python", "/elsewhere/rig_fix.py"]), 1 * GiB)).toBe(
            64 * GiB,
          );
          // U borrows T's recent 1 GiB peak, then its own smaller one replaces it.
          expect(yield* run(rigFix("U"), 0.5 * GiB)).toBe(GiB);
          expect(yield* run(rigFix("U"), 0.5 * GiB)).toBe(Math.round(0.5 * GiB));
          // Quick failures can't push a real peak out of the recent ones.
          for (let crash = 0; crash < 3; crash++) {
            expect(yield* run(rigFix("U"), 0.01 * GiB, 1)).toBe(Math.round(0.5 * GiB));
          }
          // A larger failed run, such as one that ran out of memory, still raises it.
          expect(yield* run(rigFix("U"), 0.5 * GiB)).toBe(Math.round(0.5 * GiB));
          yield* run(rigFix("U"), 2 * GiB, 137);
          expect(yield* run(rigFix("U"), 0.5 * GiB)).toBe(2 * GiB);

          // Inline code or a bare executable has no file to learn from.
          for (const request of [
            blender("T", ["--python-expr", "import bpy"]),
            { holder: "T", command: "node", args: ["-e", "1"] },
            { holder: "T", command: "bash", args: [] },
            // An option before the file might take it as its value.
            { holder: "T", command: "node", args: ["--require", "./preload.cjs", "heavy.js"] },
            { holder: "T", command: "bash", args: ["-O", "extglob", "script.sh"] },
            { holder: "T", command: "node", args: ["--eval=1", "arg.js"] },
            { holder: "T", command: "python3", args: ["-u", "/work/bake.py"] },
          ]) {
            yield* run(request, Math.round(0.2 * GiB));
            expect(yield* run(request, Math.round(0.2 * GiB))).toBe(64 * GiB);
          }

          yield* run({ holder: "T", command: "python3", args: ["/work/bake.py"] }, 10 * GiB);
          expect(
            yield* run({ holder: "T", command: "python3", args: ["/work/bake.py", "--fast"] }, 0),
          ).toBe(10 * GiB);

          const explicit = yield* start(queue, { ...rigFix(), budgetBytes: 5 * GiB });
          expect(yield* explicit.next).toMatchObject({ budgetBytes: 5 * GiB });
        }),
      ),
  );

  it.effect("learns a script run by its path by that path, and by name only from the stopgap", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        const queue = yield* makeQueue(machine, stateDir, 1001);
        const run = (request: HeavyRunQueue.HeavyRunRequest, peak: number) =>
          Effect.gen(function* () {
            const started = yield* start(queue, request);
            const event = yield* started.next;
            machine.run(request.command).memory = { peak };
            yield* machine.exit(request.command, 0);
            yield* started.next;
            return event.type === "started" ? event.budgetBytes : undefined;
          });
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const chain = path.join(stateDir, "chain.sh");
        yield* fs.writeFileString(chain, "#!/bin/sh\n");
        yield* fs.writeFileString(path.join(stateDir, "tool"), "\x7fELF");
        expect(
          yield* run({ holder: "T", command: "./chain.sh", args: [], cwd: stateDir }, 10 * GiB),
        ).toBe(64 * GiB);
        expect(yield* run({ holder: "T", command: chain, args: ["--again"] }, 0)).toBe(10 * GiB);
        // A script named like Blender is still a script.
        const render = path.join(stateDir, "blender-render.sh");
        yield* fs.writeFileString(render, "#!/bin/sh\n");
        yield* run({ holder: "T", command: render, args: [] }, 10 * GiB);
        expect(yield* run({ holder: "T", command: render, args: [] }, 0)).toBe(10 * GiB);
        // The same name in another project is another job.
        const projects = ["projA", "projB"].map((name) => path.join(stateDir, name));
        for (const project of projects) {
          yield* fs.makeDirectory(project);
          yield* fs.writeFileString(path.join(project, "run.sh"), "#!/bin/sh\n");
        }
        const [projA, projB] = projects as [string, string];
        const runSh = (holder: string, cwd: string) => ({
          holder,
          command: "./run.sh",
          args: [],
          cwd,
        });
        yield* run(runSh("T", projA), 1 * GiB);
        expect(yield* run(runSh("U", projB), 0)).toBe(64 * GiB);
        // The stopgap knew it by name alone: that budgets it wherever it runs, until its own
        // file has been measured.
        expect(
          yield* queue.seed({ holder: "V", script: "run.sh", peakBytes: 20 * GiB, durationMs: 0 }),
        ).toBe(true);
        expect(yield* run(runSh("U", projB), 0)).toBe(20 * GiB);
        expect(yield* run(runSh("U", projA), 0)).toBe(GiB);
        // A name measured by the queue itself never stands in for another folder's script.
        expect(
          yield* run({ holder: "U", command: "python3", args: ["run.sh"], cwd: projB }, 0),
        ).toBe(64 * GiB);

        // A program that isn't a script, isn't there, or is a FIFO (which would block a read)
        // says nothing about the job.
        const notScripts = [path.join(stateDir, "tool"), path.join(stateDir, "gone.sh")];
        if (!(yield* HostProcess.isWindows)) {
          const fifo = path.join(stateDir, "fifo.sh");
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          expect(yield* spawner.exitCode(ChildProcess.make("mkfifo", [fifo]))).toBe(0);
          notScripts.push(fifo);
        }
        for (const command of notScripts) {
          yield* run({ holder: "T", command, args: [] }, 10 * GiB);
          expect(yield* run({ holder: "T", command, args: [] }, 0)).toBe(64 * GiB);
        }
      }),
    ),
  );

  it.effect("learns a script by the file it is, however its path is spelled", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        const queue = yield* makeQueue(machine, stateDir, 1001);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const drive = path.join(stateDir, "drive", "projects");
        yield* fs.makeDirectory(drive, { recursive: true });
        yield* fs.writeFileString(path.join(drive, "rig.py"), "");
        // ~/Projects as a link to the drive the projects are on.
        yield* fs.symlink(drive, path.join(stateDir, "Projects"));
        const rig = (script: string, cwd?: string) => ({
          holder: "T",
          command: "blender",
          args: ["-b", "--python", script],
          ...(cwd === undefined ? {} : { cwd }),
        });
        const first = yield* start(queue, rig("Projects/rig.py", stateDir));
        yield* first.next;
        machine.run("blender").memory = { peak: 10 * GiB };
        yield* machine.exit("blender", 0);
        yield* first.next;
        const second = yield* start(queue, rig(path.join(drive, "rig.py")));
        expect(yield* second.next).toMatchObject({ budgetBytes: 10 * GiB });
      }),
    ),
  );

  it.effect("imports a stopgap peak over an older build's row for the same file name", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        // Rows keyed by file name alone, as builds before path keys wrote them.
        const older = HeavyRunState.open(path.join(stateDir, "queue.sqlite"));
        older.learn(jobKeyOf("T", "chain.sh"), { peak: 2 * GiB, durationMs: 0 });
        older.learn(jobKeyOf("T", "other.sh"), { peak: 2 * GiB, durationMs: 0 });
        older.close();
        const machine = new FakeMachine();
        const queue = yield* makeQueue(machine, stateDir, 1001);
        expect(
          yield* queue.seed({
            holder: "T",
            script: "chain.sh",
            peakBytes: 20 * GiB,
            durationMs: 0,
          }),
        ).toBe(true);
        const project = path.join(stateDir, "project");
        yield* fs.makeDirectory(project);
        for (const name of ["chain.sh", "other.sh"]) {
          yield* fs.writeFileString(path.join(project, name), "#!/bin/sh\n");
        }
        const chain = yield* start(queue, {
          holder: "U",
          command: "./chain.sh",
          args: [],
          cwd: project,
        });
        expect(yield* chain.next).toMatchObject({ budgetBytes: 20 * GiB });
        // An older measurement by name lends nothing.
        const other = yield* start(queue, {
          holder: "U",
          command: "./other.sh",
          args: [],
          cwd: project,
        });
        expect(yield* other.next).toMatchObject({ type: "waiting", budgetBytes: 64 * GiB });
      }),
    ),
  );

  it.effect("budgets a job's first run on a seeded peak, and seeds a known job no more", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        const queue = yield* makeQueue(machine, stateDir, 1001);
        const seeded = {
          holder: "T",
          script: "/work/rig_fix.py",
          peakBytes: 50 * GiB,
          durationMs: 60_000,
        };

        expect(yield* queue.seed(seeded)).toBe(true);
        // An import run twice, or one after the queue measured the job, changes nothing.
        expect(yield* queue.seed({ ...seeded, peakBytes: 90 * GiB })).toBe(false);

        const first = yield* start(queue, {
          holder: "T",
          command: "blender",
          args: ["-b", "model.blend", "--python", "rig_fix.py"],
          cwd: "/work",
        });
        expect(yield* first.next).toMatchObject({
          type: "started",
          budgetBytes: 50 * GiB,
        });

        // A holder label holding the separator still lends its script's peak.
        yield* queue.seed({ ...seeded, holder: "Rig :: Main", script: "/work/b.py" });
        const other = yield* start(queue, {
          holder: "U",
          command: "blender",
          args: ["-b", "model.blend", "--python", "/work/b.py"],
        });
        expect(yield* other.next).toMatchObject({ budgetBytes: 50 * GiB });
      }),
    ),
  );

  it.effect("learns a render by the .blend it opens, shared across holders", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        const queue = yield* makeQueue(machine, stateDir, 1001);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        for (const name of ["city.blend", "forest.blend"]) {
          yield* fs.writeFileString(path.join(stateDir, name), "");
        }
        const render = (holder: string, scene: string, peak: number) =>
          Effect.gen(function* () {
            const started = yield* start(queue, {
              holder,
              command: "blender",
              args: ["-b", scene, "-a"],
              cwd: stateDir,
            });
            const event = yield* started.next;
            machine.run("blender").memory = { peak };
            yield* machine.exit("blender", 0);
            yield* started.next;
            return event.type === "started" ? event.budgetBytes : undefined;
          });
        expect(yield* render("T", "city.blend", 20 * GiB)).toBe(64 * GiB);
        // Another thread's frame of the same scene, by another spelling of its path.
        expect(yield* render("U", path.join(stateDir, "city.blend"), 0)).toBe(20 * GiB);
        expect(yield* render("T", "forest.blend", 0)).toBe(64 * GiB);
      }),
    ),
  );

  it.effect("budgets on another thread's measurement before any stopgap peak", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        const queue = yield* makeQueue(machine, stateDir, 1001);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const script = path.join(stateDir, "bake.py");
        yield* fs.writeFileString(script, "");
        yield* queue.seed({ holder: "V", script, peakBytes: 48 * GiB, durationMs: 0 });
        const bake = (holder: string) => ({
          holder,
          command: "blender",
          args: ["-b", "--python", script],
        });
        const measured = yield* start(queue, bake("T"));
        expect(yield* measured.next).toMatchObject({ budgetBytes: 48 * GiB });
        machine.run("blender").memory = { peak: 8 * GiB };
        yield* machine.exit("blender", 0);
        yield* measured.next;
        const next = yield* start(queue, bake("U"));
        expect(yield* next.next).toMatchObject({ budgetBytes: 8 * GiB });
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

  it.effect("lets newer runs past an aged run whose owner is stopped, until it goes on", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        const home = yield* makeQueue(machine, stateDir, 1001);
        const other = yield* makeQueue(machine, stateDir, 2002);

        const a = yield* start(home, job("A", "job-a", 50 * GiB));
        yield* a.next;
        const b = yield* start(other, job("B", "job-b", 40 * GiB));
        expect(yield* b.next).toMatchObject({ type: "waiting", reason: "memory" });
        yield* TestClock.adjust("21 minutes");
        // B's shell was suspended with Ctrl-Z: it can't start, so it holds nobody back.
        machine.stopped.add(2002);
        const c = yield* start(home, job("C", "job-c", 5 * GiB));
        expect(yield* c.next).toMatchObject({ type: "started" });

        machine.stopped.delete(2002);
        const d = yield* start(home, job("D", "job-d", 5 * GiB));
        expect(yield* d.next).toMatchObject({ type: "waiting", reason: "aging" });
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

        // A cancel for waiting runs only, as a stopped turn's, leaves one that has started.
        expect(yield* other.cancel(started.id, { waitingOnly: true })).toBe(false);
        expect(machine.run("job-a").stopped).toBe(false);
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

  it.effect("shows a running run using only memory the kernel can't reclaim", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        const queue = yield* makeQueue(machine, stateDir, 1001);
        const a = yield* start(queue, job("A", "job-a", 40 * GiB));
        yield* a.next;
        // 9 of A's 10 GB is file cache, which MemAvailable already counts as free.
        machine.run("job-a").memory = { current: 10 * GiB, unreclaimable: 1 * GiB };
        const shown = (yield* queue.status).running.find((run) => run.holder === "A");
        expect(shown?.usedBytes).toBe(1 * GiB);
      }),
    ),
  );

  it.effect("learns the most a run held that the kernel can't reclaim, not its file cache", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        const queue = yield* makeQueue(machine, stateDir, 1001);
        const write = { holder: "T", command: "python3", args: ["/work/write.py"] };
        const first = yield* start(queue, write);
        yield* first.next;
        // It wrote 10 GB of files while holding at most 1 GB itself.
        machine.run("python3").memory = { current: 10 * GiB, peak: 10 * GiB, unreclaimable: GiB };
        yield* TestClock.adjust("1 second");
        machine.run("python3").memory = { current: 9 * GiB, peak: 10 * GiB, unreclaimable: 0 };
        yield* machine.exit("python3", 0);
        expect(yield* first.next).toMatchObject({ type: "finished", peakBytes: GiB });

        const second = yield* start(queue, write);
        expect(yield* second.next).toMatchObject({ budgetBytes: GiB });
      }),
    ),
  );

  it.effect("admits a waiting run on the budget its job learned while it waited", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        const queue = yield* makeQueue(machine, stateDir, 1001);
        const rig = (budgetBytes?: number) => ({
          holder: "T",
          command: "blender",
          args: ["-b", "--python", "/work/rig.py"],
          ...(budgetBytes === undefined ? {} : { budgetBytes }),
        });
        const x = yield* start(queue, job("X", "job-x", 50 * GiB));
        yield* x.next;
        const first = yield* start(queue, rig(5 * GiB));
        yield* first.next;
        // Unmeasured, it asks for 64 GB: 100 - 50 - 5 - 64 is far below the floor.
        const second = yield* start(queue, rig());
        expect(yield* second.next).toMatchObject({ type: "waiting", budgetBytes: 64 * GiB });

        machine.run("blender").memory = { peak: 4 * GiB };
        yield* machine.exit("blender", 0);
        yield* first.next;
        yield* TestClock.adjust("2 seconds");
        expect(yield* second.next).toMatchObject({
          type: "started",
          budgetBytes: 4 * GiB,
        });
        const status = yield* queue.status;
        expect(status.running.find((run) => run.holder === "T")?.budgetBytes).toBe(4 * GiB);
      }),
    ),
  );

  it.effect("stops a run whose owner died when it is cancelled, and says when it can't", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        const home = yield* makeQueue(machine, stateDir, 1001);
        const other = yield* makeQueue(machine, stateDir, 2002);
        const a = yield* start(other, job("A", "job-a", 10 * GiB));
        const started = yield* a.next;
        const b = yield* start(other, job("B", "job-b", 10 * GiB));
        const second = yield* b.next;
        machine.dead.add(2002);

        expect(yield* home.cancel(started.id)).toBe(true);
        expect(machine.run("job-a").stopped).toBe(true);

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const records = (yield* fs.readFileString(path.join(stateDir, "runs.jsonl")))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        expect(records).toContainEqual(
          expect.objectContaining({
            id: started.id,
            holder: "A",
            job: "job-a",
            outcome: "cancelled",
            budgetBytes: 10 * GiB,
          }),
        );

        machine.stopWorks = false;
        const failure = yield* home.cancel(second.id).pipe(Effect.flip);
        expect(failure._tag).toBe("HeavyRunStopError");
      }),
    ),
  );

  it.effect("keeps a run whose owner died before saving its cgroup while its scope is in use", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        machine.hideGroups = true;
        const home = yield* makeQueue(machine, stateDir, 1001);
        const other = yield* makeQueue(machine, stateDir, 2002);
        const a = yield* start(other, job("A", "job-a", 90 * GiB));
        yield* a.next;
        // The command returned, its owner died, and its children still run in the scope.
        machine.run("job-a").memory = { populated: true };
        machine.dead.add(2002);
        machine.dead.add(machine.run("job-a").pid);

        expect((yield* home.status).running.map((run) => run.holder)).toEqual(["A"]);
        machine.run("job-a").memory = { populated: false };
        expect((yield* home.status).running).toEqual([]);
      }),
    ),
  );

  it.effect("saves a run's process and cgroup on a later sample when the first save fails", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        const queue = yield* makeQueue(machine, stateDir, 1001);
        const file = (yield* Path.Path).join(stateDir, "queue.sqlite");
        const row = () => {
          const db = new NodeSqlite.DatabaseSync(file);
          try {
            return db.prepare("SELECT runPid, controlGroup FROM runs").get();
          } finally {
            db.close();
          }
        };
        // Another home holding the file's lock past the busy timeout fails these writes too.
        const db = new NodeSqlite.DatabaseSync(file);
        db.exec(
          "CREATE TRIGGER refuse BEFORE UPDATE OF runPid, controlGroup ON runs BEGIN SELECT RAISE(ABORT, 'busy'); END;",
        );
        const a = yield* start(queue, job("A", "job-a", 8 * GiB));
        yield* a.next;
        yield* TestClock.adjust("1 second");
        expect(row()).toEqual({ runPid: null, controlGroup: null });

        db.exec("DROP TRIGGER refuse");
        db.close();
        yield* TestClock.adjust("31 seconds");
        expect(row()).toEqual({
          runPid: machine.run("job-a").pid,
          controlGroup: expect.any(String),
        });
        expect(yield* queue.runningGroups).toEqual([
          { holder: "A", controlGroup: expect.any(String) },
        ]);
      }),
    ),
  );

  it.effect("a recheck that hangs, or a cancel that comes during it, never starts the run", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        const queue = yield* makeQueue(machine, stateDir, 1001);

        const hung = yield* start(queue, { ...job("A", "job-hung"), mayStart: () => Effect.never });
        yield* TestClock.adjust("31 seconds");
        expect(yield* hung.next).toMatchObject({
          type: "cancelled",
          refused: "T3 could not recheck whether this run may start.",
        });

        const checking = yield* Deferred.make<void>();
        const answer = yield* Deferred.make<string | undefined>();
        const late = yield* start(queue, {
          ...job("B", "job-late"),
          id: "late1",
          mayStart: () =>
            Deferred.succeed(checking, undefined).pipe(Effect.andThen(Deferred.await(answer))),
        });
        yield* Deferred.await(checking);
        expect(yield* queue.cancel("late1")).toBe(true);
        yield* Deferred.succeed(answer, undefined);
        expect(yield* late.next).toMatchObject({ type: "cancelled", id: "late1" });
        expect(machine.runs.has("job-hung") || machine.runs.has("job-late")).toBe(false);
      }),
    ),
  );

  it.effect.each([
    { name: "seen running at adoption, timed to when it is seen to end", endedBefore: false },
    { name: "already over at adoption, timed by its exit file", endedBefore: true },
  ])("leaves a detached run going for the next owner to adopt: $name", ({ endedBefore }) =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        const files = { output: `${stateDir}/x.log`, exit: `${stateDir}/x.exit` };
        // The first server starts a detached run, then stops.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const first = yield* makeQueue(machine, stateDir, 1001);
            const run = yield* start(first, {
              ...job("A", "job-a", 8 * GiB),
              id: "detached1",
              detached: files,
            });
            expect(yield* run.next).toMatchObject({ type: "started" });
            machine.run("job-a").memory = { populated: true, current: 3 * GiB, peak: 5 * GiB };
          }),
        );
        machine.dead.add(1001);
        expect(machine.run("job-a").stopped).toBe(false);
        const end = () => {
          machine.run("job-a").memory = { populated: false, peak: 6 * GiB };
          machine.dead.add(machine.run("job-a").pid);
        };
        if (endedBefore) end();

        // The next server of that home adopts it and finishes it once its scope is empty. It
        // reads no status first: that would sweep a run already over, as another home may.
        const second = yield* makeQueue(machine, stateDir, 1002);
        const running = { id: "detached1" };
        const exitFileTime = 90_000;
        const events = yield* Queue.unbounded<HeavyRunQueue.HeavyRunProgress>();
        yield* second
          .adopt({ id: running!.id, exit: Effect.succeed({ code: 7, endedAt: exitFileTime }) })
          .pipe(
            Stream.runForEach((event) => Queue.offer(events, event)),
            Effect.forkScoped,
          );
        yield* TestClock.adjust("2 seconds");
        if (!endedBefore) end();
        yield* TestClock.adjust("2 seconds");
        const finished = yield* Queue.take(events);
        expect(finished).toMatchObject({
          type: "finished",
          id: running!.id,
          exitCode: 7,
          peakBytes: 6 * GiB,
          cancelled: false,
        });
        const ranMs = finished.type === "finished" ? finished.ranMs : -1;
        if (endedBefore) expect(ranMs).toBe(90_000);
        else expect(ranMs).toBeLessThan(10_000);
        expect((yield* second.status).running).toEqual([]);
        // A run the queue no longer knows yields nothing to adopt, and isn't recorded again.
        const facts = { holder: "A", job: "job-a", askedAt: 0, startedAt: 0, budgetBytes: 1 };
        const none = yield* second
          .adopt({ id: running!.id, exit: Effect.succeed({ code: 0 }), facts })
          .pipe(Stream.runCollect);
        expect(none).toHaveLength(0);
        expect(yield* recordsOf(stateDir, running!.id)).toHaveLength(1);
      }),
    ),
  );

  it.effect.each([
    { name: "resumes from the peak its first owner kept", kept: true, partial: false },
    { name: "learns nothing without the peak its first owner saw", kept: false, partial: false },
    {
      name: "reports, but never learns, a peak an earlier adopter first saw",
      kept: true,
      partial: true,
    },
  ])("adopting a run across a restart $name", ({ kept, partial }) =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        const rig = {
          holder: "T",
          command: "blender",
          args: ["-b", "--python", "/work/rig.py"],
          detached: { output: `${stateDir}/p.log`, exit: `${stateDir}/p.exit` },
        };
        const passedOn: Array<number> = [];
        yield* Effect.scoped(
          Effect.gen(function* () {
            const first = yield* makeQueue(machine, stateDir, 1001);
            const run = yield* start(first, {
              ...rig,
              id: "peak1",
              onPeak: (bytes) => Effect.sync(() => passedOn.push(bytes)),
            });
            yield* run.next;
            machine.run("blender").memory = { populated: true, unreclaimable: 12 * GiB };
            yield* TestClock.adjust("1 second");
          }),
        );
        expect(passedOn).toEqual([12 * GiB]);
        machine.dead.add(1001);
        // By the time it is adopted, the run holds far less.
        machine.run("blender").memory = { populated: true, unreclaimable: 1 * GiB };

        const second = yield* makeQueue(machine, stateDir, 1002);
        const events = yield* Queue.unbounded<HeavyRunQueue.HeavyRunProgress>();
        yield* second
          .adopt({
            id: "peak1",
            exit: Effect.succeed({ code: 0 }),
            ...(kept ? { peakBytes: passedOn.at(-1) } : {}),
            partialPeak: partial,
          })
          .pipe(
            Stream.runForEach((event) => Queue.offer(events, event)),
            Effect.forkScoped,
          );
        yield* TestClock.adjust("1 second");
        machine.run("blender").memory = { populated: false };
        machine.dead.add(machine.run("blender").pid);
        yield* TestClock.adjust("2 seconds");
        expect(yield* Queue.take(events)).toMatchObject({
          type: "finished",
          peakBytes: kept ? 12 * GiB : 1 * GiB,
        });

        const next = yield* start(second, { ...rig, detached: undefined });
        expect(yield* next.next).toMatchObject({
          budgetBytes: kept && !partial ? 12 * GiB : 64 * GiB,
        });
      }),
    ),
  );

  it.effect("learns a swept run's recovered peak, once, as its own end would", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        const rig = {
          holder: "T",
          command: "blender",
          args: ["-b", "--python", "/work/rig.py"],
        };
        yield* Effect.scoped(
          Effect.gen(function* () {
            const first = yield* makeQueue(machine, stateDir, 1001);
            const run = yield* start(first, {
              ...rig,
              id: "swept72",
              detached: { output: `${stateDir}/r.log`, exit: `${stateDir}/r.exit` },
            });
            yield* run.next;
          }),
        );
        machine.dead.add(1001);
        machine.run("blender").memory = { populated: false };
        machine.dead.add(machine.run("blender").pid);
        yield* (yield* makeQueue(machine, stateDir, 2002)).status;

        const second = yield* makeQueue(machine, stateDir, 1002);
        const adopt = second
          .adopt({
            id: "swept72",
            exit: Effect.succeed({ code: 0 }),
            facts: {
              holder: "T",
              job: "rig.py",
              askedAt: 0,
              startedAt: 0,
              budgetBytes: 64 * GiB,
              jobKey: jobKeyOf("T", "/work/rig.py"),
            },
            peakBytes: 72 * GiB,
          })
          .pipe(Stream.runDrain);
        // One whose peak an earlier adopter first saw is recorded, not learned.
        yield* second
          .adopt({
            id: "partial80",
            exit: Effect.succeed({ code: 0 }),
            facts: {
              holder: "T",
              job: "rig.py",
              askedAt: 0,
              startedAt: 0,
              budgetBytes: 64 * GiB,
              jobKey: jobKeyOf("T", "/work/rig.py"),
            },
            peakBytes: 80 * GiB,
            partialPeak: true,
          })
          .pipe(Stream.runDrain);
        yield* adopt;
        yield* adopt;
        const next = yield* start(second, rig);
        expect(yield* next.next).toMatchObject({ budgetBytes: 72 * GiB });
        expect(yield* recordsOf(stateDir, "partial80")).toHaveLength(1);
      }),
    ),
  );

  it.effect(
    "a failed run, ended or recovered, never lowers the budget it ran on, borrowed included, while one out of memory raises it",
    () =>
      withState((stateDir) =>
        Effect.gen(function* () {
          const machine = new FakeMachine();
          const queue = yield* makeQueue(machine, stateDir, 1001);
          const bake = (holder: string) => ({
            holder,
            command: "blender",
            args: ["-b", "--python", "/work/bake.py"],
          });
          const run = (holder: string, peak: number, exitCode: number) =>
            Effect.gen(function* () {
              const started = yield* start(queue, bake(holder));
              const event = yield* started.next;
              machine.run("blender").memory = { peak };
              yield* machine.exit("blender", exitCode);
              yield* started.next;
              return event.type === "started" ? event.budgetBytes : undefined;
            });
          yield* run("A", 48 * GiB, 0);
          expect(yield* run("B", 128 * 1024 ** 2, 1)).toBe(48 * GiB);
          // And when its end is recovered after a restart.
          const recovered = (id: string, code: number, peakBytes: number) =>
            queue
              .adopt({
                id,
                exit: Effect.succeed({ code }),
                facts: {
                  holder: "C",
                  job: "bake.py",
                  askedAt: 0,
                  startedAt: 0,
                  budgetBytes: 48 * GiB,
                  jobKey: jobKeyOf("C", "/work/bake.py"),
                },
                peakBytes,
              })
              .pipe(Stream.runDrain);
          yield* recovered("crashC", 1, 128 * 1024 ** 2);
          for (const holder of ["B", "C"]) {
            expect(yield* run(holder, 48 * GiB, 0)).toBe(48 * GiB);
          }
          yield* recovered("oomC", 137, 60 * GiB);
          expect(yield* run("C", 1 * GiB, 0)).toBe(60 * GiB);
        }),
      ),
  );

  it.effect("reports a run cancelled while its home was down as cancelled, when adopted", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        yield* Effect.scoped(
          Effect.gen(function* () {
            const first = yield* makeQueue(machine, stateDir, 1001);
            const run = yield* start(first, {
              ...job("A", "job-a", 8 * GiB),
              id: "stopped1",
              detached: { output: `${stateDir}/c.log`, exit: `${stateDir}/c.exit` },
            });
            yield* run.next;
          }),
        );
        // Its home is down; another cancels it, stopping its scope and recording it.
        machine.dead.add(1001);
        expect(yield* (yield* makeQueue(machine, stateDir, 2002)).cancel("stopped1")).toBe(true);

        const second = yield* makeQueue(machine, stateDir, 1002);
        const events = yield* second
          .adopt({
            id: "stopped1",
            exit: Effect.succeed({ code: 143 }),
            facts: { holder: "A", job: "job-a", askedAt: 0, startedAt: 0, budgetBytes: 8 * GiB },
          })
          .pipe(Stream.runCollect);
        expect(Array.from(events)).toEqual([
          expect.objectContaining({ type: "finished", exitCode: 143, cancelled: true }),
        ]);
      }),
    ),
  );

  it.effect("lets exactly one of two homes claim a run, with or without its row", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        yield* Effect.scoped(
          Effect.gen(function* () {
            const first = yield* makeQueue(machine, stateDir, 1001);
            const run = yield* start(first, {
              ...job("A", "job-a", 8 * GiB),
              id: "rowed1",
              detached: { output: `${stateDir}/a.log`, exit: `${stateDir}/a.exit` },
            });
            yield* run.next;
          }),
        );
        // Its owner is alive: nobody else may take it.
        const live = yield* makeQueue(machine, stateDir, 3003);
        expect(yield* live.claim("rowed1")).toBe(false);
        machine.dead.add(1001);
        const [x, y] = [
          yield* makeQueue(machine, stateDir, 1002),
          yield* makeQueue(machine, stateDir, 2002),
        ];
        const withRow = yield* Effect.all([x.claim("rowed1"), y.claim("rowed1")], {
          concurrency: "unbounded",
        });
        expect(withRow.filter(Boolean)).toHaveLength(1);
        // The claim outlives the row, as when the run ends and another home's read sweeps it,
        // until it is let go.
        const [rowWinner, rowLoser] = withRow[0] ? [x, y] : [y, x];
        const path = yield* Path.Path;
        const state = HeavyRunState.open(path.join(stateDir, "queue.sqlite"));
        state.delete("rowed1");
        state.close();
        expect(yield* rowLoser.claim("rowed1")).toBe(false);
        yield* rowWinner.release("rowed1");
        expect(yield* rowLoser.claim("rowed1")).toBe(true);
        // A run with no row, such as one swept after it ended.
        const swept = yield* Effect.all([x.claim("swept1"), y.claim("swept1")], {
          concurrency: "unbounded",
        });
        expect(swept.filter(Boolean)).toHaveLength(1);
        // The winner may take it again; the other may once the winner is gone.
        const winner = swept[0] ? x : y;
        const loser = swept[0] ? y : x;
        expect(yield* winner.claim("swept1")).toBe(true);
        expect(yield* loser.claim("swept1")).toBe(false);
        machine.dead.add(swept[0] ? 1002 : 2002);
        expect(yield* loser.claim("swept1")).toBe(true);
      }),
    ),
  );

  it.effect(
    "waits out another process's lock on the queue file without blocking, then writes",
    () =>
      withState((stateDir) =>
        Effect.gen(function* () {
          const queue = yield* makeQueue(new FakeMachine(), stateDir, 1001);
          const seed = (script: string) =>
            queue.seed({ holder: "A", script, peakBytes: GiB, durationMs: 1 });
          // Another T3 build mid-transaction, as one frozen under swap would be.
          const other = new NodeSqlite.DatabaseSync(`${stateDir}/queue.sqlite`);
          other.exec("BEGIN IMMEDIATE");

          // Waiting synchronously, the write would finish or fail before the fork returned.
          const waiting = yield* seed("a.py").pipe(Effect.forkChild);
          yield* TestClock.adjust("4 seconds");
          expect(waiting.pollUnsafe()).toBeUndefined();
          other.exec("ROLLBACK");
          yield* TestClock.adjust("10 millis");
          expect(yield* Fiber.join(waiting)).toBe(true);

          // Held past the deadline, the write fails as it always has.
          other.exec("BEGIN IMMEDIATE");
          const late = yield* seed("b.py").pipe(Effect.forkChild);
          yield* TestClock.adjust("6 seconds");
          const failed = yield* Fiber.await(late);
          other.exec("ROLLBACK");
          other.close();
          expect(Exit.isFailure(failed)).toBe(true);
          expect(String(Exit.isFailure(failed) && failed.cause)).toContain("database is locked");
        }),
      ),
  );

  it.effect("takes no run whose claim it couldn't write", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        yield* Effect.scoped(
          Effect.gen(function* () {
            const first = yield* makeQueue(machine, stateDir, 1001);
            const run = yield* start(first, {
              ...job("A", "job-a", 8 * GiB),
              id: "rowed2",
              detached: { output: `${stateDir}/b.log`, exit: `${stateDir}/b.exit` },
            });
            yield* run.next;
          }),
        );
        machine.dead.add(1001);
        const queue = yield* makeQueue(machine, stateDir, 1002);
        const path = yield* Path.Path;
        // Both stores refuse the write, as a full disk or a broken file would.
        for (const [file, sql] of [
          [
            "queue.sqlite",
            "CREATE TRIGGER refuse BEFORE UPDATE OF ownerPid ON runs BEGIN SELECT RAISE(ABORT, 'refused'); END;",
          ],
          [
            "claims.sqlite",
            "CREATE TRIGGER refuse BEFORE INSERT ON claims BEGIN SELECT RAISE(ABORT, 'refused'); END;",
          ],
        ] as const) {
          const db = new NodeSqlite.DatabaseSync(path.join(stateDir, file));
          db.exec(sql);
          db.close();
        }
        expect(yield* queue.claim("rowed2")).toBe(false);
        expect(yield* queue.claim("swept2")).toBe(false);
      }),
    ),
  );

  it.effect("records once a detached run another home swept before it was adopted", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        const files = { output: `${stateDir}/s.log`, exit: `${stateDir}/s.exit` };
        yield* Effect.scoped(
          Effect.gen(function* () {
            const first = yield* makeQueue(machine, stateDir, 1001);
            const run = yield* start(first, {
              ...job("A", "job-a", 8 * GiB),
              id: "swept1",
              detached: files,
            });
            yield* run.next;
          }),
        );
        // Its server stopped, then it ended, and another home's read swept its row.
        machine.dead.add(1001);
        machine.run("job-a").memory = { populated: false };
        machine.dead.add(machine.run("job-a").pid);
        expect((yield* (yield* makeQueue(machine, stateDir, 2002)).status).running).toEqual([]);

        const second = yield* makeQueue(machine, stateDir, 1002);
        const adopt = second
          .adopt({
            id: "swept1",
            exit: Effect.succeed({ code: 7, endedAt: 5000 }),
            facts: { holder: "A", job: "job-a", askedAt: 0, startedAt: 1000, budgetBytes: 8 * GiB },
            peakBytes: 3 * GiB,
          })
          .pipe(Stream.runCollect);
        expect(yield* adopt).toHaveLength(0);
        yield* adopt;
        expect(yield* recordsOf(stateDir, "swept1")).toEqual([
          expect.objectContaining({
            holder: "A",
            job: "job-a",
            waitedMs: 1000,
            ranMs: 4000,
            budgetBytes: 8 * GiB,
            peakBytes: 3 * GiB,
            exitCode: 7,
            outcome: "finished",
          }),
        ]);
      }),
    ),
  );

  it.effect("keeps a detached run whose request was interrupted as it launched, for adoption", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        machine.launching = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
        machine.launchGate = yield* Deferred.make<void>();
        const queue = yield* makeQueue(machine, stateDir, 1001);
        const request = yield* queue
          .request({
            ...job("A", "job-a", 8 * GiB),
            id: "launching1",
            detached: { output: `${stateDir}/l.log`, exit: `${stateDir}/l.exit` },
          })
          .pipe(Stream.runDrain, Effect.forkChild);
        const launching = yield* Deferred.await(machine.launching);
        // The run's owner goes away while the run is being started: the fiber that launches is
        // told at once, while it still waits at the gate.
        launching.interruptUnsafe();
        yield* Deferred.succeed(machine.launchGate, undefined);
        yield* Fiber.await(launching);
        yield* Fiber.interrupt(request);
        expect(machine.run("job-a").stopped).toBe(false);
        expect((yield* queue.status).running.map((run) => run.id)).toEqual(["launching1"]);
        expect((yield* queue.status).running[0]?.budgetBytes).toBe(8 * GiB);
      }),
    ),
  );

  it.effect("retires a run its owner admitted but never started, once adoption finds it gone", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        machine.hangLaunch = true;
        const files = { output: `${stateDir}/y.log`, exit: `${stateDir}/y.exit` };
        // The owner crashes while launching: none of its cleanup runs, so its row stays.
        const first = yield* makeQueue(machine, stateDir, 1001);
        yield* start(first, { ...job("A", "job-a", 8 * GiB), id: "never1", detached: files });
        yield* TestClock.adjust("1 second");
        machine.dead.add(1001);

        const second = yield* makeQueue(machine, stateDir, 1002);
        const adopted = yield* second
          .adopt({
            id: "never1",
            exit: Effect.fail(
              new HeavyRunHost.HeavyRunLaunchError({ command: "x", cause: "none" }),
            ),
          })
          .pipe(Stream.runCollect, Effect.exit);
        expect(adopted._tag).toBe("Failure");
        // It no longer holds memory, though a live owner adopted it.
        expect((yield* second.status).running).toEqual([]);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        expect(yield* fs.readFileString(path.join(stateDir, "runs.jsonl"))).toContain(
          '"outcome":"cancelled"',
        );
      }),
    ),
  );

  it.effect("removes a run whose launch failed, so it holds no memory", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        machine.failLaunch = true;
        const queue = yield* makeQueue(machine, stateDir, 1001);
        const failed = yield* queue
          .request({
            ...job("A", "job-a", 8 * GiB),
            detached: { output: `${stateDir}/z.log`, exit: `${stateDir}/z.exit` },
          })
          .pipe(Stream.runCollect, Effect.exit);
        expect(failed._tag).toBe("Failure");
        expect((yield* queue.status).running).toEqual([]);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        expect(yield* fs.readFileString(path.join(stateDir, "runs.jsonl"))).toContain(
          '"outcome":"cancelled"',
        );
      }),
    ),
  );

  it.effect("cancels a run on a machine without scopes, which only its owner can see", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        machine.scopes = false;
        const queue = yield* makeQueue(machine, stateDir, 1001);

        const direct = yield* start(queue, { ...job("A", "job-a"), id: "direct1" });
        yield* direct.next;
        expect(yield* queue.cancel("direct1")).toBe(true);
        expect(yield* direct.next).toMatchObject({ type: "finished", cancelled: true });
        expect(machine.run("job-a").stopped).toBe(true);
        expect(yield* queue.cancel("direct1")).toBe(false);
      }),
    ),
  );

  it.effect("records a run on a machine without scopes, where it runs directly", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        machine.scopes = false;
        const queue = yield* makeQueue(machine, stateDir, 1001);

        const direct = yield* start(queue, job("A", "job-a"));
        expect(yield* direct.next).toMatchObject({ type: "started", measured: false });
        yield* machine.exit("job-a", 4);
        yield* direct.next;

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const [record] = (yield* fs.readFileString(path.join(stateDir, "runs.jsonl")))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        expect(record).toMatchObject({ holder: "A", job: "job-a", exitCode: 4, peakBytes: null });
      }),
    ),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "keeps its folder, queue and run log to its user, tightening ones an older T3 made",
    () =>
      withState((stateDir) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const modeOf = (file: string) =>
            fs.stat(file).pipe(Effect.map((info) => info.mode & 0o777));
          const runOnce = (machine: FakeMachine, dir: string) =>
            Effect.gen(function* () {
              const run = yield* start(yield* makeQueue(machine, dir, 1001), job("A", "job-a"));
              yield* run.next;
              yield* machine.exit("job-a", 0);
              yield* run.next;
            });

          const fresh = path.join(stateDir, "fresh", "queue");
          yield* runOnce(new FakeMachine(), fresh);
          expect(yield* modeOf(fresh)).toBe(0o700);
          expect(yield* modeOf(path.join(fresh, "queue.sqlite"))).toBe(0o600);
          expect(yield* modeOf(path.join(fresh, "runs.jsonl"))).toBe(0o600);

          const older = path.join(stateDir, "older");
          yield* fs.makeDirectory(older, { mode: 0o755 });
          yield* fs.writeFileString(path.join(older, "runs.jsonl"), "", { mode: 0o644 });
          yield* fs.chmod(older, 0o755);
          yield* makeQueue(new FakeMachine(), older, 1001);
          expect(yield* modeOf(older)).toBe(0o700);
          expect(yield* modeOf(path.join(older, "runs.jsonl"))).toBe(0o600);

          // Without scopes, the run log alone is written.
          const direct = new FakeMachine();
          direct.scopes = false;
          const directDir = path.join(stateDir, "direct", "queue");
          yield* runOnce(direct, directDir);
          expect(yield* modeOf(directDir)).toBe(0o700);
          expect(yield* modeOf(path.join(directDir, "runs.jsonl"))).toBe(0o600);

          // And an older T3's folder, where it runs directly.
          const directOlder = path.join(stateDir, "direct-older");
          yield* fs.makeDirectory(directOlder);
          yield* fs.writeFileString(path.join(directOlder, "runs.jsonl"), "", { mode: 0o644 });
          yield* fs.chmod(directOlder, 0o755);
          const again = new FakeMachine();
          again.scopes = false;
          yield* runOnce(again, directOlder);
          expect(yield* modeOf(directOlder)).toBe(0o700);
          expect(yield* modeOf(path.join(directOlder, "runs.jsonl"))).toBe(0o600);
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

describe("scriptOf", () => {
  it("stops reading Blender's options at `--`, as Blender and the shim do", () => {
    expect(HeavyRunQueue.scriptOf("blender", ["-b", "--python", "rig.py", "--", "x"])).toBe(
      "rig.py",
    );
    // A `--python` after `--` is the script's own argument: this is a render of x.blend.
    expect(HeavyRunQueue.scriptOf("blender", ["-b", "x.blend", "--", "--python", "x.py"])).toBe(
      "x.blend",
    );
  });
});

describe("parseMemorySize", () => {
  it("reads an explicit B as bytes, and a bare number as gigabytes", () => {
    expect(HeavyRunQueue.parseMemorySize("1048576B")).toBe(1024 ** 2);
    expect(HeavyRunQueue.parseMemorySize("512 b")).toBe(512);
    expect(HeavyRunQueue.parseMemorySize("13")).toBe(13 * GiB);
    expect(HeavyRunQueue.parseMemorySize("13GB")).toBe(13 * GiB);
    expect(HeavyRunQueue.parseMemorySize("500MiB")).toBe(500 * 1024 ** 2);
    expect(HeavyRunQueue.parseMemorySize("1.5T")).toBe(1.5 * 1024 ** 4);
    expect(HeavyRunQueue.parseMemorySize("5iB")).toBe(undefined);
  });
});

describe("describeWaiting", () => {
  it("names a few holders briefly for an agent and counts the rest", () => {
    const now = Date.parse("2026-11-30T12:00:00Z");
    const holders = Array.from({ length: 5 }, (_, index) => ({
      id: String(index),
      holder: index === 0 ? "w".repeat(500) : `thread-${index}`,
      job: "check.py",
      state: "running" as const,
      budgetBytes: 10 * GiB,
      since: "2026-11-30T11:50:00.000Z",
    }));
    const event = {
      type: "waiting" as const,
      id: "x",
      reason: "memory" as const,
      budgetBytes: 66 * GiB,
      spareBytes: 4 * GiB,
      floorBytes: 20 * GiB,
      holders,
      programs: [],
      ahead: undefined,
    };
    const brief = HeavyRunQueue.describeWaiting(event, now, { brief: true });
    expect(brief).toContain(`${"w".repeat(59)}…`);
    expect(brief).not.toContain("w".repeat(61));
    expect(brief).toContain("thread-2");
    expect(brief).not.toContain("thread-3");
    expect(brief).toContain("and 2 more");
    expect(HeavyRunQueue.describeWaiting(event, now)).toContain("thread-4");
  });
});

describe("describeRun", () => {
  const now = Date.parse("2026-11-30T12:00:00Z");
  const run = {
    id: "1",
    holder: "rig thread",
    job: "rig_fix.py",
    budgetBytes: 14 * GiB,
    since: "2026-11-30T11:55:48.000Z",
  };

  it("gives sizes under a gigabyte in megabytes, so a small run never reads as 0.0 GB", () => {
    const small = HeavyRunQueue.describeRun(
      {
        ...run,
        state: "running",
        budgetBytes: Math.round(0.6 * GiB),
        usedBytes: 3 * 1024 ** 2,
      },
      now,
    );
    expect(small).toContain("uses 3 MB, running");
    // Its budget counts only until its use is read, and is shown only then.
    expect(HeavyRunQueue.describeRun({ ...run, state: "running" }, now)).toContain(
      "is counted at its 14.0 GB budget until its use is read",
    );
  });
});

describe("HeavyRunQueue hosted programs", () => {
  const blender = (id: string, holder: string, budgetBytes: number) => ({
    id,
    holder,
    program: "Blender (scene.blend)",
    profile: "blender",
    budgetBytes,
  });

  it.effect(
    "makes heavy runs wait for a hosted program, counting its budget until it is read",
    () =>
      withState((stateDir) =>
        Effect.gen(function* () {
          const machine = new FakeMachine();
          const queue = yield* makeQueue(machine, stateDir, 1001);
          const scope = yield* Scope.make();
          const hold = yield* queue
            .holdProgram(blender("p1", "thread-1", 40 * GiB))
            .pipe(Scope.provide(scope));

          // Not read yet: 100 free - its 40 - 50 = 10, below the floor, though no run runs.
          const a = yield* start(queue, job("A", "job-a", 50 * GiB));
          const waiting = yield* a.next;
          expect(waiting).toMatchObject({
            type: "waiting",
            reason: "memory",
            spareBytes: 40 * GiB,
          });
          expect(waiting.type === "waiting" && waiting.programs.map((p) => p.holder)).toEqual([
            "thread-1",
          ]);
          expect(
            waiting.type === "waiting" &&
              HeavyRunQueue.describeWaiting(waiting, Date.parse(waiting.programs[0]!.since)),
          ).toContain(
            "thread-1 (Blender (scene.blend)) is a hosted program counted at its 40.0 GB budget until its use is read",
          );

          // Read at 30 GB, already off free memory: 70 - 50 = 20, the floor. What it may still
          // grow into isn't held back.
          yield* hold.report({ usedBytes: 30 * GiB, gpuUsedBytes: 2 * GiB });
          machine.available = 70 * GiB;
          const [program] = (yield* queue.status).programs ?? [];
          expect(program).toMatchObject({
            id: "p1",
            holder: "thread-1",
            usedBytes: 30 * GiB,
            gpuUsedBytes: 2 * GiB,
          });
          expect(HeavyRunQueue.describeProgram(program!, Date.parse(program!.since))).toBe(
            "thread-1 (Blender (scene.blend)) is a hosted program using 30.0 GB, 2.0 GB of GPU memory, open 0 min",
          );
          yield* TestClock.adjust("2 seconds");
          expect(yield* a.next).toMatchObject({ type: "started" });

          // It quits; nothing ever stopped it.
          yield* Scope.close(scope, Exit.void);
          expect((yield* queue.status).programs).toEqual([]);
        }),
      ),
  );

  it.effect("learns each profile's peaks, keeping the largest of its recent runs", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        const queue = yield* makeQueue(machine, stateDir, 1001);
        expect(yield* queue.programPeaks("blender")).toEqual({});
        for (const [used, gpu] of [
          [3 * GiB, 1 * GiB],
          [5 * GiB, 512 * 1024 ** 2],
        ] as const) {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const hold = yield* queue.holdProgram(blender(`run-${used}`, "thread-1", GiB));
              yield* hold.report({ usedBytes: used, gpuUsedBytes: gpu });
              yield* hold.report({ usedBytes: used / 2, gpuUsedBytes: gpu / 2 });
            }),
          );
        }
        expect(yield* queue.programPeaks("blender")).toEqual({
          peakBytes: 5 * GiB,
          gpuPeakBytes: 1 * GiB,
        });
        expect(yield* queue.programPeaks("freecad")).toEqual({});
      }),
    ),
  );

  it.effect("has a program's open wait for memory in the queue, then holds it as admitted", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        const queue = yield* makeQueue(machine, stateDir, 1001);
        const a = yield* start(queue, job("A", "job-a", 70 * GiB));
        yield* a.next;

        const events = yield* Queue.unbounded<HeavyRunQueue.HeavyRunProgress>();
        const admitted = yield* queue
          .admitProgram(blender("p2", "thread-2", 30 * GiB), (event) =>
            Queue.offer(events, event).pipe(Effect.asVoid),
          )
          .pipe(Effect.scoped, Effect.forkScoped);
        const waiting = yield* Queue.take(events);
        expect(waiting).toMatchObject({ type: "waiting", id: "p2", budgetBytes: 30 * GiB });
        expect((yield* queue.status).waiting.map((run) => run.holder)).toEqual(["thread-2"]);

        yield* machine.exit("job-a", 0);
        yield* a.next;
        yield* TestClock.adjust("2 seconds");
        expect(yield* Fiber.join(admitted)).toBe("admitted");
        // Released with its scope: the program's own hold takes over from there.
        expect((yield* queue.status).programs).toEqual([]);
      }),
    ),
  );

  it.effect("hands an admitted open's place to the program's own hold: counted once, no gap", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        const queue = yield* makeQueue(machine, stateDir, 1001);
        const admission = yield* Scope.make();
        const waitedAs = {
          ...blender("p7", "thread-7", 6 * GiB),
          program: "Blender (scene.blend, working copy)",
        };
        expect(
          yield* queue.admitProgram(waitedAs, () => Effect.void).pipe(Scope.provide(admission)),
        ).toBe("admitted");
        // Admitted, it counts at once, before the program has started.
        expect((yield* queue.status).programs?.map((program) => program.id)).toEqual(["p7"]);
        const run = yield* Scope.make();
        // Running, it is named by the copy it opened; the queue keeps the name it waited under.
        const hold = yield* queue
          .holdProgram({ ...waitedAs, program: "Blender (scene.wip-1a2b.blend)" })
          .pipe(Scope.provide(run));
        yield* hold.report({ usedBytes: GiB });
        // The admission ends; the program's hold keeps the one place.
        yield* Scope.close(admission, Exit.void);
        expect((yield* queue.status).programs).toMatchObject([
          { id: "p7", program: "Blender (scene.blend, working copy)", usedBytes: GiB },
        ]);
        yield* Scope.close(run, Exit.void);
        expect((yield* queue.status).programs).toEqual([]);

        // An admission nothing took over goes with its scope.
        yield* queue
          .admitProgram(blender("p8", "thread-8", 6 * GiB), () => Effect.void)
          .pipe(Effect.scoped);
        expect((yield* queue.status).programs).toEqual([]);
      }),
    ),
  );

  it.effect("admits concurrent opens on the GPU one at a time, counting what each reserved", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        const queue = yield* makeQueue(machine, stateDir, 1001);
        // The roomiest card has 10 GB below 90%; each open needs 6 GB of it.
        const gpu = Effect.succeed({ budgetBytes: 6 * GiB, room: 10 * GiB });
        const events = yield* Queue.unbounded<HeavyRunQueue.HeavyRunProgress>();
        const open = (id: string, scope: Scope.Scope) =>
          queue
            .admitProgram({ ...blender(id, `thread-${id}`, 4 * GiB), gpu }, (event) =>
              Queue.offer(events, event).pipe(Effect.asVoid),
            )
            .pipe(Scope.provide(scope), Effect.forkScoped);
        const firstPlace = yield* Scope.make();
        const first = yield* open("g1", firstPlace);
        const secondPlace = yield* Scope.make();
        const second = yield* open("g2", secondPlace);
        expect(yield* Fiber.join(first)).toBe("admitted");
        // The first's reservation counts at once: the second waits for GPU room.
        expect(yield* Queue.take(events)).toMatchObject({
          type: "waiting",
          id: "g2",
          reason: "gpuMemory",
          detail: "needs 6.0 GB of GPU memory, and 4.0 GB is spare below 90% of a GPU",
        });
        yield* Scope.close(firstPlace, Exit.void);
        yield* TestClock.adjust("2 seconds");
        expect(yield* Fiber.join(second)).toBe("admitted");
        yield* Scope.close(secondPlace, Exit.void);
      }),
    ),
  );

  it.effect("lets an open past the GPU's room in when no hosted program holds the GPU", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        const queue = yield* makeQueue(machine, stateDir, 1001);
        // Waiting frees nothing T3 holds, so it would wait for ever.
        const admitted = yield* queue
          .admitProgram(
            {
              ...blender("g3", "thread-3", 4 * GiB),
              gpu: Effect.succeed({ budgetBytes: 30 * GiB, room: 10 * GiB }),
            },
            () => Effect.void,
          )
          .pipe(Effect.scoped);
        expect(admitted).toBe("admitted");
      }),
    ),
  );

  it.effect(
    "keeps a program's budget counted when its first reading lands after the machine is read",
    () =>
      withState((stateDir) =>
        Effect.gen(function* () {
          const machine = new FakeMachine();
          const queue = yield* makeQueue(machine, stateDir, 1001);
          const p1 = yield* queue.holdProgram({
            ...blender("p1", "thread-1", 50 * GiB),
            gpuBudgetBytes: 8 * GiB,
          });
          // Free memory and the card are read with p1 holding none; it takes 40 GB and 6 GB of
          // them, and reports its first sample, before the decision is made. The GPU reading is
          // the gate: it comes after free memory is read and before the decision. Read again,
          // the machine shows what p1 took.
          let p1Reads = 0;
          const firstSampleDuringRead = Effect.suspend(() => {
            if (p1Reads++ > 0) return Effect.succeed({ budgetBytes: 6 * GiB, room: 4 * GiB });
            return p1.report({ usedBytes: 40 * GiB, gpuUsedBytes: 6 * GiB }).pipe(
              Effect.tap(() => Effect.sync(() => (machine.available = 60 * GiB))),
              Effect.as({ budgetBytes: 6 * GiB, room: 10 * GiB }),
            );
          });
          expect(
            yield* queue.reserveProgram({
              ...blender("r1", "thread-2", 70 * GiB),
              gpu: firstSampleDuringRead,
            }),
          ).toMatchObject({ reserved: false, short: "memory" });

          // Its first sample lands after the snapshot but before the card is read, which is
          // already net of it: decided again on fresh readings, a file that fits opens.
          const p3 = yield* queue.holdProgram({
            ...blender("p3", "thread-5", GiB),
            gpuBudgetBytes: 8 * GiB,
          });
          let p3Reads = 0;
          const sampleBeforeCardRead = Effect.suspend(() =>
            (p3Reads++ === 0 ? p3.report({ usedBytes: GiB, gpuUsedBytes: GiB }) : Effect.void).pipe(
              Effect.as({ budgetBytes: 6 * GiB, room: 10 * GiB }),
            ),
          );
          expect(
            yield* queue.reserveProgram({
              ...blender("r2", "thread-6", GiB),
              gpu: sampleBeforeCardRead,
            }),
          ).toMatchObject({ reserved: true });
          yield* queue.unreserveProgram("r2");

          // The same for the GPU alone, and for an agent's open, which waits.
          yield* queue.unreserveProgram("r1");
          machine.available = 60 * GiB;
          const p2 = yield* queue.holdProgram({
            ...blender("p2", "thread-3", GiB),
            gpuBudgetBytes: 8 * GiB,
          });
          let reads = 0;
          const gpu = Effect.suspend(() =>
            reads++ === 0
              ? p2
                  .report({ usedBytes: GiB, gpuUsedBytes: 6 * GiB })
                  .pipe(Effect.as({ budgetBytes: 6 * GiB, room: 10 * GiB }))
              : Effect.succeed({ budgetBytes: 6 * GiB, room: 4 * GiB }),
          );
          const events = yield* Queue.unbounded<HeavyRunQueue.HeavyRunProgress>();
          const opening = yield* queue
            .admitProgram({ ...blender("a1", "thread-4", GiB), gpu }, (event) =>
              Queue.offer(events, event).pipe(Effect.asVoid),
            )
            .pipe(Effect.scoped, Effect.forkScoped);
          const first = yield* Effect.raceFirst(
            Queue.take(events),
            Fiber.join(opening).pipe(Effect.map((answer) => ({ type: answer }))),
          );
          expect(first).toMatchObject({ type: "waiting", reason: "gpuMemory" });
        }),
      ),
  );

  it.effect(
    "counts an open program's GPU budget until its use is read, then only what it uses",
    () =>
      withState((stateDir) =>
        Effect.gen(function* () {
          const machine = new FakeMachine();
          const queue = yield* makeQueue(machine, stateDir, 1001);
          // The card's room below 90%, as read now: what programs use is already off it.
          const need = (budgetBytes: number) => Effect.succeed({ budgetBytes, room: 10 * GiB });
          yield* Effect.scoped(
            Effect.gen(function* () {
              const holds = yield* Effect.forEach(["p1", "p2"], (id) =>
                queue.holdProgram({ ...blender(id, `thread-${id}`, GiB), gpuBudgetBytes: 8 * GiB }),
              );
              // Not read yet, so not in the card's reading: their budgets count.
              expect(
                yield* queue.reserveProgram({ ...blender("r1", "thread-3", GiB), gpu: need(GiB) }),
              ).toMatchObject({ reserved: false, short: "gpuMemory" });
              // Read at 1 GB each, budgets of 8: their growth is no longer held back.
              for (const hold of holds) yield* hold.report({ usedBytes: GiB, gpuUsedBytes: GiB });
              expect(
                yield* queue.reserveProgram({
                  ...blender("r2", "thread-3", GiB),
                  gpu: need(9 * GiB),
                }),
              ).toMatchObject({ reserved: true });
              yield* queue.unreserveProgram("r2");
              // An open past the card's actual room still waits.
              expect(
                yield* queue.reserveProgram({
                  ...blender("r3", "thread-3", GiB),
                  gpu: need(11 * GiB),
                }),
              ).toMatchObject({ reserved: false, short: "gpuMemory" });
              // Unknown now (N/A from the driver), though read before: the card's reading already
              // holds what it uses, so its budget never counts again.
              yield* holds[0]!.report({ usedBytes: GiB, gpuUsedBytes: undefined });
              expect((yield* queue.status).programs?.[0]?.gpuUsedBytes).toBeUndefined();
              expect(
                yield* queue.reserveProgram({
                  ...blender("r4", "thread-3", GiB),
                  gpu: need(9 * GiB),
                }),
              ).toMatchObject({ reserved: true });
            }),
          );
          expect(yield* queue.programPeaks("blender")).toMatchObject({ gpuPeakBytes: GiB });
        }),
      ),
  );

  it.effect("reserves a person's open in one step, refusing a second that no longer fits", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        const queue = yield* makeQueue(machine, stateDir, 1001);
        const none = Effect.succeed({ budgetBytes: 0, room: undefined });
        expect(
          yield* queue.reserveProgram({ ...blender("r1", "thread-1", 50 * GiB), gpu: none }),
        ).toMatchObject({ reserved: true });
        // 100 free - 50 reserved - 50 = 0, below the floor: the first counts at once.
        const refused = yield* queue.reserveProgram({
          ...blender("r2", "thread-2", 50 * GiB),
          gpu: none,
        });
        expect(refused).toMatchObject({ reserved: false, short: "memory" });
        expect(refused.reserved === false && refused.programs.map((program) => program.id)).toEqual(
          ["r1"],
        );
        // GPU memory too: the first's reservation is what the second can't fit beside.
        const gpu = Effect.succeed({ budgetBytes: 6 * GiB, room: 10 * GiB });
        yield* queue.unreserveProgram("r1");
        expect(
          yield* queue.reserveProgram({ ...blender("r3", "thread-3", GiB), gpu }),
        ).toMatchObject({ reserved: true });
        expect(
          yield* queue.reserveProgram({ ...blender("r4", "thread-4", GiB), gpu }),
        ).toMatchObject({ reserved: false, short: "gpuMemory" });
        // A reservation the program's own hold took over stays when it is let go.
        yield* queue.holdProgram(blender("r3", "thread-3", GiB));
        yield* queue.unreserveProgram("r3");
        expect((yield* queue.status).programs?.map((program) => program.id)).toEqual(["r3"]);
      }),
    ),
  );

  it.effect(
    "never lets age hold back a run or a program open that fits behind a program open",
    () =>
      withState((stateDir) =>
        Effect.gen(function* () {
          const machine = new FakeMachine();
          const queue = yield* makeQueue(machine, stateDir, 1001);
          yield* queue.holdProgram({
            ...blender("held", "thread-0", 2 * GiB),
            gpuBudgetBytes: GiB,
          });
          // Only the GPU keeps it waiting, past the aging limit.
          yield* queue
            .admitProgram(
              {
                ...blender("g5", "thread-5", 2 * GiB),
                gpu: Effect.succeed({ budgetBytes: 8 * GiB, room: 4 * GiB }),
              },
              () => Effect.void,
            )
            .pipe(Effect.scoped, Effect.forkScoped);
          yield* TestClock.adjust("21 minutes");
          const run = yield* start(queue, job("A", "job-a", 10 * GiB));
          expect(yield* run.next).toMatchObject({ type: "started" });

          // A run waiting past the aging limit goes before newer runs, never before an open
          // that fits: if there is room for the file, it opens.
          const big = yield* start(queue, job("B", "job-b", 90 * GiB));
          expect(yield* big.next).toMatchObject({ type: "waiting", reason: "memory" });
          yield* TestClock.adjust("21 minutes");
          const events = yield* Queue.unbounded<HeavyRunQueue.HeavyRunProgress>();
          const opening = yield* queue
            .admitProgram(blender("g6", "thread-6", 2 * GiB), (event) =>
              Queue.offer(events, event).pipe(Effect.asVoid),
            )
            .pipe(Effect.scoped, Effect.forkScoped);
          expect(
            yield* Effect.raceFirst(
              Fiber.join(opening),
              Queue.take(events).pipe(Effect.map((event) => event.type)),
            ),
          ).toBe("admitted");
        }),
      ),
  );

  it.effect("works on a queue file an earlier build of hosted programs made", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        // Its tables, as that build made them: no held flag, and a GPU peak that can't be null.
        const legacy = new NodeSqlite.DatabaseSync(`${stateDir}/queue.sqlite`);
        legacy.exec(`
          CREATE TABLE programs (id TEXT PRIMARY KEY, holder TEXT NOT NULL, program TEXT NOT NULL,
            profile TEXT NOT NULL, budget INTEGER NOT NULL, gpuBudget INTEGER, used INTEGER,
            gpuUsed INTEGER, startedAt INTEGER NOT NULL, ownerPid INTEGER NOT NULL,
            ownerStart TEXT NOT NULL, pid INTEGER, pidStart TEXT);
          CREATE TABLE programPeaks (profile TEXT NOT NULL, peak INTEGER NOT NULL,
            gpuPeak INTEGER NOT NULL);
          INSERT INTO programPeaks VALUES ('blender', 1, 0);
        `);
        legacy.close();
        const machine = new FakeMachine();
        const queue = yield* makeQueue(machine, stateDir, 1001);
        // A run with no GPU reading learns no GPU peak, and its place goes with it.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const hold = yield* queue.holdProgram(blender("p9", "thread-9", 4 * GiB));
            yield* hold.report({ usedBytes: 3 * GiB });
          }),
        );
        expect((yield* queue.status).programs).toEqual([]);
        // The earlier build's peaks were never measured by this one: none are taken from them.
        expect(yield* queue.programPeaks("blender")).toEqual({ peakBytes: 3 * GiB });
      }),
    ),
  );

  it.effect("counts a program whose server died for as long as the program runs", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        const home = yield* makeQueue(machine, stateDir, 1001);
        const other = yield* makeQueue(machine, stateDir, 2002);
        const hold = yield* other.holdProgram(blender("p5", "thread-5", 8 * GiB));
        yield* hold.report({ process: { pid: 7777, startTime: "boot" }, usedBytes: 2 * GiB });
        // Its server went; a released program outlives it.
        machine.dead.add(2002);
        expect((yield* home.status).programs?.map((program) => program.id)).toEqual(["p5"]);
        machine.dead.add(7777);
        expect((yield* home.status).programs).toEqual([]);
      }),
    ),
  );

  it.effect("names every thread sharing one program as one holder", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        const queue = yield* makeQueue(machine, stateDir, 1001);
        const hold = yield* queue.holdProgram(blender("p6", "thread-6", 8 * GiB));
        yield* hold.report({ holder: "thread-6, thread-7", usedBytes: GiB });
        expect((yield* queue.status).programs).toMatchObject([
          { id: "p6", holder: "thread-6, thread-7" },
        ]);
      }),
    ),
  );
});

/** A GPU's reservation and the RAM it may borrow, as [size, use] in GB; a use may be unknown. */
type Part = readonly [totalGiB: number, usedGiB?: number];
const apu = (reserved: Part | undefined, borrowable: Part | undefined) => {
  const part = ([total, used]: Part) => ({
    totalBytes: total * GiB,
    ...(used === undefined ? {} : { usedBytes: used * GiB }),
  });
  return [
    {
      ...(reserved === undefined ? {} : { reserved: part(reserved) }),
      ...(borrowable === undefined ? {} : { borrowable: part(borrowable) }),
    },
  ];
};

describe("HeavyRunQueue on a unified-memory machine", () => {
  /** An open of a program, its RAM and GPU need in GB; no card's room is known there. */
  const open = (id: string, [ram, gpu]: readonly [number, number]) => ({
    id,
    holder: `thread-${id}`,
    program: `Blender (${id}.blend)`,
    profile: "blender",
    budgetBytes: ram * GiB,
    gpu: Effect.succeed({ budgetBytes: gpu * GiB, room: undefined }),
  });

  // 40 GB free less the 20 GB floor leaves 20 GB, beside a program already read. `first` is an
  // open reserved just before, so not in any reading yet.
  // 100 less 80 used leaves 20 GB of that reservation; 90% of 10 less 2 used, 7 GB to borrow.
  it.effect.each([
    { what: "RAM and GPU together, to the floor", gpus: [], second: [12, 8], short: undefined },
    { what: "RAM and GPU together, past it", gpus: [], second: [12, 9], short: "memory" },
    { what: "a first's GPU share", gpus: [], first: [5, 3], second: [8, 4], short: undefined },
    { what: "past a first's share", gpus: [], first: [5, 3], second: [8, 5], short: "memory" },
    { what: "inside a reservation", gpus: apu([96, 80], [16, 0]), second: [20, 12] },
    { what: "1 GB beyond it", gpus: apu([100, 80], [16, 0]), second: [19, 21] },
    { what: "1 GB too many", gpus: apu([100, 80], [16, 0]), second: [20, 21], short: "memory" },
    // 16 + 6 is 2 GB past the 20, so 17 + 2 beside the first's 1.
    { what: "its rest", gpus: apu([100, 80], [16, 0]), first: [1, 16], second: [17, 6] },
    {
      what: "past its rest",
      gpus: apu([100, 80], [16, 0]),
      first: [1, 16],
      second: [18, 6],
      short: "memory",
    },
    { what: "one as large as the limit", gpus: apu([10, 0], [10, 0]), second: [20, 10] },
    { what: "a small reservation", gpus: apu([4, 0], [62, 0]), second: [16, 5], short: "memory" },
    {
      what: "a reservation with no known limit",
      gpus: apu([100, 80], undefined),
      second: [20, 1],
      short: "memory",
    },
    {
      what: "a reservation of unknown use",
      gpus: apu([100], [16, 0]),
      second: [20, 1],
      short: "memory",
    },
    { what: "up to the limit", gpus: apu(undefined, [10, 2]), second: [1, 7] },
    { what: "past the limit", gpus: apu(undefined, [10, 2]), second: [1, 8], short: "gpuMemory" },
    {
      what: "past the limit beside a first",
      gpus: apu(undefined, [10, 2]),
      first: [1, 3],
      second: [1, 5],
      short: "gpuMemory",
    },
    { what: "the reservation, then the limit", gpus: apu([100, 80], [10, 2]), second: [1, 27] },
    {
      what: "past both",
      gpus: apu([100, 80], [10, 2]),
      second: [1, 28],
      short: "gpuMemory",
    },
    {
      what: "RAM before the limit",
      gpus: apu(undefined, [10, 2]),
      second: [20, 8],
      short: "memory",
    },
    { what: "a limit of unknown use", gpus: apu(undefined, [10]), second: [1, 18] },
    { what: "no GPU need past a full limit", gpus: apu(undefined, [10, 10]), second: [1, 0] },
  ] as ReadonlyArray<{
    readonly what: string;
    readonly gpus: ReturnType<typeof apu>;
    readonly first?: readonly [number, number];
    readonly second: readonly [number, number];
    readonly short?: "memory" | "gpuMemory" | undefined;
  }>)("decides an open by one pool: $what", ({ gpus, first, second, short }) =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        machine.available = 40 * GiB;
        machine.unifiedGpus = gpus;
        const queue = yield* makeQueue(machine, stateDir, 1001);
        const { gpu: _gpu, ...held } = open("held", [30, 30]);
        const hold = yield* queue.holdProgram({ ...held, gpuBudgetBytes: 30 * GiB });
        yield* hold.report({ usedBytes: GiB, gpuUsedBytes: GiB });
        if (first !== undefined) {
          expect(yield* queue.reserveProgram(open("first", first))).toEqual({ reserved: true });
        }
        expect(yield* queue.reserveProgram(open("second", second))).toMatchObject(
          short === undefined ? { reserved: true } : { reserved: false, short },
        );
      }),
    ),
  );

  it.effect("goes ahead with nothing of T3's to wait for, in memory or on the GPU", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        machine.available = 21 * GiB;
        machine.unifiedGpus = apu(undefined, [10, 10]);
        const queue = yield* makeQueue(machine, stateDir, 1001);
        expect(yield* queue.reserveProgram(open("a", [50, 50]))).toEqual({ reserved: true });
        yield* queue.unreserveProgram("a");
        // One that uses no GPU holds RAM only: it can't free what the GPU borrows.
        const { gpu: _gpu, ...held } = open("held", [1, 0]);
        const hold = yield* queue.holdProgram(held);
        yield* hold.report({ usedBytes: GiB, gpuUsedBytes: 0 });
        machine.available = 100 * GiB;
        expect(yield* queue.reserveProgram(open("b", [1, 8]))).toEqual({ reserved: true });
        yield* queue.unreserveProgram("b");

        // 14 of 16 borrowed leaves 0.4 GB below 90%: only a run that holds some is waited for.
        machine.unifiedGpus = apu(undefined, [16, 14]);
        const render = yield* start(queue, job("A", "render", 15 * GiB));
        expect(yield* render.next).toMatchObject({ type: "started" });
        machine.run("render").memory = { populated: true, unreclaimable: 15 * GiB, gpuShared: 0 };
        expect(yield* queue.reserveProgram(open("c", [1, 2]))).toEqual({ reserved: true });
        yield* queue.unreserveProgram("c");
        machine.run("render").memory = {
          populated: true,
          unreclaimable: 15 * GiB,
          gpuShared: 14 * GiB,
        };
        expect(yield* queue.reserveProgram(open("d", [1, 2]))).toMatchObject({
          reserved: false,
          short: "gpuMemory",
          holders: [{ holder: "A", usedBytes: 15 * GiB, gpuUsedBytes: 14 * GiB }],
        });
      }),
    ),
  );

  it.effect("has runs and an agent's open wait for the whole need, saying how much", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        machine.available = 40 * GiB;
        machine.unifiedGpus = [];
        const queue = yield* makeQueue(machine, stateDir, 1001);
        const { gpu: _gpu, ...held } = open("held", [5, 3]);
        yield* queue.holdProgram({ ...held, gpuBudgetBytes: 3 * GiB });
        // 40 free, less the 5 + 3 of a program not read yet and the 20 floor: 12 spare.
        const run = yield* start(queue, job("A", "job-a", 13 * GiB));
        expect(yield* run.next).toMatchObject({ type: "waiting", spareBytes: 12 * GiB });

        const events =
          yield* Queue.unbounded<Extract<HeavyRunQueue.HeavyRunProgress, { type: "waiting" }>>();
        const opening = yield* queue
          .admitProgram(open("b", [10, 5]), (event) =>
            Queue.offer(events, event).pipe(Effect.asVoid),
          )
          .pipe(Effect.scoped, Effect.forkScoped);
        const waiting = yield* Queue.take(events);
        expect(waiting).toMatchObject({ reason: "memory", budgetBytes: 15 * GiB });
        const text = HeavyRunQueue.describeWaiting(waiting, Date.parse(waiting.programs[0]!.since));
        expect(text).toContain("needs 15.0 GB, and 12.0 GB is spare above the 20.0 GB floor");
        expect(text).toContain("counted at its 8.0 GB budget until its use is read");
        expect(
          (yield* queue.status).waiting.map((waits) => [waits.holder, waits.budgetBytes]),
        ).toEqual([
          ["A", 13 * GiB],
          ["thread-b", 15 * GiB],
        ]);

        yield* queue.cancel((yield* queue.status).waiting[0]!.id);
        machine.available = 43 * GiB;
        yield* TestClock.adjust("2 seconds");
        expect(yield* Fiber.join(opening)).toBe("admitted");
      }),
    ),
  );

  it.effect("says an open past the borrowing limit is short of what the GPU may borrow", () =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        machine.unifiedGpus = apu(undefined, [10, 2]);
        const queue = yield* makeQueue(machine, stateDir, 1001);
        expect(yield* queue.reserveProgram(open("a", [1, 3]))).toEqual({ reserved: true });
        const events = yield* Queue.unbounded<HeavyRunQueue.HeavyRunProgress>();
        yield* queue
          .admitProgram(open("b", [1, 5]), (event) =>
            Queue.offer(events, event).pipe(Effect.asVoid),
          )
          .pipe(Effect.scoped, Effect.forkScoped);
        // 90% of 10 less 2 used and the first's 3 leaves 4.
        expect(yield* Queue.take(events)).toMatchObject({
          reason: "gpuMemory",
          detail:
            "needs 5.0 GB of GPU memory, and 4.0 GB is spare below 90% of the memory the GPU may borrow",
        });
        // A run asks nothing of the GPU, so its limit never holds one back.
        const run = yield* start(queue, job("A", "job-a", 10 * GiB));
        expect(yield* run.next).toMatchObject({ type: "started" });
      }),
    ),
  );

  // 125 GB of RAM: 10% is 12.5 GB, 5% is 6.25 GB. A unified machine whose sizes can't be read,
  // now or ever, is still one.
  it.effect.each([
    { what: "a graphics card", gpus: undefined, floorGiB: 6.25, short: undefined },
    { what: "one pool", gpus: apu([0.5, 0], [62, 0]), floorGiB: 12.5, short: "memory" },
    { what: "one pool that can't be read", gpus: [], floorGiB: 12.5, short: "memory" },
  ] as const)("keeps the floor of a machine with $what, and says so", (machineKind) =>
    withState((stateDir) =>
      Effect.gen(function* () {
        const machine = new FakeMachine();
        machine.available = 20 * GiB;
        machine.unifiedGpus = machineKind.gpus;
        const queue = yield* makeQueue(machine, stateDir, 1001, { stateDir });
        const { gpu: _gpu, ...held } = open("held", [1, 0]);
        const hold = yield* queue.holdProgram(held);
        yield* hold.report({ usedBytes: GiB });
        // 20 - 8 = 12, between the two.
        expect(yield* queue.reserveProgram(open("a", [8, 0]))).toMatchObject(
          machineKind.short === undefined
            ? { reserved: true }
            : { reserved: false, short: machineKind.short },
        );
        expect((yield* queue.status).floorBytes).toBe(machineKind.floorGiB * GiB);
        const run = yield* start(queue, job("A", "job-a", 19 * GiB));
        expect(yield* run.next).toMatchObject({
          type: "waiting",
          floorBytes: machineKind.floorGiB * GiB,
        });
        machine.scopes = false;
        const direct = yield* makeQueue(machine, stateDir, 2002, { stateDir });
        expect((yield* direct.status).floorBytes).toBe(machineKind.floorGiB * GiB);
      }),
    ),
  );
});
