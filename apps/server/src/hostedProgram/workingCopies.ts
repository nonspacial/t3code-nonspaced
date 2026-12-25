import * as NodeModule from "node:module";

import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  BLENDER_PROFILE_ID,
  type HostedProgramProfile,
  HostedProgramProfileId,
} from "@t3tools/contracts/hostedProgram";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import { copyOpenFile, type OpenMediaFile } from "../assets/MediaFile.ts";
import { BLENDER_PROFILE } from "./blenderProfile.ts";
import {
  backupNamesOf,
  copyStemOf,
  earlierWorkingCopyNameOf,
  masterExtensionsOf,
  workingCopyNameOf,
} from "./programProfile.ts";

/** Nothing is held longer than this from when it was held, whatever the person answered. */
export const HELD_COPY_LIMIT = Duration.days(30);

/**
 * A workspace's held copies, under its root: on the project's own drive, so a hold is a rename
 * and a large scene never fills the OS drive; a dot folder, ignored by its own `.gitignore`.
 */
export const HELD_FOLDER = ".t3/held-working-copies";

/** The workspace's real root, from where the copy sits under it, or null when unknown. */
export const workspaceRootOf = (record: WorkingCopyRecord) =>
  record.relativePath !== undefined && record.path.endsWith(`/${record.relativePath}`)
    ? record.path.slice(0, -(record.relativePath.length + 1))
    : null;

/**
 * Whether the workspace's held folder, as far as it exists, is its own: a `.t3` or
 * `held-working-copies` that is a symlink at all holds nothing there, so a held file is always
 * under the folder the guards against opening one compare with.
 */
export const heldFolderInside = Effect.fnUntraced(function* (root: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const folder of [path.join(root, ".t3"), path.join(root, HELD_FOLDER)]) {
    const info = yield* fileSystem.lstat(folder).pipe(Effect.option);
    if (Option.isNone(info)) return true;
    if (info.value.type === "SymbolicLink") return false;
  }
  return true;
});

/** What a copy is held as: `copy` with its master's extension. */
export const heldNameOf = (record: WorkingCopyRecord) =>
  `copy${/\.[^./]+$/.exec(record.master)?.[0] ?? ""}`;

/** Makes the workspace's held folder, ignored by git without touching the project's own rules. */
export const prepareHeldFolder = Effect.fnUntraced(function* (root: string, held: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(path.dirname(held), { recursive: true });
  yield* fileSystem
    .writeFileString(path.join(root, HELD_FOLDER, ".gitignore"), "*\n", { flag: "wx" })
    .pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "AlreadyExists",
        () => Effect.void,
      ),
    );
});

// The end of the thread id: fixed prefixes such as `thread-` would make every tag alike.
export const threadTag = (threadId: string) =>
  threadId
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(-8);

/** Blender's `<master name>.wip-<thread>.blend`, beside the master so its relative links still resolve. */
export const workingCopyName = (
  masterName: string,
  threadId: string,
  profile: HostedProgramProfile = BLENDER_PROFILE,
) => workingCopyNameOf(profile, masterName, threadTag(threadId));

/** A record's profile: Blender's for one written before records named theirs. */
export const StampedProfile = HostedProgramProfileId.pipe(
  Schema.withDecodingDefaultKey(Effect.succeed(BLENDER_PROFILE_ID)),
);

/**
 * A working copy T3 made for a thread, kept in T3's state from when `blender_start` makes it.
 * `holding` and `returning` are a move under way: the side that is whole is the one a crash
 * keeps. Held, the copy is at `heldFile`, or beside this record without one.
 */
