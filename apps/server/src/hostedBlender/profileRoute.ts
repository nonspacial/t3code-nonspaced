import {
  BLENDER_PROFILE_ID,
  type HostedBlenderRunningList,
  type HostedProgramProfile,
  HostedProgramUnknownProfileError,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import { launchPreview, type SoundSockets } from "./BlenderLaunch.ts";
import { mcpPreview } from "./blenderMcpStdio.ts";
import { BLENDER_PROFILE } from "./blenderProfile.ts";
import type { HostedBlenderReadiness } from "./HostedBlenderSetup.ts";
import { TOUCHDESIGNER_PROFILE } from "./touchDesignerProfile.ts";

/** Which of the person's sound sockets the helper would find now, as it looks for them. */
export const soundSockets = Effect.fn("profileRoute.soundSockets")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runtime = (yield* HostProcess.Environment).XDG_RUNTIME_DIR;
  if (runtime === undefined || runtime === "") return { pipewire: false, pulse: false };
  const exists = (name: string) =>
    fileSystem.exists(path.join(runtime, name)).pipe(Effect.orElseSucceed(() => false));
  return { pipewire: yield* exists("pipewire-0"), pulse: yield* exists("pulse/native") };
});

/**
 * The profiles this build ships, in the order Settings lists them, with what each runs. Blender's
 * MCP is the one setup's `readiness` resolved, as sessions launch it.
 */
export const shippedProfiles = (readiness: HostedBlenderReadiness | null, sound: SoundSockets) => [
  {
    profile: BLENDER_PROFILE,
    launch: launchPreview(BLENDER_PROFILE, sound),
    mcp: mcpPreview(
      readiness?.status === "ok" && readiness.blenderMcp !== null
        ? { command: readiness.blenderMcp, blenderPath: readiness.blender }
        : null,
    ),
  },
  { profile: TOUCHDESIGNER_PROFILE, launch: launchPreview(TOUCHDESIGNER_PROFILE, sound) },
];

const SHIPPED_PROFILES: ReadonlyArray<HostedProgramProfile> = [
  BLENDER_PROFILE,
  TOUCHDESIGNER_PROFILE,
];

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

/** A profile a person may open from a client: one of those agents may open by id. */
export const openableProfile = Effect.fn("profileRoute.openableProfile")(function* (id: string) {
  const profile = (yield* AgentProfiles).find((candidate) => candidate.id === id);
  if (profile === undefined) return yield* new HostedProgramUnknownProfileError({ profile: id });
  return profile;
});

/**
 * Requests that use Blender's own features (masters, views, hits, the Timeline, held copies)
 * take only Blender's profile. Opening takes any `openableProfile`; Quit, Reopen and Discard act
 * on what a thread already runs or kept, so ws.ts passes any profile to them.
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
