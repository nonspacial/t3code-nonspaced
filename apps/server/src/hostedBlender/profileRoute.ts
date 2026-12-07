import {
  BLENDER_PROFILE_ID,
  type HostedBlenderRunningList,
  type HostedProgramLaunchPreview,
  type HostedProgramLaunchValue,
  type HostedProgramListing,
  type HostedProgramMcpPreview,
  type HostedProgramProfile,
  HostedProgramUnknownProfileError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { launchPreview } from "./BlenderLaunch.ts";
import { mcpPreview } from "./blenderMcpStdio.ts";
import { BLENDER_PROFILE } from "./blenderProfile.ts";
import { CONTROL_SOCKET_ENV, hasBlenderExtension } from "./controlHook.ts";
import type { HostedBlenderReadiness } from "./HostedBlenderSetup.ts";
import type { ResolvedProfile } from "./HostedProgramProfiles.ts";
import {
  fillPlaceholders,
  launchParts,
  markLaunchValue as mark,
  profileVariables,
  programHelperArguments,
} from "./programProfile.ts";

const launchValue = (value: HostedProgramLaunchValue) => ({ value });

/**
 * What a launch of a profile without Blender's extension runs: the argv `programHelperArguments`
 * hands the helper after its own options, the profile's own variables as it passes them, and the
 * variables the server and the helper set after them.
 */
const programLaunchPreview = (profile: HostedProgramProfile): HostedProgramLaunchPreview => {
  const launch = {
    stateDir: mark("privateRuntime"),
    privateTemp: mark("privateTemp"),
    program: mark("program"),
    ...(profile.project.kind === "folder" ? { folder: mark("folder") } : { file: mark("file") }),
    instanceId: mark("instanceId"),
    width: 0,
    height: 0,
  };
  const args = programHelperArguments(profile, launch);
  const display = profile.launch.display;
  return {
    command: args.slice(args.indexOf("--") + 1).map((arg) => ({ parts: launchParts(arg) })),
    env: [
      ...profileVariables(profile, launch).map(([name, value]) => ({
        name,
        parts: launchParts(value),
      })),
      { name: "T3_PROGRAM_PROFILE", parts: [profile.id] },
      { name: "T3_PROGRAM_INSTANCE_ID", parts: [launchValue("instanceId")] },
      ...(profile.hook === undefined
        ? []
        : [{ name: CONTROL_SOCKET_ENV, parts: [launchValue("controlSocket")] }]),
      { name: "XDG_RUNTIME_DIR", parts: [launchValue("privateRuntime")] },
      { name: "TMPDIR", parts: [launchValue("privateTemp")] },
      ...(display === "x11"
        ? [{ name: "XDG_SESSION_TYPE", parts: ["x11"] }]
        : [{ name: "WAYLAND_DISPLAY", parts: [launchValue("waylandDisplay")] }]),
      ...(display === "wayland" ? [] : [{ name: "DISPLAY", parts: [launchValue("x11Display")] }]),
      ...(profile.launch.audio
        ? [
            { name: "PIPEWIRE_REMOTE", parts: [launchValue("pipewire")] },
            { name: "PULSE_SERVER", parts: [launchValue("pulse")] },
          ]
        : []),
      { name: "LABWC_UPDATE_ACTIVATION_ENV", parts: ["0"] },
    ],
  };
};

/**
 * A made profile's MCP as its fields say, every value a session fills named. Unresolved: the
 * session registering it says which program runs.
 */
const profileMcpPreview = (
  mcp: NonNullable<HostedProgramProfile["mcp"]>,
): HostedProgramMcpPreview => {
  const values = {
    port: mark("port"),
    folder: mark("folder"),
    file: mark("file"),
    instanceId: mark("instanceId"),
  };
  return {
    command: mcp.command.map((arg) => ({ parts: launchParts(fillPlaceholders(arg, values)) })),
    env: Object.entries(mcp.env ?? {}).map(([name, value]) => ({
      name,
      parts: launchParts(fillPlaceholders(value, values)),
    })),
    resolved: false,
  };
};

/**
 * A profile as Settings lists it, with what it runs. Blender's MCP is the one setup's
 * `readiness` resolved, as sessions launch it.
 */
export const profileListing = (
  resolved: Pick<
    ResolvedProfile,
    "profile" | "revision" | "confirmed" | "program" | "changedSinceConfirmed" | "override"
  >,
  readiness: HostedBlenderReadiness | null,
): HostedProgramListing => {
  const { profile, revision, confirmed, program, changedSinceConfirmed, override } = resolved;
  return {
    profile,
    revision,
    confirmed,
    ...(program === undefined ? {} : { program }),
    ...(changedSinceConfirmed ? { changedSinceConfirmed } : {}),
    ...(override === undefined ? {} : { override }),
    ...(hasBlenderExtension(profile)
      ? {
          launch: launchPreview(profile),
          mcp: mcpPreview(
            readiness?.status === "ok" && readiness.blenderMcp !== null
              ? { command: readiness.blenderMcp, blenderPath: readiness.blender }
              : null,
          ),
        }
      : {
          launch: programLaunchPreview(profile),
          ...(profile.mcp === undefined ? {} : { mcp: profileMcpPreview(profile.mcp) }),
        }),
  };
};

const SHIPPED_PROFILES: ReadonlyArray<HostedProgramProfile> = [BLENDER_PROFILE];

/** The profiles this build ships, which people's and agents' own profiles join in settings. */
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
