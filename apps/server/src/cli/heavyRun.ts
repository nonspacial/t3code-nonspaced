import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import * as HeavyRunHost from "../heavyRun/HeavyRunHost.ts";
import * as HeavyRunQueue from "../heavyRun/HeavyRunQueue.ts";
import { jobKeyOf } from "../heavyRun/heavyRunState.ts";
import { readStopgapPeaks } from "../heavyRun/stopgapPeaks.ts";

class HeavyRunUsageError extends Schema.TaggedError<HeavyRunUsageError>()("HeavyRunUsageError", {
  detail: Schema.String,
}) {
  override readonly [Runtime.errorExitCode] = 2;

  override get message(): string {
    return this.detail;
  }
}

class HeavyRunNotQueuedError extends Schema.TaggedError<HeavyRunNotQueuedError>()(
  "HeavyRunNotQueuedError",
  { id: Schema.String },
) {
  override get message(): string {
    return `No heavy run ${this.id} is waiting or running.`;
  }
}

const { formatSize } = HeavyRunQueue;
const duration = HeavyRunQueue.preciseDuration;

const printStatus = Effect.gen(function* () {
  const queue = yield* HeavyRunQueue.HeavyRunQueue;
  const status = yield* queue.status;
  if (!status.queueing) {
    yield* Console.log(
      "Heavy runs aren't queued on this machine (no systemd user scopes): commands run directly.",
    );
    return;
  }
  const now = yield* Clock.currentTimeMillis;
  yield* Console.log(
    `Free now: ${formatSize(status.availableBytes)} (floor ${formatSize(status.floorBytes)})`,
  );
  yield* Console.log(status.running.length === 0 ? "Running: nothing" : "Running:");
  for (const run of status.running) {
    yield* Console.log(`  ${run.id}  ${HeavyRunQueue.describeRun(run, now)}`);
  }
  if (status.waiting.length > 0) yield* Console.log("Waiting:");
  for (const run of status.waiting) {
    yield* Console.log(`  ${run.id}  ${HeavyRunQueue.describeRun(run, now, { precise: true })}`);
  }
  // Heavy runs wait for these; nothing stops them for memory, so quit one to free it.
  const programs = status.programs ?? [];
  if (programs.length > 0) yield* Console.log("Hosted programs (never stopped for memory):");
  for (const program of programs) {
    yield* Console.log(`  ${program.id}  ${HeavyRunQueue.describeProgram(program, now)}`);
  }
});

const importStopgap = Effect.fn("heavyRun.importStopgap")(function* (dir: string) {
  const queue = yield* HeavyRunQueue.HeavyRunQueue;
  if (!(yield* queue.status).queueing) {
    yield* Console.log(
      "Heavy runs aren't queued on this machine (no systemd user scopes): nothing to import.",
    );
    return;
  }
  const { jobs, skipped } = yield* readStopgapPeaks(dir);
  let seeded = 0;
  for (const job of jobs) {
    const fresh = yield* queue.seed(job);
    if (fresh) seeded += 1;
    yield* Console.log(
      fresh
        ? `Imported: ${jobKeyOf(job.holder, job.script)} (peak ${formatSize(job.peakBytes)})`
        : `Kept: ${jobKeyOf(job.holder, job.script)} already has a budget`,
    );
  }
  for (const skip of skipped) yield* Console.log(`Skipped: ${skip.key}: ${skip.reason}`);
  yield* Console.log(
    `Imported ${seeded} of ${jobs.length + skipped.length} stopgap peaks; ${jobs.length - seeded} already had a budget, ${skipped.length} skipped.`,
  );
});

const machineQueue = HeavyRunQueue.layerMachine.pipe(Layer.provide(HeavyRunHost.layer));
/** Runs as this process's child, as in a sandbox: for a queue whose folder can't be used. */
const directQueue = HeavyRunQueue.layerMachine.pipe(
  Layer.provide(
    Layer.effect(
      HeavyRunHost.HeavyRunHost,
      Effect.map(HeavyRunHost.HeavyRunHost, (host) =>
        HeavyRunHost.HeavyRunHost.of({ ...host, scopes: false }),
      ),
    ),
  ),
  Layer.provide(HeavyRunHost.layer),
);

/** What went wrong with the queue's folder, on one line. */
const reasonOf = (error: HeavyRunQueue.HeavyRunStateError) => {
  const cause: unknown = error.cause;
  const text =
    cause !== null && typeof cause === "object" && "message" in cause
      ? String(cause.message)
      : String(cause);
  return text.replaceAll(/\s+/g, " ").trim();
};

