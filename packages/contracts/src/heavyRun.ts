import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt } from "./baseSchemas.ts";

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
  peakBytes: Schema.optionalKey(NonNegativeInt),
  /** When it started waiting, or started running. */
  since: IsoDateTime,
  /** When a running run should end, from the job's last measured run. */
  expectedEnd: Schema.optionalKey(IsoDateTime),
});
export type HeavyRun = typeof HeavyRun.Type;

export const HeavyRunQueueStatus = Schema.Struct({
  /** False where runs can't be measured one by one (no systemd user scopes): commands run directly. */
  queueing: Schema.Boolean,
  availableBytes: NonNegativeInt,
  /** Free memory that admitted runs never take. */
  floorBytes: NonNegativeInt,
  running: Schema.Array(HeavyRun),
  waiting: Schema.Array(HeavyRun),
});
export type HeavyRunQueueStatus = typeof HeavyRunQueueStatus.Type;
