import {
  BLENDER_PROFILE_ID,
  type HostedBlenderRunningList,
  type HostedProgramLaunchPreview,
  type HostedProgramLaunchValue,
  type HostedProgramProfile,
  HostedProgramUnknownProfileError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { launchPreview } from "./BlenderLaunch.ts";
import { mcpPreview } from "./blenderMcpStdio.ts";
import { BLENDER_PROFILE } from "./blenderProfile.ts";
import { CONTROL_SOCKET_ENV } from "./controlHook.ts";
import type { HostedBlenderReadiness } from "./HostedBlenderSetup.ts";
import {
  fillPlaceholders,
  hookArguments,
  launchParts,
  markLaunchValue as mark,
  programCommand,
} from "./programProfile.ts";
import { TOUCHDESIGNER_PROFILE } from "./touchDesignerProfile.ts";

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
      ...Object.entries(profile.launch.env ?? {}).map(([name, value]) => ({
        name,
        parts: launchParts(fillPlaceholders(value, { instanceId: mark("instanceId") })),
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
  { profile: TOUCHDESIGNER_PROFILE, launch: programLaunchPreview(TOUCHDESIGNER_PROFILE) },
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
export const openableProfile = (id: string) =>
  Effect.flatMap(AgentProfiles, (profiles) => {
    const profile = profiles.find((candidate) => candidate.id === id);
    return profile === undefined
      ? Effect.fail(new HostedProgramUnknownProfileError({ profile: id }))
      : Effect.succeed(profile);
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
