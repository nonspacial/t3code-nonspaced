import {
  BLENDER_PROFILE_ID,
  type HostedBlenderRunningList,
  HostedProgramUnknownProfileError,
} from "@t3tools/contracts";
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

/**
 * Requests that start a program or use Blender's own features (opening, masters, views, hits,
 * the Timeline, held copies) take only Blender's profile: a client can't open another profile
 * yet. Quit, Reopen and Discard act on what a thread already runs or kept, so ws.ts passes any
 * profile to them.
 */
export const forProfile = <A, E, R>(profile: string, effect: Effect.Effect<A, E, R>) =>
  profile === BLENDER_PROFILE_ID
    ? effect
    : Effect.fail(new HostedProgramUnknownProfileError({ profile }));

/** Running programs of one profile: a row with no program is Blender's. */
export const runningOf = <E, R>(
  running: Stream.Stream<HostedBlenderRunningList, E, R>,
  profile: string,
) =>
  running.pipe(
    Stream.map((rows) => rows.filter((row) => (row.program?.id ?? BLENDER_PROFILE_ID) === profile)),
    Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
  );

export const streamForProfile = <A, E, R>(profile: string, stream: Stream.Stream<A, E, R>) =>
  profile === BLENDER_PROFILE_ID
    ? stream
    : Stream.fail(new HostedProgramUnknownProfileError({ profile }));
