import {
  BLENDER_PROFILE_ID,
  type HostedProgramLaunchPreview,
  type HostedProgramLaunchValue,
  type HostedProgramListing,
  type HostedProgramProfile,
  type HostedProgramProfileOverride,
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
import {
  hookArguments,
  launchParts,
  markLaunchValue as mark,
  programCommand,
} from "./programProfile.ts";

const launchValue = (value: HostedProgramLaunchValue) => ({ value });

/**
 * What a launch of a profile without Blender's extension runs, as `programHelperArguments`
 * builds it after the helper's own options, and the variables the server and the helper set.
 */
const programLaunchPreview = (profile: HostedProgramProfile): HostedProgramLaunchPreview => {
  const opened =
    profile.project.kind === "folder" ? { folder: mark("folder") } : { file: mark("file") };
  const argv = [
    ...programCommand(profile, mark("program"), { ...opened, instanceId: mark("instanceId") }),
    ...hookArguments(profile, {}),
  ];
  const display = profile.launch.display;
  return {
    command: argv.map((arg) => ({ parts: launchParts(arg) })),
    env: [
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
 * A profile as Settings lists it, with what it runs. Blender's MCP is the one setup's
 * `readiness` resolved, as sessions launch it.
 */
export const profileListing = (
  {
    profile,
    revision,
    confirmed,
    override,
  }: {
    readonly profile: HostedProgramProfile;
    readonly revision: string;
    readonly confirmed: boolean;
    readonly override?: HostedProgramProfileOverride;
  },
  readiness: HostedBlenderReadiness | null,
): HostedProgramListing => ({
  profile,
  revision,
  confirmed,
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
    : { launch: programLaunchPreview(profile) }),
});

export const profileListings = (
  profiles: ReadonlyArray<Parameters<typeof profileListing>[0]>,
  readiness: HostedBlenderReadiness | null,
) => profiles.map((resolved) => profileListing(resolved, readiness));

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

/** Blender's is the one profile this build hosts: a request for any other names none here. */
export const forProfile = <A, E, R>(profile: string, effect: Effect.Effect<A, E, R>) =>
  profile === BLENDER_PROFILE_ID
    ? effect
    : Effect.fail(new HostedProgramUnknownProfileError({ profile }));

export const streamForProfile = <A, E, R>(profile: string, stream: Stream.Stream<A, E, R>) =>
  profile === BLENDER_PROFILE_ID
    ? stream
    : Stream.fail(new HostedProgramUnknownProfileError({ profile }));
