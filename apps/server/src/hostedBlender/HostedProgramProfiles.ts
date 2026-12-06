import {
  HostedProgramProfile,
  type HostedProgramProfileDraft,
  HostedProgramProfileError,
  type HostedProgramProfileId,
  type HostedProgramProfileOverride,
  type HostedProgramsSettings,
  hostedProgramBuiltIn,
  type ServerSettingsError,
  withProfileOverride,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import { isConfirmed, revisionOf } from "./profileConfirmation.ts";
import { AgentProfiles } from "./profileRoute.ts";

/** A profile as T3 runs it now, with whether a person stands behind what it runs. */
export interface ResolvedProfile {
  readonly profile: HostedProgramProfile;
  /** Names everything the profile runs: any change gives another. */
  readonly revision: string;
  /** Shipped, or a person approved this revision. */
  readonly confirmed: boolean;
  /** A shipped profile's fields a person changed. */
  readonly override?: HostedProgramProfileOverride;
}

const decodeProfile = Schema.decodeUnknownEffect(HostedProgramProfile);

const invalid = (cause: Schema.SchemaError) =>
  new HostedProgramProfileError({ reason: "invalid", detail: cause.message });

/**
 * Shipped profiles with any person's override laid over them, then the profiles people and agents
 * made. An override a T3 update left invalid falls back to the shipped profile, still listed so
 * Reset can remove it; a made profile never takes a shipped profile's id.
 */
const resolveProfiles = (
  shipped: ReadonlyArray<HostedProgramProfile>,
  settings: HostedProgramsSettings,
): ReadonlyArray<ResolvedProfile> => {
  const decode = Schema.decodeUnknownOption(HostedProgramProfile);
  const shippedIds = new Set(shipped.map((profile) => profile.id));
  return [
    ...shipped.map((base): ResolvedProfile => {
      // T3's extension builds a built-in program's launch, which an override would only misstate.
      const override = hostedProgramBuiltIn(base) ? undefined : settings.overrides?.[base.id];
      const merged =
        override === undefined
          ? base
          : Option.getOrElse(decode(withProfileOverride(base, override)), () => base);
      return {
        profile: merged,
        revision: revisionOf(merged),
        confirmed: true,
        ...(override === undefined ? {} : { override }),
      };
    }),
    ...Object.values(settings.profiles ?? {})
      .filter((profile) => !shippedIds.has(profile.id) && profile.origin !== "shipped")
      .map((profile) => ({
        profile,
        revision: revisionOf(profile),
        confirmed: isConfirmed(profile),
      })),
  ];
};

/** The shipped profiles alone, for when settings can't be read. */
export const shippedOnly = AgentProfiles.pipe(
  Effect.map((shipped) =>
    shipped.map((profile) => ({ profile, revision: revisionOf(profile), confirmed: true })),
  ),
);

const notSaved = (error: ServerSettingsError) =>
  new HostedProgramProfileError({
    reason: "notSaved",
    detail:
      error.operation === "write-managed-setting"
        ? `${error.managedBy ?? "Your organization"} manages ${error.managedSetting ?? "this setting"}`
        : error.message,
  });

type Stored = ServerSettings.StoredHostedProgramProfiles;

/** Writes the stored profiles on the latest settings, failing as a profile error. */
export const writeProfiles = (
  settings: ServerSettings.ServerSettingsService["Service"],
  update: (current: HostedProgramsSettings) => Effect.Effect<Stored, HostedProgramProfileError>,
) =>
  settings
    .updateHostedProgramProfiles(update)
    .pipe(Effect.catchTags({ ServerSettingsError: (error) => Effect.fail(notSaved(error)) }));

/** A made profile as T3 stores it: valid as a whole, or refused. */
export const checkedProfile = (profile: unknown) =>
  decodeProfile(profile).pipe(Effect.mapError(invalid));

const without = <V>(record: Readonly<Record<string, V>>, id: string) =>
  Object.fromEntries(Object.entries(record).filter(([key]) => key !== id));

/**
 * The hosted program profiles this host has, and the changes anyone may make to them without
 * confirming one. A person's saves and confirmations are `HostedProgramProfileConfirmations`,
 * which only the client RPC reaches.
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
    /** An agent's profile, new or its own unconfirmed one changed: always unconfirmed. */
    readonly agentSave: (
      draft: HostedProgramProfileDraft,
    ) => Effect.Effect<ResolvedProfile, HostedProgramProfileError>;
    /** Only an unconfirmed profile an agent made. */
    readonly agentDelete: (
      id: HostedProgramProfileId,
    ) => Effect.Effect<void, HostedProgramProfileError>;
    /** A person removes a shipped profile's override. */
    readonly reset: (id: HostedProgramProfileId) => Effect.Effect<void, HostedProgramProfileError>;
    /** A person removes a profile they or an agent made. */
    readonly delete: (id: HostedProgramProfileId) => Effect.Effect<void, HostedProgramProfileError>;
  }
