import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";

/**
 * A profile comes from people and agents as well as T3, so a field this build doesn't know is
 * refused rather than dropped: it may be a setting the person expects to take effect. Refused by
 * the schema itself, whatever parse options a caller decodes with.
 */
const closed = <Fields extends Schema.Struct.Fields>(fields: Fields) => {
  const known = new Set(Object.keys(fields));
  return Schema.StructWithRest(Schema.Struct(fields), [
    Schema.Record(
      Schema.String.check(Schema.makeFilter((key: string) => !known.has(key))),
      Schema.Unknown.check(Schema.makeFilter(() => false, { message: "Unknown field" })),
    ),
  ]);
};

/** Also names its registered MCP servers, `<id>-hosted` and `<id>-master`. */
export const HostedProgramProfileId = TrimmedNonEmptyString.check(
  Schema.isPattern(/^[a-z][a-z0-9-]*$/),
);
export type HostedProgramProfileId = typeof HostedProgramProfileId.Type;

/** Blender's shipped profile: what `hostedBlender.*`, the old stream route and old records mean. */
export const BLENDER_PROFILE_ID = "blender";

/** TouchDesigner's shipped profile, which shares the person's own Wine prefix. */
export const TOUCHDESIGNER_PROFILE_ID = "touchdesigner";

/**
 * A program's last few lines of output as it exited, which usually say why its start failed.
 * Absent when it printed nothing.
 */
export const HostedProgramLastOutput = Schema.optional(Schema.Array(Schema.String));

/** FreeCAD's shipped profile. */
export const FREECAD_PROFILE_ID = "freecad";

/** Viewers of every profile's program, under `<profile>/`. */
export const HOSTED_PROGRAM_STREAM_PATH = "/api/hosted-program-stream";
export const hostedProgramStreamPath = (profile: HostedProgramProfileId) =>
  `${HOSTED_PROGRAM_STREAM_PATH}/${profile}`;

export class HostedProgramUnknownProfileError extends Schema.TaggedError<HostedProgramUnknownProfileError>()(
  "HostedProgramUnknownProfileError",
  { profile: Schema.String },
) {
  override get message(): string {
    return `This host has no hosted program profile "${this.profile}".`;
  }
}

/**
 * An argv element, never a shell line. `{file}`, `{folder}`, `{port}` and `{instanceId}` are
 * filled in per element at launch, and `{plugin}` in a shipped profile's hook arguments.
 */
const Argv = Schema.NonEmptyArray(Schema.String);
const Environment = Schema.Record(Schema.String, Schema.String);

export const HostedProgramHookMessage = Schema.Literals([
  "state",
  "save",
  "quit",
  "reload",
  "restore",
  "agentAccess",
]);
export type HostedProgramHookMessage = typeof HostedProgramHookMessage.Type;

/**
 * One of a thread's programs as clients show it: its profile, name and icon, and the core
 * messages its hook answers. Without `save` and `quit` there, a quit asks its window to close as
 * its ✕ does, so the program's own save prompt shows in the stream.
 */
export const HostedProgram = Schema.Struct({
  id: HostedProgramProfileId,
  name: TrimmedNonEmptyString,
  icon: Schema.optionalKey(TrimmedNonEmptyString),
  hook: Schema.optionalKey(Schema.Array(HostedProgramHookMessage)),
});
export type HostedProgram = typeof HostedProgram.Type;

const installFields = {
  link: Schema.optionalKey(TrimmedNonEmptyString),
  /** Shell steps keyed by distro id. */
  steps: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(Schema.String))),
};

/**
 * Variables T3 and the helper own for a program, which a profile never sets: the helper's display,
 * runtime, sound and private bus ones (`XDG_SESSION_TYPE` on X11, Blender's settings copy for
 * Blender), those it strips, and those that name the launch to its hook and MCP. A launch would replace or drop a
 * profile's value for any of them, so Settings would show one the program never gets.
 */
const HOSTED_PROGRAM_RESERVED_ENV: ReadonlySet<string> = new Set([
  "T3_PROGRAM_PROFILE",
  "T3_PROGRAM_INSTANCE_ID",
  "T3_CONTROL_SOCKET",
  "T3_WINE_DESKTOP",
  "T3_WINE_FIT",
  "T3_DISPLAY_SIZE_FILE",
  "WAYLAND_DISPLAY",
  "WAYLAND_SOCKET",
  "DISPLAY",
  "XAUTHORITY",
  "XDG_RUNTIME_DIR",
  "XDG_SESSION_TYPE",
  "BLENDER_USER_RESOURCES",
  "TMPDIR",
  "LABWC_UPDATE_ACTIVATION_ENV",
  "PIPEWIRE_REMOTE",
  "PIPEWIRE_RUNTIME_DIR",
  "PULSE_SERVER",
  "PULSE_RUNTIME_PATH",
  "DBUS_SESSION_BUS_ADDRESS",
]);

const isProgramVariableName = (name: string) =>
  /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) &&
  !HOSTED_PROGRAM_RESERVED_ENV.has(name) &&
  !name.startsWith("T3CODE_");
