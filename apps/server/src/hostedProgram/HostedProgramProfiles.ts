import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import { HostedProgramError } from "@t3tools/contracts/hostedBlender";
import {
  type HostedProgramConfirmation,
  HostedProgramProfile,
  HostedProgramProfileAgentMayNotError,
  type HostedProgramProfileDraft,
  HostedProgramProfileError,
  type HostedProgramProfileId,
  type HostedProgramProfileOverride,
  type HostedProgramProfileRevision,
  HostedProgramProfileShippedError,
  HostedProgramProfileToSave,
  type HostedProgramListing,
  type HostedProgramPreviewProfileInput,
  type HostedProgramsSettings,
  type HostedProgramStoredOverride,
  type HostedProgramSetupThread,
  type HostedProgramTested,
  HostedProgramUnknownProfileError,
  hostedProgramBuiltIn,
  withProfileOverride,
} from "@t3tools/contracts/hostedProgram";
import { ServerSettingsError } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import * as HostedBlenderSetup from "./HostedBlenderSetup.ts";
import { findProgram, isConfirmedAs, revisionOf } from "./profileConfirmation.ts";
import { hasHookExtension } from "./programHooks.ts";
import { AgentProfiles, profileListing, ShippedProfiles, soundSocketsIn } from "./profileRoute.ts";

/** A profile as T3 runs it now, with whether a person stands behind what it runs. */
export interface ResolvedProfile {
  readonly profile: HostedProgramProfile;
  /** Names everything the profile runs: any change gives another. */
  readonly revision: HostedProgramProfileRevision;
  /** Shipped as is, or a person approved this revision with `find` resolving to `program`. */
  readonly confirmed: boolean;
  /** What the profile's `find` resolves to here now; none for T3's built-in programs. */
  readonly program?: string;
  /**
   * The program a launch runs: the one a person approved for a confirmed profile, never a fresh
   * `find`; what `find` resolves to now otherwise. None when there is nothing to run.
   */
  readonly executable?: string;
  /** A person confirmed it, but it, or the program `find` resolves to, changed since. */
  readonly changedSinceConfirmed: boolean;
  /**
   * A person confirmed it as it is while its program wasn't on this host. It runs nothing, in any
   * thread, until they confirm it again with the program `find` resolves to now.
   */
  readonly confirmedWithoutProgram: boolean;
  /** A shipped profile's fields a person changed. */
  readonly override?: HostedProgramProfileOverride;
  /** What a T3 built-in program's setup found: its path and version. */
  readonly build?: ProgramBuild;
  /** T3's tested mark, while it is of this revision and this program. */
  readonly tested?: HostedProgramTested;
  /** The profile's setup thread, as T3 recorded it. */
  readonly setupThread?: HostedProgramSetupThread;
}

/** A built-in program as its setup found it; another path or version is another program. */
export interface ProgramBuild {
  readonly program: string;
  readonly version?: string;
}

/** The program a test of the profile must have run: setup's for built-ins, else the executable. */
export const testedProgramOf = (
  resolved: Pick<ResolvedProfile, "build" | "executable">,
): Partial<ProgramBuild> =>
  resolved.build ?? (resolved.executable === undefined ? {} : { program: resolved.executable });

/**
 * Whether T3's tested mark is of the profile as it resolves now: its revision, and the program it
 * runs, with a built-in program's version.
 */
export const testedNow = (
  resolved: Pick<ResolvedProfile, "revision" | "executable" | "build">,
  tested: HostedProgramTested | undefined,
): tested is HostedProgramTested => {
  const program = testedProgramOf(resolved);
  return (
    tested?.revision === resolved.revision &&
    tested.program === program.program &&
    tested.version === program.version
  );
};

const decodeProfile = Schema.decodeUnknownEffect(HostedProgramProfileToSave);
const decodeOption = Schema.decodeUnknownOption(HostedProgramProfile);

/** The shipped profile with this id, if T3 ships one. */
export const shippedProfile = (id: HostedProgramProfileId) =>
  ShippedProfiles.pipe(Effect.map((shipped) => shipped.find((profile) => profile.id === id)));

