import { BLENDER_PROFILE_ID, HostedProgramUnknownProfileError } from "@t3tools/contracts";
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

/** Blender's is the one profile this build hosts: a request for any other names none here. */
export const forProfile = <A, E, R>(profile: string, effect: Effect.Effect<A, E, R>) =>
  profile === BLENDER_PROFILE_ID
    ? effect
    : Effect.fail(new HostedProgramUnknownProfileError({ profile }));

export const streamForProfile = <A, E, R>(profile: string, stream: Stream.Stream<A, E, R>) =>
  profile === BLENDER_PROFILE_ID
    ? stream
    : Stream.fail(new HostedProgramUnknownProfileError({ profile }));
