import { type HostedBlenderRunningList } from "@t3tools/contracts/hostedBlender";
import {
  BLENDER_PROFILE_ID,
  type HostedProgramLaunchPreview,
  type HostedProgramLaunchValue,
  type HostedProgramListing,
  type HostedProgramMcpPreview,
  type HostedProgramProfile,
  HostedProgramUnknownProfileError,
} from "@t3tools/contracts/hostedProgram";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { launchPreview } from "./BlenderLaunch.ts";
import { mcpPreview } from "./blenderMcpStdio.ts";
import { BLENDER_PROFILE } from "./blenderProfile.ts";
import { FREECAD_PROFILE } from "./freecadProfile.ts";
import { hasBlenderExtension } from "./blenderHook.ts";
import { CONTROL_SOCKET_ENV } from "./controlHook.ts";
import type { HostedBlenderReadiness } from "./HostedBlenderSetup.ts";
import { TOUCHDESIGNER_PROFILE } from "./touchDesignerProfile.ts";
import { LAUNCH_SIZE } from "./helperLaunch.ts";
import { WINE_DESKTOP_ENV, WINE_FIT_ENV, wineLaunchOf } from "./wineDesktop.ts";
import { revisionOf } from "./profileConfirmation.ts";
import type { ResolvedProfile } from "./HostedProgramProfiles.ts";
import {
  fillPlaceholders,
  launchParts,
  markLaunchValue as mark,
  profileVariables,
  programHelperArguments,
} from "./programProfile.ts";

const launchValue = (value: HostedProgramLaunchValue) => ({ value });

/** The person's sound sockets the helper finds and hands a program with audio on. */
export interface SoundSockets {
  readonly pipewire: boolean;
  readonly pulse: boolean;
}

/** Which of the person's sound sockets in `runtimeDir` the helper would find now. */
export const soundSocketsIn = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  runtimeDir: string | undefined,
): Effect.Effect<SoundSockets> => {
  if (runtimeDir === undefined || runtimeDir === "") {
    return Effect.succeed({ pipewire: false, pulse: false });
  }
  const exists = (name: string) =>
    fileSystem.exists(path.join(runtimeDir, name)).pipe(Effect.orElseSucceed(() => false));
  return Effect.all({ pipewire: exists("pipewire-0"), pulse: exists("pulse/native") });
};

/**
 * What a launch of a profile without Blender's extension runs: the argv `programHelperArguments`
 * hands the helper after its own options, the profile's own variables as it passes them, and the
 * variables the server and the helper set after them.
 */
const programLaunchPreview = (
  profile: HostedProgramProfile,
  sound: SoundSockets,
  /** The program the profile's `find` located, when it located one. */
  located: string | undefined,
): HostedProgramLaunchPreview => {
  const wineDesktop = mark("wineDesktop");
  const wineFit = mark("wineFit");
  const launch = {
    stateDir: mark("privateRuntime"),
    privateTemp: mark("privateTemp"),
    threadTemp: mark("threadTemp"),
    program: mark("program"),
    ...(profile.project.kind === "folder" ? { folder: mark("folder") } : { file: mark("file") }),
    instanceId: mark("instanceId"),
    ...LAUNCH_SIZE,
    // The argv shows the located program as a value, so only the profile's own command says
    // whether T3 starts Wine in the desktop itself: one that `find` alone found Wine for shows
    // the desktop's variable without `explorer`.
    ...(wineLaunchOf(profile, located).ownDesktop
      ? { wineDesktop: { name: wineDesktop, value: wineDesktop }, wineFit }
      : {}),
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
      ...(launch.wineDesktop === undefined
        ? []
        : [
            { name: WINE_DESKTOP_ENV, parts: [launchValue("wineDesktop")] },
            { name: WINE_FIT_ENV, parts: [launchValue("wineFit")] },
          ]),
      ...(profile.hook === undefined
        ? []
        : [{ name: CONTROL_SOCKET_ENV, parts: [launchValue("controlSocket")] }]),
      { name: "XDG_RUNTIME_DIR", parts: [launchValue("privateRuntime")] },
      { name: "TMPDIR", parts: [launchValue("privateTemp")] },
      ...(display === "x11"
        ? [{ name: "XDG_SESSION_TYPE", parts: ["x11"] }]
        : [{ name: "WAYLAND_DISPLAY", parts: [launchValue("waylandDisplay")] }]),
      ...(display === "wayland" ? [] : [{ name: "DISPLAY", parts: [launchValue("x11Display")] }]),
      // The helper sets each only for a socket it finds in the person's runtime directory.
      ...(profile.launch.audio && sound.pipewire
        ? [{ name: "PIPEWIRE_REMOTE", parts: [launchValue("pipewire")] }]
        : []),
      ...(profile.launch.audio && sound.pulse
        ? [{ name: "PULSE_SERVER", parts: [launchValue("pulse")] }]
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
    | "profile"
    | "revision"
    | "confirmed"
    | "program"
    | "changedSinceConfirmed"
    | "override"
    | "tested"
    | "setupThread"
  >,
  readiness: HostedBlenderReadiness | null,
  sound: SoundSockets,
): HostedProgramListing => {
  const { profile, revision, confirmed, program, changedSinceConfirmed, override } = resolved;
  return {
    profile,
    revision,
    confirmed,
    ...(program === undefined ? {} : { program }),
    ...(changedSinceConfirmed ? { changedSinceConfirmed } : {}),
    ...(override === undefined ? {} : { override }),
    ...(resolved.tested === undefined ? {} : { tested: resolved.tested }),
    ...(resolved.setupThread === undefined ? {} : { setupThread: resolved.setupThread }),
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
          launch: programLaunchPreview(profile, sound, program),
          ...(profile.mcp === undefined ? {} : { mcp: profileMcpPreview(profile.mcp) }),
        }),
  };
};

const SHIPPED_PROFILES: ReadonlyArray<HostedProgramProfile> = [
  BLENDER_PROFILE,
  TOUCHDESIGNER_PROFILE,
  FREECAD_PROFILE,
];

/**
 * The profiles this build ships, which people's and agents' own profiles join in settings, and
 * people's overrides change. `HostedProgramProfiles` reads them; agents read `AgentProfiles`.
 */
export const ShippedProfiles = Context.Reference<ReadonlyArray<HostedProgramProfile>>(
  "t3/hostedProgram/profileRoute/ShippedProfiles",
  { defaultValue: () => SHIPPED_PROFILES },
);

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
  "t3/hostedProgram/profileRoute/AgentProfiles",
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
 * T3 ships it, or a person approved this exact revision, MCP command, environment and tools
 * included. Whether `find` still resolves to the approved program needs a host lookup, so
 * `HostedProgramProfiles` gives agents a profile's MCP only while it is confirmed.
 */
const mcpConfirmed = (profile: HostedProgramProfile) =>
  profile.origin === "shipped" || profile.confirmed?.revision === revisionOf(profile);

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
 * Requests that use Blender's own features (masters, views, hits, the Timeline, held copies)
 * take only Blender's profile. Quit, Reopen and Discard act on what a thread already runs or
 * kept, so ws.ts passes any profile to them.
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