const VARIABLE_NAME_MESSAGE =
  "A variable's name is letters, digits and _, not starting with a digit, and never one T3 Code sets itself";

/** A variable a profile sets for its program: a plain name, as the helper's `--env` takes it. */
const ProgramVariableName = Schema.String.check(
  Schema.makeFilter(isProgramVariableName, { message: VARIABLE_NAME_MESSAGE }),
);
// Checked whole: a record's key schema would drop a bad name rather than refuse it.
const ProgramVariables = Schema.Record(Schema.String, Schema.String).check(
  Schema.makeFilter(
    (variables: Readonly<Record<string, string>>) =>
      Object.keys(variables).every(isProgramVariableName),
    { message: VARIABLE_NAME_MESSAGE },
  ),
  Schema.makeFilter(
    (variables: Readonly<Record<string, string>>) =>
      Object.values(variables).every((value) => !value.includes("\u0000")),
    { message: "A variable's value can't hold a NUL character" },
  ),
);

const launchFields = {
  /** The first element is replaced by the program `find` located. */
  command: Argv,
  env: Schema.optionalKey(ProgramVariables),
  display: Schema.Literals(["wayland", "x11", "both"]),
  /** Sound reaches the person's PipeWire. */
  audio: Schema.Boolean,
  sessionBus: Schema.Literals(["private", "user"]),
  /**
   * Variables pointed at a temp folder of the thread's own for this program, such as
   * `FREECAD_USER_TEMP`. Kept across relaunches, so the program's own recovery finds it; gone
   * after a clean close, a discard or the thread's deletion.
   */
  tempDirEnv: Schema.optionalKey(Schema.Array(ProgramVariableName)),
  /**
   * Each instance in a Wine desktop of its own (one prefix otherwise shares one, and the next
   * program fails). On when the command runs `wine` itself, which T3 starts in `explorer
   * /desktop=…`; a launcher gets `T3_WINE_DESKTOP` (`<name>,<W>x<H>`) and `T3_WINE_FIT`.
   */
  wineDesktop: Schema.optionalKey(Schema.Boolean),
};

const windowFields = {
  titleMatch: Schema.optionalKey(TrimmedNonEmptyString),
  appIdMatch: Schema.optionalKey(TrimmedNonEmptyString),
  /** Wine programs hang when made fullscreen as they map, so they wait for `afterAppear`. */
  fullscreen: Schema.Literals(["onAppear", "afterAppear"]),
  /** The first window stays minimized and is never streamed. */
  hideFirstWindow: Schema.Boolean,
  /** Text in the main window's title while the file has unsaved changes, such as `*`. */
  unsavedTitleMarker: Schema.optionalKey(TrimmedNonEmptyString),
  /**
   * A program that shows the marker while it loads its file: unsaved is unknown until the
   * title has named the file without it, or stayed the same this many milliseconds.
   */
  titleSettleMs: Schema.optionalKey(PositiveInt),
  /**
   * Names the title gives before the program has its file open, such as FreeCAD's `Unnamed`: a
   * title naming one of these names no document yet.
   */
  placeholderTitles: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
};

const projectFields = {
  kind: Schema.Literals(["file", "folder", "none"]),
  /** With the dot, matched without regard to case. */
  extensions: Schema.Array(TrimmedNonEmptyString),
  defaultOpen: Schema.Literals(["direct", "workingCopy"]),
  /**
   * The working copy's name beside its master: `{stem}` is the master's name without its
   * extension, `{tag}` the thread's.
   */
  workingCopyName: Schema.optionalKey(
    TrimmedNonEmptyString.check(Schema.isPattern(/^\{stem\}.*\{tag\}/)),
  ),
  /**
   * Files a save leaves beside a copy, removed with it: `{name}` is the copy's file name, `#`
   * a save number from 1 to 32.
   */
  backups: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
};

