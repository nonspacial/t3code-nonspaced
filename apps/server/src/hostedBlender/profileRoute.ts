import { BLENDER_PROFILE_ID, HostedProgramUnknownProfileError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { launchPreview } from "./BlenderLaunch.ts";
import { BLENDER_PROFILE } from "./blenderProfile.ts";

/** The profiles this build ships, in the order Settings lists them, with what each runs. */
export const SHIPPED_PROFILES = [BLENDER_PROFILE].map((profile) => ({
  profile,
  launch: launchPreview(profile),
}));

/** Blender's is the one profile this build hosts: a request for any other names none here. */
export const forProfile = <A, E, R>(profile: string, effect: Effect.Effect<A, E, R>) =>
  profile === BLENDER_PROFILE_ID
    ? effect
    : Effect.fail(new HostedProgramUnknownProfileError({ profile }));

export const streamForProfile = <A, E, R>(profile: string, stream: Stream.Stream<A, E, R>) =>
  profile === BLENDER_PROFILE_ID
    ? stream
    : Stream.fail(new HostedProgramUnknownProfileError({ profile }));
