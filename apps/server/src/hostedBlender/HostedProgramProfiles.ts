import {
  HostedProgramProfile,
  HostedProgramProfileAgentMayNotError,
  type HostedProgramProfileDraft,
  HostedProgramProfileError,
  type HostedProgramProfileId,
  type HostedProgramProfileOverride,
  type HostedProgramProfileRevision,
  HostedProgramProfileShippedError,
  type HostedProgramListing,
  type HostedProgramsSettings,
  HostedProgramUnknownProfileError,
  hostedProgramBuiltIn,
  ServerSettingsError,
  type ThreadId,
  withProfileOverride,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import * as HostedBlenderSetup from "./HostedBlenderSetup.ts";
import { findProgram, isConfirmed, revisionOf } from "./profileConfirmation.ts";
import { AgentProfiles, profileListing } from "./profileRoute.ts";

/** A profile as T3 runs it now, with whether a person stands behind what it runs. */
export interface ResolvedProfile {
  readonly profile: HostedProgramProfile;
  /** Names everything the profile runs: any change gives another. */
  readonly revision: HostedProgramProfileRevision;
  /** Shipped, or a person approved this revision with `find` resolving to `program`. */
  readonly confirmed: boolean;
  /** What the profile's `find` resolves to here now; none for T3's built-in programs. */
  readonly program?: string;
  /** A person confirmed it, but it, or the program `find` resolves to, changed since. */
  readonly changedSinceConfirmed: boolean;
  /** A shipped profile's fields a person changed. */
  readonly override?: HostedProgramProfileOverride;
}

const decodeProfile = Schema.decodeUnknownEffect(HostedProgramProfile);
const decodeOption = Schema.decodeUnknownOption(HostedProgramProfile);

/** The shipped profile with this id, if T3 ships one. */
export const shippedProfile = (id: HostedProgramProfileId) =>
  AgentProfiles.pipe(Effect.map((shipped) => shipped.find((profile) => profile.id === id)));

/**
 * A profile as T3 runs it, `find` resolved now. Built-in programs' setup finds them instead. What
 * this build ships is T3's own, confirmed by shipping it whatever its origin says.
 */
const resolve = Effect.fnUntraced(function* (
  profile: HostedProgramProfile,
  options: { readonly shipped: boolean; readonly override?: HostedProgramProfileOverride },
) {
  const { override } = options;
  const program = hostedProgramBuiltIn(profile) ? undefined : yield* findProgram(profile);
  const confirmed = options.shipped || isConfirmed(profile, program);
  return {
    profile,
    revision: revisionOf(profile),
    confirmed,
    ...(program === undefined ? {} : { program }),
    changedSinceConfirmed: !confirmed && profile.confirmed !== undefined,
    ...(override === undefined ? {} : { override }),
  } satisfies ResolvedProfile;
});

/**
 * Shipped profiles with any person's override laid over them, then the profiles people and agents
 * made. An override a T3 update left invalid falls back to the shipped profile, still listed so
 * Reset can remove it; a made profile never takes a shipped profile's id.
 */
const resolveProfiles = Effect.fnUntraced(function* (hostedPrograms: HostedProgramsSettings) {
  const shipped = yield* AgentProfiles;
  const shippedIds = new Set(shipped.map((profile) => profile.id));
  const shippedResolved = yield* Effect.forEach(shipped, (base) => {
    // T3's extension builds a built-in program's launch, which an override would only misstate.
    const override = hostedProgramBuiltIn(base) ? undefined : hostedPrograms.overrides?.[base.id];
    const merged =
      override === undefined
        ? base
        : Option.getOrElse(decodeOption(withProfileOverride(base, override)), () => base);
    return resolve(merged, { shipped: true, ...(override === undefined ? {} : { override }) });
  });
  const made = yield* Effect.forEach(
    Object.values(hostedPrograms.profiles ?? {}).filter(
      (profile) => !shippedIds.has(profile.id) && profile.origin !== "shipped",
    ),
    (profile) => resolve(profile, { shipped: false }),
  );
  return [...shippedResolved, ...made];
});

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
  settings.updateHostedProgramProfiles(update).pipe(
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
    : resolve(written, { shipped: false });
};

/** A made profile as T3 stores it: valid as a whole, or refused. */
export const checkedProfile = (profile: unknown) =>
  decodeProfile(profile).pipe(
    Effect.mapError((cause) => new HostedProgramProfileError({ reason: "invalid", cause })),
  );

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
>()("t3/hostedBlender/HostedProgramProfiles") {}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;

  const list = settings.getSettings.pipe(
    Effect.flatMap((current) => resolveProfiles(current.hostedPrograms)),
  );

  /** The shipped profiles alone, for when settings can't be read. */
  const shippedOnly = AgentProfiles.pipe(
    Effect.flatMap((shipped) =>
      Effect.forEach(shipped, (profile) => resolve(profile, { shipped: true })),
    ),
  );

  const changes = Stream.unwrap(
    Effect.gen(function* () {
      const updates = yield* settings.subscribeChanges;
      const current = yield* list.pipe(Effect.catch(() => shippedOnly));
      return Stream.concat(
        Stream.succeed(current),
        Stream.mapEffect(updates, (next) => resolveProfiles(next.hostedPrograms)),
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

  const get = (id: HostedProgramProfileId) =>
    list.pipe(Effect.map((profiles) => profiles.find((resolved) => resolved.profile.id === id)));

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

  const listing = (resolved: ResolvedProfile) =>
    readiness.pipe(Effect.map((ready) => profileListing(resolved, ready)));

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
    return profiles.map((resolved) => profileListing(resolved, ready));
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
      return yield* resolve(shipped, { shipped: true });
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
    agentSave,
    agentDelete,
    reset,
    delete: remove,
  });
});

export const layer = Layer.effect(HostedProgramProfiles, make);
