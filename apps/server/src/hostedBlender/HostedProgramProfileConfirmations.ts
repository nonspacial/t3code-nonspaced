import {
  HostedProgramProfile,
  type HostedProgramProfileDraft,
  HostedProgramProfileError,
  type HostedProgramProfileId,
  type HostedProgramProfileOverride,
  hostedProgramBuiltIn,
  withProfileOverride,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerSettings from "../serverSettings.ts";
import { checkedProfile, type ResolvedProfile, writeProfiles } from "./HostedProgramProfiles.ts";
import { revisionOf } from "./profileConfirmation.ts";
import { AgentProfiles } from "./profileRoute.ts";

/**
 * What only a person does to a profile, each confirming what it runs: saving one in Settings,
 * overriding a shipped one, and approving one an agent made. Only the client RPC a person's
 * session calls may import this (t3code/no-profile-confirmation-writes); agents read profiles and
 * save unconfirmed ones through `HostedProgramProfiles`.
 */
export class HostedProgramProfileConfirmations extends Context.Service<
  HostedProgramProfileConfirmations,
  {
    readonly save: (
      draft: HostedProgramProfileDraft,
    ) => Effect.Effect<ResolvedProfile, HostedProgramProfileError>;
    readonly override: (
      id: HostedProgramProfileId,
      override: HostedProgramProfileOverride,
    ) => Effect.Effect<ResolvedProfile, HostedProgramProfileError>;
    /** Refused with `changed` unless `revision` is the profile's as it stands. */
    readonly confirm: (
      id: HostedProgramProfileId,
      revision: string,
    ) => Effect.Effect<ResolvedProfile, HostedProgramProfileError>;
  }
>()("t3/hostedBlender/HostedProgramProfileConfirmations") {}

/** The profile with a person's approval of exactly what it runs now. */
const approved = (profile: HostedProgramProfile, at: string): HostedProgramProfile => {
  const { confirmed: _earlier, ...rest } = profile;
  return {
    ...rest,
    confirmed: {
      command: profile.launch.command,
      env: profile.launch.env ?? {},
      at,
      revision: revisionOf(profile),
    },
  };
};

const decodeProfile = Schema.decodeUnknownEffect(HostedProgramProfile);

const isEmpty = (override: HostedProgramProfileOverride) =>
  Object.values(override).every((value) => value === undefined);

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const shippedProfile = (id: HostedProgramProfileId) =>
    AgentProfiles.pipe(Effect.map((shipped) => shipped.find((profile) => profile.id === id)));

  const save: HostedProgramProfileConfirmations["Service"]["save"] = Effect.fn(
    "HostedProgramProfileConfirmations.save",
  )(function* (draft) {
    if ((yield* shippedProfile(draft.id)) !== undefined) {
      return yield* new HostedProgramProfileError({ reason: "shipped" });
    }
    const at = yield* now;
    let saved: HostedProgramProfile | undefined;
    yield* writeProfiles(settings, (current) =>
      Effect.gen(function* () {
        // An agent's profile stays the agent's, now one a person stands behind.
        const origin = current.profiles?.[draft.id]?.origin === "agent" ? "agent" : "user";
        saved = approved(yield* checkedProfile({ ...draft, origin }), at);
        return {
          profiles: { ...current.profiles, [draft.id]: saved },
          overrides: current.overrides ?? {},
          programs: current.programs,
        };
      }),
    );
    return { profile: saved!, revision: revisionOf(saved!), confirmed: true };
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
    const merged = yield* decodeProfile(withProfileOverride(shipped, fields)).pipe(
      Effect.mapError(
        (cause) => new HostedProgramProfileError({ reason: "invalid", detail: cause.message }),
      ),
    );
    yield* writeProfiles(settings, (current) => {
      const { [id]: _earlier, ...others } = current.overrides ?? {};
      return Effect.succeed({
        profiles: current.profiles ?? {},
        // Nothing changed is no override: the profile follows T3's updates whole again.
        overrides: isEmpty(fields) ? others : { ...others, [id]: fields },
        programs: current.programs,
      });
    });
    return {
      profile: merged,
      revision: revisionOf(merged),
      confirmed: true,
      ...(isEmpty(fields) ? {} : { override: fields }),
    };
  });

  const confirm: HostedProgramProfileConfirmations["Service"]["confirm"] = Effect.fn(
    "HostedProgramProfileConfirmations.confirm",
  )(function* (id, revision) {
    const shipped = yield* shippedProfile(id);
    if (shipped !== undefined) {
      return yield* new HostedProgramProfileError({ reason: "shipped" });
    }
    const at = yield* now;
    let confirmed: HostedProgramProfile | undefined;
    yield* writeProfiles(settings, (current) => {
      const existing = current.profiles?.[id];
      if (existing === undefined) {
        return Effect.fail(new HostedProgramProfileError({ reason: "unknown" }));
      }
      // What the person read is what they approve; a change since asks them again.
      if (revisionOf(existing) !== revision) {
        return Effect.fail(new HostedProgramProfileError({ reason: "changed" }));
      }
      confirmed = approved(existing, at);
      return Effect.succeed({
        profiles: { ...current.profiles, [id]: confirmed },
        overrides: current.overrides ?? {},
        programs: current.programs,
      });
    });
    return { profile: confirmed!, revision, confirmed: true };
  });

  return HostedProgramProfileConfirmations.of({ save, override, confirm });
});

export const layer = Layer.effect(HostedProgramProfileConfirmations, make);
