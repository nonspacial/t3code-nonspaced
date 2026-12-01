import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { executableScriptOf, scriptOf, type SeededJob } from "./HeavyRunQueue.ts";
import { jobKeyOf } from "./heavyRunState.ts";

export class StopgapReadError extends Schema.TaggedError<StopgapReadError>()("StopgapReadError", {
  file: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Could not read the stopgap's learned peaks from ${this.file}.`;
  }
}

export interface StopgapPeaks {
  readonly jobs: ReadonlyArray<SeededJob & { readonly key: string }>;
  /** The stopgap's jobs the queue can't key, with why. */
  readonly skipped: ReadonlyArray<{ readonly key: string; readonly reason: string }>;
}

const MiB = 1024 ** 2;

const decodePeaks = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Number)),
);
const decodeLoggedRun = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      key: Schema.String,
      who: Schema.String,
      cmd: Schema.String,
      ran_s: Schema.optional(Schema.Number),
      exit: Schema.optional(Schema.Number),
      peak_mib: Schema.optional(Schema.Number),
    }),
  ),
);

type ScriptLookup =
  | { readonly _tag: "Script"; readonly script: string }
  | { readonly _tag: "Skip"; readonly reason: string };

/**
 * The script a logged command keys its job by, as the queue would. A script run by its path is
 * keyed by name; whether it starts with `#!` can't be checked without its folder.
 */
const lookUpScript = (path: Path.Path, cmd: string): ScriptLookup => {
  const [command = "", ...args] = cmd.split(" ");
  const script = scriptOf(command, args);
  if (script === undefined) {
    const named = executableScriptOf(command);
    return named === undefined
      ? { _tag: "Skip", reason: "not a script, which the queue doesn't learn budgets for" }
      : { _tag: "Script", script: named };
  }
  return path.isAbsolute(script)
    ? { _tag: "Script", script: path.resolve(script) }
    : { _tag: "Skip", reason: "a relative script path, and the folder it ran in wasn't recorded" };
};

/**
 * The stopgap wrapper's learned peaks (`state/peaks.json`, in MiB, keyed `who :: script name`),
 * mapped to the queue's jobs through the commands its `runs.log` recorded.
 */
export const readStopgapPeaks = Effect.fn("readStopgapPeaks")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const peaksFile = path.join(dir, "state", "peaks.json");
  const peaks = yield* fs.readFileString(peaksFile).pipe(
    Effect.flatMap(decodePeaks),
    Effect.mapError((cause) => new StopgapReadError({ file: peaksFile, cause })),
  );
  // Without a log, every peak is skipped as unexplained rather than failing the import. Runs
  // from before the stopgap kept peaks have no key; they can't explain one.
  const runs = (yield* fs
    .readFileString(path.join(dir, "runs.log"))
    .pipe(Effect.orElseSucceed(() => "")))
    .split("\n")
    .flatMap((line) => Option.toArray(decodeLoggedRun(line)));

  const jobs: Array<StopgapPeaks["jobs"][number]> = [];
  const skipped: Array<StopgapPeaks["skipped"][number]> = [];
  for (const [key, peakMiB] of Object.entries(peaks)) {
    // The stopgap saved a peak only after a run that succeeded, so only those runs explain it.
    const logged = runs.filter(
      (run) => run.key === key && run.exit === 0 && run.peak_mib === peakMiB,
    );
    const latest = logged.at(-1);
    if (latest === undefined) {
      skipped.push({ key, reason: "no successful run with its peak in runs.log" });
      continue;
    }
    // The log joined each command with spaces and cut it at 300 characters, so every run must
    // still name the script the key names.
    const found = lookUpScript(path, latest.cmd);
    if (found._tag === "Skip") {
      skipped.push({ key, reason: found.reason });
      continue;
    }
    const reason = logged.some((run) => {
      const other = lookUpScript(path, run.cmd);
      return other._tag === "Skip" || other.script !== found.script;
    })
      ? "its runs don't all name one script"
      : jobKeyOf(latest.who, path.basename(found.script)) !== key
        ? "its peak covers every run of that program, not one script"
        : undefined;
    if (reason !== undefined) {
      skipped.push({ key, reason });
      continue;
    }
    jobs.push({
      key,
      holder: latest.who,
      script: found.script,
      peakBytes: Math.round(peakMiB * MiB),
      durationMs: Math.round((latest.ran_s ?? 0) * 1000),
    });
  }
  return { jobs, skipped } satisfies StopgapPeaks;
});
