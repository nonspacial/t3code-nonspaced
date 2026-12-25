import { HostedBlenderKeptFile } from "@t3tools/contracts/hostedBlender";
import { BLENDER_PROFILE_ID, type HostedProgramProfile } from "@t3tools/contracts/hostedProgram";
import * as Schema from "effect/Schema";

import { BLENDER_PROFILE } from "./blenderProfile.ts";
import { namePattern } from "./programProfile.ts";

/** How a hosted Blender's run ended, which decides what its thread shows next. */
export type Ending = "closed" | "crashed" | "stopped" | "failed";

export interface BlenderExit {
  readonly code: number | null;
  readonly signal: number | null;
}

/**
 * `ending` is T3 quitting it for its thread or a shutdown, which keeps a recovery copy;
 * `quitting` is any quit T3 asked for. Anything else that ends a running Blender, short of
 * Blender exiting cleanly from its own File menu, is a crash.
 */
export const endingOf = (run: {
  readonly wasRunning: boolean;
  readonly ending: boolean;
  readonly quitting: boolean;
  readonly blenderExit: BlenderExit | null;
}): Ending => {
  if (run.ending) return "closed";
  if (run.quitting) return "stopped";
  if (!run.wasRunning) return "failed";
  const exit = run.blenderExit;
  return exit !== null && exit.signal === null && exit.code === 0 ? "stopped" : "crashed";
};

/**
 * How a program without a hook ended, from what T3 saw: stopped by T3 (its own stop at shutdown
 * or a deleted thread) ends it closed, the person's stop of one with no window stopped; else
 * only an exit T3 heard decides. A clean exit while T3's close was in effect is that close.
 */
export const hooklessEndingOf = (run: {
  readonly wasRunning: boolean;
  readonly stoppedBy: "t3" | "person" | null;
  /** T3 stopped it for running with no window left. */
  readonly windowless: boolean;
  /** A close T3 sent was still in effect: not cancelled at the program's prompt. */
  readonly closing: boolean;
  readonly exit: BlenderExit | null;
}): Ending => {
  if (run.windowless) return "crashed";
  if (run.stoppedBy === "t3") return "closed";
  if (run.stoppedBy === "person") return "stopped";
  const exit = run.exit;
  if (exit !== null && exit.signal === null && exit.code === 0) {
    return run.closing ? "closed" : run.wasRunning ? "stopped" : "failed";
  }
  return run.wasRunning || run.closing ? "crashed" : "failed";
};

/** The file a recovery copy is of. A thread keeps at most one copy per file. */
export type KeptFile =
  | { readonly kind: "workspace"; readonly relativePath: string }
  | { readonly kind: "outside"; readonly path: string }
  | { readonly kind: "untitled" };

export const fileKeyOf = (file: KeptFile): string =>
  file.kind === "workspace"
    ? `workspace:${file.relativePath}`
    : file.kind === "outside"
      ? `outside:${file.path}`
      : "untitled";

/**
 * A recovery copy's key in its thread: Blender's is its file's alone, as every record before
 * hosted programs was; another program's names its profile too, so two programs' untitled
 * documents (or two files of one name) never share a card, a copy or a folder.
 */
export const copyKeyOf = (profile: string, file: KeptFile): string =>
  profile === BLENDER_PROFILE_ID ? fileKeyOf(file) : `${profile}|${fileKeyOf(file)}`;

/** The file a path Blender reports is, under the workspace's real root. */
export const keptFileOf = (
  filepath: string,
  workspaceRoot: string,
  relative: (from: string, to: string) => string,
): KeptFile => {
  if (filepath === "") return { kind: "untitled" };
  const inside = relative(workspaceRoot, filepath);
  return inside === "" || inside.startsWith("../") || inside === ".." || inside.startsWith("/")
    ? { kind: "outside", path: filepath }
    : { kind: "workspace", relativePath: inside };
};

/**
 * The program's snapshot of the file it ended on: the newest of the files its profile names, such
 * as Blender's quit copy, or an autosave named for that file (`<stem>_<pid>_autosave.blend`,
 * `<pid>_autosave.blend` untitled) since it opened it.
 */