export const WorkingCopyRecord = Schema.Struct({
  profile: StampedProfile,
  threadId: ThreadId,
  /** The master's real path. */
  master: Schema.String,
  /** Where the copy sits in the project, by its real folder: beside the master. */
  path: Schema.String,
  /** That place under the workspace's real root, which the pane names it by. */
  relativePath: Schema.optional(Schema.String),
  state: Schema.Literals(["live", "holding", "held", "returning"]),
  heldAt: Schema.optional(Schema.Number),
  /** The master's revision as the copy was held, which tells when the master moved on. */
  masterRevision: Schema.optional(Schema.NullOr(Schema.String)),
  bytes: Schema.optional(Schema.Number),
  threadTitle: Schema.optional(Schema.String),
  /** Asked once the master moved on, the person kept it. */
  kept: Schema.optional(Schema.Boolean),
  /**
   * Where the held file is, in its workspace's `HELD_FOLDER`. Absent: beside this record, as
   * when T3's state was the only place (copies held before, or a master across a mount).
   */
  heldFile: Schema.optional(Schema.String),
  /** The held file's name beside this record; `copy.blend` without one, as older builds named it. */
  heldName: Schema.optional(Schema.String),
  /** Where a hold across drives set the project's file aside to check it, until it is back. */
  aside: Schema.optional(Schema.String),
  /**
   * The master's revision the copy was made from, or last copied back over: a master at another
   * one changed since, so copy-back asks. Absent or null, T3 can't tell, and asks too.
   */
  copiedFrom: Schema.optional(Schema.NullOr(Schema.String)),
  /**
   * true: the copy mirrors the master (made from it, or last saved whole over it), so a copy-back
   * over an unchanged master saves it whole. false after a merge, or absent as older builds wrote
   * it after one too: the master may hold others' work the copy lacks, so copy-back merges.
   */
  mirrorsMaster: Schema.optional(Schema.Boolean),
});
export type WorkingCopyRecord = typeof WorkingCopyRecord.Type;
const WorkingCopyRecordJson = Schema.fromJsonString(WorkingCopyRecord);
export const decodeWorkingCopyRecord = Schema.decodeUnknownOption(WorkingCopyRecordJson);
export const encodeWorkingCopyRecord = Schema.encodeSync(WorkingCopyRecordJson);

/**
 * Why the file at a working copy's place isn't provably the copy T3 made, or null when it is:
 * named and placed as that thread's copy of that master, a regular file with no other name (so
 * neither a symlink nor a hard link, the master's included). T3 can't tell a file the person
 * saved under that name from Blender's own save of the copy.
 */
export const notOwnCopy = Effect.fnUntraced(function* (
  record: WorkingCopyRecord,
  /** The record's profile, which names its copies; unknown (null), no copy is provably T3's. */
  profile: HostedProgramProfile | null,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const masterName = path.basename(record.master);
  const tag = threadTag(record.threadId);
  if (
    profile === null ||
    record.path === record.master ||
    ![
      workingCopyNameOf(profile, masterName, tag),
      earlierWorkingCopyNameOf(profile, masterName, tag),
    ].some(
      (name) => name !== undefined && record.path === path.join(path.dirname(record.master), name),
    )
  ) {
    return "misplaced" as const;
  }
  const info = yield* fileSystem.lstat(record.path).pipe(Effect.option);
  if (Option.isNone(info)) return "missing" as const;
  if (info.value.type !== "File") return "notAFile" as const;
  if (Option.isNone(info.value.ino) || Option.getOrElse(info.value.nlink, () => 2n) !== 1n) {
    return "linked" as const;
  }
  const master = yield* fileSystem.stat(record.master).pipe(Effect.option);
  if (
    Option.isSome(master) &&
    Option.isSome(master.value.ino) &&
    master.value.dev === info.value.dev &&
    master.value.ino.value === info.value.ino.value
  ) {
    return "linked" as const;
  }
  return null;
});

const sizeAndTime = (fileSystem: FileSystem.FileSystem, file: string) =>
  fileSystem.stat(file).pipe(
    Effect.map((info) => ({
      size: Number(info.size),
      mtime: Option.match(info.mtime, { onNone: () => 0, onSome: (date) => date.getTime() }),
      // A save that writes a new file and renames it over the old one gives it a new inode.
      file: Option.match(info.ino, { onNone: () => "", onSome: (ino) => `${info.dev}:${ino}` }),
    })),
    Effect.option,
    Effect.map(Option.getOrNull),
  );
export type CopiedFile = NonNullable<Effect.Success<ReturnType<typeof sizeAndTime>>>;

/** Written out to the disk, so a rename after it never names half a file after a crash. */
const syncFile = (fileSystem: FileSystem.FileSystem, file: string) =>
  Effect.scoped(fileSystem.open(file, { flag: "r+" }).pipe(Effect.flatMap((open) => open.sync)));

const isCrossDevice = (error: PlatformError.PlatformError) =>
  error.reason._tag === "Unknown" &&
  (error.reason.cause as { readonly code?: unknown } | undefined)?.code === "EXDEV";

/**
 * Moves a working copy to `held` in T3's state by renaming it, which takes whatever is at its
 * place at that instant, so a save landing meanwhile is held rather than lost. Its size, or null
 * when T3's state is on another drive and the copy has to be copied out instead.
 */