/** Where the program leaves its autosaves and crash files, and what Settings says of them. */
const recoveryFields = {
  /**
   * Names in the private temp folder, newest kept (`{stem}` the open file's stem, `#` digits); a
   * `{projectDir}/` name is beside the open file, copied, never moved. `untitled` stands in for
   * `{stem}` with no file open; `sinceOpen` takes only files newer than the open file or launch.
   */
  files: Schema.Array(
    closed({
      name: TrimmedNonEmptyString,
      untitled: Schema.optionalKey(TrimmedNonEmptyString),
      sinceOpen: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  note: Schema.String,
};

const quitFields = { saveShortcut: Schema.optionalKey(TrimmedNonEmptyString) };

/** How T3 asks its window to close, as its ✕ does. */
const closeFields = {
  /**
   * How long the program has to answer a close, by closing or showing its prompt, before T3 says
   * it gave none: 3000 without it. A busy program under Wine can take longer.
   */
  answerTimeoutMs: Schema.optionalKey(PositiveInt),
};

const mcpFields = {
  command: Argv,
  env: Schema.optionalKey(Environment),
  /** Allowed in plan mode; every other tool counts as writing. */
  readOnlyTools: Schema.Array(TrimmedNonEmptyString),
  /** The program's own port stays open to local processes when agents are cut off. */
  portStaysOpenWarning: Schema.Boolean,
};

/** Seeds until T3 measures the program's peaks, in bytes. */
const resourcesFields = {
  expectedMemory: Schema.optionalKey(PositiveInt),
  expectedGpuMemory: Schema.optionalKey(PositiveInt),
};

const agentFields = { instructions: TrimmedNonEmptyString };

/** Every field a person or an agent writes; T3 sets `origin` and `confirmed` itself. */
const draftFields = {
  schemaVersion: Schema.Literal(1),
  id: HostedProgramProfileId,
  name: TrimmedNonEmptyString,
  icon: Schema.optionalKey(TrimmedNonEmptyString),
  /** Paths or commands to try, in order. */
  find: Schema.Array(TrimmedNonEmptyString),
  minVersion: Schema.optionalKey(TrimmedNonEmptyString),
  install: Schema.optionalKey(closed(installFields)),
  launch: closed(launchFields),
  window: closed(windowFields),
  project: closed(projectFields),
  recovery: closed(recoveryFields),
  quit: Schema.optionalKey(closed(quitFields)),
  close: Schema.optionalKey(closed(closeFields)),
  /** A plugin inside the program that tells T3 its state and saves, quits and reloads for it. */
  hook: Schema.optionalKey(
    closed({
      /**
       * Added after the launch command to load it. `{plugin}` is the plugin file T3 writes for a
       * shipped profile; any other profile names its plugin's own path.
       */
      plugin: closed({ arguments: Argv }),
      supports: Schema.Array(HostedProgramHookMessage),
      /** T3's own code for this program's hook; shipped profiles only. */
      extension: Schema.optionalKey(TrimmedNonEmptyString),
    }),
  ),
  mcp: Schema.optionalKey(closed(mcpFields)),
  resources: Schema.optionalKey(closed(resourcesFields)),
  agent: Schema.optionalKey(closed(agentFields)),
};

/**
 * What only T3's own profiles may use: the `{plugin}` file T3 writes, and T3's own extension
 * code, which would treat the program as the shipped one it was written for.
 */
const onlyShippedMayUse = Schema.makeFilter(
  (profile: {
    readonly origin?: HostedProgramProfileOrigin;
    readonly hook?: {
      readonly plugin: { readonly arguments: ReadonlyArray<string> };
      readonly extension?: string;
    };
  }) =>
    profile.origin === "shipped" ||
    (!namesUnwrittenPlugin({ origin: profile.origin ?? "user", hook: profile.hook }) &&
      profile.hook?.extension === undefined),
  {
    message:
      "Only a shipped profile's hook can name {plugin} or an extension; name your plugin's own path",
  },
);

/**
 * Names a save leaves beside the copy: the copy's a plain name, and every backup made from the
 * copy's whole name and more. Checked as a profile is saved, so one stored before still reads.
 */
const namesBesideCopy = Schema.makeFilter(
  (profile: {
    readonly project: {
      readonly workingCopyName?: string;
      readonly backups?: ReadonlyArray<string>;
    };
  }) =>
    !/[\\/]/.test(profile.project.workingCopyName ?? "") &&
    (profile.project.backups ?? []).every(
      (pattern) => pattern.includes("{name}") && pattern !== "{name}" && !/[\\/]/.test(pattern),
    ),
  {
    message:
      "A working copy's name is a plain file name, and each backup is {name} with more around it, never a path",
  },
);

export const HostedProgramProfileOrigin = Schema.Literals(["shipped", "user", "agent"]);

/** A hash of everything a profile runs; a person's confirmation is of one revision. */
export const HostedProgramProfileRevision = TrimmedNonEmptyString.pipe(
  Schema.brand("HostedProgramProfileRevision"),
);
export type HostedProgramProfileRevision = typeof HostedProgramProfileRevision.Type;
export type HostedProgramProfileOrigin = typeof HostedProgramProfileOrigin.Type;

/**
 * A person's approval: the `revision` of everything the profile runs, and the program its `find`
 * resolved to as they read it. A launch runs that program and no other.
 */
export const HostedProgramConfirmation = closed({
  at: IsoDateTime,
  revision: HostedProgramProfileRevision,
  /** Absent when `find` named no program here: nothing launches until it is confirmed again. */
  program: Schema.optionalKey(TrimmedNonEmptyString),
});
export type HostedProgramConfirmation = typeof HostedProgramConfirmation.Type;

/**
 * How to find, install, launch, show, quit and reach one desktop program that T3 hosts on a
 * hidden display for a thread. Shipped profiles are server constants.
 */
export const HostedProgramProfile = closed({
  ...draftFields,
  origin: HostedProgramProfileOrigin,
  /** The thread whose agent saved it; only that thread's agent may change or delete it. */
  madeBy: Schema.optionalKey(closed({ threadId: ThreadId })),
  /**
   * What a person approved: the `revision` of everything the profile runs, and the program its
   * `find` resolved to as they read it. Any later change, or `find` resolving elsewhere, makes it
   * unconfirmed.
   */
  confirmed: Schema.optionalKey(HostedProgramConfirmation),
}).check(onlyShippedMayUse);
export type HostedProgramProfile = typeof HostedProgramProfile.Type;

/** A profile as T3 saves it: what it stores, with the names its copies leave checked too. */
export const HostedProgramProfileToSave = HostedProgramProfile.check(namesBesideCopy);

/** A user or agent profile as a person or an agent writes it. */
export const HostedProgramProfileDraft = closed(draftFields).check(
  onlyShippedMayUse,
  namesBesideCopy,
);
export type HostedProgramProfileDraft = typeof HostedProgramProfileDraft.Type;

const partial = <Fields extends Schema.Struct.Fields>(fields: Fields) =>
  closed(Struct.map(fields, Schema.optionalKey));

/**
 * A person's changes to a shipped profile, only the fields they changed; each group's untouched
 * fields keep following T3's updates. Never its id or its hook, which T3's own code reads.
 */
export const HostedProgramProfileOverride = closed({
  name: Schema.optionalKey(TrimmedNonEmptyString),
  icon: Schema.optionalKey(TrimmedNonEmptyString),
  find: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  minVersion: Schema.optionalKey(TrimmedNonEmptyString),
  install: Schema.optionalKey(partial(installFields)),
  launch: Schema.optionalKey(partial(launchFields)),
  window: Schema.optionalKey(partial(windowFields)),
  project: Schema.optionalKey(partial(projectFields)),
  recovery: Schema.optionalKey(partial(recoveryFields)),
  quit: Schema.optionalKey(partial(quitFields)),
  close: Schema.optionalKey(partial(closeFields)),
  mcp: Schema.optionalKey(partial(mcpFields)),
  resources: Schema.optionalKey(partial(resourcesFields)),
  agent: Schema.optionalKey(partial(agentFields)),
});
export type HostedProgramProfileOverride = typeof HostedProgramProfileOverride.Type;

/**
 * An override as settings keep it: its fields, and the person's approval of the profile they
 * make together with T3's. A T3 update to the shipped profile asks for that approval again.
 */
export const HostedProgramStoredOverride = closed({
  fields: HostedProgramProfileOverride,
  confirmed: Schema.optionalKey(HostedProgramConfirmation),
});
export type HostedProgramStoredOverride = typeof HostedProgramStoredOverride.Type;

/**
 * A shipped profile with a person's override laid over it, one level deep: a group's fields the
 * override names replace the shipped ones, and the rest stay T3's. A group the shipped profile
 * lacks takes the override's fields as they are, which the profile's own schema then checks.
 */
export const withProfileOverride = (
  shipped: HostedProgramProfile,
  override: HostedProgramProfileOverride,
): unknown => {
  const merged: Record<string, unknown> = { ...shipped };
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    const base = merged[key];
    merged[key] =
      typeof value === "object" && !Array.isArray(value) && typeof base === "object" && base
        ? { ...base, ...value }
        : value;
  }
  return merged;
};

/** A user or agent profile's hook names `{plugin}`, a file T3 writes only for shipped ones. */
export const namesUnwrittenPlugin = (profile: {
  readonly origin: HostedProgramProfile["origin"];
  readonly hook?: { readonly plugin: { readonly arguments: ReadonlyArray<string> } } | undefined;
}) =>
  profile.origin !== "shipped" &&
  profile.hook?.plugin.arguments.some((argument) => argument.includes("{plugin}")) === true;

/**
 * T3's own word that a profile works, never an agent's: a launch of this revision, running
 * `program`, showed a window its rule matched, then answered a close by exiting or showing its
 * prompt. Settings shows it only while the profile and its program are still these.
 */
export const HostedProgramTested = closed({
  at: IsoDateTime,
  revision: HostedProgramProfileRevision,
  program: Schema.optionalKey(TrimmedNonEmptyString),
  /** A built-in program's version, as its setup check found it: an upgrade is another test. */
  version: Schema.optionalKey(TrimmedNonEmptyString),
  /** The thread whose program it was. */
  threadId: ThreadId,
  /** T3 kept the last screenshot taken of that launch, read with `hostedProgram.testScreenshot`. */
  screenshot: Schema.Boolean,
  /** That screenshot's own file, so a mark never shows another launch's frame. */
  frame: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z0-9-]+$/))),
});
export type HostedProgramTested = typeof HostedProgramTested.Type;

