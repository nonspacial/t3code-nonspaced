// oxlint-disable effecttsgo/node-builtin-import -- the machine writes its runs' output and exit files as the wrapper does.
import * as NodeFS from "node:fs";

import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";

import * as HeavyRunHost from "../src/heavyRun/HeavyRunHost.ts";

const GiB = 1024 ** 3;

export type LaunchInput = Parameters<HeavyRunHost.HeavyRunHost["Service"]["launch"]>[0];

/** A command the machine runs: it holds memory until it ends, as the wrapper leaves it. */
export interface MachineRun {
  readonly id: string;
  readonly pid: number;
  readonly input: LaunchInput;
  readonly exit: Deferred.Deferred<number>;
  memory: HeavyRunHost.RunMemory;
}

/**
 * The machine every queue of a test runs on, the one boundary faked here: its free memory, which
 * processes are alive, and the commands it runs in their scopes. A run holds `holding` from its
 * start and ends only when the test ends it, writing its output and exit code to its files as
 * the real wrapper does; its process outlives the server that started it.
 */
export class HeavyRunMachine {
  available = 100 * GiB;
  /** False on a machine without systemd user scopes, where heavy runs aren't queued. */
  readonly scopes: boolean;
  holding: HeavyRunHost.RunMemory = { unreclaimable: 2 * GiB, current: 2 * GiB };
  readonly dead = new Set<number>();
  readonly runs = new Map<string, MachineRun>();
  /** How each command runs once launched: what it prints and how it ends; never ends by default. */
  onLaunch: ((run: MachineRun) => Effect.Effect<void>) | undefined;
  /** Held open just after a launch has started its run, until the test opens it. */
  launchGate: Deferred.Deferred<void> | undefined;
  /** Holds every read of free memory, as a machine too loaded to answer would. */
  memoryGate: Deferred.Deferred<void> | undefined;
  private nextPid = 5000;
  private readonly processes: FiberSet.FiberSet<unknown, unknown>;
  private readonly launched: ((run: MachineRun) => Effect.Effect<unknown>) | undefined;

  constructor(
    processes: FiberSet.FiberSet<unknown, unknown>,
    launched: ((run: MachineRun) => Effect.Effect<unknown>) | undefined,
    scopes: boolean,
  ) {
    this.processes = processes;
    this.launched = launched;
    this.scopes = scopes;
  }

  /** `launched` is told of each run as it launches, before it returns. */
  static make = (
    launched?: (run: MachineRun) => Effect.Effect<unknown>,
    options?: { readonly scopes?: boolean },
  ) =>
    Effect.map(
      FiberSet.make(),
      (processes) => new HeavyRunMachine(processes, launched, options?.scopes ?? true),
    );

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
      scopes: machine.scopes,
      insideHeavyRun: false,
      totalMemory: 125 * GiB,
      availableMemory: Effect.suspend(() =>
        machine.memoryGate === undefined ? Effect.void : Deferred.await(machine.memoryGate),
      ).pipe(Effect.map(() => machine.available)),
      unifiedGpus: Effect.undefined,
      self: { pid, startTime: "boot" },
      isAlive: (process) => Effect.sync(() => !machine.dead.has(process.pid)),
      isStopped: () => Effect.succeed(false),
      readMemory: (group) => Effect.sync(() => machine.runs.get(group)?.memory ?? {}),
      findScope: (unit) =>
        Effect.sync(() => {
          const run = machine.runs.get(groupOf(unit));
          return run === undefined || machine.dead.has(run.pid) ? undefined : groupOf(unit);
        }),
      // As `systemctl --user stop` does, stopping a unit that isn't loaded fails.
      stopScope: (unit) =>
        Effect.suspend(() => {
          const run = machine.runs.get(groupOf(unit));
          return run === undefined || machine.dead.has(run.pid)
            ? Effect.succeed(false)
            : machine.end(run, 143).pipe(Effect.as(true));
        }),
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
          if (machine.launched !== undefined) yield* machine.launched(run);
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