/** A profile a person or an agent stands behind, if `confirmation` is of it as it is now. */
const resolveConfirmed = Effect.fnUntraced(function* (
  profile: HostedProgramProfile,
  confirmation: HostedProgramConfirmation | undefined,
  override?: HostedProgramProfileOverride,
) {
  const program = yield* findProgram(profile);
  const revision = revisionOf(profile);
  const confirmed = isConfirmedAs(confirmation, revision, program);
  // Approved as running nothing: a program installed since is one no person saw.
  const confirmedWithoutProgram =
    confirmation?.revision === revision && confirmation.program === undefined;
  const executable = confirmed || confirmedWithoutProgram ? confirmation?.program : program;
  return {
    profile,
    revision,
    confirmed,
    ...(program === undefined ? {} : { program }),
    ...(executable === undefined ? {} : { executable }),
    changedSinceConfirmed: !confirmed && confirmation !== undefined,
    confirmedWithoutProgram,
    ...(override === undefined ? {} : { override }),
  } satisfies ResolvedProfile;
});

/** A profile a person or an agent made, confirmed by its own record. */
const resolveMade = (profile: HostedProgramProfile) => resolveConfirmed(profile, profile.confirmed);

/**
 * A profile this build ships: T3's own, confirmed by shipping it whatever its origin says, until
 * a person overrides it. Overridden, it is confirmed only by the person's approval of the profile
 * the two make together. Built-in programs' setup finds them, and they take no override.
 */
const resolveShipped = Effect.fnUntraced(function* (
  base: HostedProgramProfile,
  stored: HostedProgramStoredOverride | undefined,
) {
  const override = hostedProgramBuiltIn(base) ? undefined : stored;
  if (override === undefined) {
    const program = hostedProgramBuiltIn(base) ? undefined : yield* findProgram(base);
    return {
      profile: base,
      revision: revisionOf(base),
      confirmed: true,
      ...(program === undefined ? {} : { program, executable: program }),
      changedSinceConfirmed: false,
      confirmedWithoutProgram: false,
    } satisfies ResolvedProfile;
  }
  // An override a T3 update left invalid falls back to the shipped profile, listed for Reset.
  const merged = Option.getOrElse(
    decodeOption(withProfileOverride(base, override.fields)),
    () => base,
  );
  return yield* resolveConfirmed(merged, override.confirmed, override.fields);
});

/**
 * Shipped profiles with any person's override laid over them, then the profiles people and agents
 * made; a made profile never takes a shipped profile's id.
 */
const resolveProfiles = Effect.fnUntraced(function* (
  hostedPrograms: HostedProgramsSettings,
  build: ProgramBuild | null,
) {
  const shipped = yield* ShippedProfiles;
  const shippedIds = new Set(shipped.map((profile) => profile.id));
  const shippedResolved = yield* Effect.forEach(shipped, (base) =>
    resolveShipped(base, hostedPrograms.overrides?.[base.id]),
  );
  const made = yield* Effect.forEach(
    Object.values(hostedPrograms.profiles ?? {}).filter(
      (profile) => !shippedIds.has(profile.id) && profile.origin !== "shipped",
    ),
    resolveMade,
  );
  return [...shippedResolved, ...made].map((resolved) =>
    withSetupState(resolved, hostedPrograms, build),
  );
});

/** The profile with T3's tested mark, if it is still of it, and its setup thread. */
const withSetupState = (
  given: ResolvedProfile,
  hostedPrograms: HostedProgramsSettings,
  build: ProgramBuild | null,
): ResolvedProfile => {
  const id = given.profile.id;
  const resolved =
    build !== null && hostedProgramBuiltIn(given.profile) ? { ...given, build } : given;
  const tested = hostedPrograms.tested?.[id];
  const setupThread = hostedPrograms.setupThreads?.[id];
  return {
    ...resolved,
    ...(testedNow(resolved, tested) ? { tested } : {}),
    ...(setupThread === undefined ? {} : { setupThread }),
  };
};

/** What a profile runs as settings hold it: its own fields, or a shipped one's override. */
const storedShape = (hostedPrograms: HostedProgramsSettings, id: string) =>
  JSON.stringify([
    hostedPrograms.profiles?.[id] === undefined ? null : revisionOf(hostedPrograms.profiles[id]),
    hostedPrograms.overrides?.[id]?.fields ?? null,
  ]);

/**
 * Tested marks of profiles a write changes, or removes, go: a mark is of one version, and T3
 * tests the new one again. A confirmation changes nothing the profile runs, so it keeps its mark.
 */
const withoutChangedTests = (
  current: HostedProgramsSettings,
  next: Partial<ServerSettings.StoredHostedProgramProfiles>,
): Partial<ServerSettings.StoredHostedProgramProfiles> => {
  const tested = next.tested ?? current.tested;
  if (tested === undefined || (next.profiles === undefined && next.overrides === undefined)) {
    return next;
  }
  const after = { ...current, ...next };
  const kept = Object.fromEntries(
    Object.entries(tested).filter(([id]) => storedShape(current, id) === storedShape(after, id)),
  );
  return Object.keys(kept).length === Object.keys(tested).length ? next : { ...next, tested: kept };
};

