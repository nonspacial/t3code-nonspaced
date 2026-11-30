import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { executableScriptOf, scriptOf, type SeededJob } from "./HeavyRunQueue.ts";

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
    }),
  ),
);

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
  // Runs from before the stopgap kept peaks have no key; they can't explain one.
  const runs = (yield* fs
    .readFileString(path.join(dir, "runs.log"))
    .pipe(Effect.orElseSucceed(() => "")))
    .split("\n")
    .flatMap((line) => Option.toArray(decodeLoggedRun(line)));

  const jobs: Array<StopgapPeaks["jobs"][number]> = [];
  const skipped: Array<StopgapPeaks["skipped"][number]> = [];
  for (const [key, peakMiB] of Object.entries(peaks)) {
    const logged = runs.filter((run) => run.key === key);
    const latest = logged.at(-1);
    if (latest === undefined) {
      skipped.push({ key, reason: "no run of it in runs.log, so its command is unknown" });
      continue;
    }
    // The log joined each command with spaces and cut it at 300 characters, so the script
    // found must still be the one the key names. A script run by its path is keyed by name, as
    // the queue keys it; whether it starts with `#!` can't be checked without its folder.
    const scripts = new Set(
      logged.map((run) => {
        const [command = "", ...args] = run.cmd.split(" ");
        const script = scriptOf(command, args);
        if (script === undefined) return executableScriptOf(command);
        return path.isAbsolute(script) ? script : null;
      }),
    );
    const [script] = scripts;
    const reason =
      scripts.size > 1
        ? "its peak covers several scripts with one name"
        : script === undefined
          ? "not a script, which the queue doesn't learn budgets for"
          : script === null
            ? "a relative script path, and the folder it ran in wasn't recorded"
            : `${latest.who} :: ${path.basename(script)}` !== key
              ? "its peak covers every run of that program, not one script"
              : undefined;
    if (reason !== undefined || typeof script !== "string") {
      skipped.push({ key, reason: reason ?? "not a script" });
      continue;
    }
    jobs.push({
      key,
      holder: latest.who,
      script,
      peakBytes: Math.round(peakMiB * MiB),
      durationMs: Math.round((latest.ran_s ?? 0) * 1000),
    });
  }
  return { jobs, skipped } satisfies StopgapPeaks;
});
