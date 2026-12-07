import {
  BLENDER_PROFILE_ID,
  type HostedBlenderRunningList,
  type HostedProgramProfile,
  HostedProgramUnknownProfileError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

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

/**
 * The profiles agents may open by id, as they are now. Profiles people and agents add, change or
 * remove are `set` here; whatever follows `changes` sees each, the current list first.
 */
export interface ProfileStore {
  readonly current: Effect.Effect<ReadonlyArray<HostedProgramProfile>>;
  readonly changes: Stream.Stream<ReadonlyArray<HostedProgramProfile>>;
  readonly set: (profiles: ReadonlyArray<HostedProgramProfile>) => Effect.Effect<void>;
}

/** A store that never changes, for a server or test that hosts a fixed list. */
export const fixedProfiles = (profiles: ReadonlyArray<HostedProgramProfile>): ProfileStore => ({
  current: Effect.succeed(profiles),
  changes: Stream.make(profiles),
  set: () => Effect.die("This server's hosted program profiles are fixed."),
});

export const AgentProfiles = Context.Reference<ProfileStore>(
  "t3/hostedBlender/profileRoute/AgentProfiles",
  { defaultValue: () => fixedProfiles(SHIPPED_PROFILES) },
);

/** A store that changes as `set` says, starting from the shipped profiles. */
export const layerAgentProfiles = (
  initial: ReadonlyArray<HostedProgramProfile> = SHIPPED_PROFILES,
) =>
  Layer.effect(
    AgentProfiles,
    SubscriptionRef.make(initial).pipe(
      Effect.map((ref): ProfileStore => ({
        current: SubscriptionRef.get(ref),
        changes: SubscriptionRef.changes(ref),
        set: (profiles) => SubscriptionRef.set(ref, profiles),
      })),
    ),
  );

/**
 * The person approved the profile's exact MCP command and environment, so T3 may run it. User
 * profiles' confirmation replaces this body; until a confirmation records the MCP command, only
 * shipped profiles count.
 */
const mcpConfirmed = (profile: HostedProgramProfile) => profile.origin === "shipped";

/** The profile's MCP, while T3 may run it. */
export const confirmedMcp = (profile: HostedProgramProfile) =>
  profile.mcp !== undefined && mcpConfirmed(profile) ? profile.mcp : undefined;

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