>()("t3/hostedBlender/HostedProgramProfiles") {}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;

  const list = Effect.gen(function* () {
    const shipped = yield* AgentProfiles;
    const current = yield* settings.getSettings;
    return resolveProfiles(shipped, current.hostedPrograms);
  });

  const resolveNow = (hostedPrograms: HostedProgramsSettings) =>
    AgentProfiles.pipe(Effect.map((shipped) => resolveProfiles(shipped, hostedPrograms)));

  const changes = Stream.unwrap(
    Effect.gen(function* () {
      const updates = yield* settings.subscribeChanges;
      const current = yield* list.pipe(Effect.catch(() => shippedOnly));
      return Stream.concat(
        Stream.succeed(current),
        Stream.mapEffect(updates, (next) => resolveNow(next.hostedPrograms)),
      );
    }),
  ).pipe(
    Stream.changesWith(
      (before, after) =>
        before.length === after.length &&
        before.every(
          (resolved, index) =>
            resolved.revision === after[index]?.revision &&
            resolved.confirmed === after[index]?.confirmed,
        ),
    ),
  );

  const get = (id: HostedProgramProfileId) =>
    list.pipe(Effect.map((profiles) => profiles.find((resolved) => resolved.profile.id === id)));

  const isShipped = (id: HostedProgramProfileId) =>
    AgentProfiles.pipe(Effect.map((shipped) => shipped.some((profile) => profile.id === id)));

  const agentSave: HostedProgramProfiles["Service"]["agentSave"] = Effect.fn(
    "HostedProgramProfiles.agentSave",
  )(function* (draft) {
    if (yield* isShipped(draft.id)) {
      return yield* new HostedProgramProfileError({ reason: "shipped" });
    }
    const profile = yield* checkedProfile({ ...draft, origin: "agent" });
    yield* writeProfiles(settings, (current) => {
      const existing = current.profiles?.[draft.id];
      if (existing !== undefined && (existing.origin !== "agent" || isConfirmed(existing))) {
        return Effect.fail(new HostedProgramProfileError({ reason: "agentMayNot" }));
      }
      return Effect.succeed({
        profiles: { ...current.profiles, [draft.id]: profile },
        overrides: current.overrides ?? {},
        programs: current.programs,
      });
    });
    return { profile, revision: revisionOf(profile), confirmed: false };
  });

  const agentDelete: HostedProgramProfiles["Service"]["agentDelete"] = Effect.fn(
    "HostedProgramProfiles.agentDelete",
  )(function* (id) {
    if (yield* isShipped(id)) return yield* new HostedProgramProfileError({ reason: "shipped" });
    yield* writeProfiles(settings, (current) => {
      const existing = current.profiles?.[id];
      if (existing === undefined) {
        return Effect.fail(new HostedProgramProfileError({ reason: "unknown" }));
      }
      if (existing.origin !== "agent" || isConfirmed(existing)) {
        return Effect.fail(new HostedProgramProfileError({ reason: "agentMayNot" }));
      }
      return Effect.succeed({
        profiles: without(current.profiles ?? {}, id),
        overrides: current.overrides ?? {},
        programs: without(current.programs, id),
      });
    });
  });

  const reset: HostedProgramProfiles["Service"]["reset"] = Effect.fn("HostedProgramProfiles.reset")(
    function* (id) {
      if (!(yield* isShipped(id))) {
        return yield* new HostedProgramProfileError({ reason: "notShipped" });
      }
      yield* writeProfiles(settings, (current) =>
        Effect.succeed({
          profiles: current.profiles ?? {},
          overrides: without(current.overrides ?? {}, id),
          programs: current.programs,
        }),
      );
    },
  );

  const remove: HostedProgramProfiles["Service"]["delete"] = Effect.fn(
    "HostedProgramProfiles.delete",
  )(function* (id) {
    if (yield* isShipped(id)) return yield* new HostedProgramProfileError({ reason: "shipped" });
    yield* writeProfiles(settings, (current) =>
      current.profiles?.[id] === undefined
        ? Effect.fail(new HostedProgramProfileError({ reason: "unknown" }))
        : Effect.succeed({
            profiles: without(current.profiles ?? {}, id),
            overrides: current.overrides ?? {},
            // Its "Allow agents" goes with it: a new profile under the id starts off.
            programs: without(current.programs, id),
          }),
    );
  });

  return HostedProgramProfiles.of({
    list,
    changes,
    get,
    agentSave,
    agentDelete,
    reset,
    delete: remove,
  });
});

export const layer = Layer.effect(HostedProgramProfiles, make);
