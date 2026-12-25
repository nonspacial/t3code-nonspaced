// oxlint-disable effecttsgo/node-builtin-import -- names a copy's record by a hash of its thread and
// path, and removes a held copy's folder only while empty, which FileSystem's remove can't.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  HostedProgramError,
  type HostedBlenderHeldBehind,
  type HostedBlenderHeldList,
  type HostedBlenderKeptCopy,
  type HostedBlenderRunningList,
  HostedBlenderRole,
} from "@t3tools/contracts/hostedBlender";
import {
  BLENDER_PROFILE_ID,
  type HostedProgramProfileId,
  type HostedProgramProfile,
} from "@t3tools/contracts/hostedProgram";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import {
  mediaFileRevision,
  openMediaFile,
  readFileRevision,
  readOwnFileRevision,
  sameRevisionContents,
} from "../assets/MediaFile.ts";
import * as ServerConfig from "../config.ts";
import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { BLENDER_PROFILE } from "./blenderProfile.ts";
import { heldRecordsRootOf, stateRootOf } from "./stateDirs.ts";
import { hookSupports, type ProgramHook } from "./controlHook.ts";
import { copyKeyOf } from "./Recovery.ts";
import { type Instance, type KnownMaster, quitLive } from "./programInstance.ts";
import * as WorkingCopies from "./workingCopies.ts";
import {
  asideOf,
  decodeWorkingCopyRecord,
  encodeWorkingCopyRecord,
  HELD_COPY_LIMIT,
  HELD_FOLDER,
  workspaceRootOf,
  type WorkingCopyRecord,
} from "./workingCopies.ts";
import type { CopyBackOptions, HostedProgram } from "./HostedProgram.ts";

const isHostedProgramError = Schema.is(HostedProgramError);

type ThreadShell = Effect.Success<
  ReturnType<ThreadManagementService.ThreadManagementService["Service"]["getThreadShell"]>
>;

