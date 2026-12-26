import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const HeavyRunState = Schema.Literals(["waiting", "running"]);
export type HeavyRunState = typeof HeavyRunState.Type;

/** A run in the machine-wide heavy-run queue, from any T3 home on the machine or the CLI. */
export const HeavyRun = Schema.Struct({
  id: Schema.String,
  /** The thread or label that asked for the run. */
  holder: Schema.String,
  /** What runs: the `--python` script for Blender, else the executable's name. */
  job: Schema.String,
  state: HeavyRunState,
  budgetBytes: NonNegativeInt,
  /** Memory the run uses now, once measured. Running runs only. */
  usedBytes: Schema.optionalKey(NonNegativeInt),
  /** The part of `usedBytes` its GPU holds, where the GPU shares the computer's memory. */
  gpuSharedBytes: Schema.optionalKey(NonNegativeInt),
  peakBytes: Schema.optionalKey(NonNegativeInt),
  /** When it started waiting, or started running. */
  since: IsoDateTime,
  /** When a running run should end, from the job's last measured run. */
  expectedEnd: Schema.optionalKey(IsoDateTime),
});
export type HeavyRun = typeof HeavyRun.Type;

/**
 * A hosted program holding memory: heavy runs wait for it, and nothing stops it for memory. A
 * program several threads share is one holder naming them all.
 */
export const HeavyRunProgram = Schema.Struct({
  id: Schema.String,
  /** The threads using it. */
  holder: Schema.String,
  /** The program, and its file when it has one. */
  program: Schema.String,
  /** Its file's measured peak, else its expected size: counted until its use is first read. */
  budgetBytes: NonNegativeInt,
  /** Memory it uses now, once measured. */
  usedBytes: Schema.optionalKey(NonNegativeInt),
  gpuBudgetBytes: Schema.optionalKey(NonNegativeInt),
  /** GPU memory it uses now, where the GPU can be read. */
  gpuUsedBytes: Schema.optionalKey(NonNegativeInt),
  since: IsoDateTime,
});
export type HeavyRunProgram = typeof HeavyRunProgram.Type;

export const HeavyRunQueueStatus = Schema.Struct({
  /** False where runs can't be measured one by one (no systemd user scopes): commands run directly. */
  queueing: Schema.Boolean,
  availableBytes: NonNegativeInt,
  /** Free memory that admitted runs never take. */
  floorBytes: NonNegativeInt,
  running: Schema.Array(HeavyRun),
  waiting: Schema.Array(HeavyRun),
  /** Hosted programs holding memory; absent from servers older than them. */
  programs: Schema.optionalKey(Schema.Array(HeavyRunProgram)),
});
export type HeavyRunQueueStatus = typeof HeavyRunQueueStatus.Type;

export const HeavyRunToolInput = Schema.Struct({
  // On the optional field: a description on the refined string inside never reaches the schema.
  command: Schema.optional(TrimmedNonEmptyString).annotate({
    description: "A shell command line, as you would type it.",
  }),
  cancel: Schema.optional(TrimmedNonEmptyString).annotate({
    description: "Instead of `command`: the `id` of this thread's run to cancel.",
  }),
  cwd: Schema.optional(TrimmedNonEmptyString).annotate({
    description: "Working directory inside the thread's workspace. Default: its root.",
  }),
  mem: Schema.optional(TrimmedNonEmptyString).annotate({
    description:
      "Memory it needs, such as `13G`. Default: its last measured peak, else half of RAM. A line with pipes, `&&`, redirects or variables is never measured: pass `mem`, or run the script itself.",
  }),
  label: Schema.optional(TrimmedNonEmptyString).annotate({
    description: "What other agents see it as.",
  }),
});
export type HeavyRunToolInput = typeof HeavyRunToolInput.Type;

export const HeavyRunToolResult = Schema.Struct({
  /** The run's id in the machine's queue. */
  id: Schema.String,
  /** `waiting` and `running` return before the run ends; its result reaches the thread later. */
  status: Schema.Literals(["waiting", "running", "finished", "cancelled"]),
  /** Why it waits, and who holds the memory. */
  waiting: Schema.optionalKey(Schema.String),
  exitCode: Schema.optionalKey(Schema.Int),
  waited: Schema.optionalKey(Schema.String),
  ran: Schema.optionalKey(Schema.String),
  /** Measured peak memory against the run's budget. */
  peak: Schema.optionalKey(Schema.String),
  /** The end of stdout and stderr together. */
  output: Schema.optionalKey(Schema.String),
  /** Why T3 cancelled it. */
  reason: Schema.optionalKey(Schema.String),
  next: Schema.optionalKey(Schema.String),
});
export type HeavyRunToolResult = typeof HeavyRunToolResult.Type;

export class HeavyRunToolError extends Schema.TaggedError<HeavyRunToolError>()(
  "HeavyRunToolError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}
