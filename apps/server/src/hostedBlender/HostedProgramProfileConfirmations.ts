import {
  type HostedProgramProfile,
  type HostedProgramProfileDraft,
  HostedProgramProfileError,
  type HostedProgramProfileId,
  type HostedProgramProfileOverride,
  type HostedProgramProfileRevision,
  HostedProgramProfileShippedError,
  HostedProgramUnknownProfileError,
  hostedProgramBuiltIn,
  withProfileOverride,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSettings from "../serverSettings.ts";
import {
  checkedProfile,
  HostedProgramProfiles,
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

/**
 * What only a person does to a profile, each confirming what it runs: saving one in Settings,
 * overriding a shipped one, and approving one an agent made. Only the WebSocket RPC layer is
 * given this service, so nothing an agent reaches can yield it; agents read profiles and save
 * unconfirmed ones through `HostedProgramProfiles`.
 */
export class HostedProgramProfileConfirmations extends Context.Service<
  HostedProgramProfileConfirmations,
  {
    readonly save: (
      draft: HostedProgramProfileDraft,
    ) => Effect.Effect<ResolvedProfile, PersonChangeError>;
    readonly override: (
      id: HostedProgramProfileId,
      override: HostedProgramProfileOverride,
    ) => Effect.Effect<ResolvedProfile, PersonChangeError>;
    /**
     * Refused with `changed` unless `revision` is the profile's as it stands and `program` what
     * its `find` resolves to now (undefined: none).
     */
    readonly confirm: (
      id: HostedProgramProfileId,
      revision: HostedProgramProfileRevision,
      program: string | undefined,
    ) => Effect.Effect<ResolvedProfile, PersonChangeError>;
  }
>()("t3/hostedBlender/HostedProgramProfileConfirmations") {}

/** The profile with a person's approval of this revision, `find` resolving to `program`. */
const approved = (
  profile: HostedProgramProfile,
  at: string,
  program: string | undefined,
): HostedProgramProfile => {
  const { confirmed: _earlier, ...rest } = profile;
  return {
    ...rest,
    confirmed: {
      at,
      revision: revisionOf(profile),
      ...(program === undefined ? {} : { program }),
    },
  };
};

const isEmpty = (override: HostedProgramProfileOverride) =>
  Object.values(override).every((value) => value === undefined);

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const profiles = yield* HostedProgramProfiles;
  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const save: HostedProgramProfileConfirmations["Service"]["save"] = Effect.fn(
    "HostedProgramProfileConfirmations.save",
  )(function* (draft) {
    if ((yield* shippedProfile(draft.id)) !== undefined) {
      return yield* new HostedProgramProfileShippedError({ profile: draft.id });
    }
    const at = yield* now;
    const written = yield* writeProfiles(settings, (current) =>
      Effect.gen(function* () {
        // An agent's profile stays the agent's, now one a person stands behind.
        const earlier = current.profiles?.[draft.id];
        const profile = yield* checkedProfile({
          ...draft,
          origin: earlier?.origin === "agent" ? "agent" : "user",
          ...(earlier?.madeBy === undefined ? {} : { madeBy: earlier.madeBy }),
        });
        return {
          profiles: {
            ...current.profiles,
            [draft.id]: approved(profile, at, yield* findProgram(profile)),
          },
        };
      }),
    );
    return yield* writtenProfile(written, draft.id);
  });

  const override: HostedProgramProfileConfirmations["Service"]["override"] = Effect.fn(
    "HostedProgramProfileConfirmations.override",
  )(function* (id, fields) {
    const shipped = yield* shippedProfile(id);
    if (shipped === undefined) {
      return yield* new HostedProgramProfileError({ reason: "notShipped" });
    }
    if (hostedProgramBuiltIn(shipped)) {
      return yield* new HostedProgramProfileError({ reason: "builtIn" });
    }
    yield* checkedProfile(withProfileOverride(shipped, fields));
    yield* writeProfiles(settings, (current) => {
      const others = Object.fromEntries(
        Object.entries(current.overrides ?? {}).filter(([key]) => key !== id),
      );
      // Nothing changed is no override: the profile follows T3's updates whole again.
      return Effect.succeed({ overrides: isEmpty(fields) ? others : { ...others, [id]: fields } });
    });
    const resolved = yield* profiles
      .get(id)
      .pipe(
        Effect.mapError((cause) => new HostedProgramProfileError({ reason: "notSaved", cause })),
      );
    return resolved === undefined
      ? yield* new HostedProgramUnknownProfileError({ profile: id })
      : resolved;
  });

  const confirm: HostedProgramProfileConfirmations["Service"]["confirm"] = Effect.fn(
    "HostedProgramProfileConfirmations.confirm",
  )(function* (id, revision, program) {
    if ((yield* shippedProfile(id)) !== undefined) {
      return yield* new HostedProgramProfileShippedError({ profile: id });
    }
    const at = yield* now;
    const written = yield* writeProfiles(settings, (current) =>
      Effect.gen(function* () {
        const existing = current.profiles?.[id];
        if (existing === undefined) {
          return yield* new HostedProgramUnknownProfileError({ profile: id });
        }
        // What the person read is what they approve: the profile, and the program `find`
        // resolved to. A change to either since asks them again.
        if (revisionOf(existing) !== revision || (yield* findProgram(existing)) !== program) {
          return yield* new HostedProgramProfileError({ reason: "changed" });
        }
        return { profiles: { ...current.profiles, [id]: approved(existing, at, program) } };
      }),
    );
    return yield* writtenProfile(written, id);
  });

  return HostedProgramProfileConfirmations.of({ save, override, confirm });
});

export const layer = Layer.effect(HostedProgramProfileConfirmations, make);