export const renameOut = Effect.fnUntraced(function* (from: string, held: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const renamed = yield* fileSystem.rename(from, held).pipe(
    Effect.as(true),
    Effect.catchIf(isCrossDevice, () => Effect.succeed(false)),
  );
  if (!renamed) return null;
  return (yield* sizeAndTime(fileSystem, held))?.size ?? 0;
});

/**
 * Copies a working copy to `held` in T3's state on another drive: through a temporary name,
 * synced, then renamed. The file as it was before the copy, for `takeCopied` to check against,
 * or null, with nothing left at `held`, when the copy came out another size. A copy that fails
 * (a full disk) leaves nothing behind either. The original stays.
 */
export const copyOut = Effect.fnUntraced(function* (from: string, held: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const before = yield* sizeAndTime(fileSystem, from);
  if (before === null) return null;
  const partial = `${held}.partial`;
  // Held with exactly its access, or not held: the original stays until the copy is whole.
  const copied = yield* fileSystem.copyFile(from, partial).pipe(
    Effect.andThen(keepAccess(from, partial)),
    Effect.andThen(syncFile(fileSystem, partial)),
    Effect.andThen(fileSystem.rename(partial, held)),
    Effect.andThen(sizeAndTime(fileSystem, held)),
    Effect.onError(() => fileSystem.remove(partial, { force: true }).pipe(Effect.ignore)),
  );
  if (copied?.size !== before.size) {
    yield* fileSystem.remove(held, { force: true });
    return null;
  }
  return before;
});

/** Where a hold sets a working copy aside, in its own folder, while it checks it. */
export const asideOf = (copy: string) => copy.replace(/([^/]*)$/, ".$1.t3-hold");

/**
 * Takes a copied-out working copy out of the project: renamed aside first, so nothing can save
 * over it, and removed only if it is still the file `copyOut` copied. Otherwise a newer save
 * came in, and goes back to its place: `restoreAside`.
 */
export const takeCopied = Effect.fnUntraced(function* (from: string, copied: CopiedFile) {
  const fileSystem = yield* FileSystem.FileSystem;
  const aside = asideOf(from);
  yield* fileSystem.rename(from, aside);
  const taken = yield* sizeAndTime(fileSystem, aside);
  if (
    taken !== null &&
    taken.size === copied.size &&
    taken.mtime === copied.mtime &&
    taken.file === copied.file
  ) {
    yield* fileSystem.remove(aside);
    return "taken" as const;
  }
  return yield* restoreAside(from, aside);
});

const isAlreadyExists = (error: PlatformError.PlatformError) =>
  error.reason._tag === "AlreadyExists";

const sameFile = (a: FileSystem.File.Info, b: FileSystem.File.Info) =>
  Option.isSome(a.ino) && Option.isSome(b.ino) && a.dev === b.dev && a.ino.value === b.ino.value;

/** Whether two files hold the same bytes; false when either can't be read through. */
export const sameBytes = Effect.fnUntraced(function* (a: string, b: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const [left, right] = yield* Effect.all([fileSystem.open(a), fileSystem.open(b)]);
      for (;;) {
        const [x, y] = yield* Effect.all([left.readAlloc(1024 ** 2), right.readAlloc(1024 ** 2)]);
        if (Option.isNone(x) || Option.isNone(y)) return Option.isNone(x) && Option.isNone(y);
        if (Buffer.compare(x.value, y.value) !== 0) return false;
      }
    }),
  ).pipe(Effect.orElseSucceed(() => false));
});

/**
 * Gives `source` the name `to`, never over a file there (`inTheWay`): a hard link, or with none
 * (exFAT, FAT32, SMB) an empty file made only if the name is free, the source renamed over it. Its
 * own name may be left: the caller removes it. A file renamed onto `to` between the last check
 * and the rename is lost.
 */
const publishAt = Effect.fnUntraced(function* (source: string, to: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const linked = yield* fileSystem.link(source, to).pipe(
    Effect.as("published" as const),
    Effect.catchIf(isAlreadyExists, () => Effect.succeed("inTheWay" as const)),
    Effect.orElseSucceed(() => null),
  );
  if (linked !== null) return linked;
  const claimed = yield* Effect.scoped(
    fileSystem.open(to, { flag: "wx" }).pipe(Effect.flatMap((file) => file.stat)),
  ).pipe(
    Effect.asSome,
    Effect.catchIf(isAlreadyExists, () => Effect.succeedNone),
  );
  if (Option.isNone(claimed)) return "inTheWay" as const;
  const stillOurs = fileSystem.lstat(to).pipe(
    Effect.map((info) => sameFile(info, claimed.value)),
    Effect.orElseSucceed(() => false),
  );
  if (!(yield* stillOurs)) return "inTheWay" as const;
  yield* fileSystem.rename(source, to).pipe(
    Effect.tapError(() =>
      Effect.gen(function* () {
        if (yield* stillOurs) yield* fileSystem.remove(to).pipe(Effect.ignore);
      }),
    ),
  );
  return "published" as const;
});

