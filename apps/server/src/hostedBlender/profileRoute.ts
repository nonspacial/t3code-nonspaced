import {
  BLENDER_PROFILE_ID,
  type HostedProgramProfile,
  HostedProgramUnknownProfileError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { launchPreview } from "./BlenderLaunch.ts";
import { mcpPreview } from "./blenderMcpStdio.ts";
import { BLENDER_PROFILE } from "./blenderProfile.ts";
import type { HostedBlenderReadiness } from "./HostedBlenderSetup.ts";

/**
 * The profiles this build ships, in the order Settings lists them, with what each runs. Blender's
 * MCP is the one setup's `readiness` resolved, as sessions launch it.
 */
export const shippedProfiles = (readiness: HostedBlenderReadiness | null) => [
  {
    profile: BLENDER_PROFILE,
    launch: launchPreview(BLENDER_PROFILE),
    mcp: mcpPreview(
      readiness?.status === "ok" && readiness.blenderMcp !== null
        ? { command: readiness.blenderMcp, blenderPath: readiness.blender }
        : null,
    ),
  },
];

const SHIPPED_PROFILES: ReadonlyArray<HostedProgramProfile> = [BLENDER_PROFILE];

/** The profiles agents may open by id: the shipped ones until people and agents can add more. */
export const AgentProfiles = Context.Reference<ReadonlyArray<HostedProgramProfile>>(
  "t3/hostedBlender/profileRoute/AgentProfiles",
  { defaultValue: () => SHIPPED_PROFILES },
);

/**
 * What an agent given hosted programs reads: the generic section, then each shipped profile's
 * own text, each a section of its own (Codex caps each entry's size).
 */
export const hostedProgramInstructions = (generic: string): ReadonlyArray<string> => [
  generic,
  ...SHIPPED_PROFILES.flatMap((profile) =>
    profile.agent === undefined ? [] : [profile.agent.instructions],
  ),
];

/** Blender's is the one profile this build hosts: a request for any other names none here. */
export const forProfile = <A, E, R>(profile: string, effect: Effect.Effect<A, E, R>) =>
  profile === BLENDER_PROFILE_ID
    ? effect
    : Effect.fail(new HostedProgramUnknownProfileError({ profile }));

export const streamForProfile = <A, E, R>(profile: string, stream: Stream.Stream<A, E, R>) =>
  profile === BLENDER_PROFILE_ID
    ? stream
    : Stream.fail(new HostedProgramUnknownProfileError({ profile }));