/**
 * The setup thread T3 started for a profile, by Install with agent or Create with agent: one per
 * profile, which a second request reopens while the thread lasts.
 */
export const HostedProgramSetupThread = closed({
  threadId: ThreadId,
  kind: Schema.Literals(["install", "create"]),
  /** Create with agent's program, as the person named it, normalized: asking again reopens it. */
  name: Schema.optionalKey(TrimmedNonEmptyString),
  /** An install thread's program was found as one of its turns ended. */
  found: Schema.optionalKey(Schema.Boolean),
});
export type HostedProgramSetupThread = typeof HostedProgramSetupThread.Type;

/** A person's settings for one program, by its profile id. */
export const HostedProgramSettings = Schema.Struct({
  /** Agents may start and drive it. Off until the person switches it on. */
  allowAgents: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  /** Blender's only: replaces the program its MCP runs. Empty runs the profile's own. */
  mcpPath: TrimmedString.pipe(Schema.withDecodingDefaultKey(Effect.succeed(""))),
});
export type HostedProgramSettings = typeof HostedProgramSettings.Type;

const HostedProgramSettingsPatch = Schema.Struct({
  allowAgents: Schema.optionalKey(Schema.Boolean),
  mcpPath: Schema.optionalKey(TrimmedString),
});

/** Settings of shipped profiles' extensions, which no profile field holds. */
const HostedProgramExtensionSettings = Schema.Struct({
  blender: Schema.Struct({
    /** Hosted Blenders show Blender's Timeline in a strip under the pane's 3D view. */
    timeline: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
});

/**
 * `hostedPrograms` in server settings. Builds before hosted programs kept these as
 * `hostedBlenderEnabled`, `hostedBlenderAllowAgents`, `hostedBlenderTimeline` and
 * `blenderMcpPath`; the server reads those as Blender's and writes them here.
 */
export const HostedProgramsSettings = Schema.Struct({
  /** Linux only: T3 may host programs here. Off until the person switches it on. */
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  /** Blender's is always there, so a policy can manage its fields. */
  programs: Schema.Record(HostedProgramProfileId, HostedProgramSettings).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({ [BLENDER_PROFILE_ID]: {} })),
  ),
  extensions: HostedProgramExtensionSettings.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({})),
  ),
  /**
   * Profiles people and agents made, by id. Written only through the profile RPCs and agent
   * tools, never a settings patch, so saving one always passes their access and confirmation.
   */
  profiles: Schema.optionalKey(Schema.Record(HostedProgramProfileId, HostedProgramProfile)),
  /** People's overrides of shipped profiles, by id; written as `profiles` is. */
  overrides: Schema.optionalKey(Schema.Record(HostedProgramProfileId, HostedProgramStoredOverride)),
  /** T3's tested marks, by profile id; only T3 writes them, and any change to a profile drops its. */
  tested: Schema.optionalKey(Schema.Record(HostedProgramProfileId, HostedProgramTested)),
  /** Setup threads T3 started, by the profile id each is for. */
  setupThreads: Schema.optionalKey(Schema.Record(HostedProgramProfileId, HostedProgramSetupThread)),
});
export type HostedProgramsSettings = typeof HostedProgramsSettings.Type;