/**
 * Removes the empty file `publishAt` claims a name with, left by a crash before its rename, and
 * says whether the name is free. An empty file is never anyone's work, so one there is taken as
 * T3's: nothing is lost by removing it.
 */
export const clearPlaceholder = Effect.fnUntraced(function* (to: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const info = yield* fileSystem.lstat(to).pipe(Effect.option);
  if (Option.isNone(info)) return true;
  if (
    info.value.type !== "File" ||
    Number(info.value.size) !== 0 ||
    Option.getOrElse(info.value.nlink, () => 2n) !== 1n
  ) {
    return false;
  }
  yield* fileSystem.remove(to);
  return true;
});

/**
 * Puts the file a hold set `aside` (as its record names) back at `to`, never over a file there
 * by then: `setAside`, the file left aside, when one is. `restored` once it is back, or when
 * nothing was aside.
 */
export const restoreAside = Effect.fnUntraced(function* (to: string, aside: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const asideFile = yield* sizeAndTime(fileSystem, aside);
  if (asideFile === null) return "restored" as const;
  yield* clearPlaceholder(to);
  const there = yield* sizeAndTime(fileSystem, to);
  if (there === null) {
    if ((yield* publishAt(aside, to)) === "inTheWay") return "setAside" as const;
    // Linked back before a crash: the same file has both names.
  } else if (there.file === "" || there.file !== asideFile.file) {
    return "setAside" as const;
  }
  yield* fileSystem.remove(aside, { force: true });
  return "restored" as const;
});

/**
 * Puts a copy held on the project's drive back at `to` with `publishAt`, which never replaces a
 * file there and copies nothing; the caller then removes the held name if it is still there. Only
 * a held folder that has come to be on another drive than `to` copies it back instead.
 */
export const linkBack = Effect.fnUntraced(function* (held: string, to: string) {
  return yield* publishAt(held, to).pipe(Effect.catchIf(isCrossDevice, () => copyBack(held, to)));
});

/**
 * Puts a held copy back at `to`, never over anything there: staged whole beside it, then given
 * its name with `publishAt`.
 */
export const copyBack = Effect.fnUntraced(function* (held: string, to: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const staging = yield* fileSystem.makeTempDirectoryScoped({
        directory: path.dirname(to),
        prefix: ".t3-wip-",
      });
      const partial = path.join(staging, "copy.blend");
      yield* fileSystem.copyFile(held, partial);
      yield* keepAccess(held, partial);
      yield* syncFile(fileSystem, partial);
      const [source, staged] = yield* Effect.all([
        sizeAndTime(fileSystem, held),
        sizeAndTime(fileSystem, partial),
      ]);
      if (source === null || staged === null || source.size !== staged.size) {
        return "incomplete" as const;
      }
      return yield* publishAt(partial, to);
    }),
  );
});

/**
 * The backups a save left beside a copy that passed `notOwnCopy` (Blender's `.blend1`…), regular
 * files only, and never its master or the copy by any name.
 */
export const removeBackups = Effect.fnUntraced(function* (
  copy: string,
  master: string,
  profile: HostedProgramProfile = BLENDER_PROFILE,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const kept = yield* Effect.forEach([copy, master], (file) =>
    fileSystem.stat(file).pipe(Effect.option),
  );
  for (const name of backupNamesOf(profile, path.basename(copy))) {
    const backup = path.join(path.dirname(copy), name);
    if (backup === copy || backup === master) continue;
    const info = yield* fileSystem.lstat(backup).pipe(Effect.option);
    if (
      Option.isSome(info) &&
      info.value.type === "File" &&
      !kept.some((file) => Option.isSome(file) && sameFile(file.value, info.value))
    ) {
      yield* fileSystem.remove(backup, { force: true });
    }
  }
});

