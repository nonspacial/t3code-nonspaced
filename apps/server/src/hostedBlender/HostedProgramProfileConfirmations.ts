import {
  type HostedProgramConfirmation,
  type HostedProgramProfile,
  type HostedProgramProfileDraft,
  HostedProgramProfileError,
  type HostedProgramProfileId,
  type HostedProgramProfileOverride,
  type HostedProgramProfileRevision,
  HostedProgramProfileShippedError,
  HostedProgramUnknownProfileError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSettings from "../serverSettings.ts";
import {
  HostedProgramProfiles,
  overriddenProfile,
  personProfile,
  type ResolvedProfile,
  shippedProfile,
  writeProfiles,
  writtenProfile,
} from "./HostedProgramProfiles.ts";
import { findProgram, revisionOf } from "./profileConfirmation.ts";

type PersonChangeError =
  | HostedProgramProfileError
  | HostedProgramProfileShippedError
  | HostedProgramUnknownProfileError;

/** What the person read: the profile's revision and the program its `find` resolved to. */
export interface Reviewed {
  readonly revision: HostedProgramProfileRevision;
  readonly program: string | undefined;
}

/**
 * What only a person does to a profile, each confirming what it runs as they reviewed it: saving
 * one they wrote or edited, overriding a shipped one, and approving one an agent made. Only the
 * WebSocket RPC layer is given this service, so nothing an agent reaches can yield it; agents
 * read profiles and save unconfirmed ones through `HostedProgramProfiles`.
 */
export class HostedProgramProfileConfirmations extends Context.Service<
  HostedProgramProfileConfirmations,
  {
    readonly save: (
      draft: HostedProgramProfileDraft,
      reviewed: Reviewed,
    ) => Effect.Effect<ResolvedProfile, PersonChangeError>;
    readonly override: (
      id: HostedProgramProfileId,
      override: HostedProgramProfileOverride,
      reviewed: Reviewed,
    ) => Effect.Effect<ResolvedProfile, PersonChangeError>;
    /**
     * Approves a profile someone made, or a shipped one's override, as it stands. Refused with
     * `changed` unless `reviewed` is its revision and the program its `find` resolves to now.
     */
    readonly confirm: (
      id: HostedProgramProfileId,
      reviewed: Reviewed,
    ) => Effect.Effect<ResolvedProfile, PersonChangeError>;
  }
>()("t3/hostedBlender/HostedProgramProfileConfirmations") {}

/**
 * The person's approval of `profile` as they reviewed it, refused with `changed` when it, or the
 * program its `find` resolves to, is no longer what they read.
 */
const approval = Effect.fnUntraced(function* (
  profile: HostedProgramProfile,
  reviewed: Reviewed,
  at: string,
) {
  if (
    revisionOf(profile) !== reviewed.revision ||
    (yield* findProgram(profile)) !== reviewed.program
  ) {
    return yield* new HostedProgramProfileError({ reason: "changed" });
  }
  return {
    at,
    revision: reviewed.revision,
    ...(reviewed.program === undefined ? {} : { program: reviewed.program }),
  } satisfies HostedProgramConfirmation;
});

const withApproval = (profile: HostedProgramProfile, confirmed: HostedProgramConfirmation) => {
  const { confirmed: _earlier, ...rest } = profile;
  return { ...rest, confirmed };
};

const isEmpty = (override: HostedProgramProfileOverride) =>
  Object.values(override).every((value) => value === undefined);

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const profiles = yield* HostedProgramProfiles;
  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  /** The shipped profile `id` as it reads after a write. */
  const shippedNow = Effect.fnUntraced(function* (id: HostedProgramProfileId) {
    const resolved = yield* profiles
      .get(id)
      .pipe(
        Effect.mapError((cause) => new HostedProgramProfileError({ reason: "notSaved", cause })),
      );
    return resolved === undefined
      ? yield* new HostedProgramUnknownProfileError({ profile: id })
      : resolved;
  });

  const save: HostedProgramProfileConfirmations["Service"]["save"] = Effect.fn(
    "HostedProgramProfileConfirmations.save",
  )(function* (draft, reviewed) {
    if ((yield* shippedProfile(draft.id)) !== undefined) {
      return yield* new HostedProgramProfileShippedError({ profile: draft.id });
    }
    const at = yield* now;
    const written = yield* writeProfiles(settings, (current) =>
      Effect.gen(function* () {
        const profile = yield* personProfile(draft, current);
        const confirmed = yield* approval(profile, reviewed, at);
        return { profiles: { ...current.profiles, [draft.id]: withApproval(profile, confirmed) } };
      }),
    );
    return yield* writtenProfile(written, draft.id);
  });

  const override: HostedProgramProfileConfirmations["Service"]["override"] = Effect.fn(
    "HostedProgramProfileConfirmations.override",
  )(function* (id, fields, reviewed) {
    const merged = yield* overriddenProfile(id, fields);
    const at = yield* now;
    yield* writeProfiles(settings, (current) =>
      Effect.gen(function* () {
        const others = Object.fromEntries(
          Object.entries(current.overrides ?? {}).filter(([key]) => key !== id),
        );
        // Nothing changed is no override: the profile is T3's again, whole and as it ships.
        if (isEmpty(fields)) return { overrides: others };
        const confirmed = yield* approval(merged, reviewed, at);
        return { overrides: { ...others, [id]: { fields, confirmed } } };
      }),
    );
    return yield* shippedNow(id);
  });

  const confirm: HostedProgramProfileConfirmations["Service"]["confirm"] = Effect.fn(
    "HostedProgramProfileConfirmations.confirm",
  )(function* (id, reviewed) {
    const at = yield* now;
    if ((yield* shippedProfile(id)) !== undefined) {
      // A shipped profile is T3's until a person overrides it; then its override is approved.
      yield* writeProfiles(settings, (current) =>
        Effect.gen(function* () {
          const stored = current.overrides?.[id];
          if (stored === undefined) {
            return yield* new HostedProgramProfileShippedError({ profile: id });
          }
          const confirmed = yield* approval(
            yield* overriddenProfile(id, stored.fields),
            reviewed,
            at,
          );
          return { overrides: { ...current.overrides, [id]: { ...stored, confirmed } } };
        }),
      );
      return yield* shippedNow(id);
    }
    const written = yield* writeProfiles(settings, (current) =>
      Effect.gen(function* () {
        const existing = current.profiles?.[id];
        if (existing === undefined) {
          return yield* new HostedProgramUnknownProfileError({ profile: id });
        }
        const confirmed = yield* approval(existing, reviewed, at);
        return { profiles: { ...current.profiles, [id]: withApproval(existing, confirmed) } };
      }),
    );
    return yield* writtenProfile(written, id);
  });

  return HostedProgramProfileConfirmations.of({ save, override, confirm });
});

export const layer = Layer.effect(HostedProgramProfileConfirmations, make);