export const heavyRunCommand = Command.make("heavy-run", {
  who: Flag.String("who").pipe(
    Flag.withDescription("Who the run is for. Default: the agent's thread, else `shell`."),
    Flag.optional,
  ),
  mem: Flag.String("mem").pipe(
    Flag.withDescription(
      "Memory the run needs, such as 13G. Default: the job's last measured peak, else half of RAM.",
    ),
    Flag.optional,
  ),
  status: Flag.Boolean("status").pipe(
    Flag.withDescription("Show the machine's running and waiting heavy runs, with their ids."),
    Flag.withDefault(false),
  ),
  cancel: Flag.String("cancel").pipe(
    Flag.withDescription("Cancel a waiting or running heavy run by the id --status shows."),
    Flag.optional,
  ),
  importStopgap: Flag.String("import-stopgap").pipe(
    Flag.withDescription(
      "Give jobs the peaks the old heavy-run stopgap wrapper measured, from its folder. Jobs the queue has measured keep their own.",
    ),
    Flag.optional,
  ),
  command: Argument.String("command").pipe(
    Argument.withDescription("The command to run, after `--`."),
    Argument.variadic(),
  ),
}).pipe(
  Command.withDescription(
    "Run a memory-heavy command through the machine-wide queue: it starts when it fits in memory beside the runs already going, and exits with the command's exit code.",
  ),
  Command.withHandler(({ who, mem, status, cancel, importStopgap: stopgap, command }) =>
    Effect.gen(function* () {
      if (status) return yield* printStatus.pipe(Effect.provide(machineQueue));
      if (Option.isSome(stopgap)) {
        return yield* importStopgap(stopgap.value).pipe(Effect.provide(machineQueue));
      }
      if (Option.isSome(cancel)) {
        return yield* Effect.gen(function* () {
          const queue = yield* HeavyRunQueue.HeavyRunQueue;
          if (!(yield* queue.cancel(cancel.value))) {
            return yield* new HeavyRunNotQueuedError({ id: cancel.value });
          }
          return yield* Console.log(`Cancelled heavy run ${cancel.value}.`);
        }).pipe(Effect.provide(machineQueue));
      }
      const [executable, ...args] = command;
      if (executable === undefined) {
        return yield* new HeavyRunUsageError({
          detail: "Usage: t3 heavy-run [--who <label>] [--mem <size>] -- <command…>",
        });
      }
      const budgetBytes = Option.isSome(mem) ? HeavyRunQueue.parseMemorySize(mem.value) : undefined;
      if (Option.isSome(mem) && budgetBytes === undefined) {
        return yield* new HeavyRunUsageError({
          detail: `--mem takes a size such as 13G or 500M, not "${mem.value}".`,
        });
      }
      const thread = (yield* HostProcess.Environment).T3CODE_THREAD_ID?.trim();
      const holder = Option.getOrUndefined(who) ?? (thread || "shell");
      let exitCode = 0;
      let waited = false;
      // Running directly because the queue's folder failed: that was said once already.
      let fellBack = false;
      // Decided once, as the queue opens: a request that fails later is never run again.
      const queueOrDirect = machineQueue.pipe(
        Layer.catchTag("HeavyRunStateError", (error) =>
          Layer.unwrap(
            Effect.sync(() => {
              fellBack = true;
            }).pipe(
              Effect.andThen(
                Console.error(
                  `heavy-run: queue unavailable (${reasonOf(error)}), running directly`,
                ),
              ),
              Effect.as(directQueue),
            ),
          ),
        ),
      );
      const run = Effect.gen(function* () {
        const queue = yield* HeavyRunQueue.HeavyRunQueue;
        yield* queue.request({ holder, command: executable, args, budgetBytes }).pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              switch (event.type) {
                case "waiting":
                  waited = true;
                  yield* Console.error(
                    `heavy-run: ${HeavyRunQueue.describeWaiting(event, yield* Clock.currentTimeMillis)}`,
                  );
                  return;
                case "started":
                  if (!event.measured && !fellBack && event.inside !== true) {
                    yield* Console.error(
                      "heavy-run: not queued, running directly: this shell can't start systemd user scopes (a sandbox, or not Linux)",
                    );
                  }
                  if (waited) {
                    yield* Console.error(
                      `heavy-run: started after ${duration(event.waitedMs)} waiting (budget ${formatSize(event.budgetBytes)})`,
                    );
                  }
                  return;
                case "cancelled":
                  if (event.unrecorded !== undefined && !fellBack) {
                    yield* Console.error(`heavy-run: ${event.unrecorded}`);
                  }
                  exitCode = 130;
                  yield* Console.error("heavy-run: cancelled while waiting");
                  return;
                case "finished":
                  if (event.unrecorded !== undefined && !fellBack) {
                    yield* Console.error(`heavy-run: ${event.unrecorded}`);
                  }
                  exitCode = event.exitCode;
                  if (event.peakBytes !== undefined || event.cancelled) {
                    const facts = HeavyRunQueue.describeFinished(event);
                    yield* Console.error(
                      `heavy-run: ${event.cancelled ? "cancelled" : "done"} after ${facts.ran}, peak ${facts.peak ?? "not measured"}, exit ${event.exitCode}`,
                    );
                  }
              }
            }),
          ),
        );
      });
      // A queue whose folder can't be used must not cost the job, nor every agent's
      // `blender -b`: it runs directly, as in a sandbox.
      yield* run.pipe(Effect.provide(queueOrDirect));
      // The command's own exit code, unchanged.
      process.exitCode = exitCode;
    }),
  ),
);