export const HostedProgramsSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  /**
   * Only Blender's MCP path, which its setup check finds: another profile's MCP command is part of
   * what a person confirmed, and a path beside it would change what runs unconfirmed.
   */
  programs: Schema.optionalKey(
    Schema.Record(HostedProgramProfileId, HostedProgramSettingsPatch).check(
      Schema.makeFilter(
        (programs: Readonly<Record<string, { readonly mcpPath?: string }>>) =>
          Object.entries(programs).every(
            ([id, program]) => id === BLENDER_PROFILE_ID || program.mcpPath === undefined,
          ),
        { message: "Only Blender takes an MCP path; change another program's MCP in its profile" },
      ),
    ),
  ),
  extensions: Schema.optionalKey(
    Schema.Struct({
      blender: Schema.optionalKey(Schema.Struct({ timeline: Schema.optionalKey(Schema.Boolean) })),
    }),
  ),
});
export type HostedProgramsSettingsPatch = typeof HostedProgramsSettingsPatch.Type;

/** The person's path for the profile's MCP: Blender's alone, which its setup finds. */
export const hostedProgramMcpPath = (
  hostedPrograms: HostedProgramsSettings,
  profile: HostedProgramProfileId,
) => (profile === BLENDER_PROFILE_ID ? (hostedPrograms.programs[profile]?.mcpPath ?? "") : "");

/** Whether agents may use the profile's program, which needs hosted programs on as well. */
export const hostedProgramAllowsAgents = (
  settings: { readonly hostedPrograms: HostedProgramsSettings },
  profile: HostedProgramProfileId,
) =>
  settings.hostedPrograms.enabled &&
  settings.hostedPrograms.programs[profile]?.allowAgents === true;

/** The MCP servers a profile registers: one for a thread's program, one for its master. */
export const hostedProgramMcpServers = <Profile extends string>(profile: Profile) => ({
  hosted: `${profile}-hosted` as const,
  master: `${profile}-master` as const,
});

/** A value a launch fills in, which Settings names because it is only known then. */
export const HostedProgramLaunchValue = Schema.Literals([
  "program",
  "file",
  "folder",
  "port",
  "instanceId",
  "plugin",
  "controlSocket",
  "mcpPort",
  "revision",
  "recoveryCopy",
  "mcpSnapshot",
  "privateRuntime",
  "privateTemp",
  "threadTemp",
  "userResources",
  "waylandDisplay",
  "x11Display",
  "pipewire",
  "pulse",
  "mcpProgram",
  "mcpTemp",
  "wineDesktop",
  "wineFit",
]);
export type HostedProgramLaunchValue = typeof HostedProgramLaunchValue.Type;

/**
 * When a launch adds an argument; without one it always does. `embeddedScriptsOff`: anything but
 * a thread's working copy in Full access outside Plan mode. `agentListening`: an agent may connect
 * (a working copy's thread session holds the MCP; agents allowed, for a master). `mcpSnapshot`: a
 * listener for which T3 could copy the MCP add-on.
 */
