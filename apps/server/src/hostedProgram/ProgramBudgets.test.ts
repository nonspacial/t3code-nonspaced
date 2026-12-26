import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type { HostedProgramGpu, HostedProgramProfile } from "@t3tools/contracts/hostedProgram";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as HeavyRunHost from "../heavyRun/HeavyRunHost.ts";
import * as HeavyRunQueue from "../heavyRun/HeavyRunQueue.ts";
import { BLENDER_PROFILE } from "./blenderProfile.ts";
import * as GpuMemory from "./gpuMemory.ts";
import * as ProgramBudgets from "./ProgramBudgets.ts";

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

/** The machine the queue reads: its free memory, and which processes have died. */
class FakeHost {
  available = 100 * GiB;
  readonly dead = new Set<number>();
  /** Its GPUs on a unified machine; none beside a graphics card. */
  unifiedGpus: Effect.Success<HeavyRunHost.HeavyRunHost["Service"]["unifiedGpus"]>;
  /** What a heavy run holds; it runs until its test ends. */
  runMemory: HeavyRunHost.RunMemory = {};
  service(): HeavyRunHost.HeavyRunHost["Service"] {
    return HeavyRunHost.HeavyRunHost.of({
      scopes: true,
      insideHeavyRun: false,
      totalMemory: 125 * GiB,
      availableMemory: Effect.sync(() => this.available),
      unifiedGpus: Effect.sync(() => this.unifiedGpus),
      self: { pid: 1001, startTime: "boot" },
      isAlive: (process) => Effect.sync(() => !this.dead.has(process.pid)),
      isStopped: () => Effect.succeed(false),
      readMemory: () => Effect.sync(() => this.runMemory),
      findScope: () => Effect.undefined,
      stopScope: () => Effect.succeed(true),
      launch: () =>
        Effect.succeed({
          process: { pid: 5000, startTime: "boot" },
          controlGroup: Effect.succeed("run"),
          exitCode: Effect.never,
          stop: Effect.void,
        }),
    });
  }
}

/** The GPU as told: its cards, what each process holds, and how often it is read. */
class FakeGpus {
  cards: ReadonlyArray<HostedProgramGpu> = [
    {
      name: "NVIDIA GeForce RTX 4090",
      driver: "nvidia",
      source: "nvidiaSmi",
      integrated: false,
      totalBytes: 24 * GiB,
      usedBytes: 4 * GiB,
    },
  ];
  byPid = new Map<number, number | null>();
  /** On a unified machine, what each process holds there. */
  shares: Map<number, GpuMemory.GpuShare | null> | undefined;
  readings = 0;
  service(): GpuMemory.GpuMemory["Service"] {
    return GpuMemory.GpuMemory.of({
      processes: (pids) =>
        Effect.sync(() => {
          this.readings += 1;
          return new Map([...this.byPid].filter(([pid]) => pids.includes(pid)));
        }),
      cards: Effect.sync(() => this.cards),
      load: Effect.die("not used"),
      // A machine with a graphics card, unless shares are given.
      unified: Effect.sync(() => (this.shares === undefined ? undefined : [])),
      unifiedProcesses: (pids) =>
        Effect.sync(() =>
          this.shares === undefined
            ? undefined
            : new Map([...this.shares].filter(([pid]) => pids.includes(pid))),
        ),
    });
  }
}

const TOUCHDESIGNER: HostedProgramProfile = {
  ...BLENDER_PROFILE,
  id: "touchdesigner",
  name: "TouchDesigner",
  origin: "user",
  resources: { expectedMemory: 3 * GiB, expectedGpuMemory: 800 * MiB },
};
const { resources: _seeded, ...UNSEEDED_BASE } = BLENDER_PROFILE;
const UNSEEDED: HostedProgramProfile = {
  ...UNSEEDED_BASE,
  id: "unseeded",
  name: "Unseeded",
  origin: "user",
};