/** What working copies need from the service that runs their programs. */
export interface WorkingCopiesHost {
  readonly instances: ReadonlyMap<string, Instance>;
  readonly running: SubscriptionRef.SubscriptionRef<HostedBlenderRunningList>;
  readonly threadMasters: ReadonlyMap<string, KnownMaster>;
  readonly mastersOf: (threadId: ThreadId) => ReadonlyArray<KnownMaster>;
  readonly knownProfiles: Map<string, HostedProgramProfile>;
  readonly profileNamed: (id: string) => HostedProgramProfile | null;
  readonly hookOf: (profile: HostedProgramProfile) => ProgramHook;
  /** Each thread's working copy in each program, by `programSlot`, as last opened. */
  readonly selectedCopies: Map<string, string>;
  readonly programSlot: (threadId: ThreadId, profileId: string) => string;
  /** Taken by opens and copy-back's last check before its rename. */
  readonly claimLock: Semaphore.Semaphore;
  readonly holdGate: (copyPath: string) => Effect.Effect<void>;
  readonly afterSalvage: Effect.Effect<void>;
  readonly copiesOf: (threadId: string) => Array<HostedBlenderKeptCopy>;
  readonly publishNow: () => Effect.Effect<void>;
  readonly writeAtomically: (
    target: string,
    write: (to: string) => Effect.Effect<void, PlatformError.PlatformError>,
  ) => Effect.Effect<void, PlatformError.PlatformError>;
  readonly threadRoot: (threadId: ThreadId) => Effect.Effect<string | undefined>;
  readonly threadFinished: (threadId: ThreadId) => Effect.Effect<boolean>;
  readonly threadLookup: (threadId: ThreadId) => Effect.Effect<Option.Option<ThreadShell>>;
  readonly toolsFor: (
    profile: HostedProgramProfile,
  ) => Effect.Effect<{ readonly helper: string; readonly program: string }, HostedProgramError>;
  /** The program launching on this file or with it open now, by any name for it. */
  readonly claimedBy: (
    filePath: string,
    except?: Instance,
  ) => Effect.Effect<Instance | string | undefined>;
  readonly workingOf: (threadId: string) => ReadonlyArray<Instance>;
  readonly instanceFor: (
    threadId: string,
    role: HostedBlenderRole | undefined,
    profileId?: HostedProgramProfileId,
  ) => Instance | undefined;
  readonly inMasterQueue: (
    filePath: string,
  ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly realPathOr: (file: string) => Effect.Effect<string>;
}

/** Runs once a copy-back's backup of the master is made; tests hold it to act meanwhile. */
export const AfterBackupCopy = Context.Reference<Effect.Effect<void>>(
  "t3/hostedProgram/ProgramWorkingCopies/AfterBackupCopy",
  { defaultValue: () => Effect.void },
);

/**
 * The working copies T3 makes beside a master: their records, holding a finished thread's copy
 * out of the project and putting it back, the daily pass over them, and copy-back.
 */
export const makeWorkingCopies = Effect.fn("ProgramWorkingCopies.make")(function* (
  host: WorkingCopiesHost,
) {
  const {
    instances,
    threadMasters,
    mastersOf,
    knownProfiles,
    profileNamed,
    hookOf,
    selectedCopies,
    programSlot,
    claimLock,
    holdGate,
    afterSalvage,
    copiesOf,
    publishNow,
    writeAtomically,
    threadRoot,
    threadFinished,
    threadLookup,
    toolsFor,
    claimedBy,
    workingOf,
    instanceFor,
    inMasterQueue,
    realPathOr,
  } = host;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serviceScope = yield* Effect.scope;

  // The working copies `blender_start` made, by id, until they are deleted. Mirrors the records
  // under each profile's `working-copies/`, where a held copy's file sits beside its record. A
  // profile's records go in its own folder: an older build sweeping Blender's deletes any other.
  const recordsDirOf = (profile: string) =>
    path.join(heldRecordsRootOf(path, config.stateDir, profile), "working-copies");
  // Records read where an earlier build wrote them stay and change there.
  const readFrom = new Map<string, string>();
  const workingCopies = new Map<string, WorkingCopyRecord>();
  // Held copies whose master changed on disk since they were held, as last checked.
  const behindMaster = new Set<string>();
  // Copies T3 couldn't prove its own when it last tried to hold them, and when, or that it left
  // because a newer save came in as it moved them and another file took their place.
  const leftInProject = new Map<string, { readonly at: number; readonly setAside: boolean }>();
  // Moves and deletions of one working copy run one at a time, by its path; other copies don't
  // wait. Opens of a recorded copy take the same lock.
  const copyLocks = yield* KeyedLock.make<string>();
  // Asks for another pass over the working copies, as a released Blender's end does.
  const sweepRequests = yield* Queue.sliding<void>(1);
  const heldList = yield* SubscriptionRef.make<HostedBlenderHeldList>([]);
  // Held copies' projections are rebuilt only once a copy's record, a master's revision as last
  // checked, or a thread's master has changed since: not on every state publish.
  let heldStale = true;
  const heldBehinds = yield* SubscriptionRef.make<ReadonlyMap<ThreadId, HostedBlenderHeldBehind>>(
    new Map(),
  );
  const withFiles = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  const notOwnCopy = (record: WorkingCopyRecord) =>
    withFiles(WorkingCopies.notOwnCopy(record, profileNamed(record.profile)));
  const renameOut = (from: string, held: string) => withFiles(WorkingCopies.renameOut(from, held));
  const copyOut = (from: string, held: string) => withFiles(WorkingCopies.copyOut(from, held));
  const takeCopied = (from: string, copied: WorkingCopies.CopiedFile) =>
    withFiles(WorkingCopies.takeCopied(from, copied));
  /** Only a file the record says a hold set aside goes back: any other is not T3's to move. */
  const restoreAside = (record: WorkingCopyRecord) =>
    record.aside === undefined
      ? Effect.succeed("restored" as const)
      : withFiles(WorkingCopies.restoreAside(record.path, record.aside));
  const copyHeldBack = (held: string, to: string) => withFiles(WorkingCopies.copyBack(held, to));
  const linkBack = (held: string, to: string) => withFiles(WorkingCopies.linkBack(held, to));
  const clearPlaceholder = (to: string) => withFiles(WorkingCopies.clearPlaceholder(to));
  const prepareHeldFolder = (root: string, held: string) =>
    withFiles(WorkingCopies.prepareHeldFolder(root, held));
  const heldFolderInside = (root: string) => withFiles(WorkingCopies.heldFolderInside(root));
  // Only after `notOwnCopy` passed, which only a known profile does: an unknown one names none.
  const removeBackups = (record: WorkingCopyRecord) => {
    const profile = profileNamed(record.profile);
    return profile === null
      ? Effect.void
      : withFiles(WorkingCopies.removeBackups(record.path, record.master, profile));
  };
  const workingCopyId = (threadId: string, copyPath: string) =>
    NodeCrypto.createHash("sha256").update(`${threadId}\n${copyPath}`).digest("hex");
  const workingCopyDir = (id: string, profile: string) =>
    path.join(readFrom.get(id) ?? recordsDirOf(profile), id);
  // In T3's state: copies held by earlier builds, and those whose master is across a mount.
  /** Its file held in T3's state, beside its record; a name from disk stays a name there. */
  const heldFileOf = (id: string, record: WorkingCopyRecord) => {
    const named = record.heldName;
    return path.join(
      workingCopyDir(id, record.profile),
      named === undefined || named === "." || named === ".." || /[\\/]/.test(named)
        ? "copy.blend"
        : named,
    );
  };
  /** Where a held copy's file is, or goes while it is being held. */
  const payloadOf = (id: string, record: WorkingCopyRecord) =>
    record.heldFile ?? heldFileOf(id, record);
  const heldExpiry = (record: WorkingCopyRecord) =>
    (record.heldAt ?? 0) + Duration.toMillis(HELD_COPY_LIMIT);

  /**
   * The thread's own held copies, as the pane's kept copies: Reopen puts one back and opens it.
   * One whose file also has a recovery copy is that copy, marked held.
   */
  const heldCardOf = (record: WorkingCopyRecord): HostedBlenderKeptCopy | null =>
    record.state === "held" && record.relativePath !== undefined
      ? {
          key: copyKeyOf(record.profile, { kind: "workspace", relativePath: record.relativePath }),
          kind: "closed",
          file: { kind: "workspace", relativePath: record.relativePath },
          recovery: false,
          keptAt: record.heldAt ?? 0,
          held: true,
        }
      : null;
  // Built again only once a copy's record changes: every state publish reads them.
  let heldCards: ReadonlyMap<string, ReadonlyArray<HostedBlenderKeptCopy>> | null = null;
  /** Each thread's held cards, in one pass over the records. */
  const heldCardsByThread = () => {
    if (heldCards !== null) return heldCards;
    const cards = new Map<string, Array<HostedBlenderKeptCopy>>();
    for (const record of workingCopies.values()) {
      const card = heldCardOf(record);
      if (card === null) continue;
      const thread = cards.get(record.threadId) ?? [];
      thread.push(card);
      cards.set(record.threadId, thread);
    }
    heldCards = cards;
    return cards;
  };
  /** The pane's kept copies: the recovery copies, and the held copies with no recovery copy. */
  const shownCopiesOf = (
    threadId: string,
    held: ReadonlyArray<HostedBlenderKeptCopy>,
  ): Array<HostedBlenderKeptCopy> => {
    const keys = new Set(held.map((card) => card.key));
    const kept = copiesOf(threadId).map((copy) =>
      keys.has(copy.key) ? { ...copy, held: true } : copy,
    );
    const shown = new Set(kept.map((copy) => copy.key));
    return [...kept, ...held.filter((card) => !shown.has(card.key))].toSorted(
      (a, b) => (b.keptAt ?? 0) - (a.keptAt ?? 0),
    );
  };

  /**
   * Other threads' held copies of one of the thread's masters that it moved past, unanswered: one
   * master's at a time, so the notice names the only master its answer touches.
   */
  const heldBehindOf = (threadId: ThreadId): HostedBlenderHeldBehind | undefined => {
    const behindOf = (known: KnownMaster) =>
      [...workingCopies].filter(
        ([id, record]) =>
          record.state === "held" &&
          record.master === known.filePath &&
          record.profile === known.profile.id &&
          record.threadId !== threadId &&
          record.kept !== true &&
          behindMaster.has(id),
      );
    const [known, behind] =
      mastersOf(threadId)
        .map((master) => [master, behindOf(master)] as const)
        .find(([, copies]) => copies.length > 0) ?? [];
    const [first, ...rest] = (behind ?? []).map(([id, record]) => ({
      id,
      heldAt: record.heldAt ?? 0,
    }));
    if (first === undefined || known === undefined || behind === undefined) return undefined;
    return {
      copies: [first, ...rest],
      master: known.relativePath,
      threadTitles: [...new Set(behind.map(([, record]) => record.threadTitle ?? ""))].filter(
        (title) => title !== "",
      ),
      bytes: behind.reduce((total, [, record]) => total + (record.bytes ?? 0), 0),
      expiresAt: Math.min(...behind.map(([, record]) => heldExpiry(record))),
    };
  };

  const publishHeld = () =>
    Effect.suspend(() => {
      if (!heldStale) return Effect.void;
      heldStale = false;
      return SubscriptionRef.set(
        heldBehinds,
        new Map(
          Array.from(
            new Set(Array.from(threadMasters.values(), (known) => known.threadId)),
          ).flatMap((threadId) => {
            const behind = heldBehindOf(threadId);
            return behind === undefined ? [] : [[threadId, behind] as const];
          }),
        ),
      ).pipe(
        Effect.andThen(
          SubscriptionRef.set(
            heldList,
            [...workingCopies]
              .flatMap(([id, record]): HostedBlenderHeldList => {
                const entry = {
                  id,
                  threadId: record.threadId,
                  threadTitle: record.threadTitle ?? "",
                  master: record.master,
                  path: record.path,
                  bytes: record.bytes ?? 0,
                };
                const left = leftInProject.get(id);
                if (record.state !== "held") {
                  return left === undefined || record.state !== "live"
                    ? []
                    : [
                        {
                          ...entry,
                          heldAt: left.at,
                          leftInProject: true,
                          ...(left.setAside ? { setAside: asideOf(record.path) } : {}),
                        },
                      ];
                }
                return [
                  {
                    ...entry,
                    heldAt: record.heldAt ?? 0,
                    expiresAt: heldExpiry(record),
                    ...(behindMaster.has(id) ? { behind: true } : {}),
                    ...(record.kept === true ? { kept: true } : {}),
                  },
                ];
              })
              .toSorted((a, b) => b.heldAt - a.heldAt),
          ),
        ),
      );
    });

  const writeWorkingCopy = Effect.fnUntraced(function* (record: WorkingCopyRecord) {
    const id = workingCopyId(record.threadId, record.path);
    const recordDir = workingCopyDir(id, record.profile);
    yield* fileSystem.makeDirectory(recordDir, { recursive: true });
    yield* writeAtomically(path.join(recordDir, "record.json"), (to) =>
      fileSystem.writeFileString(to, encodeWorkingCopyRecord(record)),
    );
    workingCopies.set(id, record);
    heldStale = true;
    heldCards = null;
  });
  /** A held file in a workspace, then its folder only if nothing else is in it: only those are T3's. */
  const removeHeldPayload = (held: string) =>
    Effect.all([
      fileSystem.remove(held, { force: true }),
      fileSystem.remove(`${held}.partial`, { force: true }),
    ]).pipe(
      // A folder that isn't empty, or is gone, stays as it is.
      Effect.andThen(
        Effect.promise(() =>
          NodeFSP.rmdir(path.dirname(held)).then(
            () => undefined,
            () => undefined,
          ),
        ),
      ),
    );
  // Forgotten only once its files are gone, so a removal that fails is tried again.
  const dropWorkingCopy = Effect.fnUntraced(function* (id: string) {
    const record = workingCopies.get(id);
    // Gone already with its workspace, as a removed worktree takes it.
    if (record?.heldFile !== undefined) yield* removeHeldPayload(record.heldFile);
    yield* fileSystem.remove(workingCopyDir(id, record?.profile ?? BLENDER_PROFILE.id), {
      recursive: true,
      force: true,
    });
    readFrom.delete(id);
    workingCopies.delete(id);
    heldCards = null;
    behindMaster.delete(id);
    leftInProject.delete(id);
    heldStale = true;
  });
  // Said in Settings until the person deals with it: the next hold tries again first.
  const noteSetAside = Effect.fnUntraced(function* (id: string, record: WorkingCopyRecord) {
    leftInProject.set(id, { at: yield* Clock.currentTimeMillis, setAside: true });
    heldStale = true;
    yield* Effect.logWarning(
      "left a newer save of a hosted Blender working copy aside: another file took its place",
      { path: record.path, aside: asideOf(record.path) },
    );
  });
  const liveRecord = (record: WorkingCopyRecord): WorkingCopyRecord => ({
    profile: record.profile,
    threadId: record.threadId,
    master: record.master,
    path: record.path,
    ...(record.relativePath === undefined ? {} : { relativePath: record.relativePath }),
    state: "live",
    ...(record.copiedFrom === undefined ? {} : { copiedFrom: record.copiedFrom }),
    ...(record.mirrorsMaster === undefined ? {} : { mirrorsMaster: record.mirrorsMaster }),
  });
  /**
   * Whether a copy's files being gone means they were removed: its workspace is there, and so is
   * its master. A drive not mounted yet looks like neither, and an empty mount point like a folder
   * emptied, so either keeps the record until the drive is back or the copy expires.
   */
  const filesReachable = (record: WorkingCopyRecord) =>
    Effect.all([
      fileSystem.exists(workspaceRootOf(record) ?? path.dirname(record.path)),
      fileSystem.exists(record.master),
    ]).pipe(
      Effect.map(([root, master]) => root && master),
      Effect.orElseSucceed(() => false),
    );
  const removeHeldFile = (id: string, record: WorkingCopyRecord) =>
    Effect.all([
      fileSystem.remove(heldFileOf(id, record), { force: true }),
      fileSystem.remove(`${heldFileOf(id, record)}.partial`, { force: true }),
      record.heldFile === undefined ? Effect.void : removeHeldPayload(record.heldFile),
    ]);

  /**
   * Finishes a move a crash interrupted, from the side that is whole: a copy being held is still
   * in the project until its original is gone, and one being put back is held until it is in
   * the project. Only T3's own state is removed here, never a project file. Null once forgotten.
   */
  const settleMove = Effect.fnUntraced(function* (id: string, record: WorkingCopyRecord) {
    if (record.state === "holding") {
      // A file a hold set aside to check it goes back first: it is the newest the project had.
      const aside = yield* restoreAside(record);
      if (Option.isSome(yield* fileSystem.lstat(record.path).pipe(Effect.option))) {
        yield* removeHeldFile(id, record);
        const live =
          aside === "setAside"
            ? { ...liveRecord(record), aside: record.aside }
            : liveRecord(record);
        yield* writeWorkingCopy(live);
        if (aside === "setAside") yield* noteSetAside(id, record);
        return live;
      }
      if (!(yield* fileSystem.exists(payloadOf(id, record)))) {
        if (!(yield* filesReachable(record))) return record;
        yield* dropWorkingCopy(id);
        return null;
      }
      yield* removeBackups(record);
      const held: WorkingCopyRecord = { ...record, state: "held" };
      yield* writeWorkingCopy(held);
      return held;
    }
    if (record.state === "returning") {
      const [there, payload] = yield* Effect.all([
        fileSystem.stat(record.path).pipe(Effect.option),
        fileSystem.stat(payloadOf(id, record)).pipe(Effect.option),
      ]);
      // Linked back, as the held name is the same file, or copied back whole.
      const linked =
        Option.isSome(there) &&
        Option.isSome(payload) &&
        Option.isSome(there.value.ino) &&
        Option.isSome(payload.value.ino) &&
        there.value.dev === payload.value.dev &&
        there.value.ino.value === payload.value.ino.value;
      const held: WorkingCopyRecord = { ...record, state: "held" };
      // Stopped after claiming the name with an empty file, before renaming the copy over it.
      if (
        !linked &&
        Option.isSome(there) &&
        Option.isSome(payload) &&
        Number(payload.value.size) !== 0 &&
        (yield* clearPlaceholder(record.path))
      ) {
        yield* writeWorkingCopy(held);
        return held;
      }
      const live = liveRecord(record);
      // Copied back whole is the same bytes, never only the same size: another file there stays.
      const copiedBack =
        !linked &&
        Option.isSome(there) &&
        Option.isSome(payload) &&
        there.value.size === payload.value.size &&
        (yield* withFiles(WorkingCopies.sameBytes(record.path, payloadOf(id, record))));
      if (linked || copiedBack) {
        // Live only once the held name is gone: a second name would make it no copy of T3's.
        yield* removeHeldFile(id, record);
        yield* writeWorkingCopy(live);
        return live;
      }
      if (Option.isNone(payload)) {
        // Renamed back, which takes the held name with it.
        if (Option.isSome(there) && !(yield* clearPlaceholder(record.path))) {
          yield* writeWorkingCopy(live);
          return live;
        }
        if (!(yield* filesReachable(record))) return record;
        yield* dropWorkingCopy(id);
        return null;
      }
      yield* writeWorkingCopy(held);
      return held;
    }
    return record;
  });

  // The working copies earlier runs made, read and any interrupted move finished before the
  // service takes a request. A folder that can't be read is skipped.
  const readWorkingCopies = Effect.gen(function* () {
    // Blender's folder first, then every profile's.
    const programsDir = path.dirname(stateRootOf(path, config.stateDir, BLENDER_PROFILE.id));
    const roots = [
      recordsDirOf(BLENDER_PROFILE.id),
      ...(yield* fileSystem.readDirectory(programsDir).pipe(Effect.orElseSucceed(() => []))).map(
        (profile) => recordsDirOf(profile),
      ),
    ];
    const entries = (yield* Effect.forEach([...new Set(roots)], (root) =>
      fileSystem.readDirectory(root).pipe(
        Effect.map((found) => found.map((entry) => ({ root, entry }))),
        Effect.orElseSucceed(() => []),
      ),
    )).flat();
    for (const { root, entry } of entries) {
      yield* Effect.gen(function* () {
        if (workingCopies.has(entry)) return;
        const record = decodeWorkingCopyRecord(
          yield* fileSystem.readFileString(path.join(root, entry, "record.json")),
        );
        if (
          Option.isNone(record) ||
          workingCopyId(record.value.threadId, record.value.path) !== entry
        ) {
          return;
        }
        if (root !== recordsDirOf(record.value.profile)) readFrom.set(entry, root);
        workingCopies.set(entry, record.value);
        heldStale = true;
        heldCards = null;
        yield* settleMove(entry, record.value);
      }).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("skipped a hosted Blender working copy record", { entry, cause }),
        ),
      );
    }
  });
  /** Moves one live copy out of the project into T3's state; runs under its copy's lock. */
  const holdCopy = Effect.fnUntraced(function* (id: string, record: WorkingCopyRecord) {
    // A newer save an earlier hold set aside goes back first, once its place is free.
    if (record.aside !== undefined) {
      if ((yield* restoreAside(record)) === "setAside") return yield* noteSetAside(id, record);
      yield* writeWorkingCopy(liveRecord(record));
    }
    const why = yield* notOwnCopy(record);
    // Gone from the project already: nothing is left to hold.
    if (why === "missing") {
      return (yield* filesReachable(record)) ? yield* dropWorkingCopy(id) : undefined;
    }
    if (why !== null) {
      leftInProject.set(id, { at: yield* Clock.currentTimeMillis, setAside: false });
      heldStale = true;
      return yield* Effect.logWarning(
        "left a hosted Blender working copy in the project: T3 can't be sure it is its own",
        { path: record.path, why },
      );
    }
    // A Blender has it open, or one released at shutdown may still be writing it. Every open
    // of a recorded copy takes the same lock, so none starts on it while this moves it.
    if ((yield* claimedBy(record.path)) !== undefined) return;
    const shell = Option.getOrNull(yield* threadLookup(record.threadId));
    const info = yield* fileSystem.stat(record.path);
    // Held on the project's own drive, in its workspace, whenever the workspace is known and
    // its held folder stays inside it.
    const known = workspaceRootOf(record);
    const root = known !== null && (yield* heldFolderInside(known)) ? known : null;
    let holding: WorkingCopyRecord = {
      ...liveRecord(record),
      state: "holding",
      heldAt: yield* Clock.currentTimeMillis,
      masterRevision: yield* readFileRevision(record.master),
      bytes: Number(info.size),
      threadTitle: shell?.title ?? "",
      ...(root === null
        ? {}
        : { heldFile: path.join(root, HELD_FOLDER, id, WorkingCopies.heldNameOf(record)) }),
    };
    const stayLive = writeWorkingCopy(liveRecord(record));
    yield* writeWorkingCopy(holding);
    yield* holdGate(record.path);
    if (!(yield* threadFinished(record.threadId))) return yield* stayLive;
    if (root !== null) {
      yield* prepareHeldFolder(root, payloadOf(id, holding)).pipe(Effect.tapError(() => stayLive));
    }
    // One rename on the same drive, which nothing saved meanwhile can slip past.
    let bytes = yield* renameOut(record.path, payloadOf(id, holding)).pipe(
      Effect.tapError(() => stayLive),
    );
    if (bytes === null) {
      // Across drives (a master reached through a mount): copied into T3's own state instead.
      yield* removeHeldFile(id, holding);
      const { heldFile: _, ...inState } = holding;
      holding = { ...inState, heldName: WorkingCopies.heldNameOf(record) };
      yield* writeWorkingCopy(holding);
      const copied = yield* copyOut(record.path, heldFileOf(id, holding)).pipe(
        Effect.tapError(() => stayLive),
      );
      // The copy-out can take a while: a thread made active meanwhile keeps its copy in the project.
      if (copied === null || !(yield* threadFinished(record.threadId))) {
        yield* removeHeldFile(id, holding);
        return yield* stayLive;
      }
      // Named before the file is set aside, so only that file is ever put back from there.
      const aside = asideOf(record.path);
      yield* writeWorkingCopy({ ...holding, aside });
      const taken = yield* takeCopied(record.path, copied);
      if (taken !== "taken") {
        // A newer save came in as it was copied: that stays in the project, and nothing is held.
        yield* removeHeldFile(id, holding);
        if (taken === "setAside") {
          yield* writeWorkingCopy({ ...liveRecord(record), aside });
          yield* noteSetAside(id, record);
        } else {
          yield* stayLive;
        }
        return;
      }
      bytes = copied.size;
    }
    yield* removeBackups(record);
    leftInProject.delete(id);
    yield* writeWorkingCopy({ ...holding, bytes, state: "held" });
  });