export const HostedProgramLaunchCondition = Schema.Literals([
  "embeddedScriptsOff",
  "agentListening",
  "mcpSnapshot",
  "timelineShown",
  "recovering",
]);
export type HostedProgramLaunchCondition = typeof HostedProgramLaunchCondition.Type;

/** Text as written, or a value only the launch knows. */
const HostedProgramLaunchPart = Schema.Union([
  Schema.String,
  Schema.Struct({ value: HostedProgramLaunchValue }),
]);
export type HostedProgramLaunchPart = typeof HostedProgramLaunchPart.Type;

const LaunchArguments = Schema.Array(
  Schema.Struct({
    parts: Schema.Array(HostedProgramLaunchPart),
    when: Schema.optionalKey(HostedProgramLaunchCondition),
  }),
);
const LaunchVariables = Schema.Array(
  Schema.Struct({ name: Schema.String, parts: Schema.Array(HostedProgramLaunchPart) }),
);

/** What a launch of a profile runs: its argv and the variables set for it beyond the person's own. */
export const HostedProgramLaunchPreview = Schema.Struct({
  command: LaunchArguments,
  env: LaunchVariables,
});
export type HostedProgramLaunchPreview = typeof HostedProgramLaunchPreview.Type;

/** What a thread's session runs for the profile's MCP; `resolved` once setup has found it. */
export const HostedProgramMcpPreview = Schema.Struct({
  command: LaunchArguments,
  env: LaunchVariables,
  resolved: Schema.Boolean,
});
export type HostedProgramMcpPreview = typeof HostedProgramMcpPreview.Type;

/** A profile as Settings lists it, with what its launch and its MCP run. */
export const HostedProgramListing = Schema.Struct({
  profile: HostedProgramProfile,
  launch: HostedProgramLaunchPreview,
  mcp: Schema.optionalKey(HostedProgramMcpPreview),
  /**
   * Names everything the profile runs as it stands: confirming sends it back, and is refused
   * once the profile has changed since. Servers before profile confirmation send none.
   */
  revision: Schema.optionalKey(HostedProgramProfileRevision),
  /**
   * Shipped, or a person approved this revision with `find` resolving to the same program. Agents
   * start it below Full access only then.
   */
  confirmed: Schema.optionalKey(Schema.Boolean),
  /** The program the profile's `find` resolves to on this host now; absent when none. */
  program: Schema.optionalKey(TrimmedNonEmptyString),
  /** A person confirmed it, but it, or the program `find` resolves to, changed since. */
  changedSinceConfirmed: Schema.optionalKey(Schema.Boolean),
  /** A shipped profile's fields a person changed, which Reset removes. */
  override: Schema.optionalKey(HostedProgramProfileOverride),
  /** T3 tested the profile as it is now, with the program it runs now. */
  tested: Schema.optionalKey(HostedProgramTested),
  /** The profile's setup thread, while it lasts. */
  setupThread: Schema.optionalKey(HostedProgramSetupThread),
});
export type HostedProgramListing = typeof HostedProgramListing.Type;

/** A shipped profile whose launch T3's own extension builds, which no override reaches. */
export const hostedProgramBuiltIn = (profile: HostedProgramProfile) =>
  profile.origin === "shipped" && profile.hook?.extension !== undefined;

/** Whether a listing's profile is confirmed, as servers before profile confirmation said. */
export const hostedProgramListingConfirmed = (listing: HostedProgramListing) =>
  listing.confirmed ??
  (listing.profile.origin === "shipped" || listing.profile.confirmed !== undefined);

/**
 * A person saves a profile they or an agent made, new or edited, which confirms it as saved. A
 * shipped profile's id is refused: its changes are an override.
 */
export const HostedProgramSaveProfileInput = Schema.Struct({
  profile: HostedProgramProfileDraft,
  /** What the person reviewed in its preview: refused with `changed` if it no longer is. */
  revision: HostedProgramProfileRevision,
  program: Schema.optionalKey(TrimmedNonEmptyString),
});
export type HostedProgramSaveProfileInput = typeof HostedProgramSaveProfileInput.Type;

/** A person's override of the shipped profile `profile`, replacing any earlier one. */
export const HostedProgramOverrideProfileInput = Schema.Struct({
  profile: HostedProgramProfileId,
  override: HostedProgramProfileOverride,
  /** What the person reviewed in its preview: refused with `changed` if it no longer is. */
  revision: HostedProgramProfileRevision,
  program: Schema.optionalKey(TrimmedNonEmptyString),
});
export type HostedProgramOverrideProfileInput = typeof HostedProgramOverrideProfileInput.Type;

/**
 * What saving would make, before anything is saved: a profile a person wrote, or a shipped one
 * with their override. The answer's listing shows what it would run, its revision and program.
 */
export const HostedProgramPreviewProfileInput = Schema.Union([
  Schema.Struct({ profile: HostedProgramProfileDraft }),
  Schema.Struct({ shipped: HostedProgramProfileId, override: HostedProgramProfileOverride }),
]);
export type HostedProgramPreviewProfileInput = typeof HostedProgramPreviewProfileInput.Type;

