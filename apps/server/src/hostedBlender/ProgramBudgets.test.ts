import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type { HostedProgramGpu, HostedProgramProfile } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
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
  service(): HeavyRunHost.HeavyRunHost["Service"] {
    return HeavyRunHost.HeavyRunHost.of({
      scopes: true,
      insideHeavyRun: false,
      totalMemory: 125 * GiB,
      availableMemory: Effect.sync(() => this.available),
      self: { pid: 1001, startTime: "boot" },
      isAlive: (process) => Effect.sync(() => !this.dead.has(process.pid)),
      isStopped: () => Effect.succeed(false),
      readMemory: () => Effect.succeed({}),
      findScope: () => Effect.undefined,
      stopScope: () => Effect.succeed(true),
      launch: () => Effect.die("no heavy runs launch in these tests"),
    });
  }
}

/** The GPU as told: its cards, and what each process holds. */
class FakeGpus {
  gpus: ReadonlyArray<HostedProgramGpu> = [
    {
      name: "NVIDIA GeForce RTX 4090",
      source: "nvml",
      integrated: false,
      totalBytes: 24 * GiB,
      usedBytes: 4 * GiB,
    },
  ];
  byPid = new Map<number, number>();
  service(): GpuMemory.GpuMemory["Service"] {
    return GpuMemory.GpuMemory.of({
      read: (pids) =>
        Effect.sync(() => ({
          gpus: this.gpus,
          byPid: new Map([...this.byPid].filter(([pid]) => pids.includes(pid))),
        })),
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
  return { host, gpus, queue, budgets, process };
});

const run = <A, E>(body: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
  body.pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("ProgramBudgets", () => {
  it.effect(
    "budgets on the profile's expected sizes until a run is measured, then on its peaks",
    () =>
      run(
        Effect.gen(function* () {
          const { budgets, process, gpus } = yield* setup();
          expect(yield* budgets.budgetOf(TOUCHDESIGNER)).toEqual({
            memoryBytes: 3 * GiB,
            gpuMemoryBytes: 800 * MiB,
            measured: false,
          });
          // Blender expects nothing: a modest default, and no GPU reservation.
          expect(yield* budgets.budgetOf(BLENDER_PROFILE)).toEqual({
            memoryBytes: 2 * GiB,
            gpuMemoryBytes: 0,
            measured: false,
          });

          yield* process(100, [101], 1024 * 1024);
          yield* process(101, [], 3 * 1024 * 1024, 1024 * 1024);
          gpus.byPid.set(101, 2 * GiB);
          const scope = yield* Scope.make();
          const sampled = yield* Queue.unbounded<ProgramBudgets.ProgramSample>();
          yield* budgets
            .track({
              id: "td-1",
              profile: TOUCHDESIGNER,
              program: "TouchDesigner (show.toe)",
              holder: () => "thread-1",
              root: () => 100,
              onSample: (sample) => Queue.offer(sampled, sample).pipe(Effect.asVoid),
            })
            .pipe(Scope.provide(scope));
          yield* Queue.take(sampled);
          yield* Scope.close(scope, Exit.void);

          // 1 + 3 + 1 GB measured, with a tenth more to spare.
          expect(yield* budgets.budgetOf(TOUCHDESIGNER)).toEqual({
            memoryBytes: Math.round(5 * GiB * 1.1),
            gpuMemoryBytes: Math.round(2 * GiB * 1.1),
            measured: true,
          });
        }),
      ),
  );

  it.effect("samples a program's whole process tree and GPU use while it runs, as a holder", () =>
    run(
      Effect.gen(function* () {
        const { budgets, process, gpus, queue } = yield* setup();
        yield* process(200, [201, 202], 100 * 1024);
        yield* process(201, [], 1024 * 1024);
        yield* process(202, [], 512 * 1024, 512 * 1024);
        gpus.byPid.set(201, 600 * MiB);
        gpus.byPid.set(999, 5 * GiB);
        const samples = yield* Queue.unbounded<ProgramBudgets.ProgramSample>();
        yield* budgets.track({
          id: "blender-1",
          profile: BLENDER_PROFILE,
          program: "Blender (scene.blend)",
          holder: () => "thread-2, thread-3",
          root: () => 200,
          onSample: (sample) => Queue.offer(samples, sample).pipe(Effect.asVoid),
        });
        expect(yield* Queue.take(samples)).toEqual({
          memoryBytes: 2 * GiB + 100 * MiB,
          gpuMemoryBytes: 600 * MiB,
        });
        expect((yield* queue.status).programs).toMatchObject([
          {
            id: "blender-1",
            holder: "thread-2, thread-3",
            program: "Blender (scene.blend)",
            usedBytes: 2 * GiB + 100 * MiB,
            gpuUsedBytes: 600 * MiB,
          },
        ]);
        // Sampled again on its interval, never per frame.
        yield* process(201, [], 2 * 1024 * 1024);
        expect(Option.isNone(yield* Queue.poll(samples))).toBe(true);
        yield* TestClock.adjust("5 seconds");
        expect((yield* Queue.take(samples)).memoryBytes).toBe(3 * GiB + 100 * MiB);
      }),
    ),
  );

  it.effect("tells a person's open who holds the memory, or the GPU, when it doesn't fit", () =>
    run(
      Effect.gen(function* () {
        const { budgets, queue, host, gpus } = yield* setup();
        expect(yield* budgets.check(TOUCHDESIGNER)).toBeUndefined();

        yield* queue.holdProgram({
          id: "big",
          holder: "thread-9",
          program: "Blender (city.blend)",
          profile: "blender",
          budgetBytes: 60 * GiB,
          gpuBudgetBytes: 10 * GiB,
        });
        // 100 free - 60 Blender may take - 3 = 37: above the 20 floor.
        expect(yield* budgets.check(TOUCHDESIGNER)).toBeUndefined();
        host.available = 80 * GiB;
        const short = yield* budgets.check(TOUCHDESIGNER);
        expect(short).toHaveLength(1);
        expect(short?.[0]).toContain("thread-9 (Blender (city.blend)) is a hosted program");

        // 90% of 24 GB, less 11 used and the 10 Blender may still take, leaves 0.6 GB.
        host.available = 100 * GiB;
        gpus.gpus = [{ ...gpus.gpus[0]!, usedBytes: 11 * GiB }];
        const gpuShort = yield* budgets.check(TOUCHDESIGNER);
        expect(gpuShort?.[0]).toContain("thread-9 (Blender (city.blend))");
        expect(gpuShort?.at(-1)).toBe(
          "GPU memory: needs 800 MB, and 614 MB is spare below 90% of the GPU",
        );
      }),
    ),
  );

  it.effect("has an agent's open wait in the queue, saying who holds the memory", () =>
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
            { id: "td-2", profile: TOUCHDESIGNER, program: "TouchDesigner", holder: "thread-1" },
            (text) => Queue.offer(said, text).pipe(Effect.asVoid),
          )
          .pipe(Effect.scoped, Effect.forkScoped);
        expect(yield* Queue.take(said)).toMatch(
          /^waiting for memory: thread-9 \(Blender \(city\.blend\)\) is a hosted program/,
        );
        expect(budgets.waiting("td-2")).toMatch(/^waiting for memory: /);
        yield* Scope.close(scope, Exit.void);
        host.available = 100 * GiB;
        yield* TestClock.adjust("2 seconds");
        expect(yield* Fiber.join(admitted)).toBe("admitted");
        expect(budgets.waiting("td-2")).toBeUndefined();
      }),
    ),
  );

  it.effect("reports each GPU's source and every profile's budget for Settings", () =>
    run(
      Effect.gen(function* () {
        const { budgets, gpus } = yield* setup();
        gpus.gpus = [
          ...gpus.gpus,
          {
            name: "card1 (nouveau)",
            integrated: false,
            unreadable: "T3 can't read nouveau's memory: only system memory counts.",
          },
        ];
        expect(yield* budgets.report([BLENDER_PROFILE, TOUCHDESIGNER])).toEqual({
          budgets: true,
          gpus: gpus.gpus,
          profiles: [
            { profile: "blender", memoryBytes: 2 * GiB, gpuMemoryBytes: 0, measured: false },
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