const isSettingsError = Schema.is(ServerSettingsError);

const notSaved = (cause: ServerSettingsError) =>
  new HostedProgramProfileError({ reason: "notSaved", cause });

/**
 * Writes what changed of the stored profiles on the latest settings, and answers the
 * `hostedPrograms` written.
 */
export const writeProfiles = <E>(
  settings: ServerSettings.ServerSettingsService["Service"],
  update: (
    current: HostedProgramsSettings,
  ) => Effect.Effect<Partial<ServerSettings.StoredHostedProgramProfiles>, E>,
) =>
  settings
    .updateHostedProgramProfiles((current) =>
      update(current).pipe(Effect.map((next) => withoutChangedTests(current, next))),
    )
    .pipe(
      Effect.map((next) => next.hostedPrograms),
      Effect.catchIf(isSettingsError, (error) => Effect.fail(notSaved(error))),
    );

/** The made profile `id` as it was just written. */
export const writtenProfile = (
  hostedPrograms: HostedProgramsSettings,
  id: HostedProgramProfileId,
) => {
  const written = hostedPrograms.profiles?.[id];
  return written === undefined
    ? Effect.fail(new HostedProgramUnknownProfileError({ profile: id }))
    : resolveMade(written);
};

/** A made profile as T3 stores it: valid as a whole, or refused. */
const checkedProfile = (profile: unknown) =>
  decodeProfile(profile).pipe(
    Effect.mapError((cause) => new HostedProgramProfileError({ reason: "invalid", cause })),
  );

/** A profile a person saves, as T3 stores it: an agent's stays the agent's, and its thread's. */
export const personProfile = (
  draft: HostedProgramProfileDraft,
  current: HostedProgramsSettings,
) => {
  const earlier = current.profiles?.[draft.id];
  return checkedProfile({
    ...draft,
    origin: earlier?.origin === "agent" ? "agent" : "user",
    ...(earlier?.madeBy === undefined ? {} : { madeBy: earlier.madeBy }),
  });
};

/** A shipped profile with a person's override laid over it, valid as a whole or refused. */
export const overriddenProfile = Effect.fnUntraced(function* (
  id: HostedProgramProfileId,
  fields: HostedProgramProfileOverride,
) {
  const shipped = yield* shippedProfile(id);
  if (shipped === undefined) {
    return yield* new HostedProgramProfileError({ reason: "notShipped" });
  }
  if (hostedProgramBuiltIn(shipped)) {
    return yield* new HostedProgramProfileError({ reason: "builtIn" });
  }
  // Only Reset makes it T3's again: an override changing nothing would remove what was approved.
  if (Object.values(fields).every((value) => value === undefined)) {
    return yield* new HostedProgramProfileError({ reason: "emptyOverride" });
  }
  return yield* checkedProfile(withProfileOverride(shipped, fields));
});

const without = <V>(record: Readonly<Record<string, V>> | undefined, id: string) =>
  Object.fromEntries(Object.entries(record ?? {}).filter(([key]) => key !== id));

/**
 * An agent's own profile: made by an agent of `threadId`, and no person has confirmed it since.
 * Any person's confirmation, current or not, takes it out of every agent's hands.
 */
const ownedByAgentOf = (profile: HostedProgramProfile, threadId: ThreadId) =>
  profile.origin === "agent" &&
  profile.madeBy?.threadId === threadId &&
  profile.confirmed === undefined;

type AgentChangeError =
  | HostedProgramProfileError
  | HostedProgramProfileShippedError
  | HostedProgramProfileAgentMayNotError
  | HostedProgramUnknownProfileError;

/**
 * The hosted program profiles this host has, and the changes anyone may make to them without
 * confirming one. A person's saves and confirmations are `HostedProgramProfileConfirmations`,
 * which only the WebSocket RPC layer is given.
 */