  /** Removes a live copy whose thread is gone from the project, if it is provably T3's. */
  const deleteFromProject = Effect.fnUntraced(function* (id: string, record: WorkingCopyRecord) {
    if ((yield* claimedBy(record.path)) !== undefined) return;
    const why = yield* notOwnCopy(record);
    if (why === null) {
      yield* fileSystem.remove(record.path);
      yield* removeBackups(record);
    } else if (why !== "missing") {
      yield* Effect.logWarning(
        "left a deleted thread's hosted Blender working copy: T3 can't be sure it is its own",
        { path: record.path, why },
      );
    }
    yield* dropWorkingCopy(id);
  });

  const logHeldFailure = (cause: unknown) =>
    Effect.logWarning("couldn't move a hosted Blender working copy", { cause });

  /** Runs `act` on the copy's current record under its lock, so a move under way finishes first. */
  const onCopy = <A, E, R>(
    id: string,
    act: (record: WorkingCopyRecord) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A | undefined, E | PlatformError.PlatformError, R> =>
    Effect.suspend(() => {
      const found = workingCopies.get(id);
      if (found === undefined) return Effect.undefined;
      return copyLocks.withLock(
        found.path,
        Effect.suspend(() => {
          const record = workingCopies.get(id);
          // Nothing is mid-move under the lock: a state left between two is a write that failed.
          return record === undefined
            ? Effect.undefined
            : settleMove(id, record).pipe(
                Effect.flatMap((settled) => (settled === null ? Effect.undefined : act(settled))),
              );
        }),
      );
    });

  /** The thread finished, and its Blender with it: its copies leave the project. */
  const holdFinished = Effect.fnUntraced(function* (threadId: ThreadId) {
    yield* afterSalvage;
    const live = [...workingCopies].filter(
      ([, record]) => record.threadId === threadId && record.state === "live",
    );
    if (live.length === 0 || workingOf(threadId).length > 0) return;
    if (!(yield* threadFinished(threadId))) return;
    yield* Effect.forEach(live, ([id]) =>
      onCopy(id, (record) =>
        // A Blender started meanwhile has its copy open again.
        record.state !== "live" || workingOf(threadId).length > 0
          ? Effect.void
          : holdCopy(id, record),
      ).pipe(Effect.catch(logHeldFailure)),
    );
    yield* publishNow();
  });

  /** Checks whether held copies' masters (or `master`'s) changed on disk since they were held. */
  const checkMasters = Effect.fn("HostedProgram.checkHeldMasters")(function* (master?: string) {
    const revisions = new Map<string, string | null>();
    let changed = false;
    for (const [id, record] of workingCopies) {
      if (record.state !== "held" || (master !== undefined && record.master !== master)) continue;
      if (!revisions.has(record.master)) {
        revisions.set(record.master, yield* readFileRevision(record.master));
      }
      const now = revisions.get(record.master) ?? null;
      const behind = now !== null && now !== record.masterRevision;
      if (behind === behindMaster.has(id)) continue;
      changed = true;
      heldStale = true;
      if (behind) behindMaster.add(id);
      else behindMaster.delete(id);
    }
    if (changed) yield* publishNow();
  });

  /**
   * At start and once a day: interrupted moves are finished, copies of finished threads held,
   * of deleted threads deleted, and held copies past the limit or of deleted threads removed.
   * Each copy under its own lock, so one large move holds up no other copy.
   */
  const sweepWorkingCopies = Effect.fn("HostedProgram.sweepWorkingCopies")(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const id of Array.from(workingCopies.keys())) {
      yield* onCopy(id, (record) =>
        Effect.gen(function* () {
          const lookup = yield* threadLookup(record.threadId);
          // Unknown for now: the next pass looks again.
          if (Option.isNone(lookup)) return;
          const shell = lookup.value;
          const gone = shell === null || shell.deletedAt !== null;
          if (record.state === "held") {
            // A payload removed (with its workspace's files) leaves nothing to keep.
            if (
              gone ||
              now >= heldExpiry(record) ||
              (!(yield* fileSystem.exists(payloadOf(id, record))) &&
                (yield* filesReachable(record)))
            ) {
              yield* dropWorkingCopy(id);
            }
            return;
          }
          if (gone) return yield* deleteFromProject(id, record);
          if (
            (shell.archivedAt !== null || shell.settledOverride === "settled") &&
            workingOf(record.threadId).length === 0
          ) {
            yield* holdCopy(id, record);
          }
        }),
      ).pipe(Effect.catch(logHeldFailure));
    }
    yield* checkMasters();
    yield* publishNow();
  });

  const makeWorkingCopy: HostedProgram["Service"]["makeWorkingCopy"] = Effect.fn(
    "HostedProgram.makeWorkingCopy",
  )(function* ({ threadId, master, path: copyPath, relativePath, profile }) {
    yield* afterSalvage;
    yield* besideMaster(copyPath, master);
    knownProfiles.set(profile.id, profile);
    const id = workingCopyId(threadId, copyPath);
    return yield* copyLocks.withLock(
      copyPath,
      Effect.gen(function* () {
        const recorded = workingCopies.get(id);
        // Another program's copy, or a copy of another master, by this name is never taken.
        if (
          recorded !== undefined &&
          (recorded.profile !== profile.id || recorded.master !== master)
        ) {
          return yield* new HostedProgramError({ reason: "copyNotSeparate" });
        }
        // A held copy is put back, never made again beside it: its place stays free for it.
        if ((recorded?.state ?? "live") !== "live") return false;
        // Read before the copy, so a change to the master meanwhile still counts at copy-back.
        const copiedFrom = yield* readFileRevision(master);
        const created = yield* withFiles(WorkingCopies.createWorkingCopy(master, copyPath)).pipe(
          Effect.mapError(
            (failure) =>
              new HostedProgramError({
                reason: failure.reason === "notSeparate" ? "copyNotSeparate" : "copyFailed",
              }),
          ),
        );
        // Only a copy T3 made is ever held, deleted or copied back; one there may be the person's.
        if (created) {
          const recorded = workingCopies.get(id) ?? {
            profile: profile.id,
            threadId,
            master,
            path: copyPath,
            relativePath,
            state: "live" as const,
          };
          yield* writeWorkingCopy({ ...recorded, copiedFrom, mirrorsMaster: true }).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("couldn't record a hosted Blender working copy", { cause }),
            ),
          );
        }
        return created;
      }),
    );
  });

  /**
   * A copy is only ever made or put back in its master's own folder: a profile stored before T3
   * took only a plain name for its copies may still name another.
   */
  const besideMaster = (copyPath: string, master: string) =>
    path.dirname(copyPath) === path.dirname(master)
      ? Effect.void
      : Effect.fail(new HostedProgramError({ reason: "notInWorkspace" }));

  /** Puts a held copy back; runs under its copy's lock. Null when it isn't held. */
  const putBack = Effect.fnUntraced(
    function* (id: string, found: WorkingCopyRecord) {
      const record = yield* settleMove(id, found);
      if (record?.state !== "held") return null;
      yield* besideMaster(record.path, record.master);
      if (Option.isSome(yield* fileSystem.lstat(record.path).pipe(Effect.option))) {
        return yield* new HostedProgramError({ reason: "heldCopyInTheWay" });
      }
      const revision = yield* readFileRevision(record.master);
      yield* writeWorkingCopy({ ...record, state: "returning" });
      const held = payloadOf(id, record);
      // On the project's drive it goes back by a link or a rename, as it left: nothing is copied.
      const moved = yield* (
        record.heldFile === undefined
          ? copyHeldBack(held, record.path)
          : linkBack(held, record.path)
      ).pipe(Effect.orElseSucceed(() => "incomplete" as const));
      if (moved !== "published") {
        yield* writeWorkingCopy(record);
        return yield* new HostedProgramError({
          reason: moved === "inTheWay" ? "heldCopyInTheWay" : "restoreFailed",
        });
      }
      // Returning until the held name is gone; one that can't be removed is tried again next time.
      yield* removeHeldFile(id, record);
      yield* writeWorkingCopy(liveRecord(record));
      behindMaster.delete(id);
      heldStale = true;
      yield* publishNow();
      return { masterChanged: revision !== null && revision !== record.masterRevision };
    },
    Effect.catchIf(
      (error) => !isHostedProgramError(error),
      (cause) =>
        Effect.logWarning("couldn't put back a hosted Blender working copy", { cause }).pipe(
          Effect.andThen(Effect.fail(new HostedProgramError({ reason: "restoreFailed" }))),
        ),
    ),
  );

  /** A launch refused anyway leaves a held copy held: only one that can start takes it back. */
  const launchPreflight = Effect.fnUntraced(function* (
    threadId: ThreadId,
    copyPath: string,
    profileId: string,
  ) {
    // A program this server doesn't know has no rules to start it by.
    const profile = profileNamed(profileId);
    if (profile === null) return yield* new HostedProgramError({ reason: "profileDeleted" });
    yield* toolsFor(profile);
    const running = instanceFor(threadId, undefined, profileId);
    if (running !== undefined && running.threadId === threadId && running.filePath !== copyPath) {
      return yield* new HostedProgramError({ reason: "otherFileOpen" });
    }
  });

  const putBackHeld: HostedProgram["Service"]["putBackHeld"] = Effect.fn(
    "HostedProgram.putBackHeld",
  )(function* ({ threadId, path: copyPath }) {
    return yield* putBackOwned(threadId, copyPath);
  });

  /**
   * Puts the thread's held copy at `copyPath` back. With `owner`, only that program's copy of that
   * master: another's is refused under the copy's lock, before anything moves.
   */
  const putBackOwned = Effect.fnUntraced(function* (
    threadId: ThreadId,
    copyPath: string,
    owner?: { readonly profile: string; readonly master: string },
  ) {
    yield* afterSalvage;
    const id = workingCopyId(threadId, copyPath);
    return (
      (yield* onCopy(id, (record) =>
        owner !== undefined && (record.profile !== owner.profile || record.master !== owner.master)
          ? Effect.fail(new HostedProgramError({ reason: "copyNotSeparate" }))
          : record.state === "held"
            ? launchPreflight(threadId, copyPath, record.profile).pipe(
                Effect.andThen(putBack(id, record)),
              )
            : putBack(id, record),
      ).pipe(
        Effect.catchIf(
          (error) => !isHostedProgramError(error),
          () => Effect.fail(new HostedProgramError({ reason: "restoreFailed" })),
        ),
      )) ?? null
    );
  });

  /**
   * Runs an open of the workspace file `relativePath` under the lock of any working copy T3
   * recorded at that place: a move under way finishes first, and a held copy of the thread's
   * goes back before the open. Files T3 never recorded open as before, with no lookup.
   */
  const openingCopy = Effect.fnUntraced(function* <A, E, R>(
    threadId: ThreadId,
    relativePath: string,
    /** The program opening it: a copy recorded for another opens only in its own. */
    profileId: string,
    opening: Effect.Effect<A, E, R>,
  ) {
    const name = path.basename(relativePath);
    if (![...workingCopies.values()].some((record) => path.basename(record.path) === name)) {
      return yield* opening;
    }
    const root = yield* threadRoot(threadId);
    if (root === undefined) return yield* opening;
    const wanted = path.resolve(yield* realPathOr(root), relativePath);
    const copyPath = path.join(yield* realPathOr(path.dirname(wanted)), name);
    return yield* copyLocks.withLock(
      copyPath,
      Effect.gen(function* () {
        const id = workingCopyId(threadId, copyPath);
        const record = workingCopies.get(id);
        // Checked before the copy is put back or any master changes.
        if (
          [...workingCopies.values()].some(
            (copy) => copy.path === copyPath && copy.profile !== profileId,
          )
        ) {
          return yield* new HostedProgramError({ reason: "copyNotSeparate" });
        }
        if (record !== undefined) {
          yield* launchPreflight(threadId, copyPath, record.profile);
          yield* putBack(id, record);
        }
        // Any recorded copy at that name, before its name is followed: one replaced by a link
        // would open its master as if it were the copy.
        const recorded = [...workingCopies.values()].find((copy) => copy.path === copyPath);
        // One that is gone is the open's to report, as for any file that is gone.
        const there = Option.isSome(yield* fileSystem.lstat(copyPath).pipe(Effect.option));
        if (recorded !== undefined && there) {
          // A program this server doesn't know names no copies: none is provably separate.
          const profile = profileNamed(recorded.profile);
          if (profile === null) return yield* new HostedProgramError({ reason: "copyNotSeparate" });
          const masters = yield* withFiles(
            WorkingCopies.namedCopyMasters(
              copyPath,
              profile,
              WorkingCopies.threadTag(recorded.threadId),
            ),
          );
          yield* withFiles(
            WorkingCopies.assertSeparateCopy(copyPath, [...masters, recorded.master]),
          ).pipe(
            Effect.tapError((cause) =>
              Effect.logDebug("a hosted program's working copy failed its separate-copy check", {
                cause,
              }),
            ),
            Effect.mapError(() => new HostedProgramError({ reason: "copyNotSeparate" })),
          );
        }
        return yield* opening;
      }),
    );
  });

  const heldWorkingCopies: HostedProgram["Service"]["heldWorkingCopies"] = (threadId) =>
    Effect.sync(() =>
      [...workingCopies.values()]
        .filter((record) => record.threadId === threadId && record.state === "held")
        .map((record) => record.path),
    );

  const heldCopies: HostedProgram["Service"]["heldCopies"] = SubscriptionRef.changes(heldList).pipe(
    // Opening the list is a moment to look at the masters, which nothing watches for this.
    Stream.onStart(
      afterSalvage.pipe(
        Effect.andThen(checkMasters().pipe(Effect.forkIn(serviceScope))),
        Effect.asVoid,
      ),
    ),
    Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
  );

  /** The copy as the person saw it: one held again since is another hold, left alone. */
  const asSeen = (record: WorkingCopyRecord, heldAt: number) =>
    record.state === "held" && record.heldAt === heldAt;

  const deleteHeld: HostedProgram["Service"]["deleteHeld"] = Effect.fn("HostedProgram.deleteHeld")(
    function* (copies) {
      yield* afterSalvage;
      const failed = yield* Effect.forEach(copies, ({ id, heldAt }) =>
        onCopy(id, (record) => (asSeen(record, heldAt) ? dropWorkingCopy(id) : Effect.void)).pipe(
          Effect.as(false),
          Effect.catch((cause) => logHeldFailure(cause).pipe(Effect.as(true))),
        ),
      );
      yield* publishNow();
      if (failed.some(Boolean)) {
        return yield* new HostedProgramError({ reason: "heldCopyNotDeleted" });
      }
    },
  );

  const keepHeld: HostedProgram["Service"]["keepHeld"] = Effect.fn("HostedProgram.keepHeld")(
    function* (copies) {
      yield* afterSalvage;
      const failed = yield* Effect.forEach(copies, ({ id, heldAt }) =>
        onCopy(id, (record) =>
          asSeen(record, heldAt) ? writeWorkingCopy({ ...record, kept: true }) : Effect.void,
        ).pipe(
          Effect.as(false),
          Effect.catch((cause) => logHeldFailure(cause).pipe(Effect.as(true))),
        ),
      );
      yield* publishNow();
      if (failed.some(Boolean)) {
        return yield* new HostedProgramError({ reason: "heldCopyNotKept" });
      }
    },
  );

  /** The daily pass over the copies, and each pass asked for; started once the service is. */
  const startSweeps = Effect.gen(function* () {
    // Once salvage has said which files a Blender released at shutdown still writes.
    yield* afterSalvage.pipe(
      Effect.andThen(sweepWorkingCopies().pipe(Effect.repeat(Schedule.spaced(Duration.days(1))))),
      Effect.forkIn(serviceScope),
    );
    yield* Stream.fromQueue(sweepRequests).pipe(
      Stream.runForEach(() => sweepWorkingCopies()),
      Effect.forkIn(serviceScope),
    );
  });

  const copyBack: HostedProgram["Service"]["copyBack"] = Effect.fn("HostedProgram.copyBack")(
    function* <R = never, E = never>(
      {
        threadId,
        masterRevision,
        copy,
        profile = BLENDER_PROFILE_ID,
      }: Parameters<HostedProgram["Service"]["copyBack"]>[0],
      options?: CopyBackOptions<R, E>,
    ) {
      yield* Effect.annotateCurrentSpan({ threadId, profile, merge: options?.merge !== undefined });
      yield* afterSalvage;
      // The working copy the thread opened last in the named program, running or not, and only
      // that one: a request naming one program never copies another's back.
      const slot = programSlot(threadId, profile);
      const id = selectedCopies.get(slot);
      const selected = id === undefined ? undefined : workingCopies.get(id);
      if (id === undefined || selected === undefined) {
        return yield* new HostedProgramError({ reason: "noWorkingCopy" });
      }
      // The person chose this copy's copy-back, and answered about it: another is never taken.
      if (copy !== undefined && copy !== id) {
        return yield* new HostedProgramError({ reason: "copyNotCurrent" });
      }
      const agreed = masterRevision;
      const changed = (record: WorkingCopyRecord, now: string) =>
        now !== record.copiedFrom && now !== agreed ? masterChanged(record, id, now) : null;
      const locked = <A, E2, R2>(effect: Effect.Effect<A, E2, R2>) =>
        inMasterQueue(selected.master)(copyLocks.withLock(selected.path, effect));

      // Before anything is written: the copy saved, the master not open and not moved on.
      const prepare = Effect.gen(function* () {
        const record = workingCopies.get(id);
        if (record?.state !== "live" || record.master !== selected.master) {
          return yield* new HostedProgramError({ reason: "noWorkingCopy" });
        }
        if (record.profile !== profile) {
          return yield* new HostedProgramError({ reason: "copyNotCurrent" });
        }
        yield* refuseUnsavedCopy(record);
        yield* refuseOpenMaster(record);
        const before = yield* masterRevisionOf(record.master);
        return { record, before, asked: changed(record, before) };
      });

      // The copy itself over the master, under the lock from the checks through the rename.
      const saveWholeFile = Effect.fn("ProgramWorkingCopies.saveWholeFile")(function* (
        record: WorkingCopyRecord,
        askInstead: (now: string) => ReturnType<typeof masterChanged> | null,
      ) {
        // Read through the copy itself, never a link it has become, and a save of it while
        // it is staged would install its previous version.
        const opened = yield* openMediaFile(record.path).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("couldn't open a hosted program's working copy to copy it back", {
              cause,
            }),
          ),
          Effect.mapError((cause) => new HostedProgramError({ reason: "copyFailed", cause })),
        );
        if (opened === null) {
          return yield* new HostedProgramError({ reason: "copyNotSeparate" });
        }
        const staged = yield* WorkingCopies.stageBesideMaster(opened, record.master).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.mapError(stagingError),
        );
        return yield* install({
          id,
          slot,
          record,
          source: mediaFileRevision(opened.info),
          staged,
          merged: false,
          askInstead,
          backup: options?.backup,
          onPhase: options?.onPhase,
        });
      });

      const merge = options?.merge;
      if (merge === undefined) {
        return yield* locked(
          Effect.scoped(
            Effect.gen(function* () {
              const { record, asked } = yield* prepare;
              if (asked !== null) return asked;
              return yield* saveWholeFile(record, (now) => changed(record, now));
            }),
          ),
        );
      }

      // A merge may take minutes, and holds nothing other copy-backs or opens wait on: only what
      // it read is replaced, so the master's revision then is checked again as it is. A master
      // the copy still mirrors (made from it, or last saved whole over it) has nothing of its own
      // to keep, so the copy replaces it whole and the merge never runs; after a merge it merges.
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const ready = yield* locked(
            Effect.scoped(
              Effect.gen(function* () {
                const prepared = yield* prepare;
                if (prepared.asked !== null) return { done: prepared.asked };
                const { record, before } = prepared;
                if (before === record.copiedFrom && record.mirrorsMaster === true) {
                  return {
                    done: yield* saveWholeFile(record, (now) =>
                      now === before ? null : masterChanged(record, id, now),
                    ),
                  };
                }
                return { record, before, source: yield* readOwnFileRevision(record.path) };
              }),
            ),
          );
          if ("done" in ready) return ready.done;
          const { record, before, source } = ready;
          if (source === null) return yield* new HostedProgramError({ reason: "copyNotSeparate" });
          const program = profileNamed(record.profile);
          if (program === null) return yield* new HostedProgramError({ reason: "programNotFound" });
          const { program: executable } = yield* toolsFor(program);
          const staging = yield* fileSystem
            .makeTempDirectoryScoped({
              directory: path.dirname(record.master),
              prefix: ".t3-copy-back-",
            })
            .pipe(
              Effect.tapError((cause) =>
                Effect.logWarning("couldn't make a folder beside the master to copy back in", {
                  cause,
                }),
              ),
              Effect.mapError((cause) => new HostedProgramError({ reason: "copyFailed", cause })),
            );
          const out = path.join(staging, path.basename(record.master));
          yield* options?.onPhase?.({ phase: "merging", staging, before }) ?? Effect.void;
          const merged = yield* merge({
            master: record.master,
            copy: record.path,
            out,
            program: executable,
          });
          yield* withFiles(WorkingCopies.takeMasterAccess(record.master, out)).pipe(
            Effect.mapError(stagingError),
          );
          const installed = yield* locked(
            install({
              id,
              slot,
              record,
              source,
              staged: out,
              merged: true,
              askInstead: (now) => (now === before ? null : masterChanged(record, id, now)),
              backup: options?.backup,
              onPhase: options?.onPhase,
            }),
          );
          return installed.status === "copied" ? { ...installed, merged } : installed;
        }),
      );
    },
  );

  const masterChanged = (record: WorkingCopyRecord, copy: string, now: string) => ({
    status: "masterChanged" as const,
    masterRevision: now,
    copy,
    master: path.relative(workspaceRootOf(record) ?? path.dirname(record.master), record.master),
  });

  const stagingError = (failure: WorkingCopies.WorkingCopyFailure) =>
    new HostedProgramError({
      reason: failure.reason === "accessNotKept" ? "masterAccessNotKept" : "copyFailed",
      cause: failure,
    });

  /**
   * Renames the staged file over the master under the claim lock, while the copy is still as
   * read and nothing has opened the master since, keeping its last version first if asked.
   */
  const install = Effect.fn("ProgramWorkingCopies.install")(function* (input: {
    readonly id: string;
    readonly slot: string;
    readonly record: WorkingCopyRecord;
    /** The copy's revision as read: a save since means the master would get the older one. */
    readonly source: string;
    readonly staged: string;
    /** Whether `staged` is a merge, after which the copy no longer mirrors the master. */
    readonly merged: boolean;
    /** The question to ask instead, given the master's revision now, or null to go ahead. */
    readonly askInstead: (now: string) => ReturnType<typeof masterChanged> | null;
    readonly backup: CopyBackOptions<unknown, unknown>["backup"];
    readonly onPhase: CopyBackOptions<unknown, unknown>["onPhase"];
  }) {
    const { record } = input;
    const stagedRevision = yield* readFileRevision(input.staged);
    // A private copy, made before the claim lock since it may take a while for a large master,
    // that never touches the master's file: its revision is checked again under the lock.
    const lastVersion =
      input.backup === undefined
        ? undefined
        : yield* copyLastVersion(record.master, path.dirname(input.staged));
    // Checked again as it is replaced: no hosted program claims a file meanwhile.
    const answer = yield* claimLock.withPermits(1)(
      Effect.gen(function* () {
        if (selectedCopies.get(input.slot) !== input.id) {
          return yield* new HostedProgramError({ reason: "copyNotCurrent" });
        }
        yield* refuseUnsavedCopy(record);
        if ((yield* readOwnFileRevision(record.path)) !== input.source) {
          return yield* new HostedProgramError({ reason: "copyChanged" });
        }
        if ((yield* claimedBy(record.master)) !== undefined) {
          return yield* new HostedProgramError({ reason: "masterOpen" });
        }
        const current = yield* masterRevisionOf(record.master);
        const now = input.askInstead(current);
        if (now !== null) return now;
        if (lastVersion !== undefined && current !== lastVersion.of) {
          return masterChanged(record, input.id, current);
        }
        yield* (
          input.onPhase?.({
            phase: "installing",
            staging: path.dirname(input.staged),
            before: current,
            staged: stagedRevision,
          }) ?? Effect.void
        );
        // Last of all, straight before the renames: the desktop Blender's next save would undo
        // the copy-back. Only its add-on could close the gap left after its answer. Refused, the
        // copy goes with the staging folder and the person's backups stay as they were.
        yield* refuseDesktopMaster(record);
        const backup =
          lastVersion === undefined || input.backup === undefined
            ? undefined
            : yield* placeLastVersion(record.master, lastVersion.file, input.backup);
        yield* fileSystem.rename(input.staged, record.master).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("couldn't move a hosted program's copied-back file over its master", {
              cause,
            }),
          ),
          Effect.mapError((cause) => new HostedProgramError({ reason: "copyFailed", cause })),
        );
        return { backup };
      }),
    );
    if ("status" in answer) return answer;
    // Only the file T3 put there counts as the copy's: a save landing straight after
    // the rename leaves no revision, so the next copy-back asks first.
    const installed = yield* readFileRevision(record.master);
    const ours =
      installed !== null &&
      stagedRevision !== null &&
      sameRevisionContents(installed, stagedRevision);
    // The master was replaced whatever follows: a record that can't be written only
    // means the next copy-back asks first.
    yield* writeWorkingCopy({
      ...record,
      copiedFrom: ours ? installed : null,
      mirrorsMaster: !input.merged,
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("copied back, but couldn't record the master's revision", {
          cause,
        }),
      ),
    );
    yield* checkMasters(record.master).pipe(Effect.forkIn(serviceScope));
    return {
      status: "copied" as const,
      ...(answer.backup === undefined ? {} : { backup: answer.backup }),
    };
  });

  /**
   * The master as it is now, copied into the staging folder as a reflink where its drive can and
   * a plain copy otherwise, never a link to it, so the master's revision stays as it was: `of`.
   */
  const copyLastVersion = Effect.fn("ProgramWorkingCopies.copyLastVersion")(function* (
    master: string,
    staging: string,
  ) {
    const file = path.join(staging, "backup");
    const of = yield* masterRevisionOf(master);
    yield* Effect.tryPromise({
      try: () => NodeFSP.copyFile(master, file, NodeFSP.constants.COPYFILE_FICLONE),
      catch: (cause) => new WorkingCopies.WorkingCopyFailure({ reason: "couldNotCopy", cause }),
    }).pipe(
      Effect.andThen(withFiles(WorkingCopies.takeMasterAccess(master, file))),
      Effect.tapError((cause) =>
        Effect.logWarning("couldn't keep the master's last version before copy-back", { cause }),
      ),
      Effect.mapError((cause) => new HostedProgramError({ reason: "copyFailed", cause })),
    );
    yield* yield* AfterBackupCopy;
    return { file, of };
  });

  /**
   * Puts the copy beside the master under its backup name: over Blender's `<name>1`, or under the
   * first timestamped name nothing has, so two copy-backs in one second each keep their own.
   */
  const placeLastVersion = Effect.fn("ProgramWorkingCopies.placeLastVersion")(function* (
    master: string,
    copy: string,
    kind: "previous" | "timestamped",
  ) {
    // UTC, as `2026-12-14-153000Z`: sorts by time, and means the same on every machine.
    const iso = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
    const stamp = `${iso.slice(0, 10)}-${iso.slice(11, 19).replaceAll(":", "")}Z`;
    const extension = path.extname(master);
    const timestamped = (attempt: number) =>
      path.join(
        path.dirname(master),
        `${path.basename(master, extension)}.backup-${stamp}${attempt === 1 ? "" : `-${attempt}`}${extension}`,
      );
    const linkFree = (attempt: number): Effect.Effect<string, PlatformError.PlatformError> =>
      fileSystem.link(copy, timestamped(attempt)).pipe(
        Effect.as(timestamped(attempt)),
        Effect.catchIf(
          (error) => attempt < 100 && error.reason._tag === "AlreadyExists",
          () => linkFree(attempt + 1),
        ),
      );
    const previous = `${master}1`;
    return yield* (
      kind === "previous"
        ? fileSystem.rename(copy, previous).pipe(Effect.as(previous))
        : linkFree(1)
    ).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("couldn't keep the master's last version before copy-back", { cause }),
      ),
      Effect.mapError((cause) => new HostedProgramError({ reason: "copyFailed", cause })),
    );
  });

  /**
   * The working copy as saved is all copy-back takes. Blender's add-on and a hook that reports
   * state say which file is open and whether it is saved: unsaved work, a save under way, or
   * nothing said yet each wait. A program without either may have anything open (another tab,
   * a renamed document, the master itself), so copy-back waits until the thread runs none of it.
   */
  const refuseUnsavedCopy = Effect.fnUntraced(function* (record: WorkingCopyRecord) {
    const profile = profileNamed(record.profile);
    if (profile === null || !(hookOf(profile).stateForWholeRun || hookSupports(profile, "state"))) {
      const open = [...instances.values()].find(
        (instance) =>
          instance.filePath === record.path ||
          instance.openRealPath === record.path ||
          (instance.profile.id === record.profile &&
            (instance.threadId === record.threadId ||
              instance.sharers.has(record.threadId) ||
              instance.masterThreads.has(record.threadId))),
      );
      if (open === undefined) return;
      return yield* new HostedProgramError({ reason: "programOpen", program: open.profile.name });
    }
    const running = [...instances.values()].find(
      (instance) => instance.filePath === record.path || instance.openRealPath === record.path,
    );
    if (running === undefined) return;
    if (running.dirty || running.pendingSave !== null || quitLive(running.quit)) {
      return yield* new HostedProgramError({ reason: "copyUnsaved" });
    }
    // A hook that speaks for the whole run, as before; another only on its word since this
    // launch, while it is connected: a title marker or a path it named before going quiet says
    // nothing now.
    const shown = running.hook.stateForWholeRun
      ? (running.openFile === undefined ? running.filePath : running.openRealPath) === record.path
      : running.stateReported &&
        running.openFile !== undefined &&
        running.openRealPath === record.path;
    if (running.status !== "running" || running.clean !== true || !shown) {
      return yield* new HostedProgramError({ reason: "copyUnsavedUnknown" });
    }
  });

  const masterRevisionOf = (master: string) =>
    readFileRevision(master).pipe(
      Effect.filterOrFail(
        (revision): revision is string => revision !== null,
        () => new HostedProgramError({ reason: "fileNotFound" }),
      ),
    );

  /** A hosted program or the desktop Blender with the master open would save over a copy-back. */
  const refuseOpenMaster = Effect.fnUntraced(function* (record: WorkingCopyRecord) {
    if ((yield* claimedBy(record.master)) !== undefined) {
      return yield* new HostedProgramError({ reason: "masterOpen" });
    }
    yield* refuseDesktopMaster(record);
  });

  const refuseDesktopMaster = Effect.fn("ProgramWorkingCopies.refuseDesktopMaster")(function* (
    record: WorkingCopyRecord,
  ) {
    const profile = profileNamed(record.profile);
    const extension = profile === null ? undefined : hookOf(profile).extension;
    if (extension !== undefined) yield* extension.refuseDesktopMaster(record.master);
  });

  /** The held copies' projections are rebuilt once something they show has changed. */
  const markHeldStale = () => {
    heldStale = true;
  };

  return {
    workingCopies,
    copyLocks,
    sweepRequests,
    heldBehinds,
    withFiles,
    workingCopyId,
    markHeldStale,
    publishHeld,
    heldCardsByThread,
    shownCopiesOf,
    dropWorkingCopy,
    checkMasters,
    deleteFromProject,
    logHeldFailure,
    onCopy,
    holdFinished,
    openingCopy,
    putBackOwned,
    makeWorkingCopy,
    putBackHeld,
    heldWorkingCopies,
    heldCopies,
    deleteHeld,
    keepHeld,
    copyBack,
    readWorkingCopies,
    startSweeps,
  };
});