const setup = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-program-budgets-test-" });
  const procRoot = path.join(root, "proc");
  const host = new FakeHost();
  const gpus = new FakeGpus();
  const queue = yield* Layer.build(
    HeavyRunQueue.layer({ stateDir: path.join(root, "queue"), floorBytes: 20 * GiB }).pipe(
      Layer.provide(Layer.succeed(HeavyRunHost.HeavyRunHost, host.service())),
      Layer.provide(SecureRandom.layerWebCrypto),
    ),
  ).pipe(Effect.map(Context.get(HeavyRunQueue.HeavyRunQueue)));
  const budgets = yield* ProgramBudgets.make({ procRoot }).pipe(
    Effect.provideService(HeavyRunQueue.HeavyRunQueue, queue),
    Effect.provideService(GpuMemory.GpuMemory, gpus.service()),
  );
  /** A process with its children and the memory the kernel can't reclaim from it. */
  const process = (pid: number, children: ReadonlyArray<number>, anonKiB: number, shmemKiB = 0) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(path.join(procRoot, String(pid), "task", String(pid)), {
        recursive: true,
      });
      yield* fs.writeFileString(
        path.join(procRoot, String(pid), "task", String(pid), "children"),
        children.map((child) => `${child} `).join(""),
      );
      yield* fs.writeFileString(
        path.join(procRoot, String(pid), "status"),
        `Name:\tprogram\nVmRSS:\t${anonKiB + shmemKiB + 999} kB\nRssAnon:\t${anonKiB} kB\nRssFile:\t999 kB\nRssShmem:\t${shmemKiB} kB\n`,
      );
      yield* fs.writeFileString(
        path.join(procRoot, String(pid), "stat"),
        `${pid} (program) S 1 ${pid} ${pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 4242 0`,
      );
    });
  /** Tracks a program until the returned scope closes, its samples in a queue. */
  const track = Effect.fnUntraced(function* (
    id: string,
    profile: HostedProgramProfile,
    root: number,
    holder = "thread-1",
    file: string | null = null,
  ) {
    const scope = yield* Scope.make();
    const samples = yield* Queue.unbounded<ProgramBudgets.ProgramSample>();
    yield* budgets
      .track({
        id,
        profile,
        file,
        program: `${profile.name} (show)`,
        holders: () => holder.split(", "),
        root: () => root,
        onSample: (sample) => Queue.offer(samples, sample).pipe(Effect.asVoid),
      })
      .pipe(Scope.provide(scope));
    return { scope, samples };
  });
  return { host, gpus, queue, budgets, process, track };
});