export class HostedProgramProfiles extends Context.Service<
  HostedProgramProfiles,
  {
    readonly list: Effect.Effect<ReadonlyArray<ResolvedProfile>, ServerSettingsError>;
    /**
     * The list as it stands, then again after every change. Profiles are only ever written to
     * settings, so each save, override, reset, delete and confirmation reaches it.
     */
    readonly changes: Stream.Stream<ReadonlyArray<ResolvedProfile>>;
    readonly get: (
      id: HostedProgramProfileId,
    ) => Effect.Effect<ResolvedProfile | undefined, ServerSettingsError>;
    /** Every profile as Settings lists it; the shipped ones alone while settings can't be read. */
    readonly listings: Effect.Effect<ReadonlyArray<HostedProgramListing>>;
    readonly listing: (resolved: ResolvedProfile) => Effect.Effect<HostedProgramListing>;
    /**
     * What saving would make, unsaved and so unconfirmed: what it would run, its revision and
     * the program its `find` resolves to, for a person to review before saving.
     */
    readonly preview: (
      input: HostedProgramPreviewProfileInput,
    ) => Effect.Effect<
      ResolvedProfile,
      HostedProgramProfileError | HostedProgramProfileShippedError
    >;
    /** An agent's profile, new or its thread's own unconfirmed one changed: always unconfirmed. */
    readonly agentSave: (
      draft: HostedProgramProfileDraft,
      threadId: ThreadId,
    ) => Effect.Effect<ResolvedProfile, AgentChangeError>;
    /** Only an unconfirmed profile `threadId`'s agent made. */
    readonly agentDelete: (
      id: HostedProgramProfileId,
      threadId: ThreadId,
    ) => Effect.Effect<void, AgentChangeError>;
    /** A person removes a shipped profile's override. */
    readonly reset: (
      id: HostedProgramProfileId,
    ) => Effect.Effect<ResolvedProfile, HostedProgramProfileError>;
    /** A person removes a profile they or an agent made. */
    readonly delete: (
      id: HostedProgramProfileId,
    ) => Effect.Effect<
      void,
      | HostedProgramProfileError
      | HostedProgramProfileShippedError
      | HostedProgramUnknownProfileError
    >;
  }