/** Reset removes a shipped profile's override; delete removes a user or agent profile. */
export const HostedProgramProfileTarget = Schema.Struct({ profile: HostedProgramProfileId });
export type HostedProgramProfileTarget = typeof HostedProgramProfileTarget.Type;

/**
 * Approves the profile as the person read it: the listing's `revision`, and the `program` its
 * `find` resolved to then (none when it resolved to none).
 */
export const HostedProgramConfirmProfileInput = Schema.Struct({
  profile: HostedProgramProfileId,
  revision: HostedProgramProfileRevision,
  program: Schema.optionalKey(TrimmedNonEmptyString),
});
export type HostedProgramConfirmProfileInput = typeof HostedProgramConfirmProfileInput.Type;

export class HostedProgramSetupError extends Schema.TaggedError<HostedProgramSetupError>()(
  "HostedProgramSetupError",
  {
    reason: Schema.Literals([
      "hostingOff",
      "programInstalled",
      "noProject",
      "noDefaultModel",
      "launchFailed",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "hostingOff":
        return "Turn on Hosted programs in Settings first: a setup thread's agent needs its program tools.";
      case "programInstalled":
        return "This program is already installed. T3 Code finds it where its profile looks.";
      case "noProject":
        return "This server cannot start threads without a project.";
      case "noDefaultModel":
        return "Choose a default model for new threads first.";
      case "launchFailed":
        return "T3 Code could not start the setup thread.";
    }
  }
}

/** Create with agent: the program a person wants hosted, and anything the agent should know. */
export const HostedProgramCreateWithAgentInput = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  notes: TrimmedString.check(Schema.isMaxLength(2000)),
});
export type HostedProgramCreateWithAgentInput = typeof HostedProgramCreateWithAgentInput.Type;

/** The screenshot T3 kept of a profile's test, or null when it kept none. */
export const HostedProgramTestScreenshot = Schema.Struct({
  screenshot: Schema.NullOr(
    Schema.Struct({ mimeType: Schema.Literal("image/png"), data: Schema.String }),
  ),
});
export type HostedProgramTestScreenshot = typeof HostedProgramTestScreenshot.Type;

/** The profile's listing after the change; none once it is deleted. */
export const HostedProgramProfileChangeResult = Schema.Struct({
  listing: Schema.optionalKey(HostedProgramListing),
});
export type HostedProgramProfileChangeResult = typeof HostedProgramProfileChangeResult.Type;

export const HostedProgramProfileErrorReason = Schema.Literals([
  /** Only a shipped profile has an override. */
  "notShipped",
  /** T3's own code builds this shipped program's launch, so no override would reach it. */
  "builtIn",
  /** The profile or override would be invalid as a whole. */
  "invalid",
  /** An override that changes nothing: only Reset makes a profile T3's own again. */
  "emptyOverride",
  /** The profile, or the program its `find` resolves to, changed since the person read it. */
  "changed",
  /** The settings file could not be written, or a policy manages it. */
  "notSaved",
]);
export type HostedProgramProfileErrorReason = typeof HostedProgramProfileErrorReason.Type;

/**
 * A profile change refused for a reason the caller can only report. Its message never quotes
 * the profile: argv and environment can hold what shouldn't travel in an error.
 */
export class HostedProgramProfileError extends Schema.TaggedError<HostedProgramProfileError>()(
  "HostedProgramProfileError",
  { reason: HostedProgramProfileErrorReason, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    switch (this.reason) {
      case "notShipped":
        return "Only a profile T3 Code ships has an override.";
      case "builtIn":
        return "T3 Code builds this program's launch itself, so its profile can't be overridden. Set its path in its own setup instead.";
      case "invalid":
        return "That would leave the profile invalid.";
      case "emptyOverride":
        return "That changes nothing. To go back to T3 Code's own profile, use Reset.";
      case "changed":
        return "The profile, or the program it finds, changed since you read it. Read it again before confirming.";
      case "notSaved":
        return "The profile could not be saved: the settings file couldn't be written, or a policy manages hosted programs.";
    }
  }
}

/** T3 ships `profile`: only a person's override in Settings changes it. */
export class HostedProgramProfileShippedError extends Schema.TaggedError<HostedProgramProfileShippedError>()(
  "HostedProgramProfileShippedError",
  { profile: Schema.String },
) {
  override get message(): string {
    return `"${this.profile}" is a profile T3 Code ships. It changes only through a person's override in Settings › Hosted programs; save another profile under a new id instead.`;
  }
}

/** An agent changes or deletes only an unconfirmed profile its own thread made. */
export class HostedProgramProfileAgentMayNotError extends Schema.TaggedError<HostedProgramProfileAgentMayNotError>()(
  "HostedProgramProfileAgentMayNotError",
  { profile: Schema.String },
) {
  override get message(): string {
    return `"${this.profile}" was made by a person or another thread, or a person confirmed it, so only a person changes or deletes it, in Settings › Hosted programs. An agent changes or deletes only an unconfirmed profile its own thread made.`;
  }
}