export const snapshotOf = (
  files: ReadonlyArray<{ readonly name: string; readonly mtimeMs: number }>,
  file: { readonly stem: string | null; readonly since: number },
  profile: HostedProgramProfile = BLENDER_PROFILE,
): string | undefined => {
  const sources = profile.recovery.files.flatMap((source) => {
    const pattern =
      !source.name.includes("{stem}") || file.stem !== null ? source.name : source.untitled;
    return pattern === undefined
      ? []
      : [{ match: namePattern(pattern, { stem: file.stem ?? "" }), sinceOpen: source.sinceOpen }];
  });
  const newest = files
    .filter(
      (entry) =>
        entry.mtimeMs >= 0 &&
        sources.some(
          (source) =>
            source.match.test(entry.name) &&
            (source.sinceOpen !== true || entry.mtimeMs >= file.since),
        ),
    )
    .toSorted((a, b) => b.mtimeMs - a.mtimeMs)[0];
  return newest?.name;
};

export type RestoreState = "none" | "pending" | "ok" | "failed";

/**
 * What a run's end does, to the copy of the file it ended on and to no other file's: keep its
 * snapshot, forget the copy after a confirmed save of that file, or leave things as they are.
 */
export type Cleanup =
  | { readonly action: "keep"; readonly kind: "closed" | "crashed" }
  | { readonly action: "forget" }
  | { readonly action: "leave" };

export const cleanupOf = (run: {
  readonly restore: RestoreState;
  /** A confirmed save of the file it ended on was its last word on that file. */
  readonly saved: boolean;
  readonly ending: Ending;
  /** The program's last report for that file, before it began quitting, was clean. */
  readonly clean: Unsaved;
  /** The person's discard ended it: the copy whose work the scene held goes with that work. */
  readonly discarded?: boolean;
}): Cleanup => {
  // A restore that never succeeded had the saved file open, never the copy's work.
  if (run.restore === "pending" || run.restore === "failed") return { action: "leave" };
  if (run.saved) return { action: "forget" };
  if (run.discarded === true && run.ending === "stopped") return { action: "forget" };
  // Quit by the person, or by Blender's own File menu: nothing more to keep, and nothing to
  // remove but by Discard.
  if (run.ending === "stopped" || run.ending === "failed") return { action: "leave" };
  // Closed clean: nothing new is kept, and a waiting copy of the file stays as it was. Every
  // agent call marks the file unsaved, so what this gives up is a person's own script that
  // bypasses undo. A crash keeps an autosave of the file newer than its opening, if any.
  if (run.clean === true && run.ending === "closed") return { action: "leave" };
  return { action: "keep", kind: run.ending };
};

/**
 * Whether the open file was last reported clean; `unknown` for a program with nothing to report
 * it, which never counts as clean.
 */
export type Unsaved = boolean | "unknown";

export const EndFile = Schema.Struct({
  file: HostedBlenderKeptFile,
  /** Its absolute path; null for an untitled scene. */
  path: Schema.NullOr(Schema.String),
  /** When the program opened it, epoch ms (0 for the file it launched with). */
  since: Schema.Number,
});
export type EndFile = typeof EndFile.Type;

/** What salvage needs to apply the same cleanup a run's own end would. */
const RunFactsJson = Schema.fromJsonString(
  Schema.Struct({
    restore: Schema.Literals(["none", "pending", "ok", "failed"]),
    /** The file the program has open, which its end keeps a copy of. */
    endFile: EndFile,
    /** The program's last word on that file was a confirmed save. */
    saved: Schema.Boolean,
    /** The one copy that save retires, by when it was kept; none when it held no copy's work. */
    retires: Schema.optional(Schema.NullOr(Schema.Number)),
    /** The program last reported that file clean. */
    clean: Schema.Union([Schema.Boolean, Schema.Literal("unknown")]),
    /** Released at shutdown after taking the person's discard, which `retires` names the copy of. */
    discarded: Schema.optional(Schema.Boolean),
  }),
);
export type RunFacts = typeof RunFactsJson.Type;
export const decodeRunFacts = Schema.decodeUnknownOption(RunFactsJson);
export const encodeRunFacts = Schema.encodeSync(RunFactsJson);
