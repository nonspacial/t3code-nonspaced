import { ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { HostedBlenderKeptFile, HostedBlenderRole } from "@t3tools/contracts/hostedBlender";
import { type HostedProgramProfile } from "@t3tools/contracts/hostedProgram";
import * as Schema from "effect/Schema";

import { hookSupports, type ProgramHook } from "./controlHook.ts";
import { StampedProfile } from "./workingCopies.ts";

/**
 * What a hosted Blender left for one file of its thread, kept on disk across restarts beside
 * the copy it describes, and written with it.
 */
export const RecoveryRecord = Schema.Struct({
  profile: StampedProfile,
  threadId: ThreadId,
  file: HostedBlenderKeptFile,
  kind: Schema.Literals(["closed", "crashed"]),
  /** Its session file (`session.blend` beside the record) holds a copy to restore. */
  recovery: Schema.Boolean,
  /**
   * The session file's own name beside the record, for a program that opens it by its kind of
   * file: the snapshot's name (`CrashAutoSave.<name>.toe`). `session.blend` without one.
   */
  copyName: Schema.optional(Schema.String),
  /**
   * The copy is in `copy/` beside the record, never among T3's own files, whatever its name.
   * Without it, an earlier build kept it beside the record.
   */
  inCopyFolder: Schema.optional(Schema.Literal(true)),
  /** When the copy was kept, epoch ms; the pane lists the newest first. */
  keptAt: Schema.Number,
  /** Kept as Blender reloaded the file from disk, so the file there is newer than this. */
  reloaded: Schema.optional(Schema.Boolean),
  /**
   * Kept by a master Blender that had another file open: the master file's real path, whose
   * Master side offers this copy.
   */
  master: Schema.optional(Schema.String),
  /**
   * The program's own temp folder its unsaved work is in (FreeCAD's recovery), kept for Reopen to
   * launch it on again. Unset once that folder is removed.
   */
  programTemp: Schema.optional(Schema.String),
});
export type RecoveryRecord = typeof RecoveryRecord.Type;
const RecoveryRecordJson = Schema.fromJsonString(RecoveryRecord);
export const decodeRecoveryRecord = Schema.decodeUnknownOption(RecoveryRecordJson);
export const encodeRecoveryRecord = Schema.encodeSync(RecoveryRecordJson);
/**
 * Written into each launch folder, so one a stopped server left behind can be salvaged. The
 * helper runs in the folder and names it in its arguments, so a live one is told apart from a
 * reused pid.
 */
const LaunchRecord = Schema.fromJsonString(
  Schema.Struct({
    threadId: ThreadId,
    relativePath: TrimmedNonEmptyString,
    helperPid: Schema.optional(Schema.Int),
    /** Which file a copy staged before a reload is of, by the path Blender gave it. */
    role: Schema.optional(HostedBlenderRole),
    workspaceRoot: Schema.optional(Schema.String),
    /** Another program's launch: none is Blender's. Without it, the launch is Blender's. */
    profile: Schema.optional(StampedProfile),
    /** The extensions its hook's staged copies have, when it reloads or restores. */
    stagedExtensions: Schema.optional(Schema.Array(Schema.String)),
    /** Its hook reloads, so what a reload staged is kept. */
    reloads: Schema.optional(Schema.Boolean),
    /** The program's own temp folder it runs in, which salvage names on its file's card. */
    programTemp: Schema.optional(Schema.String),
    /**
     * The recovery rules it launched under, so salvage reads its files as that run named them
     * however the profile changed since. Without them, salvage can't be sure what it kept.
     */
    recovery: Schema.optional(
      Schema.Struct({
        files: Schema.Array(
          Schema.Struct({
            name: Schema.String,
            untitled: Schema.optionalKey(Schema.String),
            sinceOpen: Schema.optionalKey(Schema.Boolean),
          }),
        ),
        extensions: Schema.Array(Schema.String),
      }),
    ),
  }),
);
export const decodeLaunchRecord = Schema.decodeUnknownOption(LaunchRecord);
/** The note the add-on writes beside work it staged: the file it is of. */
export const decodeStagedNote = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ filepath: Schema.String })),
);
/** Another hook's note: also the operation that staged it, and a restore's request id. */
export const decodeHookNote = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      filepath: Schema.String,
      op: Schema.Literals(["reload", "restore"]),
      id: Schema.optional(Schema.Int),
    }),
  ),
);
export const encodeLaunchRecord = Schema.encodeSync(LaunchRecord);

/**
 * Whose staged copies a launch's hook leaves, named with which extensions, and which of them the
 * end of the run or salvage may keep. Blender's notes name only the file, and every one is kept,
 * as before; another hook's name the operation that staged it, kept only for a reload of a hook
 * that reloads or a restore T3 let replace unsaved work.
 */
export interface Staging {
  readonly profile: string;
  readonly extensions: ReadonlyArray<string>;
  /** Its notes are written as the hook's `legacyRecords` say. */
  readonly legacyNotes: boolean;
  readonly reloads: boolean;
  readonly restores: ReadonlySet<number>;
}
export const stagingOf = (
  profile: HostedProgramProfile,
  hook: ProgramHook,
  restores: ReadonlySet<number> = new Set(),
): Staging => ({
  profile: profile.id,
  extensions: profile.project.extensions,
  legacyNotes: hook.legacyRecords,
  reloads: hookSupports(profile, "reload"),
  restores,
});
/** In a launch folder: the ids of restores T3 let replace unsaved work, one per line. */
export const AUTHORIZED_RESTORES = "authorized-restores";
export const restoresOf = (text: string): ReadonlySet<number> =>
  new Set(
    text
      .split("\n")
      .filter((line) => /^\d+$/.test(line))
      .map(Number),
  );
/** A staged copy's note: a legacy one as it always was; another never a project file's name. */
export const noteNameOf = (staging: Staging, stem: string) =>
  `${stem}${staging.legacyNotes ? ".json" : ".t3-note.json"}`;
export const NOTE_PATTERN = {
  legacy: /^t3-reload-\d+\.json$/,
  hook: /^t3-reload-\d+\.t3-note\.json$/,
};