const run = <A, E>(body: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
  body.pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("ProgramBudgets", () => {
  it.effect(
    "budgets on the profile's expected sizes until a file is measured, then on that file's peaks",
    () =>
      run(
        Effect.gen(function* () {
          const { budgets, process, gpus, track } = yield* setup();
          expect(yield* budgets.budgetOf(TOUCHDESIGNER)).toEqual({
            memoryBytes: 3 * GiB,
            gpuMemoryBytes: 800 * MiB,
            measured: false,
          });
          // Nothing expected: a modest default, and no GPU reservation.
          expect(yield* budgets.budgetOf(UNSEEDED)).toEqual({
            memoryBytes: 2 * GiB,
            gpuMemoryBytes: 0,
            measured: false,
          });

          yield* process(100, [101], 1024 * 1024);
          yield* process(101, [], 3 * 1024 * 1024, 1024 * 1024);
          gpus.byPid.set(101, 2 * GiB);
          const tracked = yield* track(
            "td-1",
            TOUCHDESIGNER,
            100,
            "thread-1",
            "/w/city.wip-1a2b.toe",
          );
          yield* Queue.take(tracked.samples);
          yield* Scope.close(tracked.scope, Exit.void);

          // 1 + 3 + 1 GB measured on the working copy, for its master, with nothing added.
          expect(yield* budgets.budgetOf(TOUCHDESIGNER, "/w/city.toe")).toEqual({
            memoryBytes: 5 * GiB,
            gpuMemoryBytes: 2 * GiB,
            measured: true,
          });
          // One heavy file doesn't budget another.
          expect((yield* budgets.budgetOf(TOUCHDESIGNER, "/w/park.toe")).measured).toBe(false);
        }),
      ),
  );

  it.effect(
    "keeps the GPU seed until a GPU reading replaces it, and never counts N/A as none",
    () =>
      run(
        Effect.gen(function* () {
          const { budgets, process, gpus, track } = yield* setup();
          yield* process(100, [101], 1024 * 1024);
          yield* process(101, [], 1024 * 1024);
          // The driver lists the program but can't measure one of its processes.
          gpus.byPid.set(100, 300 * MiB);
          gpus.byPid.set(101, null);
          const tracked = yield* track("td-1", TOUCHDESIGNER, 100);
          expect(yield* Queue.take(tracked.samples)).toEqual({
            memoryBytes: 2 * GiB,
            gpuMemoryBytes: undefined,
          });
          yield* Scope.close(tracked.scope, Exit.void);
          // Its memory peak is learned; its GPU seed stands.
          expect(yield* budgets.budgetOf(TOUCHDESIGNER)).toEqual({
            memoryBytes: 2 * GiB,
            gpuMemoryBytes: 800 * MiB,
            measured: true,
          });
        }),
      ),
  );

  it.effect(
    "on a unified machine, counts a program's reserved and shared GPU memory, learned as its GPU peak",
    () =>
      run(
        Effect.gen(function* () {
          const { budgets, process, gpus, track } = yield* setup();
          yield* process(100, [101], 1024 * 1024);
          yield* process(101, [], 1024 * 1024);
          gpus.shares = new Map([
            [100, { reservedBytes: 0, sharedBytes: 512 * MiB }],
            [101, { reservedBytes: 1 * GiB, sharedBytes: 2 * GiB }],
          ]);
          const first = yield* track("td-1", TOUCHDESIGNER, 100, "thread-1", "/w/city.toe");
          expect(yield* Queue.take(first.samples)).toEqual({
            memoryBytes: 2 * GiB,
            gpuMemoryBytes: 3 * GiB + 512 * MiB,
          });
          yield* Scope.close(first.scope, Exit.void);
          expect(yield* budgets.budgetOf(TOUCHDESIGNER, "/w/city.toe")).toEqual({
            memoryBytes: 2 * GiB,
            gpuMemoryBytes: 3 * GiB + 512 * MiB,
            measured: true,
          });
          // One process that can't be read leaves the program's figure unknown.
          gpus.shares.set(101, null);
          const second = yield* track("td-2", TOUCHDESIGNER, 100);
          yield* TestClock.adjust("5 seconds");
          expect((yield* Queue.take(second.samples)).gpuMemoryBytes).toBeUndefined();
          expect(gpus.readings).toBe(0);
        }),
      ),
  );

  it.effect("samples every program's process tree once per tick, from one GPU reading", () =>
    run(
      Effect.gen(function* () {
        const { process, gpus, queue, track } = yield* setup();
        yield* process(200, [201, 202], 100 * 1024);
        yield* process(201, [], 1024 * 1024);
        yield* process(202, [], 512 * 1024, 512 * 1024);
        yield* process(300, [], 256 * 1024);
        gpus.byPid.set(201, 600 * MiB);
        gpus.byPid.set(300, 100 * MiB);
        gpus.byPid.set(999, 5 * GiB);
        const blender = yield* track("blender-1", BLENDER_PROFILE, 200, "thread-2, thread-3");
        expect(yield* Queue.take(blender.samples)).toEqual({
          memoryBytes: 2 * GiB + 100 * MiB,
          gpuMemoryBytes: 600 * MiB,
        });
        const other = yield* track("td-2", TOUCHDESIGNER, 300);
        // A program joining waits for the next tick, which reads both at once.
        expect(Option.isNone(yield* Queue.poll(other.samples))).toBe(true);
        const before = gpus.readings;
        yield* process(201, [], 2 * 1024 * 1024);
        yield* TestClock.adjust("5 seconds");
        expect((yield* Queue.take(blender.samples)).memoryBytes).toBe(3 * GiB + 100 * MiB);
        expect(yield* Queue.take(other.samples)).toEqual({
          memoryBytes: 256 * MiB,
          gpuMemoryBytes: 100 * MiB,
        });
        expect(gpus.readings - before).toBe(1);
        expect((yield* queue.status).programs).toMatchObject([
          { id: "blender-1", holder: "thread-2, thread-3", usedBytes: 3 * GiB + 100 * MiB },
          { id: "td-2", holder: "thread-1", usedBytes: 256 * MiB },
        ]);
        // Nothing tracked, nothing read.
        yield* Scope.close(blender.scope, Exit.void);
        yield* Scope.close(other.scope, Exit.void);
        const idle = gpus.readings;
        yield* TestClock.adjust("20 seconds");
        expect(gpus.readings).toBe(idle);
      }),
    ),
  );

  it.effect("reserves a person's open as it finds it fits, or names who holds the memory", () =>
    run(
      Effect.gen(function* () {
        const { budgets, queue, host } = yield* setup();
        const open = (id: string) =>
          budgets.reserve({
            id,
            profile: TOUCHDESIGNER,
            file: null,
            program: "TouchDesigner",
            holder: "t-1",
          });
        expect(yield* open("a")).toBeUndefined();
        // Reserved at once: counted before the program has started.
        expect((yield* queue.status).programs?.map((program) => program.id)).toEqual(["a"]);
        yield* budgets.unreserve("a");
        expect((yield* queue.status).programs).toEqual([]);
        const hold = yield* queue.holdProgram({
          id: "big",
          holder: "thread-9",
          program: "Blender (city.blend)",
          profile: "blender",
          budgetBytes: 60 * GiB,
        });
        yield* hold.report({ usedBytes: 30 * GiB });
        // Blender's 30 GB is already off the 50 free, and the 30 it may still grow into isn't
        // held back: 50 - 3 = 47.
        host.available = 50 * GiB;
        expect(yield* open("b")).toBeUndefined();
        yield* budgets.unreserve("b");
        // 22 - 3 = 19: below the 20 floor.
        host.available = 22 * GiB;
        expect(yield* open("c")).toEqual({
          short: "memory",
          holders: [
            { kind: "program", name: "Blender (city.blend)", holder: "thread-9", bytes: 30 * GiB },
          ],
        });
        expect((yield* queue.status).programs?.map((program) => program.id)).toEqual(["big"]);
      }),
    ),
  );

  it.effect("checks GPU memory against one card's room, naming who holds GPU memory", () =>
    run(
      Effect.gen(function* () {
        const { budgets, queue, gpus } = yield* setup();
        const BIG_GPU = { ...TOUCHDESIGNER, resources: { expectedGpuMemory: 12 * GiB } };
        const open = (id: string, profile: HostedProgramProfile) =>
          budgets.reserve({ id, profile, file: null, program: profile.name, holder: "t-1" });
        // Two cards with 10.4 GB of room each: 20.8 together, but no one card fits 12 GB.
        gpus.cards = [0, 1].map((index) => ({
          name: `NVIDIA GeForce RTX 4090${index === 0 ? "" : " #2"}`,
          driver: "nvidia",
          source: "nvidiaSmi" as const,
          integrated: false,
          totalBytes: 16 * GiB,
          usedBytes: 4 * GiB,
        }));
        const hold = yield* queue.holdProgram({
          id: "gpu",
          holder: "thread-9",
          program: "Blender (city.blend)",
          profile: "blender",
          budgetBytes: 4 * GiB,
          gpuBudgetBytes: 3 * GiB,
        });
        yield* hold.report({ usedBytes: 4 * GiB, gpuUsedBytes: 3 * GiB });
        expect(yield* open("big", BIG_GPU)).toEqual({
          short: "gpuMemory",
          holders: [
            {
              kind: "program",
              name: "Blender (city.blend)",
              holder: "thread-9",
              bytes: 4 * GiB,
              gpuBytes: 3 * GiB,
            },
          ],
        });
        expect(yield* open("small", TOUCHDESIGNER)).toBeUndefined();
        yield* budgets.unreserve("small");
        // Every decision reads the cards afresh: a card whose use can\'t be read isn\'t checked.
        const { usedBytes: _used, ...unknownUse } = gpus.cards[0]!;
        gpus.cards = [{ ...unknownUse, unreadable: "cardUseUnknown" }];
        expect(yield* open("big-again", BIG_GPU)).toBeUndefined();
      }),
    ),
  );

  it.effect("has an agent's open wait in the queue, saying who holds how much", () =>
    run(
      Effect.gen(function* () {
        const { budgets, queue, host } = yield* setup();
        const scope = yield* Scope.make();
        yield* queue
          .holdProgram({
            id: "big",
            holder: "thread-9",
            program: "Blender (city.blend)",
            profile: "blender",
            budgetBytes: 78 * GiB,
          })
          .pipe(Scope.provide(scope));
        const said = yield* Queue.unbounded<string>();
        const admitted = yield* budgets
          .admit(
            {
              id: "td-2",
              profile: TOUCHDESIGNER,
              file: null,
              program: "TouchDesigner",
              holder: "thread-1",
            },
            (text) => Queue.offer(said, text).pipe(Effect.asVoid),
          )
          .pipe(Effect.scoped, Effect.forkScoped);
        expect(yield* Queue.take(said)).toBe(
          "waiting for memory: thread-9 (Blender (city.blend)) holds 78.0 GB",
        );
        expect(budgets.waiting("td-2")).toBe(
          "waiting for memory: thread-9 (Blender (city.blend)) holds 78.0 GB",
        );
        yield* Scope.close(scope, Exit.void);
        host.available = 100 * GiB;
        yield* TestClock.adjust("2 seconds");
        expect(yield* Fiber.join(admitted)).toBe("admitted");
        expect(budgets.waiting("td-2")).toBeUndefined();
      }),
    ),
  );

  it.effect("says an agent's open waits for GPU memory, and who holds it", () =>
    run(
      Effect.gen(function* () {
        const { budgets, queue, gpus } = yield* setup();
        gpus.cards = [{ ...gpus.cards[0]!, usedBytes: 21 * GiB }];
        const hold = yield* queue.holdProgram({
          id: "gpu",
          holder: "thread-9",
          program: "Blender (city.blend)",
          profile: "blender",
          budgetBytes: 4 * GiB,
          gpuBudgetBytes: 2 * GiB,
        });
        yield* hold.report({ usedBytes: 4 * GiB, gpuUsedBytes: 2 * GiB });
        const said = yield* Queue.unbounded<string>();
        yield* budgets
          .admit(
            {
              id: "td-3",
              profile: TOUCHDESIGNER,
              file: null,
              program: "TouchDesigner",
              holder: "thread-1",
            },
            (text) => Queue.offer(said, text).pipe(Effect.asVoid),
          )
          .pipe(Effect.scoped, Effect.forkScoped);
        expect(yield* Queue.take(said)).toBe(
          "waiting for GPU memory: thread-9 (Blender (city.blend)) holds 2.0 GB of GPU memory",
        );
      }),
    ),
  );

  it.effect(
    "on a unified machine, needs an unmeasured program's RAM and GPU memory together, and names holders by both",
    () =>
      run(
        Effect.gen(function* () {
          const { budgets, queue, host, gpus } = yield* setup();
          gpus.cards = [{ name: "AMD GPU (card0)", driver: "amdgpu", integrated: true }];
          host.unifiedGpus = [{ borrowable: { totalBytes: 60 * GiB, usedBytes: 2 * GiB } }];
          const open = (id: string) => ({
            id,
            profile: TOUCHDESIGNER,
            file: null,
            program: "TouchDesigner",
            holder: "thread-1",
          });
          const read = yield* queue.holdProgram({
            id: "read",
            holder: "thread-9",
            program: "Blender (city.blend)",
            profile: "blender",
            budgetBytes: 4 * GiB,
            gpuBudgetBytes: 3 * GiB,
          });
          yield* read.report({ usedBytes: 30 * GiB, gpuUsedBytes: 2 * GiB });
          // It needs 3 GB and 800 MB: 23.5 less the 20 floor has room for the RAM alone.
          host.available = 23.5 * GiB;
          expect(yield* budgets.reserve(open("a"))).toEqual({
            short: "memory",
            holders: [
              {
                kind: "program",
                name: "Blender (city.blend)",
                holder: "thread-9",
                bytes: 32 * GiB,
                gpuBytes: 2 * GiB,
              },
            ],
          });
          host.available = 24 * GiB;
          expect(yield* budgets.reserve(open("b"))).toBeUndefined();

          // The one just reserved is held to its 3 GB and 800 MB until it is read.
          const said = yield* Queue.unbounded<string>();
          const say = (text: string) => Queue.offer(said, text).pipe(Effect.asVoid);
          yield* budgets.admit(open("c"), say).pipe(Effect.scoped, Effect.forkScoped);
          expect(yield* Queue.take(said)).toBe(
            "waiting for memory: thread-9 (Blender (city.blend)) holds 32.0 GB; thread-1 (TouchDesigner) holds 3.8 GB",
          );

          // 90% of 60 is 54, all but taken, with RAM to spare: only the GPU's holders are named.
          yield* budgets.cancel("c");
          host.available = 100 * GiB;
          host.unifiedGpus = [{ borrowable: { totalBytes: 60 * GiB, usedBytes: 54 * GiB } }];
          yield* budgets.admit(open("d"), say).pipe(Effect.scoped, Effect.forkScoped);
          expect(yield* Queue.take(said)).toBe(
            "waiting for GPU memory: thread-9 (Blender (city.blend)) holds 2.0 GB of GPU memory",
          );

          // A render holding GPU memory is named beside it, by that share of its use.
          yield* budgets.cancel("d");
          host.runMemory = { populated: true, unreclaimable: 5 * GiB, gpuShared: 3 * GiB };
          const started = yield* Deferred.make<void>();
          yield* queue
            .request({ holder: "thread-5", command: "render", args: [], budgetBytes: 5 * GiB })
            .pipe(
              Stream.runForEach(() => Deferred.succeed(started, undefined)),
              Effect.forkScoped,
            );
          yield* Deferred.await(started);
          expect(yield* budgets.reserve(open("e"))).toMatchObject({
            short: "gpuMemory",
            holders: [
              {
                kind: "heavyRun",
                name: "render",
                holder: "thread-5",
                bytes: 5 * GiB,
                gpuBytes: 3 * GiB,
              },
              { kind: "program", holder: "thread-9" },
            ],
          });
          yield* budgets.admit(open("f"), say).pipe(Effect.scoped, Effect.forkScoped);
          expect(yield* Queue.take(said)).toBe(
            "waiting for GPU memory: thread-5 (render) holds 3.0 GB of GPU memory; thread-9 (Blender (city.blend)) holds 2.0 GB of GPU memory",
          );
        }),
      ),
  );

  it.effect("reports each GPU's source and every profile's budget for Settings", () =>
    run(
      Effect.gen(function* () {
        const { budgets, gpus } = yield* setup();
        gpus.cards = [
          ...gpus.cards,
          {
            name: "card1 (nouveau)",
            driver: "nouveau",
            integrated: false,
            unreadable: "driverUnsupported",
          },
        ];
        expect(yield* budgets.report([UNSEEDED, TOUCHDESIGNER])).toEqual({
          budgets: true,
          gpus: gpus.cards,
          profiles: [
            { profile: "unseeded", memoryBytes: 2 * GiB, gpuMemoryBytes: 0, measured: false },
            {
              profile: "touchdesigner",
              memoryBytes: 3 * GiB,
              gpuMemoryBytes: 800 * MiB,
              measured: false,
            },
          ],
        });
      }),
    ),
  );
});