/** Why a working copy couldn't be made or copied back: `notSeparate` is a file in its way. */
export class WorkingCopyFailure extends Schema.TaggedError<WorkingCopyFailure>()(
  "WorkingCopyFailure",
  {
    reason: Schema.Literals(["notSeparate", "couldNotCopy", "accessNotKept"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/**
 * A working copy is opened only as a regular file that isn't its master, so neither a symlink nor
 * a hard link to the master opens the master for editing. A master that can't be read refuses.
 */
export const assertSeparateCopy = Effect.fnUntraced(function* (
  workingCopy: string,
  masters: ReadonlyArray<string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const notSeparate = () => new WorkingCopyFailure({ reason: "notSeparate" });
  const existing = yield* fileSystem.lstat(workingCopy).pipe(Effect.mapError(notSeparate));
  if (existing.type !== "File") return yield* notSeparate();
  let compared = 0;
  for (const master of masters) {
    const original = yield* fileSystem.stat(master).pipe(Effect.mapError(notSeparate));
    // A folder or anything else by a master's name isn't one.
    if (original.type !== "File") continue;
    compared += 1;
    if (
      Option.isNone(existing.ino) ||
      Option.isNone(original.ino) ||
      (existing.ino.value === original.ino.value && existing.dev === original.dev)
    ) {
      return yield* notSeparate();
    }
  }
  if (compared === 0) return yield* notSeparate();
});

/**
 * The files a file named as the thread's working copy may be a copy of: beside it, its stem with
 * any of the profile's extensions. None for a name that isn't a copy's.
 */
export const namedCopyMasters = Effect.fnUntraced(function* (
  copy: string,
  profile: HostedProgramProfile,
  tag: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const name = path.basename(copy);
  const stem = copyStemOf(profile, name, tag);
  if (stem === undefined) return [];
  const extensions = masterExtensionsOf(profile, name);
  const siblings = yield* fileSystem
    .readDirectory(path.dirname(copy))
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  return siblings
    .filter(
      (entry) =>
        entry.startsWith(stem) &&
        extensions.some(
          (extension) => entry.slice(stem.length).toLowerCase() === extension.toLowerCase(),
        ),
    )
    .map((entry) => path.join(path.dirname(copy), entry));
});

/**
 * Copies the master to `workingCopy` without ever replacing what is there. An existing copy is
 * checked and reused before anything is copied; otherwise the copy is made under a private name
 * and given its name only if that is free (`publishAt`): a concurrent start that got there first
 * has its copy checked the same way. False when the copy already existed.
 */
export const createWorkingCopy = Effect.fnUntraced(function* (master: string, workingCopy: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (Option.isSome(yield* fileSystem.lstat(workingCopy).pipe(Effect.option))) {
    yield* assertSeparateCopy(workingCopy, [master]);
    return false;
  }
  const published = yield* Effect.scoped(
    Effect.gen(function* () {
      const staging = yield* fileSystem.makeTempDirectoryScoped({
        directory: path.dirname(master),
        prefix: ".t3-wip-",
      });
      const partial = path.join(staging, "copy");
      yield* fileSystem.copyFile(master, partial);
      // The copy is shared as its master is, or with nobody: a copied mode alone turns an ACL's
      // mask into group access.
      yield* keepAccess(master, partial).pipe(
        Effect.catch(() =>
          fileSystem.chmod(partial, 0o600).pipe(
            // Without the ACL calls (no glibc) mode 0600 is owner-only: it masks any ACL too.
            Effect.andThen(
              Effect.try({ try: posixAcl, catch: () => null }).pipe(
                Effect.orElseSucceed(() => null),
              ),
            ),
            Effect.flatMap((acl) =>
              acl === null
                ? Effect.void
                : Effect.try({ try: () => acl.set(partial, null), catch: () => "acl" }),
            ),
          ),
        ),
      );
      return yield* publishAt(partial, workingCopy);
    }),
  ).pipe(Effect.mapError((cause) => new WorkingCopyFailure({ reason: "couldNotCopy", cause })));
  if (published === "published") return true;
  yield* assertSeparateCopy(workingCopy, [master]);
  return false;
});

/**
 * Stages the working copy's saved file, opened without following links, beside its master and
 * written out to the disk with the master's mode, group and ACL, for the caller to rename over the
 * master once it has checked again: a crash leaves the master as it was or as the copy, never half.
 * Gone with the scope unless renamed.
 */
export const stageBesideMaster = Effect.fnUntraced(function* (copy: OpenMediaFile, master: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const couldNotCopy = () => new WorkingCopyFailure({ reason: "couldNotCopy" });
  const accessNotKept = () => new WorkingCopyFailure({ reason: "accessNotKept" });
  const staging = yield* fileSystem
    .makeTempDirectoryScoped({ directory: path.dirname(master), prefix: ".t3-copy-back-" })
    .pipe(Effect.mapError(couldNotCopy));
  const partial = path.join(staging, "master");
  const { mode } = yield* fileSystem.stat(master).pipe(Effect.mapError(couldNotCopy));
  // A save meanwhile changes what is copied; the caller's check of the copy's revision sees it.
  yield* copyOpenFile(copy, partial, mode & 0o7777).pipe(Effect.mapError(couldNotCopy));
  yield* keepAccess(master, partial).pipe(Effect.mapError(accessNotKept));
  return partial;
});

/** Gives a file written beside the master the master's access, as a staged copy gets it. */
export const takeMasterAccess = (master: string, target: string) =>
  keepAccess(master, target).pipe(
    Effect.mapError((cause) => new WorkingCopyFailure({ reason: "accessNotKept", cause })),
  );

/**
 * Gives `target` exactly `source`'s access, checked after: its owner and group, then its mode,
 * which a change of owner may clear set-id bits from, then its ACL, which sets the group bits.
 * Fails if any one isn't kept, so whoever may read `source` may read `target`, and nobody else.
 */
const keepAccess = Effect.fnUntraced(function* (source: string, target: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const { mode, uid, gid } = yield* fileSystem.stat(source);
  if (Option.isNone(uid) || Option.isNone(gid)) return yield* Effect.fail("no owner");
  const acl = yield* Effect.try({ try: () => posixAcl().get(source), catch: () => "acl" });
  yield* fileSystem.chown(target, uid.value, gid.value);
  yield* fileSystem.chmod(target, mode & 0o7777);
  yield* Effect.try({ try: () => posixAcl().set(target, acl), catch: () => "acl" });
  const kept = yield* fileSystem.stat(target);
  const keptAcl = yield* Effect.try({ try: () => posixAcl().get(target), catch: () => "acl" });
  if (
    !Option.contains(kept.uid, uid.value) ||
    !Option.contains(kept.gid, gid.value) ||
    kept.mode !== mode ||
    (acl === null ? keptAcl !== null : keptAcl === null || !acl.equals(keptAcl))
  ) {
    return yield* Effect.fail("not kept");
  }
});

const ACL_ACCESS = "system.posix_acl_access";
// ENODATA: the file has none; ENOTSUP: its drive keeps none.
const NO_ACL = new Set([61, 95]);
const ERANGE = 34;
// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

/** A file's POSIX access ACL, as the kernel stores it, read and written without following links. */
interface PosixAcl {
  readonly get: (file: string) => Buffer | null;
  readonly set: (file: string, acl: Buffer | null) => void;
}
let loadedAcl: PosixAcl | undefined;
/** Loads libc's ACL calls once; a test replaces it to stand in for a host without glibc. */
export const aclLoader = { load: (): PosixAcl => loadPosixAcl() };
const posixAcl = (): PosixAcl => aclLoader.load();
const loadPosixAcl = (): PosixAcl => {
  if (loadedAcl !== undefined) return loadedAcl;
  const koffi = requireForFfi("koffi") as typeof import("koffi");
  const libc = koffi.load("libc.so.6");
  const lgetxattr = libc.func(
    "long lgetxattr(const char *path, const char *name, _Out_ uint8_t *value, size_t size)",
  );
  const lsetxattr = libc.func(
    "int lsetxattr(const char *path, const char *name, const uint8_t *value, size_t size, int flags)",
  );
  const lremovexattr = libc.func("int lremovexattr(const char *path, const char *name)");
  const failed = (call: string) => new Error(`${call} failed with errno ${koffi.errno()}`);
  loadedAcl = {
    get: (file) => {
      for (;;) {
        const size: number = lgetxattr(file, ACL_ACCESS, null, 0);
        if (size < 0) {
          if (NO_ACL.has(koffi.errno())) return null;
          throw failed("lgetxattr");
        }
        const value = Buffer.alloc(size);
        const read: number = lgetxattr(file, ACL_ACCESS, value, size);
        if (read >= 0) return value.subarray(0, read);
        // It grew between the two calls.
        if (koffi.errno() !== ERANGE) throw failed("lgetxattr");
      }
    },
    set: (file, acl) => {
      if (acl === null) {
        if (lremovexattr(file, ACL_ACCESS) < 0 && !NO_ACL.has(koffi.errno())) {
          throw failed("lremovexattr");
        }
      } else if (lsetxattr(file, ACL_ACCESS, acl, acl.length, 0) < 0) {
        throw failed("lsetxattr");
      }
    },
  };
  return loadedAcl;
};
