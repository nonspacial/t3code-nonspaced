import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { readFileRevision } from "../assets/MediaFile.ts";
import { processStartTime } from "../heavyRun/HeavyRunHost.ts";

/**
 * An agent's copy-back, kept on disk from its start until its thread has heard how it went, so a
 * server that dies meanwhile leaves enough for the next one to tell the thread, as heavy runs'
 * journals do.
 */
const CopyBackJournal = Schema.Struct({
  threadId: Schema.String,
  master: Schema.optionalKey(Schema.String),
  /** The objects asked for; none for a whole-file copy-back. */
  objects: Schema.optionalKey(Schema.Array(Schema.String)),
  phase: Schema.Literals(["started", "merging", "installing", "done"]),
  staging: Schema.optionalKey(Schema.String),
  before: Schema.optionalKey(Schema.String),
  staged: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** With `done`: what the thread is told. */
  text: Schema.optionalKey(Schema.String),
});
export type CopyBackJournal = typeof CopyBackJournal.Type;
const JournalJson = Schema.fromJsonString(CopyBackJournal);
const decodeJournal = Schema.decodeUnknownEffect(JournalJson);
const encodeJournal = Schema.encodeEffect(JournalJson);

export const copyBackJournalDir = (path: Path.Path, stateDir: string) =>
  path.join(stateDir, "hosted-programs", "copy-backs");

/** Written whole, then renamed into place, so a crash never leaves half a journal. */
export const writeCopyBackJournal = Effect.fn("CopyBackJournal.write")(function* (
  dir: string,
  id: string,
  journal: CopyBackJournal,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${id}.json`);
  yield* fileSystem.writeFileString(`${file}.partial`, yield* encodeJournal(journal));
  yield* fileSystem.rename(`${file}.partial`, file);
});

export const removeCopyBackJournal = Effect.fn("CopyBackJournal.remove")(function* (
  dir: string,
  id: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.remove(path.join(dir, `${id}.json`), { force: true });
});

/** Revisions of one file with the same identity, size and modification time: its contents. */
const sameContents = (a: string, b: string) =>
  a.split(":").slice(0, 4).join(":") === b.split(":").slice(0, 4).join(":");

/**
 * The name, in a copy-back's staging folder, of the `<name>1` it is about to replace, so a restart
 * before the master's own rename puts it back.
 */
export const PREVIOUS_KEPT = "previous-backup";

/**
 * What a copy-back a server died during did to its master, read from the master as it is now:
 * `asWas` only while the master is exactly the revision it read.
 */
const outcomeOf = Effect.fnUntraced(function* (journal: CopyBackJournal) {
  if (journal.phase === "done") {
    return { text: journal.text ?? "program_copy_back finished.", asWas: false };
  }
  const master = journal.master ?? "the master";
  const what = journal.objects === undefined ? "your working copy" : journal.objects.join(", ");
  const asWas = {
    text: `T3 Code restarted during program_copy_back into ${master}, before it replaced the master, so the master is as it was and nothing of ${what} was copied. Call program_copy_back again.`,
    asWas: true,
  };
  if (journal.phase !== "installing" || journal.master === undefined) return asWas;
  const now = yield* readFileRevision(journal.master);
  if (now !== null && journal.staged != null && sameContents(now, journal.staged)) {
    return {
      text: `T3 Code restarted as program_copy_back into ${master} finished: the master has ${what} now, and its last version is kept beside it. T3 couldn't record that the copy-back landed, so the next one asks the user first.`,
      asWas: false,
    };
  }
  if (now !== null && now === journal.before) return asWas;
  return {
    text: `T3 Code restarted during program_copy_back into ${master}, and the master has changed since, so T3 can't tell whether ${what} landed. Check the master before copying back again.`,
    asWas: false,
  };
});

/** The process telling a journal: the claim is that process's until it has gone. */
export interface JournalOwner {
  readonly pid: number;
  readonly startTime: string;
}

const CLAIM = /^(.+)\.reporting-(\d+)-(.+)$/;

/**
 * Tells each thread how a copy-back left by an earlier server went, removes what it staged beside
 * the master, and forgets it once told. A journal is taken by renaming it to a name that says who
 * took it, in one step, so two servers never both tell it, and a claim whose process has gone is
 * taken again: its thread may not have heard, and the send's ids make a repeat a replay.
 */
export const reconcileCopyBackJournals = Effect.fn("CopyBackJournal.reconcile")(function* (
  dir: string,
  tell: (input: {
    readonly id: string;
    readonly threadId: string;
    readonly text: string;
  }) => Effect.Effect<boolean>,
  self: JournalOwner,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const names = yield* fileSystem.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
  for (const name of names) {
    const claim = CLAIM.exec(name);
    const id = name.endsWith(".json") ? name.slice(0, -".json".length) : claim?.[1];
    if (id === undefined) continue;
    if (claim !== null && (yield* processStartTime(Number(claim[2]))) === claim[3]) continue;
    const taken = path.join(dir, `${id}.reporting-${self.pid}-${self.startTime}`);
    const claimed = yield* fileSystem.rename(path.join(dir, name), taken).pipe(Effect.option);
    if (Option.isNone(claimed)) continue;
    const journal = yield* fileSystem
      .readFileString(taken)
      .pipe(Effect.flatMap(decodeJournal), Effect.option);
    if (Option.isNone(journal)) {
      yield* fileSystem.remove(taken, { force: true }).pipe(Effect.ignore);
      continue;
    }
    const { staging, master } = journal.value;
    const { text, asWas } = yield* outcomeOf(journal.value);
    // Only a folder copy-back makes: one of its own name, beside the master it wrote for.
    if (
      staging !== undefined &&
      master !== undefined &&
      path.basename(staging).startsWith(".t3-copy-back-") &&
      path.dirname(staging) === path.dirname(master)
    ) {
      // The master wasn't replaced: the `<name>1` its copy-back had just replaced goes back.
      if (asWas) {
        yield* fileSystem
          .rename(path.join(staging, PREVIOUS_KEPT), `${master}1`)
          .pipe(Effect.ignore);
      }
      yield* fileSystem.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore);
    }
    if (yield* tell({ id, threadId: journal.value.threadId, text })) {
      yield* fileSystem.remove(taken, { force: true }).pipe(Effect.ignore);
    } else {
      // Left for the next start to tell.
      yield* fileSystem.rename(taken, path.join(dir, `${id}.json`)).pipe(Effect.ignore);
    }
  }
});