>()("t3/hostedProgram/HostedProgramProfiles") {}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;

  /**
   * Blender as its setup found it: the program agents and people run, and its version. Read from
   * the caller's context, as `readiness` is; a caller without setup gets none.
   */
  const builtInBuild = Effect.serviceOption(HostedBlenderSetup.HostedBlenderSetup).pipe(
    Effect.flatMap((setup) =>
      Option.isNone(setup)
        ? Effect.succeed(null)
        : Stream.runHead(setup.value.readiness).pipe(
            Effect.map((ready): ProgramBuild | null => {
              const readiness = Option.getOrNull(ready);
              if (readiness?.status !== "ok") return null;
              return readiness.blenderVersion === undefined
                ? { program: readiness.blender }
                : { program: readiness.blender, version: readiness.blenderVersion };
            }),
          ),
    ),
  );

  const list = Effect.all([settings.getSettings, builtInBuild]).pipe(
    Effect.flatMap(([current, build]) => resolveProfiles(current.hostedPrograms, build)),
  );

  /** The shipped profiles alone, for when settings can't be read. */
  const shippedOnly = ShippedProfiles.pipe(
    Effect.flatMap((shipped) =>
      Effect.forEach(shipped, (profile) => resolveShipped(profile, undefined)),
    ),
  );

  const changes = Stream.unwrap(
    Effect.gen(function* () {
      const updates = yield* settings.subscribeChanges;
      const current = yield* list.pipe(Effect.catch(() => shippedOnly));
      return Stream.concat(
        Stream.succeed(current),
        Stream.mapEffect(updates, (next) =>
          builtInBuild.pipe(Effect.flatMap((build) => resolveProfiles(next.hostedPrograms, build))),
        ),
      );
    }),
  ).pipe(
    Stream.changesWith(
      (before, after) =>
        before.length === after.length &&
        before.every(
          (resolved, index) =>
            resolved.revision === after[index]?.revision &&
            resolved.confirmed === after[index]?.confirmed &&
            resolved.program === after[index]?.program,
        ),
    ),
  );

  // One profile's program alone: an agent's every screenshot and input reads it.
  const get = (id: HostedProgramProfileId) =>
    Effect.all([settings.getSettings, builtInBuild, shippedProfile(id)]).pipe(
      Effect.flatMap(([current, build, shipped]) => {
        const { hostedPrograms } = current;
        const made = hostedPrograms.profiles?.[id];
        const resolving =
          shipped !== undefined
            ? resolveShipped(shipped, hostedPrograms.overrides?.[id])
            : made !== undefined && made.origin !== "shipped"
              ? resolveMade(made)
              : undefined;
        return resolving === undefined
          ? Effect.undefined
          : resolving.pipe(
              Effect.map((resolved) => withSetupState(resolved, hostedPrograms, build)),
            );
      }),
    );

  /**
   * Blender's MCP is the one setup resolved, as sessions launch it. Read from the caller's
   * context: the client RPCs have setup, and a caller without it lists Blender's MCP unresolved.
   */
  const readiness = Effect.serviceOption(HostedBlenderSetup.HostedBlenderSetup).pipe(
    Effect.flatMap((setup) =>
      Option.isNone(setup)
        ? Effect.succeed(null)
        : Stream.runHead(setup.value.readiness).pipe(Effect.map(Option.getOrNull)),
    ),
  );

  /** The person's sound sockets the helper would find, read from the caller's context too. */
  const sound = Effect.all([
    Effect.serviceOption(FileSystem.FileSystem),
    Effect.serviceOption(Path.Path),
    HostProcess.Environment,
  ]).pipe(
    Effect.flatMap(([fileSystem, path, environment]) =>
      Option.isSome(fileSystem) && Option.isSome(path)
        ? soundSocketsIn(fileSystem.value, path.value, environment.XDG_RUNTIME_DIR)
        : Effect.succeed({ pipewire: false, pulse: false }),
    ),
  );

  // A profile just written comes without T3's marks, which settings hold beside it.
  const listing = (resolved: ResolvedProfile) =>
    Effect.all([
      readiness,
      sound,
      Effect.all([settings.getSettings, builtInBuild]).pipe(
        Effect.map(([current, build]) => withSetupState(resolved, current.hostedPrograms, build)),
        Effect.orElseSucceed(() => resolved),
      ),
    ]).pipe(Effect.map(([ready, sockets, marked]) => profileListing(marked, ready, sockets)));

  const listings = Effect.gen(function* () {
    const profiles = yield* list.pipe(
      Effect.catchTags({
        ServerSettingsError: (error) =>
          Effect.logWarning("hosted program profiles could not be read", error).pipe(
            Effect.andThen(shippedOnly),
          ),
      }),
    );
    const ready = yield* readiness;
    const sockets = yield* sound;
    return profiles.map((resolved) => profileListing(resolved, ready, sockets));
  });

  const preview: HostedProgramProfiles["Service"]["preview"] = Effect.fn(
    "HostedProgramProfiles.preview",
  )(function* (input) {
    if ("shipped" in input) {
      return yield* resolveConfirmed(
        yield* overriddenProfile(input.shipped, input.override),
        undefined,
        input.override,
      );
    }
    yield* refuseShipped(input.profile.id);
    const current = yield* settings.getSettings.pipe(
      Effect.mapError((cause) => new HostedProgramProfileError({ reason: "notSaved", cause })),
    );
    return yield* resolveMade(yield* personProfile(input.profile, current.hostedPrograms));
  });

  const refuseShipped = Effect.fnUntraced(function* (id: HostedProgramProfileId) {
    if ((yield* shippedProfile(id)) !== undefined) {
      return yield* new HostedProgramProfileShippedError({ profile: id });
    }
  });

  const agentSave: HostedProgramProfiles["Service"]["agentSave"] = Effect.fn(
    "HostedProgramProfiles.agentSave",
  )(function* (draft, threadId) {
    yield* refuseShipped(draft.id);
    const profile = yield* checkedProfile({ ...draft, origin: "agent", madeBy: { threadId } });
    const written = yield* writeProfiles(settings, (current) =>
      Effect.gen(function* () {
        const existing = current.profiles?.[draft.id];
        if (existing !== undefined && !ownedByAgentOf(existing, threadId)) {
          return yield* new HostedProgramProfileAgentMayNotError({ profile: draft.id });
        }
        return { profiles: { ...current.profiles, [draft.id]: profile } };
      }),
    );
    return yield* writtenProfile(written, draft.id);
  });

  const agentDelete: HostedProgramProfiles["Service"]["agentDelete"] = Effect.fn(
    "HostedProgramProfiles.agentDelete",
  )(function* (id, threadId) {
    yield* refuseShipped(id);
    yield* writeProfiles(settings, (current) =>
      Effect.gen(function* () {
        const existing = current.profiles?.[id];
        if (existing === undefined) {
          return yield* new HostedProgramUnknownProfileError({ profile: id });
        }
        if (!ownedByAgentOf(existing, threadId)) {
          return yield* new HostedProgramProfileAgentMayNotError({ profile: id });
        }
        return {
          profiles: without(current.profiles, id),
          programs: without(current.programs, id),
        };
      }),
    );
  });

  const reset: HostedProgramProfiles["Service"]["reset"] = Effect.fn("HostedProgramProfiles.reset")(
    function* (id) {
      const shipped = yield* shippedProfile(id);
      if (shipped === undefined) {
        return yield* new HostedProgramProfileError({ reason: "notShipped" });
      }
      yield* writeProfiles(settings, (current) =>
        Effect.succeed({ overrides: without(current.overrides, id) }),
      );
      return yield* resolveShipped(shipped, undefined);
    },
  );

  const remove: HostedProgramProfiles["Service"]["delete"] = Effect.fn(
    "HostedProgramProfiles.delete",
  )(function* (id) {
    yield* refuseShipped(id);
    yield* writeProfiles(settings, (current) =>
      Effect.gen(function* () {
        if (current.profiles?.[id] === undefined) {
          return yield* new HostedProgramUnknownProfileError({ profile: id });
        }
        return {
          profiles: without(current.profiles, id),
          // Its "Allow agents" goes with it: a new profile under the id starts off.
          programs: without(current.programs, id),
        };
      }),
    );
  });

  return HostedProgramProfiles.of({
    list,
    changes,
    get,
    listings,
    listing,
    preview,
    agentSave,
    agentDelete,
    reset,
    delete: remove,
  });
});