/**
 * Copies the thread's working copy `copy`, as its state's `copyTargets` names it for the
 * request's program, whole over its master; refused once it is no longer that program's target. `masterRevision` is the master's
 * version the person agreed to replace, as a `masterChanged` answer named it.
 */
export const HostedProgramCopyBackInput = Schema.Struct({
  threadId: ThreadId,
  copy: Schema.String,
  masterRevision: Schema.optionalKey(Schema.String),
});
export type HostedProgramCopyBackInput = typeof HostedProgramCopyBackInput.Type;

/**
 * `masterChanged`: the master changed since the copy was made (or T3 can't tell), so nothing was
 * copied; asked again with this `masterRevision`, it replaces that version only.
 */
export const HostedProgramCopyBackResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal("copied") }),
  Schema.Struct({
    status: Schema.Literal("masterChanged"),
    masterRevision: Schema.String,
    /** Names the copy this question is about, for the answer to name again. */
    copy: Schema.String,
    /** The master, relative to the thread's workspace, for the question to name. */
    master: Schema.String,
  }),
]);
export type HostedProgramCopyBackResult = typeof HostedProgramCopyBackResult.Type;

/** How T3 reads a GPU's memory: NVIDIA's `nvidia-smi`, or the kernel's DRM fdinfo. */
export const HostedProgramGpuSource = Schema.Literals(["nvidiaSmi", "drmFdinfo"]);
export type HostedProgramGpuSource = typeof HostedProgramGpuSource.Type;

/**
 * What T3 can't read of a GPU, for the client to say in its own words. `nvidiaSmiFailed` and
 * `driverUnsupported`: only system memory counts. `cardSizeUnknown` and `cardUseUnknown`: each
 * program's use is read, but not the card's size or its total use, so opening isn't checked
 * against that card.
 */
export const HostedProgramGpuUnreadable = Schema.Literals([
  "nvidiaSmiFailed",
  "driverUnsupported",
  "cardSizeUnknown",
  "cardUseUnknown",
]);
export type HostedProgramGpuUnreadable = typeof HostedProgramGpuUnreadable.Type;

/** Memory an integrated GPU draws on: its size, and its use where the driver says. */
export const HostedProgramGpuMemoryPart = Schema.Struct({
  totalBytes: NonNegativeInt,
  usedBytes: Schema.optionalKey(NonNegativeInt),
});
export type HostedProgramGpuMemoryPart = typeof HostedProgramGpuMemoryPart.Type;

/** A GPU on the server, as memory budgets see it. */
export const HostedProgramGpu = Schema.Struct({
  name: Schema.String,
  /** The kernel driver, such as `amdgpu`, `xe` or `nvidia`. */
  driver: Schema.String,
  /** Absent when T3 can't read it; then only system memory counts. */
  source: Schema.optionalKey(HostedProgramGpuSource),
  /** Its memory is system memory, counted there. */
  integrated: Schema.Boolean,
  totalBytes: Schema.optionalKey(NonNegativeInt),
  usedBytes: Schema.optionalKey(NonNegativeInt),
  unreadable: Schema.optionalKey(HostedProgramGpuUnreadable),
  /** An integrated GPU's system memory reserved for it at boot, where the driver says. */
  reserved: Schema.optionalKey(HostedProgramGpuMemoryPart),
  /** The most system memory an integrated GPU's driver lets it borrow, where it says. */
  borrowable: Schema.optionalKey(HostedProgramGpuMemoryPart),
  /**
   * `integratedByVramSize`: this amdgpu doesn't say whether the GPU is an APU, so with under 2 GB
   * of dedicated memory it counts as integrated, and given more as a card.
   */
  note: Schema.optionalKey(Schema.Literal("integratedByVramSize")),
});
export type HostedProgramGpu = typeof HostedProgramGpu.Type;

/**
 * Who holds the memory an open needs: a hosted program or a heavy run, with what it holds now
 * (or, unmeasured, its budget). Clients word the sentence; `name` is the program and its
 * file, or the run's job, as written.
 */
export const HostedProgramMemoryHolder = Schema.Struct({
  kind: Schema.Literals(["program", "heavyRun"]),
  name: Schema.String,
  /** The threads, or the CLI's label, it is for. */
  holder: Schema.String,
  bytes: Schema.optionalKey(NonNegativeInt),
  gpuBytes: Schema.optionalKey(NonNegativeInt),
});
export type HostedProgramMemoryHolder = typeof HostedProgramMemoryHolder.Type;

/** What opening a program is checked against, for Settings. */
export const HostedProgramMemoryReport = Schema.Struct({
  /** False where opens aren't checked: the server has no heavy-run queue. */
  budgets: Schema.Boolean,
  gpus: Schema.Array(HostedProgramGpu),
  /** Each profile's budget: its learned peaks, else its expected sizes. */
  profiles: Schema.Array(
    Schema.Struct({
      profile: HostedProgramProfileId,
      memoryBytes: Schema.optionalKey(NonNegativeInt),
      gpuMemoryBytes: Schema.optionalKey(NonNegativeInt),
      /** Learned from a run, not the profile's expected size. */
      measured: Schema.Boolean,
    }),
  ),
});
export type HostedProgramMemoryReport = typeof HostedProgramMemoryReport.Type;
