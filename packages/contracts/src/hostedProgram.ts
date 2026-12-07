import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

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

/** A person's settings for one program, by its profile id. */
export const HostedProgramSettings = Schema.Struct({
  /** Agents may start and drive it. Off until the person switches it on. */
  allowAgents: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  /** Replaces the program its profile's MCP command runs. Empty runs the profile's own. */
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
});
export type HostedProgramsSettings = typeof HostedProgramsSettings.Type;

export const HostedProgramsSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  programs: Schema.optionalKey(Schema.Record(HostedProgramProfileId, HostedProgramSettingsPatch)),
  extensions: Schema.optionalKey(
    Schema.Struct({
      blender: Schema.optionalKey(Schema.Struct({ timeline: Schema.optionalKey(Schema.Boolean) })),
    }),
  ),
});
export type HostedProgramsSettingsPatch = typeof HostedProgramsSettingsPatch.Type;

/** Whether agents may use the profile's program, which needs hosted programs on as well. */
export const hostedProgramAllowsAgents = (
  settings: { readonly hostedPrograms: HostedProgramsSettings },
  profile: HostedProgramProfileId,
) =>
  settings.hostedPrograms.enabled &&
  settings.hostedPrograms.programs[profile]?.allowAgents === true;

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

/**
 * How to find, install, launch, show, quit and reach one desktop program that T3 hosts on a
 * hidden display for a thread. Shipped profiles are server constants.
 */
export const HostedProgramProfile = closed({
  schemaVersion: Schema.Literal(1),
  id: HostedProgramProfileId,
  name: TrimmedNonEmptyString,
  icon: Schema.optionalKey(TrimmedNonEmptyString),
  origin: Schema.Literals(["shipped", "user", "agent"]),
  /** The exact argv and environment a person approved; any change makes it unconfirmed. */
  confirmed: Schema.optionalKey(closed({ command: Argv, env: Environment, at: IsoDateTime })),
  /** Paths or commands to try, in order. */
  find: Schema.Array(TrimmedNonEmptyString),
  minVersion: Schema.optionalKey(TrimmedNonEmptyString),
  install: Schema.optionalKey(
    closed({
      link: Schema.optionalKey(TrimmedNonEmptyString),
      /** Shell steps keyed by distro id. */
      steps: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(Schema.String))),
    }),
  ),
  launch: closed({
    /** The first element is replaced by the program `find` located. */
    command: Argv,
    env: Schema.optionalKey(Environment),
    display: Schema.Literals(["wayland", "x11", "both"]),
    /** Sound reaches the person's PipeWire. */
    audio: Schema.Boolean,
    sessionBus: Schema.Literals(["private", "user"]),
    /** Variables pointed at the instance's private temp folder, such as `FREECAD_USER_TEMP`. */
    tempDirEnv: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  }),
  window: closed({
    titleMatch: Schema.optionalKey(TrimmedNonEmptyString),
    appIdMatch: Schema.optionalKey(TrimmedNonEmptyString),
    /** Wine programs hang when made fullscreen as they map, so they wait for `afterAppear`. */
    fullscreen: Schema.Literals(["onAppear", "afterAppear"]),
    /** The first window stays minimized and is never streamed. */
    hideFirstWindow: Schema.Boolean,
    /** Text in the main window's title while the file has unsaved changes, such as `*`. */
    unsavedTitleMarker: Schema.optionalKey(TrimmedNonEmptyString),
  }),
  project: closed({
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
  }),
  /** Where the program leaves its autosaves and crash files, and what Settings says of them. */
  recovery: closed({
    /**
     * Names in the instance's private temp folder, the newest kept: `{stem}` is the open file's
     * name without its extension, `#` one or more digits. A name starting `{projectDir}/` is in
     * the open file's own folder instead, and is copied, never moved. `untitled` stands in for a `{stem}`
     * name while no file is open; `sinceOpen` takes only files newer than the open file.
     */
    files: Schema.Array(
      closed({
        name: TrimmedNonEmptyString,
        untitled: Schema.optionalKey(TrimmedNonEmptyString),
        sinceOpen: Schema.optionalKey(Schema.Boolean),
      }),
    ),
    note: Schema.String,
  }),
  quit: Schema.optionalKey(closed({ saveShortcut: Schema.optionalKey(TrimmedNonEmptyString) })),
  /** How T3 asks its window to close, as its ✕ does. */
  close: Schema.optionalKey(
    closed({
      /**
       * How long the program has to answer a close, by closing or showing its prompt, before T3
       * says it gave none: 3000 without it. A busy program under Wine can take longer.
       */
      answerTimeoutMs: Schema.optionalKey(PositiveInt),
    }),
  ),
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
  mcp: Schema.optionalKey(
    closed({
      command: Argv,
      env: Schema.optionalKey(Environment),
      /** Allowed in plan mode; every other tool counts as writing. */
      readOnlyTools: Schema.Array(TrimmedNonEmptyString),
      /** The program's own port stays open to local processes when agents are cut off. */
      portStaysOpenWarning: Schema.Boolean,
    }),
  ),
  /** Seeds until T3 measures the program's peaks, in bytes. */
  resources: Schema.optionalKey(
    closed({
      expectedMemory: Schema.optionalKey(PositiveInt),
      expectedGpuMemory: Schema.optionalKey(PositiveInt),
    }),
  ),
  agent: Schema.optionalKey(closed({ instructions: TrimmedNonEmptyString })),
}).check(
  Schema.makeFilter((profile) => !namesUnwrittenPlugin(profile), {
    message: "Only a shipped profile's hook can name {plugin}; name your plugin's own path",
  }),
);
export type HostedProgramProfile = typeof HostedProgramProfile.Type;

/** A user or agent profile's hook names `{plugin}`, a file T3 writes only for shipped ones. */
export const namesUnwrittenPlugin = (profile: {
  readonly origin: HostedProgramProfile["origin"];
  readonly hook?: { readonly plugin: { readonly arguments: ReadonlyArray<string> } } | undefined;
}) =>
  profile.origin !== "shipped" &&
  profile.hook?.plugin.arguments.some((argument) => argument.includes("{plugin}")) === true;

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
  "userResources",
  "waylandDisplay",
  "x11Display",
  "pipewire",
  "pulse",
  "mcpProgram",
  "mcpTemp",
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
});
export type HostedProgramListing = typeof HostedProgramListing.Type;

/**
 * Copies the thread's working copy `copy`, as its state's `copyTarget` names it, whole over its
 * master; refused once it is no longer the thread's target. `masterRevision` is the master's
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
  /**
   * `integratedByVramSize`: amdgpu doesn't tell an unprivileged reader it is an APU, so an AMD
   * GPU with under 2 GB of dedicated memory counts as integrated, and one given more as a card.
   */
  note: Schema.optionalKey(Schema.Literal("integratedByVramSize")),
});
export type HostedProgramGpu = typeof HostedProgramGpu.Type;

/**
 * Who holds the memory an open needs: a hosted program or a heavy run, with what it holds now
 * (or, unmeasured, what it may grow to). Clients word the sentence; `name` is the program and its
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