export const layer = Layer.effect(HostedProgramProfiles, make);

/**
 * A profile as agents get it: its MCP only while it is confirmed as it is, with the program its
 * `find` resolves to now, so no registration or capture runs an MCP no person approved.
 */
export const agentProfileOf = (
  resolved: Pick<ResolvedProfile, "profile" | "confirmed">,
): HostedProgramProfile => {
  if (resolved.confirmed || resolved.profile.mcp === undefined) return resolved.profile;
  const { mcp: _unapproved, ...rest } = resolved.profile;
  return rest;
};

/**
 * The profile a person's open runs: as Settings resolves it, overrides included, and only once
 * confirmed. T3's shipped profiles are confirmed as they are.
 */
export const openableProfile = Effect.fn("HostedProgramProfiles.openableProfile")(function* (
  profiles: HostedProgramProfiles["Service"],
  id: string,
) {
  const resolved = yield* profiles.get(id).pipe(Effect.orDie);
  if (resolved === undefined) return yield* new HostedProgramUnknownProfileError({ profile: id });
  if (!resolved.confirmed) return yield* new HostedProgramError({ reason: "profileUnconfirmed" });
  return resolved.profile;
});

/**
 * A person's open or Reopen of `id`: its profile as Settings resolves it now, the program its
 * person approved (never what `find` resolves at launch), and the same check again under the
 * launch reservation, so nothing starts once it has lost its confirmation or changed since.
 */
export const personLaunch = Effect.fn("HostedProgramProfiles.personLaunch")(function* (
  profiles: HostedProgramProfiles["Service"],
  id: string,
) {
  const resolved = yield* profiles.get(id).pipe(Effect.orDie);
  if (resolved === undefined) return yield* new HostedProgramUnknownProfileError({ profile: id });
  const pinned = { revision: resolved.revision, executable: resolved.executable };
  // Only a hook extension's program is found by its setup; any other runs what was approved or
  // nothing, never what another resolver finds at launch.
  const authorize =
    !hasHookExtension(resolved.profile) && pinned.executable === undefined
      ? Effect.fail(new HostedProgramError({ reason: "notSetUp" }))
      : profiles.get(id).pipe(
          Effect.orDie,
          Effect.flatMap((now) =>
            now !== undefined &&
            now.confirmed &&
            now.revision === pinned.revision &&
            now.executable === pinned.executable
              ? Effect.void
              : Effect.fail(new HostedProgramError({ reason: "profileUnconfirmed" })),
          ),
        );
  return {
    profile: resolved.profile,
    ...(resolved.executable === undefined ? {} : { program: resolved.executable }),
    authorize,
  };
});

/**
 * Keeps `AgentProfiles` the profiles as settings hold them now: each save, delete, override,
 * reset and confirmation reaches agents, and their MCP routes come and go without a restart.
 */
export const layerFeedingAgentProfiles = Layer.effectDiscard(
  Effect.gen(function* () {
    const profiles = yield* HostedProgramProfiles;
    const store = yield* AgentProfiles;
    yield* profiles.changes.pipe(
      Stream.runForEach((resolved) => store.set(resolved.map(agentProfileOf))),
      Effect.forkScoped,
    );
  }),
);
