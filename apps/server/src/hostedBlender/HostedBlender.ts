// @effect-diagnostics nodeBuiltinImport:off - names recovery folders by a hash of their file, and
// removes a held copy's folder only while empty, which FileSystem's recursive remove can't.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import {
  BLENDER_PROFILE_ID,
  type HostedProgram,
  HostedProgramHookMessage,
  type HostedProgramProfileId,
  type HostedProgramState,
  HostedBlenderError,
  type HostedBlenderDismissInput,
  HostedBlenderFindHitsInput,
  type HostedBlenderHeldBehind,
  type HostedBlenderHeldList,
  type HostedBlenderHeldRef,
  type HostedBlenderKeptCopy,
  HostedBlenderKeptFile,
  HostedBlenderHits,
  type HostedBlenderMasterState,
  type HostedBlenderOpenFileInput,
  type HostedBlenderOpenInput,
  type HostedBlenderQuitInput,
  type HostedBlenderReopenInput,
  type HostedBlenderRunningList,
  type HostedBlenderRunningState,
  HostedBlenderSetViewInput,
  HostedBlenderReloadBlocker,
  HostedBlenderRole,
  type HostedBlenderStreamServerMessage,
  type ServerSettingsError,
  type HostedBlenderViewerMessage,
  type HostedBlenderThreadState,
  ThreadId,
  TrimmedNonEmptyString,
  HostedBlenderViewCapture,
  hostedProgramAllowsAgents,
  type HostedProgramCopyBackInput,
  type HostedProgramInputAction,
  type HostedProgramCopyBackResult,
  type HostedProgramCopyTarget,
  type HostedProgramProfile,
  namesUnwrittenPlugin,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as NetService from "@t3tools/shared/Net";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { constUndefined } from "effect/Function";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  mediaFileRevision,
  openMediaFile,
  readFileRevision,
  readOwnFileRevision,
} from "../assets/MediaFile.ts";
import * as BlendFileWatcher from "../blend/BlendFileWatcher.ts";
import * as ServerConfig from "../config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { threadWorkspaceRoot } from "../project/threadWorkspaceRoot.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import {
  displaySize,
  helperArguments,
  runtimeParent,
  helperEnvironment,
  newestBlenderConfigVersion,
} from "./BlenderLaunch.ts";
import { SessionControl } from "../preview/SessionControl.ts";
import { HOSTED_STARTUP_GATE_SOURCE } from "./agentGuard.ts";
import { BLENDER_PROFILE } from "./blenderProfile.ts";
import * as HostedProgramProfiles from "./HostedProgramProfiles.ts";
import { worthReporting } from "../heavyRun/HeavyRunQueue.ts";
import * as ProgramBudgets from "./ProgramBudgets.ts";
import { findProgram as findProfileProgram } from "./profileConfirmation.ts";
import { AgentProfiles } from "./profileRoute.ts";
import { heldRecordsRootOf, legacyStateRootOf, stateRootOf } from "./stateDirs.ts";
import { CONTROL_ADDON_SOURCE } from "./controlAddon.ts";
import {
  CONTROL_SOCKET_ENV,
  type ControlRequestBody,
  decodeControlMessage,
  encodeControlRequest,
  encodeDiskChanged,
  encodeDisplay,
  encodeQuitRequest,
  encodeSave,
  encodeTimeline,
  encodeViewportWord,
  GRANT_AGENT_LISTENER,
  answersAsk,
  hasBlenderExtension,
  type HookAsk,
  hookSupports,
  PANES_HIDDEN,
  quitLine,
  RestoreAnswer,
  stateFromHook,
  STOP_AGENT_LISTENER,
} from "./controlHook.ts";
import * as DesktopBlender from "./DesktopBlender.ts";
import * as HiddenDisplayBinary from "./HiddenDisplayBinary.ts";
import { isSameAccountPeer } from "./loopbackPeer.ts";
import { forwardLoopbackPort } from "./portForward.ts";
import { type ControlConnection, requestSave, type SaveReply } from "./ControlSave.ts";
import { type AgentListenerState, awaitAgentListener } from "./agentListenerWait.ts";
import { HeldInput, isRelease } from "./HeldInput.ts";
import { AgentPresses, comboKeys, inputSteps, sendsKeys } from "./programInput.ts";
import * as HostedBlenderAgents from "./HostedBlenderAgents.ts";
import * as HostedBlenderSetup from "./HostedBlenderSetup.ts";
import {
  encodeHelperCommand,
  type HelperCommand,
  type HelperPacket,
  HelperPacketError,
  helperCommandForInput,
  HelperPacketReader,
  type HelperWindow,
  isHelperPacketError,
} from "./HelperProtocol.ts";
import {
  isProjectFile,
  namePattern,
  programHelperArguments,
  recoveryStemOf,
  titledName,
  copyStemOf,
  earlierWorkingCopyNameOf,
  workingCopyNameOf,
} from "./programProfile.ts";
import {
  type BlenderExit,
  cleanupOf,
  decodeRunFacts,
  encodeRunFacts,
  type EndFile,
  endingOf,
  copyKeyOf,
  fileKeyOf,
  hooklessEndingOf,
  type KeptFile,
  keptFileOf,
  type RestoreState,
  type RunFacts,
  snapshotOf,
  type Unsaved,
} from "./Recovery.ts";
import { BitrateControl } from "./Bitrate.ts";
import { sendHoldingSlot } from "./ControlSlot.ts";
import { ViewerFlow } from "./ViewerFlow.ts";
import * as WorkingCopies from "./workingCopies.ts";
import {
  asideOf,
  decodeWorkingCopyRecord,
  encodeWorkingCopyRecord,
  HELD_COPY_LIMIT,
  HELD_FOLDER,
  StampedProfile,
  workspaceRootOf,
  type WorkingCopyRecord,
} from "./workingCopies.ts";

const MAX_VIEWERS = 4;
const INITIAL_SIZE = { width: 1280, height: 720 };
const KEYFRAME_REQUEST_INTERVAL_MS = 250;
const QUIT_TIMEOUT = Duration.seconds(20);
/** How long a title that names no document yet keeps a program joinable on its launch file. */
const TITLE_SPEAKS_WITHIN = Duration.seconds(10);
const QUIT_ANSWER_MARGIN = Duration.seconds(1);
// The desktop app kills the server 5 seconds after asking it to stop. Blenders get this long
// to finish their quit copies, and the rest is left for stopping or releasing them.
const SHUTDOWN_QUIT_TIMEOUT = Duration.millis(4000);
// A Blender released at shutdown, still writing its quit copy, is watched this long at the next
// start; one still running after it is left as it is, never signalled.
const RELEASED_FINISH_TIMEOUT = Duration.hours(2);
const RELEASED_CHECK_INTERVAL = Duration.seconds(5);
const SHUTDOWN_STOP_TIMEOUT = Duration.millis(400);
// A helper asked to stop gives Blender 5 seconds before killing it.
const LEFTOVER_STOP_TIMEOUT = Duration.seconds(7);

/** How startup signals a leftover launch's processes; tests stand in for what the kernel does. */
const LeftoverSignal = Context.Reference<(pid: number, signal: NodeJS.Signals) => void>(
  "t3/hostedBlender/LeftoverSignal",
  {
    defaultValue: () => (pid, signal) => {
      try {
        process.kill(pid, signal);
      } catch {
        // Already gone.
      }
    },
  },
);

/**
 * How long a Blender released at shutdown may take to finish its copy before the next start
 * counts it as stuck and stops it; tests shorten it.
 */
const ReleasedFinishTimeout = Context.Reference<Duration.Input>(
  "t3/hostedBlender/ReleasedFinishTimeout",
  { defaultValue: () => RELEASED_FINISH_TIMEOUT },
);

/** Holds back T3's words to the add-on, on connecting or when a viewport shows; tests use it. */
export const HeldWords = Context.Reference<
  (word: "connected" | "viewportShown") => Effect.Effect<void>
>("t3/hostedBlender/HeldWords", { defaultValue: () => () => Effect.void });
/** Runs between copying a working copy out and removing it from the project; a test holds one there. */
/** Runs before a launch writes its helper's pid into its launch record; a test holds it there. */
export const LaunchRecordGate = Context.Reference<() => Effect.Effect<void>>(
  "t3/hostedBlender/LaunchRecordGate",
  { defaultValue: () => () => Effect.void },
);

/**
 * `ask`: a person's open, reserving its memory as it finds it fits. `skip`: "Open anyway", an
 * agent's admitted open, a restore or a Move into T3. `join`: an agent's open let through
 * because it joins a running program, so starting one is refused (`needsAdmission`).
 */
export const MemoryCheck = Context.Reference<"ask" | "skip" | "join">(
  "t3/hostedBlender/MemoryCheck",
  { defaultValue: () => "skip" },
);

/**
 * The id an agent's open waited in the heavy-run queue under, once admitted: the program's own
 * hold takes that place over, so it counts once from admission on.
 */
export const AdmittedHold = Context.Reference<string | undefined>("t3/hostedBlender/AdmittedHold", {
  defaultValue: () => undefined,
});

/**
 * An agent's admitted open, by the `endedMark` it waited from: its thread settling since means
 * nothing starts for it, decided as the launch registers.
 */
export const AgentOpenSince = Context.Reference<number | undefined>(
  "t3/hostedBlender/AgentOpenSince",
  { defaultValue: () => undefined },
);

/**
 * A launch that showed a window its profile's rule matched, then answered a close by exiting or
 * showing its prompt: what T3 marks a profile tested by. `program` is the executable it ran, and
 * `frame` the last screenshot taken of it, if any.
 */
export interface ProgramTest {
  readonly profile: HostedProgramProfile;
  readonly program: string;
  readonly threadId: ThreadId;
  readonly frame: ProgramFrame | null;
  /**
   * How T3 knows the close was answered: `observed` in the program's windows or its clean exit,
   * or `hook`, the plugin's word, which counts only for a profile a person stands behind.
   */
  readonly evidence: "observed" | "hook";
  /** A built-in program's version as its setup found it when this launch started. */
  readonly version?: string;
}

/** Where a passed test goes; the server records it as the profile's tested mark. */
export const ProgramTested = Context.Reference<(test: ProgramTest) => Effect.Effect<void>>(
  "t3/hostedBlender/ProgramTested",
  { defaultValue: () => () => Effect.void },
);

export const HoldGate = Context.Reference<(copyPath: string) => Effect.Effect<void>>(
  "t3/hostedBlender/HoldGate",
  { defaultValue: () => () => Effect.void },
);
/**
 * A program without a hook answers a close only through its windows and its exit: `answer` is how
 * long T3 reads them before saying what it saw, `windowless` how long one may run with no window
 * before T3 stops it as a crash, `saveConfirm` how long a save shortcut has to show its save.
 */
export interface HooklessTimings {
  /** How long it may take to show any window at all before its start counts as failed. */
  readonly start: Duration.Input;
  readonly answer: Duration.Input;
  readonly windowless: Duration.Input;
  readonly saveConfirm: Duration.Input;
  /**
   * How long T3 waits on a hook that isn't Blender's: for a quit's answer, a save, a restore, and
   * a program that said it is quitting to exit. Then it reports what it doesn't know and leaves
   * the program running.
   */
  readonly hookAnswer: Duration.Input;
}
export const HooklessTimings = Context.Reference<HooklessTimings>(
  "t3/hostedBlender/HooklessTimings",
  {
    defaultValue: () => ({
      start: START_TIMEOUT,
      answer: Duration.seconds(3),
      windowless: Duration.seconds(60),
      saveConfirm: Duration.seconds(10),
      hookAnswer: Duration.seconds(20),
    }),
  },
);
const SAVE_CHECK_INTERVAL = Duration.millis(200);
// A desktop Blender that doesn't answer by then counts as one T3 couldn't ask.
const DESKTOP_PROBE_DEADLINE = Duration.seconds(8);
// A start that shows no viewport window by then has failed (a broken file, no encoder).
const START_TIMEOUT = Duration.seconds(90);
const CONTROL_RETRY_INTERVAL = Duration.millis(200);
// The add-on starts the agent listener only once this connection is up, so it waits as long as a
// start does: a slow file still gets its listener while T3 is listening for it. The ending of a
// slow Blender also waits on it, to keep its session.
const CONTROL_CONNECT_ATTEMPTS = Math.ceil(
  Duration.toMillis(START_TIMEOUT) / Duration.toMillis(CONTROL_RETRY_INTERVAL),
);
const HELPER_QUIT_TIMEOUT = Duration.seconds(10);
const CONTROL_REPLY_TIMEOUT = Duration.seconds(5);
const CONTROL_DRAIN_TIMEOUT = Duration.seconds(1);

const timelineCommand = (shown: boolean) => `${encodeTimeline({ type: "timeline", shown })}\n`;
/** How long the helper gets to write a frame of the display. */
const FRAME_TIMEOUT = Duration.seconds(10);
/** How long a capture the helper refuses is tried again: a window filling the display, about 3 s. */
const FRAME_RETRY_SPACING = Duration.millis(250);
const FRAME_RETRIES = 12;
/** Larger than a 4K frame's PNG; anything larger is not read. */
const MAX_FRAME_BYTES = 64 * 1024 * 1024;
/** How long a program gets to draw what the agent's input did before its screenshot. */
const INPUT_SETTLE = Duration.millis(300);
// Blender loads the file and the official add-on before its listener can come up.
const AGENT_LISTENER_TIMEOUT = Duration.sum(START_TIMEOUT, Duration.seconds(15));

export type { AgentListenerState };

/**
 * Why the agent's access ended: T3 took it back (a setting or the session), T3 lost its
 * connection to Blender, or Blender has another file open.
 */
export type AgentAccessEnded = "revoked" | "connectionLost" | "otherFile";

/** A lost connection decides what the agent is told: nothing can save through it. */
const agentAccessEndedFor = (
  controlLost: boolean,
  ended: AgentAccessEnded | null,
): AgentAccessEnded | null => (controlLost ? "connectionLost" : ended);

/**
 * A live grant: its identity (a working Blender's launch, or a master relay) and the port the
 * session's Blender Lab server dials. Otherwise the file the role's Blender has, and its listener.
 */
export type AgentGrant =
  | { readonly _tag: "granted"; readonly grant: string; readonly port: number }
  | {
      readonly _tag: "none";
      readonly relativePath: string | null;
      readonly listener: AgentListenerReport | null;
    };

/** A live grant of another profile's program: its launch, and what fills its MCP command. */
export type ProgramGrant =
  | {
      readonly _tag: "granted";
      readonly grant: string;
      readonly port: number;
      readonly values: {
        readonly port: number;
        readonly instanceId: string;
        readonly file: string;
        readonly folder: string;
      };
    }
  | { readonly _tag: "none" };

export interface AgentListenerReport {
  readonly state: AgentListenerState;
  /** `connectionLost` whenever T3 lost Blender, whatever else ended access first. */
  readonly ended: AgentAccessEnded | null;
  /**
   * The file Blender has open, as its add-on last said: null for an untitled scene, undefined
   * before it has said.
   */
  readonly openFile: string | null | undefined;
  /** The installed Blender Lab extension's version, once the add-on has said. */
  readonly mcpVersion: string | null;
}

/**
 * What a hosted Blender left for one file of its thread, kept on disk across restarts beside
 * the copy it describes, and written with it.
 */
const RecoveryRecord = Schema.Struct({
  profile: StampedProfile,
  threadId: ThreadId,
  file: HostedBlenderKeptFile,
  kind: Schema.Literals(["closed", "crashed"]),
  /** Its session file (`session.blend` beside the record) holds a copy to restore. */
  recovery: Schema.Boolean,
  /**
   * The session file's own name beside the record, for a program that opens it by its kind of
   * file: the snapshot's name (`CrashAutoSave.<name>.toe`). `session.blend` without one.
   */
  copyName: Schema.optional(Schema.String),
  /** When the copy was kept, epoch ms; the pane lists the newest first. */
  keptAt: Schema.Number,
  /** Kept as Blender reloaded the file from disk, so the file there is newer than this. */
  reloaded: Schema.optional(Schema.Boolean),
  /**
   * Kept by a master Blender that had another file open: the master file's real path, whose
   * Master side offers this copy.
   */
  master: Schema.optional(Schema.String),
  /**
   * The program's own temp folder its unsaved work is in (FreeCAD's recovery), kept for Reopen to
   * launch it on again. Unset once that folder is removed.
   */
  programTemp: Schema.optional(Schema.String),
});
type RecoveryRecord = typeof RecoveryRecord.Type;
const RecoveryRecordJson = Schema.fromJsonString(RecoveryRecord);
const decodeRecoveryRecord = Schema.decodeUnknownOption(RecoveryRecordJson);
const encodeRecoveryRecord = Schema.encodeSync(RecoveryRecordJson);
/**
 * Written into each launch folder, so one a stopped server left behind can be salvaged. The
 * helper runs in the folder and names it in its arguments, so a live one is told apart from a
 * reused pid.
 */
const LaunchRecord = Schema.fromJsonString(
  Schema.Struct({
    threadId: ThreadId,
    relativePath: TrimmedNonEmptyString,
    helperPid: Schema.optional(Schema.Int),
    /** Which file a copy staged before a reload is of, by the path Blender gave it. */
    role: Schema.optional(HostedBlenderRole),
    workspaceRoot: Schema.optional(Schema.String),
    /** Another program's launch: none is Blender's. Without it, the launch is Blender's. */
    profile: Schema.optional(StampedProfile),
    /** The extensions its hook's staged copies have, when it reloads or restores. */
    stagedExtensions: Schema.optional(Schema.Array(Schema.String)),
    /** Its hook reloads, so what a reload staged is kept. */
    reloads: Schema.optional(Schema.Boolean),
  }),
);
const decodeLaunchRecord = Schema.decodeUnknownOption(LaunchRecord);
/** The note the add-on writes beside work it staged: the file it is of. */
const decodeStagedNote = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ filepath: Schema.String })),
);
/** Another hook's note: also the operation that staged it, and a restore's request id. */
const decodeHookNote = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      filepath: Schema.String,
      op: Schema.Literals(["reload", "restore"]),
      id: Schema.optional(Schema.Int),
    }),
  ),
);
const encodeLaunchRecord = Schema.encodeSync(LaunchRecord);

/** What the add-on renders; the server reads the PNG it wrote. */
const AddonViewCapture = Schema.Struct({
  ...HostedBlenderViewCapture.fields,
  /** Null when Blender can't render this view (an external engine's rendered shading). */
  screenshot: Schema.NullOr(Schema.Struct({ width: Schema.Int, height: Schema.Int })),
  /** The file Blender has open, as it names it; `openFile` once T3 has placed it. */
  filepath: Schema.optional(Schema.String),
});
/** A capture as Blender rendered it, with the file it had open as it names it. */
type RenderedCapture = HostedBlenderViewCapture & { readonly filepath?: string | undefined };
/** Above what the add-on's pixel cap can produce; anything larger is not sent. */
const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export type HostedBlenderViewerOutput =
  | { readonly _tag: "frame"; readonly data: Uint8Array }
  | { readonly _tag: "message"; readonly message: HostedBlenderStreamServerMessage }
  | { readonly _tag: "stopped" };

export interface HostedBlenderViewer {
  readonly output: Queue.Dequeue<HostedBlenderViewerOutput>;
  readonly ack: Effect.Effect<void>;
  /**
   * The viewer's pane size in device pixels. The display follows the viewer in control, or
   * else the one that most recently opened or showed its pane.
   */
  readonly resize: (width: number, height: number) => Effect.Effect<void>;
  /** Whether the viewer's pane is on screen. Capture runs only while one is. */
  readonly setVisible: (visible: boolean) => Effect.Effect<void>;
  /** Taking control, and input that only reaches Blender from the viewer in control. */
  readonly input: (message: HostedBlenderViewerMessage) => Effect.Effect<void>;
}

/** A frame of a program's display, captured as it is now. */
export interface ProgramFrame {
  readonly png: Uint8Array;
  readonly width: number;
  readonly height: number;
}

/** What an agent's status says of a program running for its thread, beside what the pane shows. */
export interface RunningProgram {
  readonly role: HostedBlenderRole;
  readonly profile: HostedProgramProfile;
  readonly status: "starting" | "running";
  /** The file it has open now, by its real path; null for an empty start or an untitled one. */
  readonly file: string | null;
  /** The project's folder, or the open file's. */
  readonly folder: string | null;
  readonly unsaved: "yes" | "no" | "unknown";
  readonly waitingAtPrompt: boolean;
  readonly instanceId: string;
  /** Where its MCP listens, once T3 gave it a port. */
  readonly port: number | null;
  /** What it uses now, once sampled; GPU memory only where the GPU can be read. */
  readonly memoryBytes: number | null;
  readonly gpuMemoryBytes: number | null;
  /** The hardware encoder refused its stream a session, so it encodes on the CPU. */
  readonly softwareEncode: boolean;
}

/** A program's failed start, kept copy or held working copy, for an agent's status. */
export interface KeptProgram {
  readonly role: HostedBlenderRole;
  readonly status: "failed" | "closed" | "crashed" | "held";
  readonly profile: HostedProgramProfileId;
  /** A kept copy's file. */
  readonly file?: HostedBlenderKeptFile;
  /** Where a held working copy goes back to. */
  readonly path?: string;
  readonly recovery?: boolean;
}

/** Which of the thread's programs an agent call means: its profile, and the working one by default. */
export interface ProgramTarget {
  readonly threadId: ThreadId;
  readonly profile: HostedProgramProfileId;
  readonly role?: HostedBlenderRole | undefined;
}

export type HostedBlenderAttachResult =
  | { readonly _tag: "attached"; readonly viewer: HostedBlenderViewer }
  | { readonly _tag: "stopped" }
  | { readonly _tag: "full" };

/** How an open launches its program, beside what it opens. */
export interface LaunchOptions {
  /** The program to open it in; Blender's profile by default. */
  readonly profile?: HostedProgramProfile;
  /** The exact executable to run, never one `find` resolves at launch. */
  readonly program?: string;
  /**
   * Checked under the launch reservation, after every slower step of the open: a refusal here
   * starts nothing, whatever changed while the open waited.
   */
  readonly authorize?: Effect.Effect<void, HostedBlenderError>;
}

/**
 * A thread's hosted Blender: labwc, Blender and T3's control add-on, run by the hidden display
 * helper, and the viewers watching its viewport window.
 */
export class HostedBlender extends Context.Service<
  HostedBlender,
  {
    /**
     * `agentWorkingCopy`: only `blender_start`'s copy listens for the agent. Other Blender opens
     * ask the desktop Blender first. `workingCopy` opens the thread's copy, made if needed. Direct
     * opens of one file share one program in profiles that open directly; Blender's never.
     */
    readonly open: (
      input: HostedBlenderOpenFileInput,
      options?: LaunchOptions & { readonly agentWorkingCopy?: boolean },
    ) => Effect.Effect<void, HostedBlenderError>;
    /**
     * Copies the thread's working copy, as saved, whole over its master. Asks (`masterChanged`)
     * when the master changed since the copy was made, unless `masterRevision` names the version
     * there now; refused while the copy has unsaved changes or a hosted program has the master.
     */
    /** `profile`: the program whose copy it names, Blender's unless named. */
    readonly copyBack: (
      input: HostedProgramCopyBackInput & { readonly profile?: HostedProgramProfileId },
    ) => Effect.Effect<HostedProgramCopyBackResult, HostedBlenderError>;
    /**
     * The thread's agent listener, or null with no hosted Blender. `wait` waits for a starting
     * listener to settle; one that never does counts as failed.
     */
    /** `profile`: the program whose listener it reports, Blender's unless named. */
    readonly agentListener: (
      threadId: ThreadId,
      options?: {
        readonly wait?: boolean;
        readonly role?: HostedBlenderRole;
        readonly profile?: HostedProgramProfileId;
      },
    ) => Effect.Effect<AgentListenerReport | null>;
    /**
     * What an agent session may reach of the thread's program of another profile in `role` now:
     * its MCP's port and what fills the profile's MCP command, while that program runs for it.
     */
    readonly programGrant: (input: {
      readonly threadId: ThreadId;
      readonly role: HostedBlenderRole;
      readonly profile: HostedProgramProfileId;
      /** A master is granted only to the agent session that opened it for its thread. */
      readonly session: string;
    }) => Effect.Effect<ProgramGrant>;
    /**
     * Runs `effect` with viewers locked out of the thread's program of `profile` in `role`, as any
     * agent call to it does; as it is when none runs.
     */
    readonly withProgramAgentLock: <A, E>(
      target: ProgramTarget,
      effect: Effect.Effect<A, E>,
    ) => Effect.Effect<A, E>;
    /**
     * What an agent session may reach of the thread's program in `role` now, or why not:
     * `profile`'s, else Blender, else the first started.
     */
    readonly agentGrant: (input: {
      readonly threadId: ThreadId;
      readonly role: HostedBlenderRole;
      readonly session: string;
      readonly profile?: HostedProgramProfileId;
    }) => Effect.Effect<AgentGrant>;
    /**
     * `profile`: only that program, refused (`notRunning`) when the role runs another; without
     * it, Blender, else the first started. `agent`: an agent's quit, which locks viewers out while
     * a save sends keys.
     */
    readonly quit: (
      input: HostedBlenderQuitInput,
      options?: { readonly profile?: HostedProgramProfileId; readonly agent?: boolean },
    ) => Effect.Effect<void, HostedBlenderError>;
    /**
     * Reopens a kept copy's file, restoring the copy if asked. `agentWorkingCopy`: the agent's
     * `blender_start` reopens its own working copy, which then listens for it as `open` would.
     * With its Blender running, only the open file's copy (one a reload kept) is restored, in
     * place.
     */
    readonly reopen: (
      input: HostedBlenderReopenInput & { readonly profile?: HostedProgramProfileId },
      /**
       * `profile`: the program it reopens in, when its record names one this server hasn't seen
       * yet. A launch it starts runs `program` and passes `authorize`, as an open's does.
       */
      options?: LaunchOptions & { readonly agentWorkingCopy?: boolean },
    ) => Effect.Effect<void, HostedBlenderError>;
    /**
     * Discards one kept copy, or clears a failed start. Nothing changes while the thread's
     * Blender runs.
     */
    readonly dismiss: (
      input: HostedBlenderDismissInput & { readonly profile?: HostedProgramProfileId },
    ) => Effect.Effect<void, HostedBlenderError>;
    /** Every copy the thread keeps, newest first, running Blender or not. */
    readonly keptCopies: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<HostedBlenderKeptCopy>>;
    /**
     * Saves a recovery copy and quits the thread's Blender, without waiting for it: the thread
     * settled, was archived or was deleted.
     */
    readonly closeOnSettle: (input: { readonly threadId: ThreadId }) => Effect.Effect<void>;
    /**
     * The thread was deleted: ends its hosted Blender as a settle does, then removes every copy
     * the thread kept, which nothing could show again. A master's copy is the master's, never
     * the thread's. Doesn't wait.
     */
    readonly forgetThread: (input: { readonly threadId: ThreadId }) => Effect.Effect<void>;
    /** Every hosted Blender on this server, for Settings. */
    readonly runningBlenders: Stream.Stream<HostedBlenderRunningList>;
    /**
     * Copies `master` to `path`, the thread's working copy (both real paths), unless a separate
     * copy is there, and records a copy it made: from then on T3 may hold it when the thread
     * finishes, copy it back, and delete it with the thread. True when it made one.
     */
    readonly makeWorkingCopy: (input: {
      readonly threadId: ThreadId;
      readonly master: string;
      readonly path: string;
      /** Its place under the workspace's real root, which the pane names it by. */
      readonly relativePath: string;
      readonly profile: HostedProgramProfile;
    }) => Effect.Effect<boolean, HostedBlenderError>;
    /**
     * Puts the thread's held copy that sat at `path` back there, never over a file there now,
     * and only for a launch that can start. Null when none is held; `masterChanged` when the
     * master moved on since it was held.
     */
    readonly putBackHeld: (input: {
      readonly threadId: ThreadId;
      readonly path: string;
    }) => Effect.Effect<{ readonly masterChanged: boolean } | null, HostedBlenderError>;
    /** Where each of the thread's held working copies goes back to. */
    readonly heldWorkingCopies: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<string>>;
    /** Every held working copy, for Settings; subscribing checks whether their masters moved on. */
    readonly heldCopies: Stream.Stream<HostedBlenderHeldList>;
    /** Each copy only while it is still the hold the person saw, by its `heldAt`. */
    readonly deleteHeld: (
      copies: ReadonlyArray<HostedBlenderHeldRef>,
    ) => Effect.Effect<void, HostedBlenderError>;
    /** The person kept these past their master moving on: they stay until the limit, unasked. */
    readonly keepHeld: (
      copies: ReadonlyArray<HostedBlenderHeldRef>,
    ) => Effect.Effect<void, HostedBlenderError>;
    readonly threadState: (threadId: ThreadId) => Stream.Stream<HostedBlenderThreadState>;
    /** `canOperate`: the viewer may take control (`terminal:operate`). */
    readonly attachViewer: (
      threadId: string,
      options: {
        readonly canOperate: boolean;
        readonly role?: HostedBlenderRole | undefined;
        /** Whether its pane is on screen as it attaches; a tab in the background isn't. */
        readonly visible?: boolean | undefined;
        /** Which of the thread's programs; without it, Blender, else the first started. */
        readonly profile?: HostedProgramProfileId | undefined;
      },
    ) => Effect.Effect<HostedBlenderAttachResult, never, Scope.Scope>;
    /** The person's viewport window's camera, for an annotation of the frame shown now. */
    readonly captureView: (
      threadId: ThreadId,
      role?: HostedBlenderRole,
    ) => Effect.Effect<HostedBlenderViewCapture, HostedBlenderError>;
    /**
     * Makes `relativePath` the thread's master and joins the thread to the master Blender that
     * has it, starting one if none does. A desktop Blender that has it open keeps it: the answer
     * is `desktop`, and Move into T3 can take it from there. With `agentSession`, the thread's
     * agent copies back through it, so its `blender-master` port reaches it.
     */
    readonly openMaster: (
      input: HostedBlenderOpenInput,
      options?: LaunchOptions & {
        /** The provider session whose agent asked; access lasts only while it is current. */
        readonly agentSession?: string;
      },
    ) => Effect.Effect<
      | { readonly _tag: "desktop" }
      | { readonly _tag: "hosted"; readonly desktopUnchecked: boolean },
      HostedBlenderError
    >;
    /** The thread's known master, opened again as `openMaster` would. */
    /** Opens the thread's master in the program again, Blender's unless named. */
    readonly reopenMaster: (
      threadId: ThreadId,
      profile?: HostedProgramProfileId,
    ) => Effect.Effect<void, HostedBlenderError>;
    /**
     * `blender_start` made the thread's working copy from `relativePath`, so that is its master,
     * known but not chosen: nothing starts, no relay opens, and no master Blender counts it until
     * an open chooses it. A master already chosen stays.
     */
    readonly knowMaster: (
      input: HostedBlenderOpenInput,
      options?: { readonly profile?: HostedProgramProfile },
    ) => Effect.Effect<void, HostedBlenderError>;
    /**
     * The thread stops using its masters, in every program; a master program quits when no
     * thread uses it. One with unsaved changes stays open until someone quits it.
     */
    readonly releaseMaster: (threadId: ThreadId) => Effect.Effect<void>;
    /**
     * Has the desktop Blender save and quit the thread's master, then opens it here for every
     * thread that chose it. `relativePath` is the master the user saw; a changed one is refused.
     */
    readonly moveIntoT3: (input: HostedBlenderOpenInput) => Effect.Effect<void, HostedBlenderError>;
    /** The thread's master in the program, Blender's unless named. */
    readonly masterState: (
      threadId: ThreadId,
      profile?: HostedProgramProfileId,
    ) => Stream.Stream<HostedBlenderMasterState>;
    /**
     * A new frame of the program's whole display, captured now whether or not anyone watches;
     * `input` takes points in its pixels.
     */
    readonly screenshot: (target: ProgramTarget) => Effect.Effect<ProgramFrame, HostedBlenderError>;
    /**
     * Drives the program as a person would, then answers a new frame. Viewers are locked out
     * while it runs, as while the agent acts through the program's MCP. Nothing is sent when any
     * key or character can't be (`inputUnsupported`).
     */
    readonly input: <E = never>(
      target: ProgramTarget & {
        readonly actions: ReadonlyArray<HostedProgramInputAction>;
        /**
         * Checked once the call has its turn, before anything is sent: whatever let it through
         * may have changed while it waited.
         */
        readonly guard?: Effect.Effect<void, E>;
      },
    ) => Effect.Effect<ProgramFrame, HostedBlenderError | E>;
    /** The programs running for the thread, its working ones first, as an agent's status shows them. */
    readonly programs: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<RunningProgram>>;
    /** Each thread as it settles, is archived or is deleted. */
    readonly endedThreads: Stream.Stream<ThreadId>;
    /** A count of threads' endings so far, for an agent's open to wait from (`AgentOpenSince`). */
    readonly endedMark: Effect.Effect<number>;
    /**
     * Whether opening `relativePath` joins a program already running, which takes no more
     * memory: a master open in its master program, or a direct open of a file a shareable
     * program has.
     */
    readonly joinsRunning: (input: {
      readonly threadId: ThreadId;
      readonly profile: HostedProgramProfile;
      readonly role: HostedBlenderRole;
      readonly relativePath: string;
    }) => Effect.Effect<boolean>;
    /**
     * What the thread's programs left while none of that role runs: failed starts, kept and held
     * copies, each with its profile.
     */
    readonly keptPrograms: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<KeptProgram>>;
    /** Casts each mark into the scene through a captured view. */
    readonly findHits: (
      input: HostedBlenderFindHitsInput,
    ) => Effect.Effect<HostedBlenderHits, HostedBlenderError>;
    /** Moves the person's viewport window, never the agent's main window. */
    readonly setView: (input: HostedBlenderSetViewInput) => Effect.Effect<void, HostedBlenderError>;
    /** Shows or hides the Timeline strip in every hosted Blender, now and at later launches. */
    readonly setTimeline: (shown: boolean) => Effect.Effect<void, ServerSettingsError>;
  }
>()("t3/hostedBlender/HostedBlender") {}

interface ViewerEntry {
  readonly id: string;
  readonly canOperate: boolean;
  readonly queue: Queue.Queue<HostedBlenderViewerOutput>;
  flow: ViewerFlow;
  size: { readonly width: number; readonly height: number } | null;
  visible: boolean;
  /** When the viewer last opened or showed its pane, as an ordering. */
  shownAt: number;
}

type UnkeepableEdits = "images" | "catalogs";

/**
 * What Blender has said of a quit: nothing yet; that it is quitting (`accepted`), or saving the
 * named file (`saving`, `saved`); or why it stays open: edits outside the .blend `held` it,
 * it was `refused`, read past its deadline (`expired`), or `cancelled` once T3 gave up.
 */
type QuitHeard =
  | { readonly _tag: "nothing" | "accepted" | "expired" | "cancelled" }
  | { readonly _tag: "saving" | "saved"; readonly filepath: string | null }
  | {
      readonly _tag: "held";
      readonly edits: UnkeepableEdits;
      readonly images: ReadonlyArray<string> | null;
    }
  | {
      readonly _tag: "refused";
      readonly why: "openFileChanged" | "unsaved" | "saveFailed" | "changedOnDisk";
    };

/**
 * One quit T3 asked of a Blender, and everything known of it. It replaces the flags each quit
 * path once kept for itself (quitting, ending, closeRequested, quitHeard, closeOwed,
 * discardRefused, quitHeld, wordsClosed and the rest): every answer names its request's id, so
 * one about an earlier quit never settles a later one, and what follows is read from here.
 */
interface QuitRequest {
  readonly id: number;
  /**
   * `close` keeps Blender's quit copy (a settle, the person's one-click quit, T3 stopping, a
   * deleted thread); `discard` is the person's Quit without saving; `stop` ends a Blender still
   * starting, or whose restore failed, keeping nothing; `save` is Save and quit; `ifClean` a
   * master's last thread leaving.
   */
  readonly kind: "close" | "discard" | "stop" | "save" | "ifClean";
  /** Who asked: a background close (`settle`, `switchOff`) is owed again when unanswered. */
  by: "person" | "settle" | "switchOff" | "shutdown" | "deleted";
  /** The open file it names; the add-on refuses it once another is open. */
  readonly filepath: string | undefined;
  /** Kept open while Blender has edits outside the .blend. */
  readonly hold: boolean;
  /** When T3 stops waiting on it, epoch ms; one that may leave Blender open expires then. */
  deadline: number | null;
  /**
   * `queued` behind a Save and quit; `asking` once sent (or waiting to be); `stopping` once T3
   * stops Blender itself; `gaveUp` when T3 stopped waiting and Blender stays open; `owed` when
   * that was a background close, to run again; `cancelling` while a master's late quit is
   * withdrawn.
   */
  phase: "queued" | "asking" | "stopping" | "gaveUp" | "owed" | "cancelling";
  heard: QuitHeard;
  /** Done once Blender says it stays open: held, refused, expired or cancelled. */
  readonly settled: Deferred.Deferred<void>;
  /** Save and quit's answers in order, for `requestSave`. */
  readonly replies: Queue.Queue<SaveReply>;
  /** A path still waits on it, so its answers count though a newer quit was asked since. */
  awaited: boolean;
}

/** T3 is still seeing this quit through: it isn't settled as leaving Blender open. */
const quitLive = (quit: QuitRequest | null | undefined) =>
  quit != null &&
  (quit.phase === "queued" ||
    quit.phase === "asking" ||
    quit.phase === "stopping" ||
    quit.phase === "cancelling");

const unkeepableError = (edits: UnkeepableEdits, images?: ReadonlyArray<string> | null) =>
  edits === "images"
    ? new HostedBlenderError({ reason: "unsavedImages", ...(images ? { images } : {}) })
    : new HostedBlenderError({ reason: "unsavedCatalogs" });

/**
 * A close sent to a program without a hook, as its windows answer it: its prompt, nothing in the
 * answer window, no window left, its prompt cancelled, or no main window to ask. Until cancelled
 * or unsent it is in effect: a clean exit is this close, however long the person took.
 */
interface Closing {
  /** Its quit's id, which the helper's answer repeats: an answer to another close is never its. */
  readonly id: number;
  /** Its quit, whose hold on capture ends once the program shows a window again. */
  readonly request: QuitRequest;
  /** The helper's answer: the window it asked, or null for none. */
  readonly ack: Deferred.Deferred<number | null>;
  /** The windows there were as it was sent: a prompt is a new window the main one owns. */
  readonly before: ReadonlySet<number>;
  /** The window asked, once the helper said. */
  main: number | null;
  /** `dismissed`: its prompt went, which reads as cancelled only once it stays open a while. */
  shown: "sent" | "prompt" | "dismissed" | "noAnswer" | "finishing" | "cancelled" | "noWindow";
  /** The prompt's window, while `shown` is `prompt`. */
  prompt: number | null;
  /** The title's last word on the file as its windows went, which an exit it ends keeps by. */
  cleanAsWindowsWent: Unsaved | null;
}

const closeInEffect = (closing: Closing | null) =>
  closing !== null && closing.shown !== "cancelled" && closing.shown !== "noWindow";

interface Instance {
  /**
   * Its key in `instances`: the thread for a working Blender, `master:<file>` for a master. A
   * shared direct open passes to one of its sharers when its thread leaves.
   */
  key: string;
  readonly role: HostedBlenderRole;
  /** A working Blender's thread; for a master, the thread that started it. */
  threadId: ThreadId;
  /**
   * Other threads that opened the same file directly, by the path each named it by: one program
   * for all of them, which the last to leave closes.
   */
  readonly sharers: Map<ThreadId, string>;
  /** A direct open of a project file in a profile that opens directly: others share it. */
  readonly shareable: boolean;
  /** A folder project, opened as it is. */
  readonly workingOnOriginal: boolean;
  /** The helper's pid once spawned, which its launch record names for a later salvage. */
  helperPid: number | null;
  /** Launch record writes, one at a time. */
  readonly launchLock: Semaphore.Semaphore;
  /** A master's threads, and those of them whose agents copy back through it. */
  readonly masterThreads: Set<ThreadId>;
  readonly agentThreads: Set<ThreadId>;
  /** Each agent thread's `blender-master` port, relayed to this master's listener. */
  readonly forwards: Map<
    ThreadId,
    {
      readonly scope: Scope.Closeable;
      readonly session: string | null;
      readonly id: string;
      readonly listenPort: number;
    }
  >;
  /** This launch, which a working Blender's grant belongs to. */
  readonly launchId: string;
  /** The owner's name for the file, which a shared program takes from its next owner. */
  relativePath: string;
  /** The checked real path `open` resolved; `run` never resolves it again. */
  readonly blendPath: string;
  /** The program this instance runs, which says how it launches and what it leaves to recover. */
  readonly profile: HostedProgramProfile;
  /** The program's windows, as the helper last listed them. */
  readonly windows: SubscriptionRef.SubscriptionRef<ReadonlyArray<HelperWindow>>;
  /** The last close T3 sent it, without a hook, and what it has shown since. */
  closing: Closing | null;
  /** The launch folder's outcome is rewritten one change at a time, from the close as it is. */
  readonly outcomeLock: Semaphore.Semaphore;
  /** It has shown a window: it started, whether or not one matched the profile's rule. */
  windowSeen: boolean;
  /**
   * Its main window's title has spoken: it named the launch file, or any other document but a
   * placeholder (FreeCAD's ` Unnamed` while it loads). Until then, and for `TITLE_SPEAKS_WITHIN`
   * at most, it is still loading its launch file, which another thread may join it on.
   */
  titleSpoke: boolean;
  /** When its main window was first listed. */
  titleSince: number | null;
  /** Its title's unsaved marker can be trusted; always so without the profile's `titleSettleMs`. */
  settled: boolean;
  readonly settledSignal: Deferred.Deferred<void>;
  settleTimer: Fiber.Fiber<void> | null;
  /** The title the settle timer runs for. */
  settleTitle: string | null;
  /** The thread's own temp folder for the profile's `tempDirEnv`, kept for its own recovery. */
  programTemp: string | null;
  /** T3 stopped it for running with no window left, which counts as a crash. */
  windowless: boolean;
  readonly ended: Deferred.Deferred<void>;
  readonly viewers: ViewerEntry[];
  status: "starting" | "running";
  /** The add-on has reported the file's state at least once, so `dirty` is Blender's word. */
  stateReported: boolean;
  dirty: boolean;
  pid: number | null;
  stats: {
    readonly encoder: string;
    readonly target: "window" | "output";
    /** The helper fell back from a hardware encoder that refused a session. */
    readonly softwareEncode?: true;
  } | null;
  memoryBytes: number | null;
  /** Null where no GPU can be read. */
  gpuMemoryBytes: number | null;
  /** Its place in the heavy-run queue: an admitted open's, else its own instance id. */
  readonly holdId: string;
  viewport: { readonly width: number; readonly height: number } | null;
  /** The hidden display's output size, which a captured window fills once fullscreen. */
  output: { readonly width: number; readonly height: number } | null;
  /**
   * The viewport window Blender announced last: whether the hidden display captured a window
   * since T3 told the add-on to open it, and whether the add-on has been told so.
   */
  shownViewport: { readonly generation: number; captured: boolean; shown: boolean } | null;
  /** The Timeline switch as Blender last heard it, from its launch or T3's last word. */
  sentTimeline: boolean;
  /** Words that shape Blender's window go out one at a time, and none once a quit is queued. */
  readonly words: Semaphore.Semaphore;
  /** The hidden display holds a window: captured, and not closed since. */
  captureLive: boolean;
  lastKeyframeRequest: number;
  /** A keyframe request is waiting out the throttle. */
  keyframeDeferred: boolean;
  /** The private folder of the control socket, where the add-on writes screenshots. */
  controlDir: string | null;
  /** The screenshot being rendered, shared by every caller until Blender is done with it. */
  capture: Deferred.Deferred<RenderedCapture, HostedBlenderError> | null;
  helper: (command: HelperCommand) => Effect.Effect<void>;
  control: ControlConnection | null;
  /** The newest quit T3 asked of this Blender. */
  quit: QuitRequest | null;
  /** Quits whose answers still count, by id: the newest, and any older one a path waits on. */
  readonly quits: Map<number, QuitRequest>;
  /** The one save-and-quit in flight; every caller gets its result. */
  pendingSave: { readonly request: QuitRequest; readonly done: Deferred.Deferred<boolean> } | null;
  /** Requests to the add-on awaiting their `reply`, by id. */
  readonly requests: Map<number, Deferred.Deferred<unknown>>;
  /** Core `save`s awaiting their answer, by id: true once saved. */
  readonly saves: Map<number, Deferred.Deferred<boolean>>;
  /** Everything T3 asked the hook, by id: only an answer to one of these, of its kind, counts. */
  readonly asked: Map<number, HookAsk>;
  /** Restores T3 let replace unsaved work, by id: only their staged work may be kept. */
  readonly authorizedRestores: Set<number>;
  /** Casting blocks Blender's UI thread, so one hit request reaches the add-on at a time. */
  readonly hitsLock: Semaphore.Semaphore;
  lastRequestId: number;
  fiber: Fiber.Fiber<void> | null;
  blenderExit: BlenderExit | null;
  /** The recovery copy or autosave this run restored over the file. */
  recover: string | null;
  /** The add-on's last word on `endFile` was a confirmed save, so nothing is left to recover. */
  saved: boolean;
  /** The file Blender has open, whose copy this run's end keeps. */
  endFile: EndFile;
  /** `endFile` was last reported clean, before quitting began; `unknown` never counts as clean. */
  clean: Unsaved;
  /** The load time Blender last reported. */
  loadedAt: number | undefined;
  /**
   * The quits T3 was seeing through when the helper exited, by phase then; later asks can't make
   * a crash look closed. What Blender said of them still counts.
   */
  exitQuits: ReadonlyArray<{
    readonly quit: QuitRequest;
    readonly phase: QuitRequest["phase"];
  }> | null;
  /** Stopped as a shutdown runs out of time: the helper gets no grace. */
  stopNow: boolean;
  /**
   * Out of time at a shutdown while writing its quit copy: left to finish on its own, with its
   * launch folder, which the next start salvages.
   */
  released: boolean;
  /** `pending` until the add-on reports the restore of `recover`. */
  restore: RestoreState;
  /** Blender showed its viewport window. */
  shown: boolean;
  controlReady: Deferred.Deferred<void>;
  stateDir: string | null;
  readonly agentWorkingCopy: boolean;
  agentListener: AgentListenerState;
  /** Done once the listener is ready, failed or off. */
  readonly agentListenerSettled: Deferred.Deferred<void>;
  /** The thread lost agent access; the listener stays off until Blender restarts. */
  agentListenerRevoked: boolean;
  agentAccessEnded: AgentAccessEnded | null;
  /** The launch asked for the agent listener, which the add-on starts only once granted. */
  agentListenerGranted: boolean;
  /** The grant went out, once Blender had shown it has the launch file open. */
  agentListenerGrantSent: boolean;
  /** T3 lost its control connection: nothing can save through it any more. */
  controlLost: boolean;
  /** Where Blender Lab listens once granted; a master's agents reach it through `forwards`. */
  mcpPort: number | null;
  readonly forwardLock: Semaphore.Semaphore;
  /** Its last thread left while T3 couldn't ask it to quit; asked again once it can. */
  retryQuit: boolean;
  /** A desktop Blender T3 couldn't ask was running when this master started. */
  desktopUnchecked: boolean;
  openFile: string | null | undefined;
  /** The real path of the file Blender has open now, which no other hosted Blender may open. */
  openRealPath: string | null;
  /** The files watched for changes on disk: the open file, by its name and its real path. */
  readonly watched: SubscriptionRef.SubscriptionRef<ReadonlyArray<string>>;
  /** The add-on says the open file changed on disk since Blender read or saved it. */
  stale: boolean;
  /** A reload kept the unsaved changes of this file as its copy, which the pane offers. */
  reloadKept: { readonly key: string; readonly at: number } | null;
  /** Edits outside the .blend that held a quit, while the add-on says they are unsaved. */
  heldEdits: UnkeepableEdits | null;
  /** What holds the reload of a stale file, as the add-on last said. */
  staleBlocked: HostedBlenderReloadBlocker | null;
  /** A disk change seen while a save or restore was under way, checked once it is over. */
  diskCheckWaiting: boolean;
  /** The key of the copy the last `reloading` kept, which its `reloaded` offers. */
  keptReload: string | null;
  /** The copy (by when it was kept) whose work the scene holds, since the load that restored it. */
  contained: { readonly keptAt: number | undefined; readonly loadedAt: number | undefined } | null;
  /** A restore in place is under way, until what it displaced is kept; another is refused. */
  restoring: boolean;
  /** The copy (by when it was kept) the last confirmed save retires, if it held its work. */
  retires: number | null;
  /** Asks for a look at the file, settled as a watch event is. */
  readonly diskNudges: Queue.Queue<void>;
  /** The workspace's real path, which the open file is named under. */
  readonly workspaceRoot: string;
  mcpVersion: string | null;
  /** The agent is acting through Blender Lab, as the add-on reports it; for the pane's badge. */
  agentActing: boolean;
  /** What another program's hook was last told of its agent listener, on this connection. */
  programAgentAccess: boolean | null;
  /** This run's id, also in the program's `T3_PROGRAM_INSTANCE_ID`. */
  readonly instanceId: string;
  /** Agent calls driving it now, which lock viewers out as `agentActing` does. */
  agentCalls: number;
  /** `program_input` calls take turns. */
  readonly inputLock: Semaphore.Semaphore;
  /** Single-frame captures the helper hasn't answered yet, by the file each is written to. */
  readonly frames: Map<
    string,
    Deferred.Deferred<{ readonly width: number; readonly height: number }, string>
  >;
  /** The size of the agent's latest screenshot, whose pixels `program_input` takes. */
  lastShot: { readonly width: number; readonly height: number } | null;
  /** The latest screenshot itself, which a passed test keeps. */
  lastFrame: ProgramFrame | null;
  /** The executable this launch runs. */
  readonly program: string;
  /** A built-in program's version as its setup found it at launch. */
  readonly version?: string;
  /** The helper captured a window the profile's rule matched. */
  windowMatched: boolean;
  /** The kinds of evidence this launch's test already went to `ProgramTested` with. */
  readonly testReported: Set<ProgramTest["evidence"]>;
  /** The keyboard layout a viewer last set, which typing for the agent switches away from. */
  keymap: { readonly layout: string; readonly variant: string } | null;
  /**
   * Which viewer controls the mouse and keyboard. There is no agent side: the agent works
   * through its own MCP connection, so a viewer in control never pauses it.
   */
  readonly session: SessionControl;
  readonly held: HeldInput;
  /** Blender holds the mouse (a grab or orbit), so the controller sends relative motion. */
  cursorCaptured: boolean;
  /** The display size last asked of the helper. */
  displaySize: string;
  /** Whether the helper captures and encodes; it starts paused until a viewer shows it. */
  capturing: boolean;
  readonly bitrate: BitrateControl;
  /** The viewer whose acks the bitrate follows. */
  bitrateLead: string | null;
}

const isHostedBlenderError = Schema.is(HostedBlenderError);

/**
 * Unsaved is the hook's word: Blender's add-on, or another hook that speaks `state` once it has
 * reported on the connection it has now. Until then, and once it is lost, the title says.
 */
const unsavedFromHook = (instance: Instance) =>
  hookSupports(instance.profile, "state") &&
  (hasBlenderExtension(instance.profile) || instance.stateReported);

/** Whose staged copies a launch's hook leaves, and named with which extensions. */
/**
 * Whose staged copies a launch's hook leaves, named with which extensions, and which of them the
 * end of the run or salvage may keep. Blender's notes name only the file, and every one is kept,
 * as before; another hook's name the operation that staged it, kept only for a reload of a hook
 * that reloads or a restore T3 let replace unsaved work.
 */
interface Staging {
  readonly profile: string;
  readonly extensions: ReadonlyArray<string>;
  readonly blender: boolean;
  readonly reloads: boolean;
  readonly restores: ReadonlySet<number>;
}
const stagingOf = (
  profile: HostedProgramProfile,
  restores: ReadonlySet<number> = new Set(),
): Staging => ({
  profile: profile.id,
  extensions: profile.project.extensions,
  blender: hasBlenderExtension(profile),
  reloads: hookSupports(profile, "reload"),
  restores,
});
/** In a launch folder: the ids of restores T3 let replace unsaved work, one per line. */
const AUTHORIZED_RESTORES = "authorized-restores";
const restoresOf = (text: string): ReadonlySet<number> =>
  new Set(
    text
      .split("\n")
      .filter((line) => /^\d+$/.test(line))
      .map(Number),
  );
/** A staged copy's note: Blender's as it always was; another hook's never a project file's name. */
const noteNameOf = (staging: Staging, stem: string) =>
  `${stem}${staging.blender ? ".json" : ".t3-note.json"}`;
const NOTE_PATTERN = { blender: /^t3-reload-\d+\.json$/, hook: /^t3-reload-\d+\.t3-note\.json$/ };

/** A hook other than Blender's that quits its program: T3 bounds its own waits on it. */
const quitsByOtherHook = (instance: Instance) =>
  hookSupports(instance.profile, "quit") && !hasBlenderExtension(instance.profile);

/**
 * What T3 asked the hook by this id, while it still waits on it: a save until answered or given
 * up on, a request until its reply, a quit while it counts. Anything else is forgotten.
 */
const liveAsk = (instance: Instance, id: number): HookAsk | undefined => {
  const kind = instance.asked.get(id);
  const live =
    kind === "save"
      ? instance.saves.has(id)
      : kind === "request"
        ? instance.requests.has(id)
        : kind !== undefined && instance.quits.has(id);
  if (live) return kind;
  instance.asked.delete(id);
  return undefined;
};

/** Clean or not by its main window's title marker; unknown without the marker or the window. */
const titleSays = (
  profile: HostedProgramProfile,
  windows: ReadonlyArray<HelperWindow>,
): Unsaved => {
  const marker = profile.window.unsavedTitleMarker;
  const main = namedMainWindowOf(profile, windows);
  return marker === undefined || main === undefined ? "unknown" : !main.title.includes(marker);
};

/**
 * T3 has stopped waiting on this request of another hook (answered, timed out or given up on):
 * no later answer about it counts, however long its quit record is kept for the run's end.
 * Blender's requests keep the lifetimes they always had.
 */
const stopWaiting = (instance: Instance, id: number | undefined) => {
  if (id === undefined || hasBlenderExtension(instance.profile)) return;
  instance.asked.delete(id);
  instance.requests.delete(id);
  instance.saves.delete(id);
};

/** An agent is driving it, through its MCP or T3's own input: viewers keep their hands off. */
const agentLocked = (instance: Instance) => instance.agentActing || instance.agentCalls > 0;

const mainWindowOf = (windows: ReadonlyArray<HelperWindow>) =>
  windows.find((window) => window.main);

/**
 * The main window, only when it is the one the profile's rule names: without a rule the helper's
 * main window is a guess (a splash, a palette), whose title says nothing of the file.
 */
const namedMainWindowOf = (profile: HostedProgramProfile, windows: ReadonlyArray<HelperWindow>) => {
  const { titleMatch, appIdMatch } = profile.window;
  const main = mainWindowOf(windows);
  if (main === undefined || main.parent !== null) return undefined;
  if (titleMatch === undefined && appIdMatch === undefined) return undefined;
  const titled =
    titleMatch === undefined || main.title.toLowerCase().includes(titleMatch.toLowerCase());
  const named = appIdMatch === undefined || main.appId.toLowerCase() === appIdMatch.toLowerCase();
  return titled && named ? main : undefined;
};

/**
 * A close left it at its own prompt, or with no visible answer, while its file may be unsaved:
 * the person decides there. A clean program slow to exit isn't waiting on anyone.
 */
const waitingAtPrompt = (instance: Instance) =>
  instance.clean !== true &&
  (instance.closing?.shown === "prompt" || instance.closing?.shown === "noAnswer");

/** Starts a profile's recovery file name that sits beside the project, not in its temp folder. */
const PROJECT_DIR = "{projectDir}/";
/** The largest file beside a project T3 copies as a recovery copy. */
const MAX_BESIDE_RECOVERY_BYTES = 4 * 1024 ** 3;

const masterKey = (blendPath: string) => `master:${blendPath}`;

/**
 * A program a leftover launch names that this server can't name now (a profile since removed):
 * its card comes back as its own, with no file of its own that T3 knows to keep.
 */
const unnamedProgram = (id: string): HostedProgramProfile => {
  const { hook: _hook, mcp: _mcp, agent: _agent, ...base } = BLENDER_PROFILE;
  return { ...base, id, name: id, origin: "user", recovery: { files: [], note: "" } };
};
/** One working program of each profile per thread. */
const workingKey = (threadId: string, profileId: string) => `working:${threadId}:${profileId}`;
/**
 * A master Blender is one session its threads share, so its copy has one owner of its own,
 * kept under the master file's real path, whichever threads used it.
 */
const MASTER_OWNER = ThreadId.make("t3:master");
const masterFileOf = (blendPath: string): KeptFile =>
  blendPath === "" ? { kind: "untitled" } : { kind: "outside", path: blendPath };

/** What a thread shows of one of its programs while it has something to show. */
type ProgramState =
  | HostedBlenderRunningState
  | { readonly status: "failed" }
  | {
      readonly status: "closed" | "crashed";
      readonly copies: readonly [HostedBlenderKeptCopy, ...HostedBlenderKeptCopy[]];
    };

/** A thread's Blender, the state itself, and its other programs, each named. */
interface PublishedState {
  readonly blender: ProgramState | undefined;
  readonly others: ReadonlyArray<HostedProgramState>;
}

const HOOK_MESSAGES = HostedProgramHookMessage.literals;

const sameState = (a: HostedBlenderThreadState, b: HostedBlenderThreadState) =>
  JSON.stringify(a) === JSON.stringify(b);

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const net = yield* NetService.NetService;
  const setup = yield* HostedBlenderSetup.HostedBlenderSetup;
  const settings = yield* ServerSettings.ServerSettingsService;
  // Unreadable settings show the strip, as it is by default.
  const timelineShown = settings.getSettings.pipe(
    Effect.map((value) => value.hostedPrograms.extensions.blender.timeline),
    Effect.orElseSucceed(() => true),
  );
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const watcher = yield* BlendFileWatcher.BlendFileWatcher;
  const environment = yield* HostProcess.Environment;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const agents = yield* Effect.serviceOption(HostedBlenderAgents.HostedBlenderAgents);
  const desktop = yield* Effect.serviceOption(DesktopBlender.DesktopBlender);
  const budgets = yield* Effect.serviceOption(ProgramBudgets.ProgramBudgets);
  // Threads settled, archived or deleted: what they asked for that hasn't started never starts.
  const endedThreads = yield* PubSub.unbounded<ThreadId>();
  let endings = 0;
  const endedAt = new Map<ThreadId, number>();
  /** Marked before anything waits, so a launch registering after it sees it. */
  const markEnded = (threadId: ThreadId) =>
    Effect.sync(() => {
      endedAt.set(threadId, ++endings);
    }).pipe(Effect.andThen(PubSub.publish(endedThreads, threadId)));
  // Where setup finds the helper, for a program other than Blender when Blender isn't set up.
  const hiddenDisplay = yield* Effect.serviceOption(HiddenDisplayBinary.HiddenDisplayBinary);
  const lookupContext = yield* Effect.context<
    | FileSystem.FileSystem
    | Path.Path
    | ThreadManagementService.ThreadManagementService
    | ProjectService.ProjectService
  >();
  const serviceScope = yield* Effect.scope;
  const signalProcess = yield* LeftoverSignal;
  const heldWords = yield* HeldWords;
  const holdGate = yield* HoldGate;
  const releasedFinishTimeout = yield* ReleasedFinishTimeout;
  const hooklessTimings = yield* HooklessTimings;
  const programTested = yield* ProgramTested;
  /** The version Blender's setup check found, as the readiness a launch reads gives it. */
  const setupBlenderVersion = Stream.runHead(setup.readiness).pipe(
    Effect.map((readiness) => {
      const ready = Option.getOrNull(readiness);
      return ready?.status === "ok" ? ready.blenderVersion : undefined;
    }),
  );
  /**
   * A close this launch answered, by exiting cleanly or showing its prompt. With a window its
   * profile's rule matched, the profile passed a test: reported once per launch.
   */
  const closeAnswered = (instance: Instance, evidence: ProgramTest["evidence"]) =>
    Effect.suspend(() => {
      if (!instance.windowMatched || instance.testReported.has(evidence)) return Effect.void;
      instance.testReported.add(evidence);
      return programTested({
        profile: instance.profile,
        program: instance.program,
        threadId: instance.threadId,
        frame: instance.lastFrame,
        evidence,
        ...(instance.version === undefined ? {} : { version: instance.version }),
      }).pipe(Effect.forkIn(serviceScope), Effect.asVoid);
    });
  /** How long a quit of this program is given: another hook's, T3's own bound on it. */
  const quitTimeoutOf = (instance: Instance) =>
    quitsByOtherHook(instance) ? hooklessTimings.hookAnswer : QUIT_TIMEOUT;
  const launchRecordGate = yield* LaunchRecordGate;
  // Runs live here, so on shutdown they are ended with recovery copies before it closes.
  const runScope = yield* Scope.fork(serviceScope);
  let screenshots = 0;
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  let nextViewerId = 0;
  let nextShownAt = 0;

  // Each launch and master relay gets an identity of its own, which ends with it.
  let launches = 0;
  let relays = 0;
  const instances = new Map<string, Instance>();
  // Hosted Blender was switched off in Settings; see the readiness subscription below.
  let switchedOff = false;
  // T3 is stopping: no quit waits on edits to be saved.
  let shuttingDown = false;
  const states = yield* SubscriptionRef.make<ReadonlyMap<string, PublishedState>>(new Map());
  const running = yield* SubscriptionRef.make<HostedBlenderRunningList>([]);
  // Each thread's profiles whose last start failed, until they open a file again.
  const failedStarts = new Map<string, Set<string>>();
  const failStart = (threadId: string, profileId: string) =>
    failedStarts.set(threadId, new Set([...(failedStarts.get(threadId) ?? []), profileId]));
  /** True when it cleared one. */
  const clearFailedStart = (threadId: string, profileId: string) => {
    const profiles = failedStarts.get(threadId);
    if (profiles?.delete(profileId) !== true) return false;
    if (profiles.size === 0) failedStarts.delete(threadId);
    return true;
  };
  // What each thread's Blenders left, one record per file (by `fileKeyOf`), until a newer copy
  // of that file, a confirmed save of it, or Discard. Mirrors the records under `recovery/`.
  const records = new Map<string, Map<string, RecoveryRecord>>();
  // Copies whose last restore failed, by `copyId`; the copy is kept and the pane says so.
  const failedRestores = new Set<string>();
  // Copies whose file the last Reopen found gone, by `copyId`; the pane shows where the copy is.
  const missingOriginals = new Set<string>();
  const copyId = (threadId: string, key: string) => `${threadId}\n${key}`;
  // Each thread's working copy in each program, by its record's id, as last opened: copy-back
  // takes it, and the thread's state names it, with its master, among `copyTargets`. A program's
  // copy never replaces another program's.
  const selectedCopies = new Map<string, string>();
  const copyTargets = yield* SubscriptionRef.make<
    ReadonlyMap<ThreadId, ReadonlyArray<HostedProgramCopyTarget>>
  >(new Map());
  /** One thread's place for one program, which its master and copy-back target each have. */
  const programSlot = (threadId: ThreadId, profileId: string) => `${profileId}\n${threadId}`;
  // The profiles opens have named, by id: a record names its program by id alone.
  // Agents' profiles are known from the start, so a restart salvages their launches by their
  // own rules before anything opens them again.
  const knownProfiles = new Map<string, HostedProgramProfile>([
    [BLENDER_PROFILE.id, BLENDER_PROFILE],
    ...(yield* (yield* AgentProfiles).current).map((profile): [string, HostedProgramProfile] => [
      profile.id,
      profile,
    ]),
  ]);
  const profileNamed = (id: string) => knownProfiles.get(id) ?? null;
  /** Its program puts a kept copy back itself: Blender's extension, or a hook that restores. */
  const restoresKept = (profile: HostedProgramProfile | null) =>
    profile === null || hasBlenderExtension(profile) || hookSupports(profile, "restore");
  /**
   * Each thread's master file in each program, by `programSlot`: its checked real path, and what
   * T3 last saw of it.
   */
  const threadMasters = new Map<
    string,
    {
      readonly threadId: ThreadId;
      readonly blendPath: string;
      readonly relativePath: string;
      desktop: "open" | "noAddon" | null;
      desktopDirty: boolean;
      /** The desktop Blender's own path for the file, which may be another link to it. */
      desktopPath: string | null;
      /** The provider session whose agent copies back through it, while that stays current. */
      agentSession: string | null;
      /**
       * Opened by the person or an agent. Only known (its working copy was made from it), a
       * master is never joined to, nor moved with, a master Blender another thread starts.
       */
      chosen: boolean;
      /** The program its working copy opens in, which opens the master too. */
      profile: HostedProgramProfile;
    }
  >();
  type KnownMaster = typeof threadMasters extends Map<string, infer Known> ? Known : never;
  /** The master program running on `known`'s file in its own program; another's is never it. */
  const masterInstanceOf = (known: KnownMaster) => {
    const instance = instances.get(masterKey(known.blendPath));
    return instance?.profile.id === known.profile.id ? instance : undefined;
  };
  /** The thread's master in the program, Blender's unless named. */
  const masterOf = (threadId: ThreadId, profileId: string = BLENDER_PROFILE_ID) =>
    threadMasters.get(programSlot(threadId, profileId));
  /** Every master the thread has, one per program. */
  const mastersOf = (threadId: ThreadId) =>
    [...threadMasters.values()].filter((known) => known.threadId === threadId);
  const setMaster = (known: KnownMaster) =>
    threadMasters.set(programSlot(known.threadId, known.profile.id), known);
  /** Forgets `known`, unless the thread chose another master in that program meanwhile. */
  const dropMaster = (known: KnownMaster) => {
    const slot = programSlot(known.threadId, known.profile.id);
    if (threadMasters.get(slot) !== known) return;
    threadMasters.delete(slot);
    heldStale = true;
  };
  // Masters whose last start failed, by real path, until they are opened again.
  const failedMasters = new Map<string, HostedProgramProfileId>();
  // By `programSlot`.
  const masterStates = yield* SubscriptionRef.make<ReadonlyMap<string, HostedBlenderMasterState>>(
    new Map(),
  );
  const userResourcesLock = yield* Semaphore.make(1);
  // File claims and master membership change one at a time: opens, joins and releases.
  const claimLock = yield* Semaphore.make(1);
  /** Master files claimed while the desktop Blender is asked, before their Blender starts. */
  const reserved = new Set<string>();
  const rootDir = stateRootOf(path, config.stateDir, BLENDER_PROFILE.id);
  const legacyRootDir = legacyStateRootOf(path, config.stateDir, BLENDER_PROFILE.id) ?? rootDir;
  // Folders, relative to a root, whose copy or record an earlier build left in its root: they
  // stay there and change there until removed.
  const legacyFolders = new Set<string>();
  const placed = (folder: string) =>
    path.join(legacyFolders.has(folder) ? legacyRootDir : rootDir, folder);
  // Each profile's launches are its own: `hosted-programs/<profile>/launches`.
  const launchesDirOf = (profile: HostedProgramProfile) =>
    path.join(stateRootOf(path, config.stateDir, profile.id), "launches");
  // Thread ids are opaque, so each gets a folder name that can't leave `recovery/`.
  /** A profile's temp folder of one thread's (or master's) own, kept across its relaunches. */
  const threadTempOf = (profile: HostedProgramProfile, name: string) =>
    path.join(stateRootOf(path, config.stateDir, profile.id), "temp", name);
  const threadTempName = (threadId: string) => Buffer.from(threadId).toString("base64url");
  const recoveryFolder = (threadId: string) =>
    path.join("recovery", Buffer.from(threadId).toString("base64url"));
  // A file's key can be a long path, so its folder is named by the key's hash.
  const copyFolder = (threadId: string, key: string) =>
    path.join(recoveryFolder(threadId), NodeCrypto.createHash("sha256").update(key).digest("hex"));
  const copyDir = (threadId: string, key: string) => placed(copyFolder(threadId, key));
  /** Where the copy kept for `key` is: by its record's own name, `session.blend` without one. */
  const sessionPath = (threadId: string, key: string, record?: RecoveryRecord) => {
    const named = (record ?? records.get(threadId)?.get(key))?.copyName;
    // A name from disk is only ever a file beside the record.
    const name =
      named === undefined || named === "" || named === "." || named === ".." || /[\\/]/.test(named)
        ? "session.blend"
        : named;
    return path.join(copyDir(threadId, key), name);
  };
  // The working copies `blender_start` made, by id, until they are deleted. Mirrors the records
  // under `working-copies/`, where a held copy's file sits beside its record.
  const workingCopiesDir = path.join(
    heldRecordsRootOf(path, config.stateDir, BLENDER_PROFILE.id),
    "working-copies",
  );
  const workingCopies = new Map<string, WorkingCopyRecord>();
  // Held copies whose master changed on disk since they were held, as last checked.
  const behindMaster = new Set<string>();
  // Copies T3 couldn't prove its own when it last tried to hold them, and when, or that it left
  // because a newer save came in as it moved them and another file took their place.
  const leftInProject = new Map<string, { readonly at: number; readonly setAside: boolean }>();
  // Moves and deletions of one working copy run one at a time, by its path; other copies don't
  // wait. Opens of a recorded copy take the same lock.
  const copyLocks = yield* KeyedLock.make<string>();
  // Asks for another pass over the working copies, as a released Blender's end does.
  const sweepRequests = yield* Queue.sliding<void>(1);
  const heldList = yield* SubscriptionRef.make<HostedBlenderHeldList>([]);
  // Held copies' projections are rebuilt only once a copy's record, a master's revision as last
  // checked, or a thread's master has changed since: not on every state publish.
  let heldStale = true;
  const heldBehinds = yield* SubscriptionRef.make<ReadonlyMap<ThreadId, HostedBlenderHeldBehind>>(
    new Map(),
  );
  const withFiles = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  const notOwnCopy = (record: WorkingCopyRecord) =>
    withFiles(WorkingCopies.notOwnCopy(record, profileNamed(record.profile)));
  const renameOut = (from: string, held: string) => withFiles(WorkingCopies.renameOut(from, held));
  const copyOut = (from: string, held: string) => withFiles(WorkingCopies.copyOut(from, held));
  const takeCopied = (from: string, copied: WorkingCopies.CopiedFile) =>
    withFiles(WorkingCopies.takeCopied(from, copied));
  /** Only a file the record says a hold set aside goes back: any other is not T3's to move. */
  const restoreAside = (record: WorkingCopyRecord) =>
    record.aside === undefined
      ? Effect.succeed("restored" as const)
      : withFiles(WorkingCopies.restoreAside(record.path, record.aside));
  const copyHeldBack = (held: string, to: string) => withFiles(WorkingCopies.copyBack(held, to));
  const linkBack = (held: string, to: string) => withFiles(WorkingCopies.linkBack(held, to));
  const clearPlaceholder = (to: string) => withFiles(WorkingCopies.clearPlaceholder(to));
  const prepareHeldFolder = (root: string, held: string) =>
    withFiles(WorkingCopies.prepareHeldFolder(root, held));
  const heldFolderInside = (root: string) => withFiles(WorkingCopies.heldFolderInside(root));
  // Only after `notOwnCopy` passed, which only a known profile does.
  const removeBackups = (record: WorkingCopyRecord) =>
    withFiles(
      WorkingCopies.removeBackups(
        record.path,
        record.master,
        profileNamed(record.profile) ?? BLENDER_PROFILE,
      ),
    );
  const workingCopyId = (threadId: string, copyPath: string) =>
    NodeCrypto.createHash("sha256").update(`${threadId}\n${copyPath}`).digest("hex");
  const workingCopyDir = (id: string) => path.join(workingCopiesDir, id);
  // In T3's state: copies held by earlier builds, and those whose master is across a mount.
  const heldFileOf = (id: string) => path.join(workingCopyDir(id), "copy.blend");
  /** Where a held copy's file is, or goes while it is being held. */
  const payloadOf = (id: string, record: WorkingCopyRecord) => record.heldFile ?? heldFileOf(id);
  const heldExpiry = (record: WorkingCopyRecord) =>
    (record.heldAt ?? 0) + Duration.toMillis(HELD_COPY_LIMIT);

  /**
   * The thread's own held copies, as the pane's kept copies: Reopen puts one back and opens it.
   * One whose file also has a recovery copy is that copy, marked held.
   */
  const heldCardOf = (record: WorkingCopyRecord): HostedBlenderKeptCopy | null =>
    record.state === "held" && record.relativePath !== undefined
      ? {
          key: copyKeyOf(record.profile, { kind: "workspace", relativePath: record.relativePath }),
          kind: "closed",
          file: { kind: "workspace", relativePath: record.relativePath },
          recovery: false,
          keptAt: record.heldAt ?? 0,
          held: true,
        }
      : null;
  // Built again only once a copy's record changes: every state publish reads them.
  let heldCards: ReadonlyMap<string, ReadonlyArray<HostedBlenderKeptCopy>> | null = null;
  /** Each thread's held cards, in one pass over the records. */
  const heldCardsByThread = () => {
    if (heldCards !== null) return heldCards;
    const cards = new Map<string, Array<HostedBlenderKeptCopy>>();
    for (const record of workingCopies.values()) {
      const card = heldCardOf(record);
      if (card === null) continue;
      const thread = cards.get(record.threadId) ?? [];
      thread.push(card);
      cards.set(record.threadId, thread);
    }
    heldCards = cards;
    return cards;
  };
  /** The pane's kept copies: the recovery copies, and the held copies with no recovery copy. */
  const shownCopiesOf = (
    threadId: string,
    held: ReadonlyArray<HostedBlenderKeptCopy>,
  ): Array<HostedBlenderKeptCopy> => {
    const keys = new Set(held.map((card) => card.key));
    const kept = copiesOf(threadId).map((copy) =>
      keys.has(copy.key) ? { ...copy, held: true } : copy,
    );
    const shown = new Set(kept.map((copy) => copy.key));
    return [...kept, ...held.filter((card) => !shown.has(card.key))].toSorted(
      (a, b) => (b.keptAt ?? 0) - (a.keptAt ?? 0),
    );
  };

  /**
   * Other threads' held copies of one of the thread's masters that it moved past, unanswered: one
   * master's at a time, so the notice names the only master its answer touches.
   */
  const heldBehindOf = (threadId: ThreadId): HostedBlenderHeldBehind | undefined => {
    const behindOf = (known: KnownMaster) =>
      [...workingCopies].filter(
        ([id, record]) =>
          record.state === "held" &&
          record.master === known.blendPath &&
          record.profile === known.profile.id &&
          record.threadId !== threadId &&
          record.kept !== true &&
          behindMaster.has(id),
      );
    const [known, behind] =
      mastersOf(threadId)
        .map((master) => [master, behindOf(master)] as const)
        .find(([, copies]) => copies.length > 0) ?? [];
    const [first, ...rest] = (behind ?? []).map(([id, record]) => ({
      id,
      heldAt: record.heldAt ?? 0,
    }));
    if (first === undefined || known === undefined || behind === undefined) return undefined;
    return {
      copies: [first, ...rest],
      master: known.relativePath,
      threadTitles: [...new Set(behind.map(([, record]) => record.threadTitle ?? ""))].filter(
        (title) => title !== "",
      ),
      bytes: behind.reduce((total, [, record]) => total + (record.bytes ?? 0), 0),
      expiresAt: Math.min(...behind.map(([, record]) => heldExpiry(record))),
    };
  };

  const publishHeld = () =>
    Effect.suspend(() => {
      if (!heldStale) return Effect.void;
      heldStale = false;
      return SubscriptionRef.set(
        heldBehinds,
        new Map(
          Array.from(
            new Set(Array.from(threadMasters.values(), (known) => known.threadId)),
          ).flatMap((threadId) => {
            const behind = heldBehindOf(threadId);
            return behind === undefined ? [] : [[threadId, behind] as const];
          }),
        ),
      ).pipe(
        Effect.andThen(
          SubscriptionRef.set(
            heldList,
            [...workingCopies]
              .flatMap(([id, record]): HostedBlenderHeldList => {
                const entry = {
                  id,
                  threadId: record.threadId,
                  threadTitle: record.threadTitle ?? "",
                  master: record.master,
                  path: record.path,
                  bytes: record.bytes ?? 0,
                };
                const left = leftInProject.get(id);
                if (record.state !== "held") {
                  return left === undefined || record.state !== "live"
                    ? []
                    : [
                        {
                          ...entry,
                          heldAt: left.at,
                          leftInProject: true,
                          ...(left.setAside ? { setAside: asideOf(record.path) } : {}),
                        },
                      ];
                }
                return [
                  {
                    ...entry,
                    heldAt: record.heldAt ?? 0,
                    expiresAt: heldExpiry(record),
                    ...(behindMaster.has(id) ? { behind: true } : {}),
                    ...(record.kept === true ? { kept: true } : {}),
                  },
                ];
              })
              .toSorted((a, b) => b.heldAt - a.heldAt),
          ),
        ),
      );
    });

  /** The thread's copies, newest first, as the pane and the agent see them. */
  /** What a card shows of a kept copy's record, a working program's or a master's alike. */
  const recordCardOf = (owner: string, key: string, record: RecoveryRecord) => ({
    key,
    kind: record.kind,
    recovery: record.recovery,
    keptAt: record.keptAt,
    ...(record.reloaded === true ? { reloaded: true } : {}),
    ...(failedRestores.has(copyId(owner, key)) ? { restoreFailed: true } : {}),
    ...(record.programTemp === undefined ? {} : { programRecovery: true }),
  });

  const copiesOf = (threadId: string): Array<HostedBlenderKeptCopy> =>
    Array.from(records.get(threadId)?.values() ?? [])
      .toSorted((a, b) => b.keptAt - a.keptAt)
      .map((record) => {
        const key = copyKeyOf(record.profile, record.file);
        return {
          ...recordCardOf(threadId, key, record),
          file: record.file,
          ...(missingOriginals.has(copyId(threadId, key)) ? { missing: true } : {}),
          // T3 reopens only workspace files it still finds, and restores only through a hook that
          // can; the person can find any other copy here.
          ...(record.recovery &&
          (record.file.kind !== "workspace" ||
            missingOriginals.has(copyId(threadId, key)) ||
            !restoresKept(profileNamed(record.profile)))
            ? { copyPath: sessionPath(threadId, key) }
            : {}),
        };
      });

  /** The file Blender has open now, once it has said, as the client names it. */
  const openFileOf = (instance: Instance): { readonly openFile?: KeptFile } =>
    instance.openFile === undefined
      ? {}
      : { openFile: keptFileOf(instance.openFile ?? "", instance.workspaceRoot, path.relative) };

  /** The copy a reload kept, while it is still the open file's, and a reload being held. */
  const reloadKeptOf = (instance: Instance) => {
    const kept = instance.reloadKept;
    return {
      ...(kept !== null &&
      kept.key === copyKeyOf(instance.profile.id, instance.endFile.file) &&
      records.get(ownerOf(instance))?.get(kept.key)?.recovery === true
        ? { reloadKept: kept }
        : {}),
      ...(instance.stale && instance.staleBlocked !== null
        ? { reloadBlocked: instance.staleBlocked }
        : {}),
      ...(instance.heldEdits === null ? {} : { quitHeld: instance.heldEdits }),
    };
  };

  /** What a program without a hook can't say of its file, and its prompt waiting for the person. */
  // Unknown for a program with no hook and no title marker, and for a hooked one until its hook
  // has reported the file (as while Blender starts).
  const unsavedOf = (instance: Instance) => ({
    ...((unsavedFromHook(instance) ? !instance.stateReported : instance.clean === "unknown")
      ? { unsavedUnknown: true }
      : {}),
    ...(waitingAtPrompt(instance) ? { waitingAtPrompt: { program: instance.profile.name } } : {}),
  });

  /** A working program as its thread sees it, by the name the thread opened its file by. */
  const workingStateOf = (instance: Instance, relativePath: string): HostedBlenderRunningState => ({
    status: instance.status,
    relativePath,
    dirty: instance.dirty,
    ...unsavedOf(instance),
    ...(agentLocked(instance) ? { agentActing: true } : {}),
    ...(instance.workingOnOriginal ? { workingOnOriginal: true } : {}),
    ...openFileOf(instance),
    ...reloadKeptOf(instance),
    ...(instance.stats?.softwareEncode === true ? { softwareEncode: true } : {}),
  });

  const publishRunning = () =>
    Effect.suspend(() =>
      SubscriptionRef.set(
        running,
        Array.from(instances.values(), (instance) => ({
          threadId: instance.threadId,
          status: instance.status,
          relativePath: instance.relativePath,
          dirty: instance.dirty,
          ...openFileOf(instance),
          memoryBytes: instance.memoryBytes,
          ...(instance.gpuMemoryBytes === null ? {} : { gpuMemoryBytes: instance.gpuMemoryBytes }),
          ...(instance.heldEdits === null ? {} : { quitHeld: instance.heldEdits }),
          // A master may have no thread left, so Quit names it by its own key.
          ...(instance.role === "master" ? { master: instance.key } : {}),
          ...(instance.profile.id === BLENDER_PROFILE_ID
            ? {}
            : { program: programOf(instance.profile.id) }),
          ...(instance.stats?.softwareEncode === true ? { softwareEncode: true } : {}),
        })),
      ),
    );

  /**
   * The master copy a thread's Master side shows, while none runs: the newest of its master
   * file's and those kept of another file its master Blender had open. `own` is the former.
   */
  const masterCopyOf = (known: KnownMaster | undefined) => {
    if (known === undefined) return undefined;
    const ownKey = copyKeyOf(known.profile.id, masterFileOf(known.blendPath));
    const [newest] = Array.from(records.get(MASTER_OWNER) ?? [])
      // Only this program's: another program's master of the same file keeps its own copies.
      .filter(
        ([key, record]) =>
          record.profile === known.profile.id &&
          (key === ownKey || record.master === known.blendPath),
      )
      .toSorted(([, a], [, b]) => b.keptAt - a.keptAt);
    return newest === undefined
      ? undefined
      : { known, key: newest[0], record: newest[1], own: newest[0] === ownKey };
  };

  /** The master copy `key` names: of the named program's master, else of any of the thread's. */
  const masterCopyNamed = (threadId: ThreadId, key: string | undefined, profileId?: string) =>
    (profileId === undefined ? mastersOf(threadId) : [masterOf(threadId, profileId)])
      .map(masterCopyOf)
      .find((copy) => copy?.key === key);

  // A running Blender outranks what an earlier one left to reopen, and that outranks a failed
  // start, so a restore that fails to start still offers its recovery copy.
  const masterStateOf = (known: KnownMaster): HostedBlenderMasterState => {
    const profile = known.profile.id;
    const instance = masterInstanceOf(known);
    if (instance?.masterThreads.has(known.threadId)) {
      return {
        profile,
        // Unavailable while a quit it may still carry out is unsettled.
        status: cancellingQuit(instance) ? "starting" : instance.status,
        relativePath: known.relativePath,
        dirty: instance.dirty,
        ...unsavedOf(instance),
        ...(agentLocked(instance) ? { agentActing: true } : {}),
        ...openFileOf(instance),
        ...reloadKeptOf(instance),
        ...(instance.desktopUnchecked ? { desktopUnchecked: true } : {}),
      };
    }
    // The master's one copy, shown to each thread under its own name for the file. One of
    // another file its master Blender had open is shown by that file's path, with where it is.
    const copy = masterCopyOf(known);
    if (copy !== undefined) {
      const { key, record, own } = copy;
      return {
        profile,
        status: record.kind,
        relativePath: known.relativePath,
        copies: [
          {
            ...recordCardOf(MASTER_OWNER, key, record),
            file: own ? { kind: "workspace", relativePath: known.relativePath } : record.file,
            ...(!own && record.recovery ? { copyPath: sessionPath(MASTER_OWNER, key) } : {}),
            ...(missingOriginals.has(copyId(MASTER_OWNER, key))
              ? {
                  missing: true,
                  ...(record.recovery ? { copyPath: sessionPath(MASTER_OWNER, key) } : {}),
                }
              : {}),
          },
        ],
      };
    }
    if (failedMasters.has(known.blendPath)) {
      return { profile, status: "failed", relativePath: known.relativePath };
    }
    return {
      profile,
      status: "notOpen",
      relativePath: known.relativePath,
      desktop: known.desktop,
      desktopDirty: known.desktopDirty,
    };
  };

  /** The profile a thread's kept or held card belongs to: its record's, else Blender's. */
  const cardProfileOf = (threadId: string, key: string) =>
    records.get(threadId)?.get(key)?.profile ??
    Array.from(workingCopies.values()).find(
      (record) =>
        record.threadId === threadId &&
        record.relativePath !== undefined &&
        copyKeyOf(record.profile, { kind: "workspace", relativePath: record.relativePath }) === key,
    )?.profile ??
    BLENDER_PROFILE_ID;

  /**
   * What each thread shows of each of its programs, by profile: a running one outranks what an
   * earlier run left to reopen, which outranks a failed start.
   */
  const programStates = () => {
    const byThread = new Map<string, Map<string, ProgramState>>();
    const put = (threadId: string, profileId: string, state: ProgramState) => {
      const programs = byThread.get(threadId) ?? new Map<string, ProgramState>();
      programs.set(profileId, state);
      byThread.set(threadId, programs);
    };
    for (const [threadId, profiles] of failedStarts) {
      for (const profileId of profiles) put(threadId, profileId, { status: "failed" });
    }
    const held = heldCardsByThread();
    // Only threads with something to show: a recovery copy or a held copy.
    for (const threadId of new Set([...records.keys(), ...held.keys()])) {
      const byProfile = new Map<string, Array<HostedBlenderKeptCopy>>();
      for (const card of shownCopiesOf(threadId, held.get(threadId) ?? [])) {
        const profileId = cardProfileOf(threadId, card.key);
        byProfile.set(profileId, [...(byProfile.get(profileId) ?? []), card]);
      }
      for (const [profileId, [newest, ...rest]] of byProfile) {
        if (newest !== undefined) {
          put(threadId, profileId, { status: newest.kind, copies: [newest, ...rest] });
        }
      }
    }
    for (const instance of instances.values()) {
      if (instance.role !== "working") continue;
      put(instance.threadId, instance.profile.id, workingStateOf(instance, instance.relativePath));
      for (const [threadId, relativePath] of instance.sharers) {
        put(threadId, instance.profile.id, workingStateOf(instance, relativePath));
      }
    }
    return byThread;
  };

  /** A program as clients show it, with the core messages its hook answers. */
  const programOf = (profileId: string): HostedProgram => {
    const profile = profileNamed(profileId);
    if (profile === null) return { id: profileId, name: profileId };
    const hook = HOOK_MESSAGES.filter((message) => hookSupports(profile, message));
    return {
      id: profile.id,
      name: profile.name,
      ...(profile.icon === undefined ? {} : { icon: profile.icon }),
      ...(hook.length === 0 ? {} : { hook }),
    };
  };

  const publishNow = () =>
    Effect.suspend(() =>
      SubscriptionRef.set(
        states,
        new Map(
          Array.from(programStates(), ([threadId, programs]): [string, PublishedState] => {
            const others = Array.from(programs)
              .filter(([profileId]) => profileId !== BLENDER_PROFILE_ID)
              .map(([profileId, state]) => ({ ...state, program: programOf(profileId) }));
            return [threadId, { blender: programs.get(BLENDER_PROFILE_ID), others }];
          }),
        ),
      ).pipe(
        Effect.andThen(
          SubscriptionRef.set(
            masterStates,
            new Map(Array.from(threadMasters, ([slot, known]) => [slot, masterStateOf(known)])),
          ),
        ),
      ),
    ).pipe(Effect.andThen(publishRunning()), Effect.andThen(publishHeld()));

  // Each write goes through a temporary name, so a crash mid-write never leaves half a file.
  // Runs inside keepRecord's span.
  const writeAtomically = Effect.fnUntraced(function* (
    target: string,
    write: (to: string) => Effect.Effect<void, PlatformError>,
  ) {
    const partial = `${target}.partial`;
    yield* write(partial);
    yield* fileSystem.rename(partial, target);
  });

  // Record writes and removals, one at a time, so a removal checked against one copy never
  // takes another written meanwhile.
  const recordLock = yield* Semaphore.make(1);
  const writeRecordFile = (record: RecoveryRecord) =>
    writeAtomically(
      path.join(copyDir(record.threadId, copyKeyOf(record.profile, record.file)), "record.json"),
      (to) => fileSystem.writeFileString(to, encodeRecoveryRecord(record)),
    );
  const rememberRecord = (record: RecoveryRecord) => {
    const kept = records.get(record.threadId) ?? new Map<string, RecoveryRecord>();
    kept.set(copyKeyOf(record.profile, record.file), record);
    records.set(record.threadId, kept);
  };
  const writeRecord = Effect.fnUntraced(function* (record: RecoveryRecord) {
    yield* writeRecordFile(record);
    rememberRecord(record);
  });

  /**
   * Removes a program's own temp folder, unless a running program other than `except` still uses
   * it, and every record naming it stops offering its recovery. Under `recordLock`.
   */
  const dropProgramTemp = Effect.fnUntraced(function* (folder: string, except?: Instance) {
    if ([...instances.values()].some((other) => other !== except && other.programTemp === folder)) {
      return false;
    }
    yield* fileSystem
      .remove(folder, { recursive: true, force: true })
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("couldn't remove a hosted program's temp folder", { cause }),
        ),
      );
    let changed = false;
    for (const kept of records.values()) {
      for (const record of kept.values()) {
        if (record.programTemp !== folder) continue;
        const { programTemp: _gone, ...rest } = record;
        yield* writeRecord(rest).pipe(Effect.ignore);
        changed = true;
      }
    }
    return changed;
  });

  /**
   * `wanted`, or the first of `wanted-2`, `wanted-3`… that no other running program uses and no
   * other thread's card names: a program never shares its lock and autosave files with another,
   * nor finds another thread's recovery as its own.
   */
  const reserveProgramTemp = (instance: Instance, wanted: string) => {
    const owner = ownerOf(instance);
    const taken = (folder: string) =>
      [...instances.values()].some((other) => other !== instance && other.programTemp === folder) ||
      [...records].some(
        ([thread, kept]) =>
          thread !== owner && [...kept.values()].some((record) => record.programTemp === folder),
      );
    let folder = wanted;
    for (let n = 2; taken(folder); n++) folder = `${wanted}-${n}`;
    return folder;
  };

  /**
   * A run left its program's own recovery in `folder`: the record of the file it ended on names
   * it, kept as of now, so a Discard of an earlier card never takes it. With no record of its own
   * the run gets one, unless its title said it was clean, when there is nothing to recover and
   * the folder goes. Under `recordLock`.
   */
  const nameProgramTemp = Effect.fnUntraced(function* (
    instance: Instance,
    folder: string,
    run: { readonly kind: RecoveryRecord["kind"]; readonly clean: Unsaved },
  ) {
    const owner = ownerOf(instance);
    const file = instance.endFile.file;
    const key = copyKeyOf(instance.profile.id, file);
    const record = records.get(owner)?.get(key);
    if (record === undefined && run.clean === true) return yield* dropProgramTemp(folder, instance);
    const keptAt = Math.max(yield* Clock.currentTimeMillis, (record?.keptAt ?? 0) + 1);
    if (record === undefined) {
      yield* fileSystem.makeDirectory(copyDir(owner, key), { recursive: true });
      yield* fileSystem.remove(sessionPath(owner, key), { force: true });
    }
    yield* writeRecord(
      record === undefined
        ? {
            profile: instance.profile.id,
            threadId: owner,
            file,
            kind: run.kind,
            recovery: false,
            keptAt,
            programTemp: folder,
          }
        : { ...record, kind: run.kind, keptAt, programTemp: folder },
    );
    return true;
  });

  /**
   * A save retires the file's copy only once the scene holds that copy's work. A copy a reload
   * or a restore displaced never was in it, until it is restored and not reloaded since.
   */
  const copyRetiredBySave = (instance: Instance, key: string, loadedAt: number | undefined) => {
    // Saved under another name, the scene came from no copy of that file.
    if (key !== copyKeyOf(instance.profile.id, instance.endFile.file)) return null;
    const record = records.get(ownerOf(instance))?.get(key);
    if (record === undefined) return null;
    if (record.reloaded !== true) return record.keptAt;
    const contained = instance.contained;
    return contained !== null &&
      contained.keptAt === record.keptAt &&
      contained.loadedAt === loadedAt
      ? record.keptAt
      : null;
  };

  /**
   * Keeps the snapshot Blender left in `tmpDir` of the file it ended on as that file's copy,
   * with what it is of, replacing only an older copy of that same file. With no snapshot, an
   * earlier copy of the file stays as it was; with none either, the card still says how it
   * ended. No other file's copy is read or touched.
   */
  const keepCopy = Effect.fn("HostedBlender.keepCopy")(function* (input: {
    readonly threadId: ThreadId;
    readonly profile: HostedProgramProfile;
    readonly endFile: EndFile;
    readonly kind: RecoveryRecord["kind"];
    readonly tmpDir: string;
    readonly master?: string | undefined;
  }) {
    yield* recordLock.withPermits(1)(keepSnapshot(input));
  });
  const keepSnapshot = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly profile: HostedProgramProfile;
    readonly endFile: EndFile;
    readonly kind: RecoveryRecord["kind"];
    readonly tmpDir: string;
    /** The master file of the master Blender that kept it. */
    readonly master?: string | undefined;
  }) {
    const { file, since } = input.endFile;
    const key = copyKeyOf(input.profile.id, file);
    const master =
      input.master !== undefined && fileKeyOf(file) !== fileKeyOf(masterFileOf(input.master))
        ? { master: input.master }
        : {};
    const stem =
      file.kind === "untitled"
        ? null
        : recoveryStemOf(
            input.profile,
            path.basename(file.kind === "workspace" ? file.relativePath : file.path),
          );
    // A profile may name files beside the project (TouchDesigner's crash file), as
    // `{projectDir}/<name>`; those are copied, so the program still finds its own. Only names
    // its patterns match are looked at, and only a regular file there, never a link out.
    const besidePatterns = input.profile.recovery.files
      .filter((source) => source.name.startsWith(PROJECT_DIR))
      .map((source) => namePattern(source.name.slice(PROJECT_DIR.length), { stem: stem ?? "" }));
    const projectDir =
      input.endFile.path !== null && besidePatterns.length > 0
        ? path.dirname(input.endFile.path)
        : null;
    const mtimeOf = (info: FileSystem.File.Info) =>
      Option.match(info.mtime, { onNone: () => 0, onSome: (date) => date.getTime() });
    const inTemp = yield* Effect.forEach(
      yield* fileSystem.readDirectory(input.tmpDir).pipe(Effect.orElseSucceed(() => [])),
      (name) =>
        fileSystem.stat(path.join(input.tmpDir, name)).pipe(
          Effect.map((info) => ({ name, mtimeMs: info.type === "File" ? mtimeOf(info) : -1 })),
          Effect.orElseSucceed(() => ({ name, mtimeMs: -1 })),
        ),
    );
    const beside =
      projectDir === null
        ? []
        : yield* Effect.forEach(
            (yield* fileSystem
              .readDirectory(projectDir)
              .pipe(Effect.orElseSucceed(() => []))).filter((name) =>
              besidePatterns.some((pattern) => pattern.test(name)),
            ),
            (name) =>
              fileSystem.lstat(path.join(projectDir, name)).pipe(
                Effect.flatMap((info) =>
                  info.type !== "File"
                    ? Effect.succeed(-1)
                    : Number(info.size) > MAX_BESIDE_RECOVERY_BYTES
                      ? Effect.logWarning(
                          `${input.profile.name}'s crash file ${name} is over 4 GiB, so T3 Code kept no copy of it. It is still beside the project.`,
                        ).pipe(Effect.as(-1))
                      : Effect.succeed(mtimeOf(info)),
                ),
                Effect.orElseSucceed(() => -1),
                Effect.map((mtimeMs) => ({ name: `${PROJECT_DIR}${name}`, mtimeMs })),
              ),
          );
    const files = [...inTemp, ...beside];
    const sourceOf = (name: string) =>
      projectDir !== null && name.startsWith(PROJECT_DIR)
        ? path.join(projectDir, name.slice(PROJECT_DIR.length))
        : path.join(input.tmpDir, name);
    const snapshot = snapshotOf(files, { stem, since }, input.profile);
    const existing = records.get(input.threadId)?.get(key);
    if (snapshot === undefined && existing !== undefined) return;
    // An autosave or quit copy never replaces work of the file captured after it, such as work
    // staged before a reload.
    const captured = files.find((entry) => entry.name === snapshot)?.mtimeMs ?? 0;
    if (existing?.recovery === true && existing.keptAt > captured) return;
    if (snapshot !== undefined) {
      // One beside the project is copied into the launch's folder first, and moved from there.
      let from = sourceOf(snapshot);
      if (projectDir !== null && snapshot.startsWith(PROJECT_DIR)) {
        const staged = path.join(input.tmpDir, path.basename(from));
        yield* fileSystem.makeDirectory(input.tmpDir, { recursive: true });
        yield* fileSystem.copyFile(from, staged);
        from = staged;
      }
      // Record, move, as a staged copy is: a crash at either step leaves salvage the snapshot to
      // finish with, and a record without its copy is never offered. Kept as of its capture,
      // so salvage's second try isn't taken for an older copy.
      yield* moveStaged(
        input.threadId,
        key,
        {
          profile: input.profile.id,
          threadId: input.threadId,
          file,
          kind: input.kind,
          recovery: true,
          // Blender's copy stays `session.blend`, as older builds read it.
          ...(hasBlenderExtension(input.profile) ? {} : { copyName: path.basename(from) }),
          keptAt: captured,
          ...master,
        },
        from,
        null,
      );
      return;
    }
    yield* fileSystem.makeDirectory(copyDir(input.threadId, key), { recursive: true });
    yield* fileSystem.remove(sessionPath(input.threadId, key), { force: true });
    yield* writeRecord({
      profile: input.profile.id,
      threadId: input.threadId,
      file,
      kind: input.kind,
      recovery: false,
      keptAt: yield* Clock.currentTimeMillis,
      ...master,
    });
  });

  /** With `keptAt`, only while the file's copy is still that very one. */
  const forgetCopy = Effect.fn("HostedBlender.forgetCopy")(function* (
    threadId: string,
    key: string,
    keptAt?: number,
  ) {
    return yield* recordLock.withPermits(1)(
      Effect.gen(function* () {
        const kept = records.get(threadId);
        if (keptAt !== undefined && kept?.get(key)?.keptAt !== keptAt) return false;
        failedRestores.delete(copyId(threadId, key));
        missingOriginals.delete(copyId(threadId, key));
        const programTemp = kept?.get(key)?.programTemp;
        if (!kept?.delete(key)) return false;
        if (kept.size === 0) records.delete(threadId);
        // The program's own recovery of that file goes with the copy that offered it.
        if (programTemp !== undefined) yield* dropProgramTemp(programTemp);
        // Both folders' copies of the file go, so one left by another build isn't offered again.
        yield* Effect.forEach(
          [...new Set([rootDir, legacyRootDir])],
          (root) =>
            fileSystem.remove(path.join(root, copyFolder(threadId, key)), {
              recursive: true,
              force: true,
            }),
          { discard: true },
        ).pipe(
          Effect.tap(() => Effect.sync(() => legacyFolders.delete(copyFolder(threadId, key)))),
          Effect.catch((cause) =>
            Effect.logWarning("couldn't remove a hosted Blender's recovery copy", { cause }),
          ),
        );
        return true;
      }),
    );
  });

  /** Saved beside the launch as they change, so salvage can apply the same cleanup. */
  const writeRunFacts = (instance: Instance) =>
    Effect.suspend(() => {
      if (instance.stateDir === null) return Effect.void;
      // A released discard ends as its live end would: the copy whose work it discarded goes.
      const discarded = instance.released && quitEndingOf(instance).discarded;
      return writeAtomically(path.join(instance.stateDir, "run.json"), (to) =>
        fileSystem.writeFileString(
          to,
          encodeRunFacts({
            restore: instance.restore,
            endFile: instance.endFile,
            saved: instance.saved,
            retires: discarded ? copyHeld(instance) : instance.retires,
            clean: instance.clean,
            ...(discarded ? { discarded: true } : {}),
          }),
        ),
      ).pipe(Effect.ignore);
    });

  /** Applies a run's cleanup, its end or salvaged; a failure leaves the launch for later. */
  const applyCleanup = Effect.fnUntraced(function* (
    run: {
      readonly threadId: ThreadId;
      readonly profile: HostedProgramProfile;
      readonly endFile: EndFile;
      readonly tmpDir: string;
      /**
       * The copy its last save retires; any other, kept since, outlives that save. `any` for
       * facts from before saves named one.
       */
      readonly retires: number | null | "any";
      readonly master?: string | undefined;
    },
    cleanup: ReturnType<typeof cleanupOf>,
  ) {
    const key = copyKeyOf(run.profile.id, run.endFile.file);
    if (cleanup.action === "keep") {
      yield* keepCopy({ ...run, kind: cleanup.kind });
    } else if (cleanup.action === "forget" && run.retires !== null) {
      yield* forgetCopy(run.threadId, key, run.retires === "any" ? undefined : run.retires);
    }
  });

  // Only a helper running in this launch folder, with the folder in its arguments, is ours.
  const leftoverHelperAlive = (pid: number, launchDir: string) =>
    Effect.all([
      fileSystem.readLink(`/proc/${pid}/cwd`),
      fileSystem.readFileString(`/proc/${pid}/cmdline`),
      fileSystem.realPath(launchDir),
    ]).pipe(
      Effect.map(
        ([cwd, cmdline, real]) =>
          cwd === real && cmdline.split("\0").some((arg) => arg === launchDir || arg === real),
      ),
      Effect.orElseSucceed(() => false),
    );

  // /proc/<pid>/stat is "pid (comm) state ppid pgrp ..."; comm may hold spaces and parens.
  const processGroupOf = (pid: string) =>
    fileSystem.readFileString(`/proc/${pid}/stat`).pipe(
      Effect.map((stat) => {
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        return fields[0] === "Z" ? null : Number(fields[2]);
      }),
      Effect.orElseSucceed(() => null),
    );

  /**
   * The live processes of a leftover launch: the helper, and the members of its process group
   * (it leads one) whose arguments name the launch folder, as Blender's and labwc's do.
   */
  const leftoverProcesses = Effect.fnUntraced(function* (helperPid: number, launchDir: string) {
    const real = yield* fileSystem.realPath(launchDir).pipe(Effect.orElseSucceed(() => launchDir));
    const pids = (yield* fileSystem
      .readDirectory("/proc")
      .pipe(Effect.orElseSucceed(() => []))).filter((entry) => /^\d+$/.test(entry));
    const members = yield* Effect.forEach(pids, (pid) =>
      Effect.gen(function* () {
        if ((yield* processGroupOf(pid)) !== helperPid) return null;
        const cmdline = yield* fileSystem
          .readFileString(`/proc/${pid}/cmdline`)
          .pipe(Effect.orElseSucceed(() => ""));
        return cmdline.includes(launchDir) || cmdline.includes(real) ? Number(pid) : null;
      }),
    );
    const live = members.filter((pid) => pid !== null);
    // Not its group's leader, the helper is still ours when it runs in the folder.
    if (!live.includes(helperPid) && (yield* leftoverHelperAlive(helperPid, launchDir))) {
      live.push(helperPid);
    }
    return live;
  });

  const leftoverGone = (helperPid: number, launchDir: string, timeout: Duration.Input) =>
    leftoverProcesses(helperPid, launchDir).pipe(
      Effect.repeat({
        while: (left) => left.length > 0,
        schedule: Schedule.spaced("500 millis"),
      }),
      Effect.timeoutOption(timeout),
    );

  // /proc/<pid>/stat field 22: when the process started, which a process reusing the pid lacks.
  const startedAt = (pid: number) =>
    fileSystem.readFileString(`/proc/${pid}/stat`).pipe(
      Effect.map((stat) => {
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        return fields[0] === "Z" ? null : (fields[19] ?? null);
      }),
      Effect.orElseSucceed(() => null),
    );

  /**
   * Waits, for hours if need be, for a released launch to exit. Between walks of /proc it reads
   * only its live processes' own entries, every few seconds, and walks again once one of them is
   * gone or no longer the process it was.
   */
  const releasedGone = Effect.fn("HostedBlender.releasedGone")(function* (
    helperPid: number,
    launchDir: string,
  ) {
    for (;;) {
      const live = yield* leftoverProcesses(helperPid, launchDir);
      if (live.length === 0) return;
      const started = yield* Effect.forEach(live, startedAt);
      yield* Effect.forEach(live, startedAt).pipe(
        Effect.repeat({
          while: (now) => now.every((start, index) => start !== null && start === started[index]),
          schedule: Schedule.spaced(RELEASED_CHECK_INTERVAL),
        }),
      );
    }
  });

  // A helper from a server that died stops Blender itself once asked. Whatever of its launch
  // outlasts the grace is killed. True once nothing of it is running, so its files can be
  // collected; a launch still running after that (Blender stuck in the kernel) is left alone.
  const stopLeftover = Effect.fnUntraced(function* (helperPid: number, launchDir: string) {
    const gone = (timeout: Duration.Input) => leftoverGone(helperPid, launchDir, timeout);
    const running = yield* leftoverProcesses(helperPid, launchDir);
    if (running.length === 0) return true;
    const asked = running.includes(helperPid) ? [helperPid] : running;
    yield* Effect.sync(() => asked.forEach((pid) => signalProcess(pid, "SIGTERM")));
    if (Option.isSome(yield* gone(LEFTOVER_STOP_TIMEOUT))) return true;
    const left = yield* leftoverProcesses(helperPid, launchDir);
    yield* Effect.sync(() => left.forEach((pid) => signalProcess(pid, "SIGKILL")));
    return Option.isSome(yield* gone(Duration.seconds(1)));
  });

  /** Keeps what a launch a stopped server left behind holds, then removes it. */
  const salvage = Effect.fn("HostedBlender.salvage")(
    function* (launchDir: string) {
      const launch = decodeLaunchRecord(
        yield* fileSystem
          .readFileString(path.join(launchDir, "launch.json"))
          .pipe(Effect.orElseSucceed(() => "")),
      );
      if (Option.isSome(launch)) {
        const read = (name: string) =>
          fileSystem
            .readFileString(path.join(launchDir, name))
            .pipe(Effect.orElseSucceed(() => ""));
        const { threadId, relativePath } = launch.value;
        // Without facts, the file it launched with, and nothing known to be saved.
        const facts: RunFacts = Option.getOrElse(decodeRunFacts(yield* read("run.json")), () => ({
          restore: "none" as const,
          endFile: { file: { kind: "workspace" as const, relativePath }, path: null, since: 0 },
          saved: false,
          clean: false,
        }));
        // T3 was closing it, or it stopped with the server: a crash, for all T3 knows.
        const outcome = yield* read("outcome");
        const discarded = outcome === "released" && facts.discarded === true;
        const ending = discarded
          ? "stopped"
          : outcome === "closing" || outcome === "released"
            ? "closed"
            : "crashed";
        // A launch from before reloads staged nothing; another program's only what its hook
        // stages, as that program's.
        const { role, workspaceRoot } = launch.value;
        const staging: Staging | null =
          launch.value.profile === undefined
            ? stagingOf(BLENDER_PROFILE)
            : launch.value.stagedExtensions === undefined
              ? null
              : {
                  profile: launch.value.profile,
                  extensions: launch.value.stagedExtensions,
                  blender: false,
                  reloads: launch.value.reloads === true,
                  restores: restoresOf(yield* read(AUTHORIZED_RESTORES)),
                };
        if (role !== undefined && workspaceRoot !== undefined && staging !== null) {
          yield* keepStagedLeft({
            owner: threadId,
            role,
            workspaceRoot,
            tmpDir: path.join(launchDir, "tmp"),
            staging,
          });
        }
        const master =
          role === "master" && workspaceRoot !== undefined
            ? yield* fileSystem
                .realPath(path.join(workspaceRoot, relativePath))
                .pipe(Effect.orElseSucceed(() => path.join(workspaceRoot, relativePath)))
            : undefined;
        // Its own program's rules keep its copy: a launch from before names none, and is Blender's.
        const named = launch.value.profile;
        const profile =
          named === undefined ? BLENDER_PROFILE : (profileNamed(named) ?? unnamedProgram(named));
        yield* applyCleanup(
          {
            threadId,
            profile,
            endFile: facts.endFile,
            tmpDir: path.join(launchDir, "tmp"),
            retires: facts.retires === undefined ? "any" : facts.retires,
            master,
          },
          cleanupOf({ ...facts, discarded, ending }),
        );
      }
      yield* fileSystem.remove(launchDir, { recursive: true, force: true });
    },
    // A launch that can't be salvaged stays for the next start to try again.
    Effect.catch((cause) => Effect.logWarning("couldn't salvage a hosted Blender", { cause })),
  );

  /** A state folder's entries: today's first, then those an earlier build left. */
  const stateEntries = (folder: string) =>
    Effect.forEach([...new Set([rootDir, legacyRootDir])], (root) =>
      fileSystem.readDirectory(path.join(root, folder)).pipe(
        Effect.map((entries) =>
          entries.map((entry) => ({
            earlier: root !== rootDir,
            entry,
            dir: path.join(root, folder, entry),
          })),
        ),
        Effect.orElseSucceed(() => []),
      ),
    ).pipe(Effect.map((lists) => lists.flat()));

  // The copies earlier runs of this server kept, read before the service takes any request. A
  // folder that can't be read is skipped, never a failed start.
  const readRecords = Effect.gen(function* () {
    const readText = (file: string) =>
      fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
    for (const { earlier, entry, dir: threadDir } of yield* stateEntries("recovery")) {
      yield* Effect.gen(function* () {
        for (const copy of yield* fileSystem
          .readDirectory(threadDir)
          .pipe(Effect.orElseSucceed(() => []))) {
          const record = decodeRecoveryRecord(
            yield* readText(path.join(threadDir, copy, "record.json")),
          );
          // An earlier build's copy stays where it is. Beside one this build kept of the same
          // file (a downgrade and upgrade between them), one with work to restore is offered
          // over one without, then the newer; neither is removed.
          const folder = path.join("recovery", entry, copy);
          const known = Option.isSome(record)
            ? records
                .get(record.value.threadId)
                ?.get(copyKeyOf(record.value.profile, record.value.file))
            : undefined;
          const legacy =
            earlier &&
            Option.isSome(record) &&
            (known === undefined ||
              (record.value.recovery === known.recovery
                ? record.value.keptAt > known.keptAt
                : record.value.recovery));
          if (legacy) legacyFolders.add(folder);
          // A record whose copy never arrived is offered only once salvage brings it.
          if (
            Option.isSome(record) &&
            copyDir(record.value.threadId, copyKeyOf(record.value.profile, record.value.file)) ===
              path.join(threadDir, copy) &&
            (!record.value.recovery ||
              (yield* fileSystem
                .exists(
                  sessionPath(
                    record.value.threadId,
                    copyKeyOf(record.value.profile, record.value.file),
                    record.value,
                  ),
                )
                .pipe(Effect.orElseSucceed(() => false))))
          ) {
            const kept = records.get(record.value.threadId) ?? new Map<string, RecoveryRecord>();
            kept.set(copyKeyOf(record.value.profile, record.value.file), record.value);
            records.set(record.value.threadId, kept);
          } else if (legacy) {
            legacyFolders.delete(folder);
          }
        }
      }).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("skipped a hosted Blender recovery folder", { threadDir, cause }),
        ),
      );
    }
  });

  const writeWorkingCopy = Effect.fnUntraced(function* (record: WorkingCopyRecord) {
    const id = workingCopyId(record.threadId, record.path);
    yield* fileSystem.makeDirectory(workingCopyDir(id), { recursive: true });
    yield* writeAtomically(path.join(workingCopyDir(id), "record.json"), (to) =>
      fileSystem.writeFileString(to, encodeWorkingCopyRecord(record)),
    );
    workingCopies.set(id, record);
    heldStale = true;
    heldCards = null;
  });
  /** A held file in a workspace, then its folder only if nothing else is in it: only those are T3's. */
  const removeHeldPayload = (held: string) =>
    Effect.all([
      fileSystem.remove(held, { force: true }),
      fileSystem.remove(`${held}.partial`, { force: true }),
    ]).pipe(
      // A folder that isn't empty, or is gone, stays as it is.
      Effect.andThen(
        Effect.promise(() =>
          NodeFSP.rmdir(path.dirname(held)).then(
            () => undefined,
            () => undefined,
          ),
        ),
      ),
    );
  // Forgotten only once its files are gone, so a removal that fails is tried again.
  const dropWorkingCopy = Effect.fnUntraced(function* (id: string) {
    const held = workingCopies.get(id)?.heldFile;
    // Gone already with its workspace, as a removed worktree takes it.
    if (held !== undefined) yield* removeHeldPayload(held);
    yield* fileSystem.remove(workingCopyDir(id), { recursive: true, force: true });
    workingCopies.delete(id);
    heldCards = null;
    behindMaster.delete(id);
    leftInProject.delete(id);
    heldStale = true;
  });
  // Said in Settings until the person deals with it: the next hold tries again first.
  const noteSetAside = Effect.fnUntraced(function* (id: string, record: WorkingCopyRecord) {
    leftInProject.set(id, { at: yield* Clock.currentTimeMillis, setAside: true });
    heldStale = true;
    yield* Effect.logWarning(
      "left a newer save of a hosted Blender working copy aside: another file took its place",
      { path: record.path, aside: asideOf(record.path) },
    );
  });
  const liveRecord = (record: WorkingCopyRecord): WorkingCopyRecord => ({
    profile: record.profile,
    threadId: record.threadId,
    master: record.master,
    path: record.path,
    ...(record.relativePath === undefined ? {} : { relativePath: record.relativePath }),
    state: "live",
    ...(record.copiedFrom === undefined ? {} : { copiedFrom: record.copiedFrom }),
  });
  /**
   * Whether a copy's files being gone means they were removed: its workspace is there, and so is
   * its master. A drive not mounted yet looks like neither, and an empty mount point like a folder
   * emptied, so either keeps the record until the drive is back or the copy expires.
   */
  const filesReachable = (record: WorkingCopyRecord) =>
    Effect.all([
      fileSystem.exists(workspaceRootOf(record) ?? path.dirname(record.path)),
      fileSystem.exists(record.master),
    ]).pipe(
      Effect.map(([root, master]) => root && master),
      Effect.orElseSucceed(() => false),
    );
  const removeHeldFile = (id: string, record: WorkingCopyRecord) =>
    Effect.all([
      fileSystem.remove(heldFileOf(id), { force: true }),
      fileSystem.remove(`${heldFileOf(id)}.partial`, { force: true }),
      record.heldFile === undefined ? Effect.void : removeHeldPayload(record.heldFile),
    ]);

  /**
   * Finishes a move a crash interrupted, from the side that is whole: a copy being held is still
   * in the project until its original is gone, and one being put back is held until it is in
   * the project. Only T3's own state is removed here, never a project file. Null once forgotten.
   */
  const settleMove = Effect.fnUntraced(function* (id: string, record: WorkingCopyRecord) {
    if (record.state === "holding") {
      // A file a hold set aside to check it goes back first: it is the newest the project had.
      const aside = yield* restoreAside(record);
      if (Option.isSome(yield* fileSystem.lstat(record.path).pipe(Effect.option))) {
        yield* removeHeldFile(id, record);
        const live =
          aside === "setAside"
            ? { ...liveRecord(record), aside: record.aside }
            : liveRecord(record);
        yield* writeWorkingCopy(live);
        if (aside === "setAside") yield* noteSetAside(id, record);
        return live;
      }
      if (!(yield* fileSystem.exists(payloadOf(id, record)))) {
        if (!(yield* filesReachable(record))) return record;
        yield* dropWorkingCopy(id);
        return null;
      }
      yield* removeBackups(record);
      const held: WorkingCopyRecord = { ...record, state: "held" };
      yield* writeWorkingCopy(held);
      return held;
    }
    if (record.state === "returning") {
      const [there, payload] = yield* Effect.all([
        fileSystem.stat(record.path).pipe(Effect.option),
        fileSystem.stat(payloadOf(id, record)).pipe(Effect.option),
      ]);
      // Linked back, as the held name is the same file, or copied back whole.
      const linked =
        Option.isSome(there) &&
        Option.isSome(payload) &&
        Option.isSome(there.value.ino) &&
        Option.isSome(payload.value.ino) &&
        there.value.dev === payload.value.dev &&
        there.value.ino.value === payload.value.ino.value;
      const held: WorkingCopyRecord = { ...record, state: "held" };
      // Stopped after claiming the name with an empty file, before renaming the copy over it.
      if (
        !linked &&
        Option.isSome(there) &&
        Option.isSome(payload) &&
        Number(payload.value.size) !== 0 &&
        (yield* clearPlaceholder(record.path))
      ) {
        yield* writeWorkingCopy(held);
        return held;
      }
      const live = liveRecord(record);
      if (linked || (Option.isSome(there) && Number(there.value.size) === record.bytes)) {
        // Live only once the held name is gone: a second name would make it no copy of T3's.
        yield* removeHeldFile(id, record);
        yield* writeWorkingCopy(live);
        return live;
      }
      if (Option.isNone(payload)) {
        // Renamed back, which takes the held name with it.
        if (Option.isSome(there) && !(yield* clearPlaceholder(record.path))) {
          yield* writeWorkingCopy(live);
          return live;
        }
        if (!(yield* filesReachable(record))) return record;
        yield* dropWorkingCopy(id);
        return null;
      }
      yield* writeWorkingCopy(held);
      return held;
    }
    return record;
  });

  // The working copies earlier runs made, read and any interrupted move finished before the
  // service takes a request. A folder that can't be read is skipped.
  const readWorkingCopies = Effect.gen(function* () {
    for (const entry of yield* fileSystem
      .readDirectory(workingCopiesDir)
      .pipe(Effect.orElseSucceed(() => []))) {
      yield* Effect.gen(function* () {
        const record = decodeWorkingCopyRecord(
          yield* fileSystem.readFileString(path.join(workingCopyDir(entry), "record.json")),
        );
        if (
          Option.isNone(record) ||
          workingCopyId(record.value.threadId, record.value.path) !== entry
        ) {
          return;
        }
        workingCopies.set(entry, record.value);
        heldStale = true;
        heldCards = null;
        yield* settleMove(entry, record.value);
      }).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("skipped a hosted Blender working copy record", { entry, cause }),
        ),
      );
    }
  });

  /**
   * Launches released at shutdown that still run, by their folder: the copy each will keep, and
   * the file it has open, by its real path, which no hosted Blender may open meanwhile.
   */
  const releasedLaunches = new Map<
    string,
    { readonly copy: string | null; readonly file: string | null }
  >();

  /** The copy a leftover launch's salvage keeps: whose, and of which file. */
  const leftoverCopyId = Effect.fnUntraced(function* (launchDir: string) {
    const read = (name: string) =>
      fileSystem.readFileString(path.join(launchDir, name)).pipe(Effect.orElseSucceed(() => ""));
    const launch = decodeLaunchRecord(yield* read("launch.json"));
    if (Option.isNone(launch)) return null;
    const facts = decodeRunFacts(yield* read("run.json"));
    const file: KeptFile = Option.isSome(facts)
      ? facts.value.endFile.file
      : { kind: "workspace", relativePath: launch.value.relativePath };
    return copyId(
      launch.value.threadId,
      copyKeyOf(launch.value.profile ?? BLENDER_PROFILE_ID, file),
    );
  });

  /** The file a leftover launch has open, by its real path: its run's last word, or its launch's. */
  const leftoverFile = Effect.fnUntraced(function* (launchDir: string) {
    const read = (name: string) =>
      fileSystem.readFileString(path.join(launchDir, name)).pipe(Effect.orElseSucceed(() => ""));
    const launch = decodeLaunchRecord(yield* read("launch.json"));
    const facts = decodeRunFacts(yield* read("run.json"));
    const file = Option.isSome(facts)
      ? facts.value.endFile.path
      : Option.isSome(launch) && launch.value.workspaceRoot !== undefined
        ? path.join(launch.value.workspaceRoot, launch.value.relativePath)
        : null;
    if (file === null) return null;
    return yield* fileSystem.realPath(file).pipe(Effect.orElseSucceed(() => file));
  });

  /** A Blender released at shutdown is still writing this copy: reopening it now is refused. */
  const releasedHolds = (owner: ThreadId, key: string) =>
    [...releasedLaunches.values()].some((launch) => launch.copy === copyId(owner, key));

  /**
   * A Blender released at shutdown is never signalled while it may still be writing: its salvage
   * waits for it to exit, beside the service. One still running past the bound is stuck, and is
   * stopped then; salvage keeps what it left either way.
   */
  const finishReleased = Effect.fnUntraced(function* (helperPid: number, launchDir: string) {
    releasedLaunches.set(launchDir, {
      copy: yield* leftoverCopyId(launchDir),
      file: yield* leftoverFile(launchDir),
    });
    yield* Effect.gen(function* () {
      const gone = yield* releasedGone(helperPid, launchDir).pipe(
        Effect.timeoutOption(releasedFinishTimeout),
      );
      if (Option.isNone(gone)) {
        yield* Effect.logWarning(
          "a hosted Blender released at shutdown never finished; stopping it",
          {
            launchDir,
          },
        );
        // Still running even so: its file stays claimed, and the next start tries again.
        if (!(yield* stopLeftover(helperPid, launchDir))) {
          return yield* Effect.logWarning(
            "a hosted Blender released at shutdown outlived being stopped",
            {
              launchDir,
            },
          );
        }
      }
      yield* salvage(launchDir);
      yield* publishNow();
      releasedLaunches.delete(launchDir);
      // Its file is free now, to hold if its thread finished meanwhile.
      yield* Queue.offer(sweepRequests, undefined);
    }).pipe(
      Effect.onInterrupt(() => Effect.sync(() => releasedLaunches.delete(launchDir))),
      Effect.forkIn(serviceScope),
    );
  });

  // The launch folders of Blenders a stopped server didn't finish ending. Stopping them can take
  // seconds, so it runs beside the service; whatever reads or changes copies waits for it.
  const salvageLeftovers = Effect.gen(function* () {
    // Every profile's folder, and the one builds before hosted programs used for Blender's.
    const programsDir = path.dirname(rootDir);
    const profileRoots = (yield* fileSystem
      .readDirectory(programsDir)
      .pipe(Effect.orElseSucceed(() => []))).map((profile) => path.join(programsDir, profile));
    const leftovers = (yield* Effect.forEach(
      [...new Set([...profileRoots, legacyRootDir])],
      (root) =>
        fileSystem.readDirectory(path.join(root, "launches")).pipe(
          Effect.map((entries) => entries.map((entry) => path.join(root, "launches", entry))),
          Effect.orElseSucceed(() => []),
        ),
    )).flat();
    // Every leftover's Blender is stopped at once, so several cost one grace period.
    const quiet = yield* Effect.forEach(
      leftovers,
      (launchDir) =>
        Effect.gen(function* () {
          const helperPid = yield* fileSystem
            .readFileString(path.join(launchDir, "launch.json"))
            .pipe(
              Effect.map((text) => Option.getOrUndefined(decodeLaunchRecord(text))?.helperPid),
              Effect.orElseSucceed(() => undefined),
            );
          if (helperPid === undefined) return true;
          const released =
            (yield* fileSystem
              .readFileString(path.join(launchDir, "outcome"))
              .pipe(Effect.orElseSucceed(() => ""))) === "released";
          if (released && (yield* leftoverProcesses(helperPid, launchDir)).length > 0) {
            yield* finishReleased(helperPid, launchDir);
            return "released" as const;
          }
          return yield* stopLeftover(helperPid, launchDir);
        }),
      { concurrency: "unbounded" },
    );
    for (const [index, launchDir] of leftovers.entries()) {
      if (quiet[index] === "released") continue;
      if (quiet[index]) {
        yield* salvage(launchDir);
      } else {
        // Its copy may still be being written; the next start tries again.
        yield* Effect.logWarning("a hosted Blender from before outlived being stopped", {
          launchDir,
        });
      }
    }
  });
  yield* readRecords;
  yield* readWorkingCopies;
  yield* publishNow();
  const salvaged = yield* Deferred.make<void>();
  yield* salvageLeftovers.pipe(
    Effect.andThen(publishNow()),
    Effect.ensuring(Deferred.succeed(salvaged, undefined)),
    Effect.forkIn(serviceScope),
  );
  /** Done once what a stopped server left is kept, so no request acts on copies before it. */
  const afterSalvage = Deferred.await(salvaged);

  const broadcast = (instance: Instance, message: HostedBlenderStreamServerMessage) =>
    Effect.forEach(
      instance.viewers,
      (viewer) => Queue.offer(viewer.queue, { _tag: "message", message }),
      { discard: true },
    );

  const controlMessage = (
    instance: Instance,
    viewer: ViewerEntry,
  ): HostedBlenderStreamServerMessage => ({
    type: "control",
    canOperate: viewer.canOperate,
    controller:
      instance.session.controller === null
        ? "unclaimed"
        : instance.session.controller === viewer.id
          ? "you"
          : "another-viewer",
  });

  const broadcastControl = (instance: Instance) =>
    Effect.forEach(
      instance.viewers,
      (viewer) =>
        Queue.offer(viewer.queue, { _tag: "message", message: controlMessage(instance, viewer) }),
      { discard: true },
    );

  // Both run inside the session's order, so a handoff's releases follow everything the last
  // controller sent and nothing it sent can land after them.
  // Checked as each input is sent, not as it is queued: input queued before the agent's call
  // started is refused too. Letting go of a key or button still held always goes through.
  const sendInput = (instance: Instance, command: HelperCommand) =>
    runPromise(
      Effect.suspend(() =>
        (!agentLocked(instance) || isRelease(command)) && instance.held.shouldSend(command)
          ? Effect.andThen(
              Effect.sync(() => {
                if (command.type === "keymap") {
                  instance.keymap = { layout: command.layout, variant: command.variant };
                }
              }),
              instance.helper(command),
            )
          : Effect.void,
      ),
    );
  const releaseHeld = (instance: Instance) =>
    runPromise(
      Effect.suspend(() =>
        Effect.forEach(instance.held.releaseAll(), instance.helper, { discard: true }),
      ),
    );
  // Refusals (control changed, Blender gone) mean the input no longer applies.
  const settle = (work: Promise<unknown>) =>
    Effect.promise(() => work.then(constUndefined, constUndefined));

  /** The viewer that most recently opened or showed its pane, among those that `match`. */
  const latestShown = (instance: Instance, match: (viewer: ViewerEntry) => boolean) => {
    let latest: ViewerEntry | null = null;
    for (const viewer of instance.viewers) {
      if (match(viewer) && (latest === null || viewer.shownAt > latest.shownAt)) latest = viewer;
    }
    return latest;
  };

  /** The viewer whose acks set the bitrate: the one in control, else the latest on screen. */
  const leadViewer = (instance: Instance) =>
    instance.viewers.find(
      (viewer) => viewer.visible && viewer.id === instance.session.controller,
    ) ?? latestShown(instance, (viewer) => viewer.visible);

  // The display follows the viewer in control, or else the latest pane shown. A floating
  // player that never sends a size leaves the display as it is.
  const applySize = (instance: Instance) =>
    Effect.suspend(() => {
      const sizer =
        instance.viewers.find(
          (viewer) => viewer.size !== null && viewer.id === instance.session.controller,
        ) ??
        latestShown(instance, (viewer) => viewer.size !== null && viewer.visible) ??
        latestShown(instance, (viewer) => viewer.size !== null);
      if (sizer?.size == null) return Effect.void;
      const size = displaySize(sizer.size.width, sizer.size.height);
      const key = `${size.width}x${size.height}`;
      if (key === instance.displaySize) return Effect.void;
      instance.displaySize = key;
      return instance.helper({ type: "resize", ...size });
    });

  // Runs from both a viewer's input and its detach, inside their spans.
  const releaseControl = Effect.fnUntraced(function* (instance: Instance, viewer: ViewerEntry) {
    if (instance.session.controller !== viewer.id) return;
    const releasing = instance.session.disconnect(viewer.id, () => releaseHeld(instance));
    yield* broadcastControl(instance);
    yield* settle(releasing);
    yield* applySize(instance);
  });

  // Input arrives for every pointer move; it shares the viewer's stream span.
  const handleViewerInput = Effect.fnUntraced(function* (
    instance: Instance,
    viewer: ViewerEntry,
    message: HostedBlenderViewerMessage,
  ) {
    const owner = instance.session.controller;
    switch (message.type) {
      case "takeControl": {
        if (!viewer.canOperate || owner === viewer.id) return;
        // While the agent's call runs nobody takes control: this viewer keeps what it was told.
        if (agentLocked(instance)) {
          return yield* Queue.offer(viewer.queue, {
            _tag: "message",
            message: controlMessage(instance, viewer),
          });
        }
        // Someone else won the race: tell this viewer, whose view of control is stale.
        if (owner !== null && !message.takeOver) {
          return yield* Queue.offer(viewer.queue, {
            _tag: "message",
            message: controlMessage(instance, viewer),
          });
        }
        const handoff =
          owner === null
            ? Promise.resolve()
            : instance.session.disconnect(owner, () => releaseHeld(instance));
        const taking = instance.session.take(viewer.id);
        yield* broadcastControl(instance);
        yield* settle(Promise.all([handoff, taking]));
        return yield* applySize(instance);
      }
      case "releaseControl":
        return yield* releaseControl(instance, viewer);
      // The stream route answers a ping itself; one reaching here asks nothing of the program.
      case "ping":
        return;
      default: {
        if (owner !== viewer.id) return;
        // Acting in the pane after its prompt went is what says the person cancelled the close.
        const closing = instance.closing;
        if (
          closing?.shown === "dismissed" &&
          (message.type === "key" || message.type === "button") &&
          message.pressed
        ) {
          closing.shown = "cancelled";
          yield* syncOutcome(instance);
        }
        const command = helperCommandForInput(message);
        return yield* settle(instance.session.human(viewer.id, () => sendInput(instance, command)));
      }
    }
  });

  const statsMessage = (instance: Instance): HostedBlenderStreamServerMessage | null =>
    instance.stats === null
      ? null
      : {
          type: "stats",
          ...instance.stats,
          memoryBytes: instance.memoryBytes,
          ...(instance.gpuMemoryBytes === null ? {} : { gpuMemoryBytes: instance.gpuMemoryBytes }),
        };

  // Keyframe requests, packets, control lines, memory samples and viewer detaches run many times
  // per instance; they share its `HostedBlender.run` span instead of each opening one.
  const requestKeyframe: (instance: Instance) => Effect.Effect<void> = Effect.fnUntraced(function* (
    instance: Instance,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const wait = instance.lastKeyframeRequest + KEYFRAME_REQUEST_INTERVAL_MS - now;
    if (wait > 0) {
      // Deferred, not dropped: on an idle viewport no later frame would ask again.
      if (instance.keyframeDeferred) return;
      instance.keyframeDeferred = true;
      yield* Effect.sleep(wait).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            instance.keyframeDeferred = false;
            return requestKeyframe(instance);
          }),
        ),
        Effect.forkIn(serviceScope),
      );
      return;
    }
    instance.lastKeyframeRequest = now;
    yield* instance.helper({ type: "keyframe" });
  });

  const setBitrate = (instance: Instance, kbps: number | null) =>
    kbps === null ? Effect.void : instance.helper({ type: "bitrate", kbps });

  // With no viewer on screen, capture and encoding stop entirely, and the helper gives its encoder
  // back; it resumes on a keyframe.
  const applyCapture = (instance: Instance) =>
    Effect.suspend(() => {
      const wanted = instance.viewers.some((viewer) => viewer.visible);
      if (wanted === instance.capturing) return Effect.void;
      // A Blender being saved, closed or quit isn't resumed; a failed save catches up. Nobody
      // watching always pauses it.
      if (wanted && closingByT3(instance)) return Effect.void;
      instance.capturing = wanted;
      return instance.helper({ type: wanted ? "resume" : "pause" });
    });

  // A viewer that joins or shows its pane starts on a keyframe, whatever was asked for lately.
  const joinOnKeyframe = (instance: Instance) =>
    Effect.suspend(() => {
      instance.lastKeyframeRequest = Number.NEGATIVE_INFINITY;
      return requestKeyframe(instance);
    });

  const handlePacket = Effect.fnUntraced(function* (instance: Instance, packet: HelperPacket) {
    if (packet._tag === "video") {
      const now = yield* Clock.currentTimeMillis;
      // A viewer that falls behind is slower than Blender's frame rate, which a lower bitrate
      // can't fix; it resyncs on a keyframe, and only ack delay moves the bitrate.
      let wantsKeyframe = false;
      for (const viewer of instance.viewers) {
        if (!viewer.visible) continue;
        const offered = viewer.flow.offer(packet, now);
        if (offered.send) yield* Queue.offer(viewer.queue, { _tag: "frame", data: packet.data });
        wantsKeyframe ||= offered.requestKeyframe;
      }
      if (wantsKeyframe) yield* requestKeyframe(instance);
      return;
    }
    const event = packet.event;
    switch (event.type) {
      case "ready": {
        instance.stats = { encoder: event.encoder, target: event.target };
        instance.output = { width: event.width, height: event.height };
        yield* sendDisplay(instance);
        if (event.target === "output" && instance.shownViewport !== null) {
          instance.shownViewport.captured = true;
          yield* viewportShown(instance);
        }
        // Sizes asked for before the helper ran went nowhere; ask for the wanted one now.
        instance.displaySize = `${event.width}x${event.height}`;
        yield* applySize(instance);
        // The helper starts paused, holding no encoder: resumed only for a viewer on screen.
        instance.capturing = false;
        yield* applyCapture(instance);
        const stats = statsMessage(instance);
        if (stats) yield* broadcast(instance, stats);
        // Without window capture there is no `windowCaptured`; the whole display is the stream.
        if (event.target === "output") yield* markRunning(instance);
        return;
      }
      case "windowCaptured":
        instance.captureLive = true;
        instance.windowMatched = true;
        if (instance.shownViewport !== null) instance.shownViewport.captured = true;
        yield* viewportShown(instance);
        return yield* markRunning(instance);
      case "encoder": {
        if (instance.stats === null) return;
        instance.stats = {
          encoder: event.encoder,
          target: instance.stats.target,
          ...(event.software ? { softwareEncode: true as const } : {}),
        };
        const stats = statsMessage(instance);
        if (stats) yield* broadcast(instance, stats);
        return yield* publishNow();
      }
      case "resized":
        instance.output = { width: event.width, height: event.height };
        return yield* sendDisplay(instance);
      case "frameSize":
        instance.viewport = { width: event.width, height: event.height };
        return yield* broadcast(instance, { type: "viewport", ...instance.viewport });
      case "exited":
        if (event.process === "blender") {
          instance.blenderExit = { code: event.code, signal: event.signal };
        }
        // labwc or Blender is gone; the helper has nothing left to show.
        return yield* instance.helper({ type: "quit" });
      case "error":
        return yield* Effect.logWarning("hosted Blender's hidden display reported an error", {
          message: event.message,
        });
      case "cursorLeave":
      case "cursorEnter": {
        const captured = event.type === "cursorLeave";
        if (instance.cursorCaptured === captured) return;
        instance.cursorCaptured = captured;
        return yield* broadcast(instance, { type: "cursor", captured });
      }
      case "windowClosed":
        instance.captureLive = false;
        if (instance.shownViewport?.shown === false) instance.shownViewport.captured = false;
        return;
      case "closing": {
        const closing = instance.closing;
        if (closing === null || closing.id !== event.id) return;
        closing.main = event.window;
        yield* Deferred.succeed(closing.ack, event.window);
        // Past the answer window: no close went out after all, or a prompt can be told now.
        if (closing.shown === "sent") return;
        if (event.window === null) {
          closing.shown = "noWindow";
          yield* syncOutcome(instance);
          return yield* publishNow();
        }
        return yield* noteWindows(instance, yield* SubscriptionRef.get(instance.windows));
      }
      case "windows":
        yield* SubscriptionRef.set(instance.windows, event.windows);
        return yield* noteWindows(instance, event.windows);
      case "frameCaptured":
      case "frameCaptureFailed": {
        const waiting = instance.frames.get(event.path);
        if (waiting === undefined) return;
        instance.frames.delete(event.path);
        return yield* event.type === "frameCaptured"
          ? Deferred.succeed(waiting, { width: event.width, height: event.height })
          : Deferred.fail(waiting, event.message);
      }
    }
  });

  /**
   * What a program's main title says of its launch: whether it has spoken for a join, and, with
   * the profile's `titleSettleMs`, whether its unsaved marker can be trusted yet. Naming the launch
   * file without the marker settles it at once; otherwise the title has to stay the same that
   * long, read again once it has.
   */
  const noteTitle = Effect.fnUntraced(function* (
    instance: Instance,
    windows: ReadonlyArray<HelperWindow>,
  ) {
    const main = namedMainWindowOf(instance.profile, windows);
    if (main === undefined) return;
    instance.titleSince ??= yield* Clock.currentTimeMillis;
    const namesLaunch =
      instance.blendPath !== "" && titleNames(instance.profile, main.title, instance.blendPath);
    const marker = instance.profile.window.unsavedTitleMarker;
    const settleMs = instance.profile.window.titleSettleMs;
    if (!instance.settled && settleMs !== undefined) {
      if (namesLaunch && (marker === undefined || !main.title.includes(marker))) {
        yield* markSettled(instance);
      } else if (main.title !== instance.settleTitle) {
        instance.settleTitle = main.title;
        if (instance.settleTimer !== null) yield* Fiber.interrupt(instance.settleTimer);
        instance.settleTimer = yield* Effect.sleep(Duration.millis(settleMs)).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              if (instance.settled || (yield* Deferred.isDone(instance.ended))) return;
              yield* markSettled(instance);
              yield* rereadWindows(instance);
            }),
          ),
          Effect.forkIn(serviceScope),
        );
      }
    }
    // Any document but a placeholder the program shows while it loads (FreeCAD's `Unnamed`).
    const named = titledName(instance.profile, main.title);
    if (
      !instance.titleSpoke &&
      (namesLaunch ||
        (named !== undefined && !(instance.profile.window.placeholderTitles ?? []).includes(named)))
    ) {
      instance.titleSpoke = true;
    }
  });

  /** Its windows read again as they are now: a settle period ended with no new title. */
  const rereadWindows = (instance: Instance): Effect.Effect<void> =>
    Effect.suspend(() =>
      SubscriptionRef.get(instance.windows).pipe(
        Effect.flatMap((windows) => noteWindows(instance, windows)),
      ),
    );

  const markSettled = (instance: Instance) =>
    Effect.suspend(() => {
      instance.settled = true;
      return Deferred.succeed(instance.settledSignal, undefined);
    });

  /**
   * What a program other than Blender shows of itself in its windows: that it started, a prompt
   * answered once its window has gone, and, unless its hook says, unsaved while its main window's
   * title has the profile's marker.
   */
  const noteWindows = Effect.fnUntraced(function* (
    instance: Instance,
    windows: ReadonlyArray<HelperWindow>,
  ) {
    // Blender's main window stays minimized; its add-on says all this.
    if (hasBlenderExtension(instance.profile)) return;
    let changed = false;
    const waitedBefore = waitingAtPrompt(instance);
    const closing = instance.closing;
    const inEffect = closeInEffect(closing) && closing !== null;
    // Its windows going as it closes: the title's last word stands for how that close ends.
    if (inEffect && windows.length === 0 && closing.cleanAsWindowsWent === null) {
      closing.cleanAsWindowsWent = instance.clean;
    }
    // Only the window the profile names says anything; without it, unsaved is unknown. A hook's
    // `state` says it instead.
    yield* noteTitle(instance, windows);
    const clean: Unsaved = unsavedFromHook(instance)
      ? instance.clean
      : instance.settled
        ? titleSays(instance.profile, windows)
        : "unknown";
    if (instance.clean !== clean) {
      instance.clean = clean;
      instance.dirty = clean === false;
      // Edited since a confirmed save, which no longer has the last word.
      if (clean === false) instance.saved = false;
      changed = true;
    }
    if (windows.length > 0) instance.windowSeen = true;
    if (inEffect && closing.shown !== "sent") {
      const asked = closing.main;
      const prompt =
        asked === null
          ? undefined
          : windows.find((window) => window.parent === asked && !closing.before.has(window.id));
      if (windows.length === 0) {
        closing.shown = "finishing";
      } else if (prompt !== undefined) {
        // Its prompt, however late it came.
        closing.shown = "prompt";
        closing.prompt = prompt.id;
        yield* closeAnswered(instance, "observed");
      } else if (closing.shown === "prompt") {
        // Answered in the pane, however long it then takes to save and exit. Only the person
        // acting in it again says the answer was cancel.
        closing.shown = "dismissed";
      } else if (closing.shown === "finishing") {
        // It shows a window again and stays: the close is over, so is its hold on capture, and a
        // save made for it no longer has the last word.
        closing.shown = "cancelled";
        instance.saved = false;
        if (closing.request.phase === "asking") closing.request.phase = "gaveUp";
        yield* stayOpen(instance);
      }
    }
    yield* syncOutcome(instance);
    if (changed || waitedBefore !== waitingAtPrompt(instance)) yield* publishNow();
  });

  /**
   * The launch folder's word on how this run is ending, from its close, rewritten on every change
   * so a start after T3 dies reads what T3 knew: closing while the close is sent, answered or
   * finishing, and nothing while the program waits at its prompt or stays open.
   */
  const syncOutcome = (instance: Instance) =>
    instance.outcomeLock.withPermits(1)(
      // Read once the last write has landed: a slow one never lands over a newer state.
      Effect.suspend(() => {
        const stateDir = instance.stateDir;
        if (hookSupports(instance.profile, "quit") || stateDir === null) return Effect.void;
        const file = path.join(stateDir, "outcome");
        const shown = instance.closing?.shown;
        const closing = shown === "sent" || shown === "dismissed" || shown === "finishing";
        return (
          closing
            ? writeAtomically(file, (to) => fileSystem.writeFileString(to, "closing"))
            : fileSystem.remove(file, { force: true })
        ).pipe(Effect.ignore);
      }),
    );

  /**
   * A word that shapes Blender's window (Timeline, display, viewport), made when it is written.
   * One at a time, so a stale one can't follow a newer one; never once a quit is queued, which a
   * Blender that closes with it unread answers by dropping its last report.
   */
  const sendWord = (
    instance: Instance,
    make: Effect.Effect<string | null>,
    onSent: () => void = () => undefined,
  ) =>
    instance.words.withPermits(1)(
      Effect.gen(function* () {
        if (!hasBlenderExtension(instance.profile)) return false;
        const line = yield* make;
        const control = instance.control;
        if (line === null || control === null || wordsClosed(instance)) return false;
        yield* control.write(line);
        onSent();
        return true;
      }),
    );

  // The setting as it is when written, only if Blender last heard otherwise on this connection.
  const sendTimeline = (instance: Instance) => {
    let shown = instance.sentTimeline;
    return sendWord(
      instance,
      Effect.map(timelineShown, (current) => {
        shown = current;
        return current === instance.sentTimeline ? null : timelineCommand(current);
      }),
      () => {
        instance.sentTimeline = shown;
      },
    );
  };

  const sendDisplay = (instance: Instance) =>
    sendWord(
      instance,
      Effect.sync(() => {
        if (instance.stats === null) return null;
        const output = instance.stats.target === "window" ? instance.output : null;
        return `${encodeDisplay({ type: "display", width: output?.width ?? null, height: output?.height ?? null })}\n`;
      }),
    );

  // While connected, the add-on opens a viewport window only once T3 expects it, so the capture
  // T3 hears next is that window's: every window with its title is made fullscreen, so the
  // window's size alone can't say which one the helper selected.
  const expectViewport = Effect.fnUntraced(function* (
    instance: Instance,
    generation: number,
    opened: boolean,
  ) {
    instance.shownViewport = {
      generation,
      // Streaming the whole output, there's no capture to wait for; a window opened before T3
      // could expect it is the one a capture live now holds.
      captured: instance.stats?.target === "output" || (opened && instance.captureLive),
      shown: false,
    };
    if (!opened) {
      yield* sendWord(
        instance,
        Effect.succeed(`${encodeViewportWord({ type: "viewportExpected", generation })}\n`),
      );
    }
    yield* viewportShown(instance);
  });

  const viewportShown = Effect.fnUntraced(function* (instance: Instance, again = false) {
    const shown = instance.shownViewport;
    if (shown === null || !shown.captured || (shown.shown && !again)) return;
    yield* heldWords("viewportShown").pipe(
      Effect.andThen(
        sendWord(
          instance,
          Effect.succeed(
            `${encodeViewportWord({ type: "viewportShown", generation: shown.generation })}\n`,
          ),
        ),
      ),
      Effect.tap((sent) =>
        Effect.sync(() => {
          if (sent) shown.shown = true;
        }),
      ),
      Effect.forkIn(serviceScope),
    );
  });

  /**
   * The words that shape the window, as they are now: on a new connection, which may lack any
   * of them, or once a quit that held them back leaves Blender open.
   */
  const resendWords = Effect.fnUntraced(function* (instance: Instance, connected: boolean) {
    yield* sendTimeline(instance);
    yield* sendDisplay(instance);
    const viewport = instance.shownViewport;
    if (viewport !== null && (connected || !viewport.shown)) {
      yield* sendWord(
        instance,
        Effect.succeed(
          `${encodeViewportWord({ type: "viewportExpected", generation: viewport.generation })}\n`,
        ),
      );
      yield* viewportShown(instance, true);
    }
  });

  const markRunning = Effect.fnUntraced(function* (instance: Instance) {
    instance.shown = true;
    if (instance.status === "running" || instance.restore === "pending") return;
    if (instance.restore === "failed") return;
    instance.status = "running";
    yield* publishNow();
  });

  const updateRestore = Effect.fnUntraced(function* (
    instance: Instance,
    result: "ok" | "failed",
    loadedAt: number | undefined,
  ) {
    // Every later report repeats the result; only this one saw the copy restored.
    if (instance.restore !== "pending") return;
    instance.restore = result;
    yield* writeRunFacts(instance);
    if (result === "ok") {
      const restored = records
        .get(ownerOf(instance))
        ?.get(copyKeyOf(instance.profile.id, instance.endFile.file));
      instance.contained = { keptAt: restored?.keptAt, loadedAt };
      if (instance.shown) yield* markRunning(instance);
      return yield* checkWaitingDisk(instance);
    }
    // The file as saved is open instead; quitting it keeps the copy for another try.
    failedRestores.add(
      copyId(ownerOf(instance), copyKeyOf(instance.profile.id, instance.endFile.file)),
    );
    yield* quitWithoutSaving(instance).pipe(Effect.forkIn(serviceScope));
  });

  const setAgentListener = Effect.fnUntraced(function* (
    instance: Instance,
    state: AgentListenerState,
  ) {
    instance.agentListener = state;
    // A master's agents are told it's ready only once their ports reach it.
    if (instance.role === "master") yield* syncForwards(instance);
    // A master's agents lose it with their relays; a working copy's with its listener.
    else if (state !== "ready" && state !== "starting" && Option.isSome(agents)) {
      yield* agents.value.agentAccessEnded(instance.threadId, "working", instance.launchId);
    }
    if (state !== "starting") yield* Deferred.succeed(instance.agentListenerSettled, undefined);
  });

  /**
   * A master's listener is reached only through the ports of the agent threads using it, each
   * open while that thread may copy back and the listener is ready.
   */
  const syncForwards = Effect.fn("HostedBlender.syncForwards")((instance: Instance) =>
    instance.forwardLock.withPermits(1)(
      Effect.gen(function* () {
        // Only the agent session that asked, while it is still the thread's, keeps its relay.
        for (const threadId of instance.agentThreads) {
          if (!(yield* sessionCurrent(threadId, instance.profile.id))) {
            instance.agentThreads.delete(threadId);
          }
        }
        const ready = instance.agentListener === "ready" && !instance.agentListenerRevoked;
        // A relay serves the session it was opened for; a newer one gets a fresh relay.
        for (const [threadId, relay] of instance.forwards) {
          const session = masterOf(threadId, instance.profile.id)?.agentSession ?? null;
          if (ready && instance.agentThreads.has(threadId) && relay.session === session) continue;
          instance.forwards.delete(threadId);
          yield* Scope.close(relay.scope, Exit.void);
        }
        if (!ready || Option.isNone(agents) || instance.mcpPort === null) return;
        for (const threadId of instance.agentThreads) {
          if (instance.forwards.has(threadId)) continue;
          const listenPort = yield* agents.value.masterListenerPort(threadId);
          if (listenPort === null) continue;
          const scope = yield* Scope.make();
          const id = `${instance.launchId}:relay-${++relays}`;
          yield* Scope.addFinalizer(scope, agents.value.agentAccessEnded(threadId, "master", id));
          const opened = yield* forwardLoopbackPort({
            listenPort,
            targetPort: instance.mcpPort,
            // As Blender's add-on checks its own clients: only this OS account's connections.
            accept: (socket) =>
              runPromise(
                isSameAccountPeer(socket).pipe(
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                ),
              ),
          }).pipe(Scope.provide(scope), Effect.isSuccess);
          const session = masterOf(threadId, instance.profile.id)?.agentSession ?? null;
          if (opened) instance.forwards.set(threadId, { scope, session, id, listenPort });
          else yield* Scope.close(scope, Exit.void);
        }
      }),
    ),
  );

  /**
   * Some agent session may reach another program's instance now: "Allow agents" is on for its
   * profile, and a thread holding it (its owner or a sharer, or a thread whose session opened the
   * master) has a session holding the profile's MCP.
   */
  const programAccessWanted = Effect.fnUntraced(function* (instance: Instance) {
    if (Option.isNone(agents)) return false;
    const allowed = yield* settings.getSettings.pipe(
      Effect.map((value) => hostedProgramAllowsAgents(value, instance.profile.id)),
      Effect.orElseSucceed(() => false),
    );
    if (!allowed) return false;
    const holder = (threadId: ThreadId) =>
      agents.value.programMcpSession(threadId, instance.profile.id);
    if (instance.role === "working") {
      for (const threadId of [instance.threadId, ...instance.sharers.keys()]) {
        if ((yield* holder(threadId)) !== null) return true;
      }
      return false;
    }
    for (const threadId of instance.masterThreads) {
      const session = masterOf(threadId, instance.profile.id)?.agentSession ?? null;
      if (session !== null && (yield* holder(threadId)) === session) return true;
    }
    return false;
  });

  /**
   * Another program's hook opens its own agent listener only while a live grant may reach it:
   * told on connecting, and again whenever the switch, a session or the threads holding it change.
   */
  const syncProgramAgentAccess = Effect.fnUntraced(function* (instance: Instance) {
    const control = instance.control;
    if (
      control === null ||
      hasBlenderExtension(instance.profile) ||
      !hookSupports(instance.profile, "agentAccess")
    ) {
      return;
    }
    const wanted = yield* programAccessWanted(instance);
    if (instance.programAgentAccess === wanted) return;
    instance.programAgentAccess = wanted;
    yield* control.write(wanted ? GRANT_AGENT_LISTENER : STOP_AGENT_LISTENER);
  });

  /** A thread or session stopped holding another program: the MCP servers it ran for it end. */
  const endProgramAccess = (
    instance: Instance,
    end: Omit<HostedBlenderAgents.ProgramAccessEnd, "profile">,
  ) =>
    hasBlenderExtension(instance.profile) || instance.mcpPort === null || Option.isNone(agents)
      ? Effect.void
      : agents.value.programAccessEnded({ profile: instance.profile.id, ...end });

  /** The agent session that asked for the thread's master in the program is still the thread's. */
  const sessionCurrent = Effect.fnUntraced(function* (threadId: ThreadId, profileId: string) {
    const session = masterOf(threadId, profileId)?.agentSession ?? null;
    if (session === null || Option.isNone(agents)) return false;
    return (yield* agents.value.currentSession(threadId)) === session;
  });

  /** Granted once Blender has shown it has the launch file open, and a master an agent too. */
  // Runs for every control line; it shares the instance's run span.
  const maybeGrant = Effect.fnUntraced(function* (instance: Instance) {
    if (
      instance.agentListenerGranted &&
      hookSupports(instance.profile, "agentAccess") &&
      !instance.agentListenerGrantSent &&
      !instance.agentListenerRevoked &&
      instance.openFile === instance.blendPath &&
      (instance.role === "working" || instance.agentThreads.size > 0) &&
      instance.control
    ) {
      // A master listens only for an agent session still current; a stale one never starts it.
      if (instance.role === "master") {
        let current = false;
        for (const threadId of instance.agentThreads) {
          current ||= yield* sessionCurrent(threadId, instance.profile.id);
        }
        if (!current) return;
      }
      instance.agentListenerGrantSent = true;
      cancelOwedClose(instance);
      yield* instance.control.write(GRANT_AGENT_LISTENER);
    }
  });

  // Switching agents off, or the thread's session ending, closes the listener and every
  // connection to it. The pane keeps working.
  const revokeAgentListener = Effect.fnUntraced(function* (
    instance: Instance,
    reason: AgentAccessEnded = "revoked",
  ) {
    if (instance.agentListener === "off" || instance.agentListenerRevoked) return;
    instance.agentListenerRevoked = true;
    instance.agentAccessEnded = reason;
    yield* setAgentListener(instance, "off");
    if (instance.control && hookSupports(instance.profile, "agentAccess")) {
      yield* instance.control.write(STOP_AGENT_LISTENER);
    }
    if (instance.agentActing) {
      instance.agentActing = false;
      yield* publishNow();
    }
  });

  /**
   * Records a quit as the newest, before it is sent; an older one no path still waits on stops
   * counting, so its late answers change nothing.
   */
  const newQuit = Effect.fnUntraced(function* (
    instance: Instance,
    kind: QuitRequest["kind"],
    by: QuitRequest["by"],
    options: {
      readonly filepath?: string | undefined;
      readonly hold?: boolean;
      readonly deadline?: Deadline;
      readonly phase?: QuitRequest["phase"];
    } = {},
  ) {
    instance.lastRequestId += 1;
    const request: QuitRequest = {
      id: instance.lastRequestId,
      kind,
      by,
      filepath: options.filepath,
      hold: options.hold === true,
      deadline: options.deadline?.until ?? null,
      phase: options.phase ?? "asking",
      heard: { _tag: "nothing" },
      settled: yield* Deferred.make<void>(),
      replies: yield* Queue.unbounded<SaveReply>(),
      awaited: true,
    };
    const previous = instance.quit;
    if (previous !== null && !previous.awaited) instance.quits.delete(previous.id);
    instance.quit = request;
    instance.quits.set(request.id, request);
    return request;
  });

  /** The path that asked is done waiting; the quit counts on only while it is the newest. */
  const doneWaiting = (instance: Instance, request: QuitRequest) =>
    Effect.sync(() => {
      request.awaited = false;
      if (instance.quit !== request) instance.quits.delete(request.id);
      stopWaiting(instance, request.id);
    });

  /** What Blender said of a quit T3 still counts; an answer to any other changes nothing. */
  const hear = Effect.fnUntraced(function* (instance: Instance, id: number, heard: QuitHeard) {
    const request = instance.quits.get(id);
    if (request === undefined) return undefined;
    request.heard = heard;
    // Its hook took the close: it is quitting, saving, or held by what it can't keep.
    if (
      request.kind === "close" &&
      (heard._tag === "accepted" ||
        heard._tag === "saving" ||
        heard._tag === "saved" ||
        heard._tag === "held")
    ) {
      yield* closeAnswered(instance, "hook");
    }
    if (
      heard._tag === "held" ||
      heard._tag === "refused" ||
      heard._tag === "expired" ||
      heard._tag === "cancelled"
    ) {
      yield* Deferred.succeed(request.settled, undefined);
    }
    return request;
  });

  /** T3 asked it to quit, and hasn't settled that it stays open. */
  const quitAsked = (instance: Instance) => [...instance.quits.values()].some(quitLive);

  /** T3 is ending this Blender: a settle close, a quit, a save that will quit, or a shutdown. */
  const closingByT3 = (instance: Instance) => instance.pendingSave !== null || quitAsked(instance);

  /** A quit is queued in Blender: words that shape its window would land after it. */
  const wordsClosed = (instance: Instance) =>
    instance.pendingSave?.request.phase === "asking" ||
    [...instance.quits.values()].some(
      (quit) => quit.phase === "asking" || quit.phase === "stopping" || quit.phase === "cancelling",
    );

  const tracked = (instance: Instance) =>
    instance.pendingSave === null
      ? [...instance.quits.values()]
      : [...new Set([...instance.quits.values(), instance.pendingSave.request])];

  /** The add-on said it is quitting, or Save and quit saved: Blender's last word on its file. */
  const quitWordHeard = (instance: Instance) =>
    tracked(instance).some(
      (quit) =>
        quit.heard._tag === "accepted" || (quit.kind === "save" && quit.heard._tag === "saved"),
    );

  /** The add-on said it is saving or writing its quit copy; stopping it now could cut that short. */
  const acknowledged = (instance: Instance) =>
    tracked(instance).some(
      (quit) =>
        quit.heard._tag === "accepted" ||
        quit.heard._tag === "saving" ||
        quit.heard._tag === "saved",
    );

  /** A master's quit T3 gave up on is being withdrawn: nobody is handed it until that settles. */
  const cancellingQuit = (instance: Instance) =>
    [...instance.quits.values()].some(
      (quit) => quit.kind === "ifClean" && quit.phase === "cancelling",
    );

  /**
   * How T3's quits end the run, by their phases when the helper exited: `ending` keeps its copy,
   * `quitting` keeps nothing. What Blender said of them by then counts too.
   */
  const quitEndingOf = (instance: Instance) => {
    const exits =
      instance.exitQuits ??
      [...instance.quits.values()].map((quit) => ({ quit, phase: quit.phase }));
    const saved = instance.pendingSave?.request.heard._tag === "saved";
    const closed = exits.some(
      ({ quit, phase }) => quit.kind === "close" && (phase === "asking" || phase === "stopping"),
    );
    const stopped = exits.some(
      ({ quit, phase }) =>
        quit.heard._tag === "accepted" ||
        (quit.kind === "discard" && phase === "stopping") ||
        (quit.kind === "stop" && quitLive({ ...quit, phase })),
    );
    const discarded = exits.some(
      ({ quit, phase }) =>
        quit.kind === "discard" && (quit.heard._tag === "accepted" || phase === "stopping"),
    );
    return {
      ending: closed || (saved && !instance.saved),
      quitting: stopped || saved,
      discarded,
      /** Who stopped it outright, so how it died is their doing, never a crash. */
      stoppedBy: exits.some(({ quit }) => quit.kind === "stop" && quit.by !== "person")
        ? ("t3" as const)
        : exits.some(({ quit }) => quit.kind === "stop")
          ? ("person" as const)
          : null,
    };
  };

  /**
   * The copy of the open file whose work the scene holds: restored since Blender last loaded the
   * file. A discard of the scene discards that copy too.
   */
  const copyHeld = (instance: Instance) => {
    const record = records
      .get(ownerOf(instance))
      ?.get(copyKeyOf(instance.profile.id, instance.endFile.file));
    const contained = instance.contained;
    return record !== undefined &&
      contained !== null &&
      contained.keptAt === record.keptAt &&
      contained.loadedAt === instance.loadedAt
      ? record.keptAt
      : null;
  };

  /**
   * Records what Blender says of the file it has open, which the run's end keeps a copy of:
   * the file, whether it is unsaved, and whether its last word was a confirmed save.
   */
  const noteFile = Effect.fnUntraced(function* (
    instance: Instance,
    filepath: string,
    dirty: boolean,
    options: {
      readonly loadedAt?: number | undefined;
      readonly saved?: boolean;
      /** Saved now: an autosave from before this is older than the file on disk. */
      readonly savedAt?: number;
      /** With `saved`, the copy that save retires. */
      readonly retires?: number | null;
    } = {},
  ) {
    const openFile = filepath === "" ? null : filepath;
    const facts = () =>
      `${copyKeyOf(instance.profile.id, instance.endFile.file)}:${instance.endFile.since}:${instance.saved}:${instance.retires}:${instance.clean}`;
    const before = facts();
    // Before anything that waits, so the run's end always sees the file this names.
    const switched = openFile !== instance.openFile;
    if (switched) {
      instance.openFile = openFile;
      const file =
        instance.role === "master"
          ? masterFileOf(filepath)
          : keptFileOf(filepath, instance.workspaceRoot, path.relative);
      if (fileKeyOf(file) !== fileKeyOf(instance.endFile.file)) {
        instance.endFile = { file, path: openFile, since: yield* Clock.currentTimeMillis };
        instance.saved = false;
      }
    }
    // Any load, the same file's revert included: an autosave from before it is not its work.
    if (options.loadedAt !== undefined && options.loadedAt !== instance.loadedAt) {
      instance.loadedAt = options.loadedAt;
      instance.endFile = { ...instance.endFile, since: options.loadedAt };
    }
    if (options.savedAt !== undefined) {
      instance.endFile = { ...instance.endFile, since: options.savedAt };
    }
    if (dirty) instance.saved = false;
    if (options.saved !== undefined) instance.saved = options.saved;
    if (options.retires !== undefined) instance.retires = options.retires;
    instance.clean = !dirty;
    if (switched) {
      instance.openRealPath =
        openFile === null
          ? null
          : yield* fileSystem.realPath(openFile).pipe(Effect.orElseSucceed(() => openFile));
      yield* SubscriptionRef.set(
        instance.watched,
        openFile === null ? [] : [...new Set([openFile, instance.openRealPath ?? openFile])],
      );
    }
    if (before !== facts()) {
      yield* writeRunFacts(instance);
    }
  });

  const paneShown = (instance: Instance) => instance.viewers.some((viewer) => viewer.visible);

  /**
   * The open file may have changed on disk: the add-on compares it with what Blender read or
   * saved itself, and reloads at once only while a pane shows it. Otherwise it reloads when a pane
   * next shows it, or before the agent's next call.
   */
  const checkDisk: (instance: Instance) => Effect.Effect<void> = Effect.fnUntraced(function* (
    instance: Instance,
  ) {
    const control = instance.control;
    if (control === null || !hookSupports(instance.profile, "reload")) return;
    // Checked once the close, save or restore is over, if Blender stays open: the add-on would
    // only hold it till then, and a refused one leaves the change to catch up with.
    if (closingByT3(instance) || instance.restore === "pending") {
      instance.diskCheckWaiting = true;
      return;
    }
    instance.diskCheckWaiting = false;
    const file = instance.openRealPath;
    if (file === null) return;
    yield* control.write(
      `${encodeDiskChanged({
        type: "diskChanged",
        path: file,
        revision: yield* readFileRevision(file),
        reload: paneShown(instance),
      })}\n`,
    );
  });

  const checkWaitingDisk = (instance: Instance) =>
    instance.diskCheckWaiting ? checkDisk(instance) : Effect.void;

  /** A Blender out of date with its file catches up once a pane shows it. */
  const askReload = (instance: Instance) =>
    instance.stale && paneShown(instance) ? checkDisk(instance) : Effect.void;

  /** Nothing is reloaded for a pane nobody can see; the agent's next call still catches up. */
  const panesGone = (instance: Instance) =>
    instance.stale &&
    !paneShown(instance) &&
    instance.control !== null &&
    hookSupports(instance.profile, "reload")
      ? instance.control.write(PANES_HIDDEN)
      : Effect.void;

  /** The file a path Blender reports is, as its run's copies name it. */
  const keptFileFor = (role: HostedBlenderRole, workspaceRoot: string, filepath: string) =>
    role === "master"
      ? fileSystem.realPath(filepath).pipe(
          Effect.orElseSucceed(() => filepath),
          Effect.map(masterFileOf),
        )
      : Effect.succeed(keptFileOf(filepath, workspaceRoot, path.relative));

  /**
   * Work a hook staged before a reload or restore becomes the copy of the file it names,
   * replacing an older copy of that file only. Its note goes last, so a failure leaves both for
   * salvage. Only `t3-reload-<n>` with one of its program's extensions is its staging.
   */
  const keepStaged = Effect.fnUntraced(function* (input: {
    readonly owner: ThreadId;
    readonly role: HostedBlenderRole;
    readonly workspaceRoot: string;
    readonly tmpDir: string;
    readonly name: string;
    readonly filepath: string;
    readonly staging: Staging;
  }) {
    const extension = input.staging.extensions.find((candidate) => input.name.endsWith(candidate));
    if (
      extension === undefined ||
      path.basename(input.name) !== input.name ||
      !/^t3-reload-\d+$/.test(input.name.slice(0, -extension.length))
    ) {
      return null;
    }
    const from = path.join(input.tmpDir, input.name);
    const note = path.join(
      input.tmpDir,
      noteNameOf(input.staging, input.name.slice(0, -extension.length)),
    );
    const info = yield* fileSystem.lstat(from).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "File") return null;
    const file = yield* keptFileFor(input.role, input.workspaceRoot, input.filepath);
    const key = copyKeyOf(input.staging.profile, file);
    const record: RecoveryRecord = {
      profile: input.staging.profile,
      threadId: input.owner,
      file,
      kind: "closed",
      recovery: true,
      // When the program captured it, which an older autosave never replaces.
      keptAt: Option.match(info.value.mtime, {
        onNone: () => 0,
        onSome: (date) => date.getTime(),
      }),
      reloaded: true,
    };
    return yield* recordLock.withPermits(1)(moveStaged(input.owner, key, record, from, note));
  });
  const moveStaged = Effect.fnUntraced(function* (
    owner: ThreadId,
    key: string,
    record: RecoveryRecord,
    from: string,
    /** The staged copy's note, gone with it; a snapshot has none. */
    note: string | null,
  ) {
    const removeNote = note === null ? Effect.void : fileSystem.remove(note, { force: true });
    // Work captured after this, such as a later reload's, supersedes it.
    const existing = records.get(owner)?.get(key);
    if (existing?.recovery === true && existing.keptAt > record.keptAt) {
      yield* fileSystem.remove(from, { force: true });
      yield* removeNote;
      return null;
    }
    // Record, move, then note, so a crash at any step leaves salvage what it needs to finish;
    // the copy is offered only once both are in place.
    yield* fileSystem.makeDirectory(copyDir(owner, key), { recursive: true });
    yield* writeRecordFile(record);
    // On the same disk a rename, which costs nothing however large the file is.
    yield* fileSystem
      .rename(from, sessionPath(owner, key, record))
      .pipe(
        Effect.catch(() =>
          writeAtomically(sessionPath(owner, key, record), (to) => fileSystem.copyFile(from, to)),
        ),
      );
    failedRestores.delete(copyId(owner, key));
    rememberRecord(record);
    yield* removeNote;
    return key;
  });

  const authorizeRestore = (instance: Instance, id: number) =>
    Effect.suspend(() => {
      instance.authorizedRestores.add(id);
      const stateDir = instance.stateDir;
      if (stateDir === null) return Effect.void;
      return fileSystem
        .writeFileString(
          path.join(stateDir, AUTHORIZED_RESTORES),
          [...instance.authorizedRestores].map((restore) => `${restore}\n`).join(""),
        )
        .pipe(Effect.ignore);
    });

  const keepReloadCopy = (instance: Instance, name: string, filepath: string) =>
    instance.stateDir === null
      ? Effect.succeed(null)
      : keepStaged({
          owner: ownerOf(instance),
          role: instance.role,
          workspaceRoot: instance.workspaceRoot,
          tmpDir: path.join(instance.stateDir, "tmp"),
          name,
          filepath,
          staging: stagingOf(instance.profile),
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("couldn't keep a hosted Blender's changes before its reload", {
              cause,
            }).pipe(Effect.as(null)),
          ),
        );

  /** Whatever a launch staged and T3 never kept, oldest first, before its end keeps its own. */
  const keepStagedLeft = Effect.fnUntraced(function* (input: {
    readonly owner: ThreadId;
    readonly role: HostedBlenderRole;
    readonly workspaceRoot: string;
    readonly tmpDir: string;
    readonly staging: Staging;
  }) {
    const pattern = input.staging.blender ? NOTE_PATTERN.blender : NOTE_PATTERN.hook;
    const notes = (yield* fileSystem
      .readDirectory(input.tmpDir)
      .pipe(Effect.orElseSucceed(() => [])))
      .filter((name) => pattern.test(name))
      .toSorted((a, b) => Number(a.match(/\d+/)?.[0]) - Number(b.match(/\d+/)?.[0]));
    for (const note of notes) {
      const text = yield* fileSystem
        .readFileString(path.join(input.tmpDir, note))
        .pipe(Effect.orElseSucceed(() => ""));
      const filepath = input.staging.blender
        ? decodeStagedNote(text)
        : decodeHookNote(text).pipe(
            // Kept only if the operation that staged it was let replace unsaved work.
            Option.filter((staged) =>
              staged.op === "reload"
                ? input.staging.reloads
                : staged.id !== undefined && input.staging.restores.has(staged.id),
            ),
          );
      if (Option.isNone(filepath)) continue;
      const stem = note.slice(0, note.indexOf("."));
      const names = yield* fileSystem
        .readDirectory(input.tmpDir)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      const name = input.staging.extensions
        .map((extension) => `${stem}${extension}`)
        .find((candidate) => names.includes(candidate));
      if (name === undefined) continue;
      yield* keepStaged({ ...input, name, filepath: filepath.value.filepath });
    }
  });

  const handleControlLine = Effect.fnUntraced(function* (instance: Instance, line: string) {
    const message = decodeControlMessage(line);
    if (Option.isNone(message)) return;
    if (!answersAsk(instance.profile, message.value, (id) => liveAsk(instance, id))) return;
    switch (message.value.type) {
      case "hello": {
        instance.pid = message.value.pid;
        // Sent once the connection is being read: anything awaited before reading starts can
        // lose a quick quit's answer.
        const control = instance.control;
        if (control === null) return;
        // Beside the reader, which a write to a Blender already gone must not hold up.
        return yield* heldWords("connected").pipe(
          Effect.andThen(resendWords(instance, true)),
          Effect.forkIn(serviceScope),
          Effect.asVoid,
        );
      }
      case "state": {
        if (!hookSupports(instance.profile, "state")) return;
        // A hook that isn't Blender's says only what the core protocol has it say.
        const state = stateFromHook(instance.profile, message.value);
        // The agent's call locks viewers out from the moment Blender says it runs, before any
        // file or relay bookkeeping below can wait: what a viewer holds lets go, after the
        // input queued before it, and later input and takeovers are refused.
        const wasActing = instance.agentActing;
        if (state.agentActing === true && !instance.agentListenerRevoked && !wasActing) {
          instance.agentActing = true;
          if (instance.session.controller !== null) {
            yield* settle(instance.session.system(() => releaseHeld(instance))).pipe(
              Effect.forkIn(serviceScope),
            );
          }
          // Panes learn it now too, so none offers control the server already refuses.
          yield* publishNow();
        }
        const generation = state.viewport ?? 0;
        if (generation > 0 && instance.shownViewport?.generation !== generation) {
          yield* expectViewport(instance, generation, state.viewportAlone === true);
        } else if (state.viewportWaiting === true) {
          // Still whole and waiting: T3's word may not have reached it.
          yield* viewportShown(instance, true);
        }
        if (state.restore !== undefined) {
          // Blender restores the path the copy was saved from; saving must not write elsewhere
          // than the file it reopened (a workspace moved, say), so then the copy is kept unsaved.
          const target = state.filepath;
          const saves =
            target === instance.blendPath ||
            (target !== "" &&
              (yield* fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => ""))) ===
                instance.blendPath);
          yield* updateRestore(
            instance,
            state.restore === "ok" && saves ? "ok" : "failed",
            state.loadedAt,
          );
        }
        const openBefore = instance.openFile;
        // Its quit pushes an undo step for the quit copy, so a report after "quitting" is always
        // unsaved and says nothing about the person's work; "quitting" itself carried the facts.
        // A Save and quit's "saved" is the last word too: Blender may still read unsaved until it
        // handles the save's notifier, which comes after the reports ending the agent's grant.
        if (!quitWordHeard(instance)) {
          yield* noteFile(instance, state.filepath, state.dirty, {
            loadedAt: state.loadedAt,
          });
        }
        if (state.mcpVersion !== undefined) instance.mcpVersion = state.mcpVersion;
        const stale = state.stale === true;
        const blocked = state.staleBlocked ?? null;
        if (stale !== instance.stale || blocked !== instance.staleBlocked) {
          const caughtUp = stale !== instance.stale;
          instance.stale = stale;
          instance.staleBlocked = blocked;
          if (caughtUp) yield* askReload(instance);
          yield* publishNow();
        }
        // Only the working copy T3 opened may reach the agent, so the file is checked before
        // any listener state is taken; the add-on closes it too.
        const listener = state.agentListener;
        if (state.filepath !== instance.blendPath) {
          yield* revokeAgentListener(instance, "otherFile");
        } else {
          if (listener !== undefined && !instance.agentListenerRevoked) {
            yield* setAgentListener(instance, listener);
          }
          yield* maybeGrant(instance);
        }
        // A report queued before T3 revoked access is stale: nothing acts after that.
        const agentActing = state.agentActing === true && !instance.agentListenerRevoked;
        const heldEdits = state.quitHeld ?? null;
        const firstReport = !instance.stateReported;
        instance.stateReported = true;
        // Set early above, and right whichever way the bookkeeping went.
        instance.agentActing = agentActing;
        if (
          !firstReport &&
          instance.dirty === state.dirty &&
          wasActing === agentActing &&
          instance.heldEdits === heldEdits &&
          instance.openFile === openBefore
        ) {
          return;
        }
        instance.dirty = state.dirty;
        instance.heldEdits = heldEdits;
        return yield* publishNow();
      }
      case "quitAccepted":
        yield* hear(instance, message.value.id, { _tag: "accepted" });
        return;
      case "quitting":
        if ((yield* hear(instance, message.value.id, { _tag: "accepted" })) === undefined) return;
        yield* noteFile(instance, message.value.filepath, message.value.dirty);
        // The add-on ended the agent's grant before saying so.
        return yield* revokeAgentListener(instance);
      case "quitExpired": {
        const request = yield* hear(instance, message.value.id, { _tag: "expired" });
        // A Save and quit read too late saved nothing: its waiter hears so.
        if (request?.kind === "save") yield* Queue.offer(request.replies, "quitFailed");
        return;
      }
      case "quitRefused":
        yield* hear(instance, message.value.id, { _tag: "refused", why: "unsaved" });
        return;
      case "quitCancelled":
        yield* hear(instance, message.value.id, { _tag: "cancelled" });
        return;
      case "discardRefused":
        yield* hear(instance, message.value.id, { _tag: "refused", why: "openFileChanged" });
        return;
      case "saved": {
        // A copy back saves the master: held copies of it may be behind now.
        if (instance.role === "master") {
          yield* checkMasters(instance.blendPath).pipe(Effect.forkIn(serviceScope));
        }
        // A save retires the copy whose work it held, judged against the load it was saved from
        // (a revert saved at once holds none); a restore that never succeeded held none.
        // The file it names is the one saved, which a Save As makes another than the open one.
        const savedKey = copyKeyOf(
          instance.profile.id,
          instance.role === "master"
            ? masterFileOf(message.value.filepath)
            : keptFileOf(message.value.filepath, instance.workspaceRoot, path.relative),
        );
        const retires =
          instance.restore === "pending" || instance.restore === "failed"
            ? null
            : copyRetiredBySave(instance, savedKey, message.value.loadedAt ?? instance.loadedAt);
        // A save it stays open after: its own, or the answer to T3's core `save`.
        const asked =
          message.value.id === undefined ? undefined : instance.saves.get(message.value.id);
        if (message.value.quit === false || asked !== undefined) {
          yield* noteFile(instance, message.value.filepath, message.value.dirty, {
            saved: true,
            savedAt: yield* Clock.currentTimeMillis,
            retires,
          });
          if (retires !== null && (yield* forgetCopy(ownerOf(instance), savedKey, retires))) {
            yield* publishNow();
          }
          if (asked !== undefined) yield* Deferred.succeed(asked, true);
          return;
        }
        const request =
          message.value.id === undefined ? undefined : instance.quits.get(message.value.id);
        if (request === undefined) return;
        const saving = request.heard._tag === "saving" ? request.heard.filepath : null;
        yield* hear(instance, request.id, {
          _tag: "saved",
          filepath: saving ?? message.value.filepath,
        });
        // A confirmed save only if nothing was left unsaved, recorded with the file saved
        // before the save is answered, so salvage after a restart reads the same.
        yield* noteFile(instance, message.value.filepath, message.value.dirty, {
          saved: !message.value.dirty,
          retires,
        });
        // The add-on ended the grant before saying so; Blender quits next.
        yield* revokeAgentListener(instance);
        yield* Queue.offer(request.replies, "saved");
        return;
      }
      case "saveFailed": {
        const asked = instance.saves.get(message.value.id);
        if (asked !== undefined) yield* Deferred.succeed(asked, false);
        // Refused because the file changed: that change is still to be caught up with.
        if (message.value.reason === "changedOnDisk") instance.diskCheckWaiting = true;
        return;
      }
      case "checkDisk":
        if (!hookSupports(instance.profile, "reload")) return;
        return yield* Queue.offer(instance.diskNudges, undefined);
      case "reloading":
        if (!hookSupports(instance.profile, "reload")) return;
        instance.keptReload = yield* keepReloadCopy(
          instance,
          message.value.copy,
          message.value.filepath,
        );
        return;
      case "reloaded": {
        if (!hookSupports(instance.profile, "reload")) return;
        // Offered only once its record is written.
        const key = instance.keptReload;
        instance.keptReload = null;
        if (message.value.kept && key !== null) {
          instance.reloadKept = { key, at: yield* Clock.currentTimeMillis };
        }
        return yield* publishNow();
      }
      case "saving": {
        const request = yield* hear(instance, message.value.id, {
          _tag: "saving",
          filepath: message.value.filepath ?? null,
        });
        if (request !== undefined) yield* Queue.offer(request.replies, "saving");
        return;
      }
      case "quitFailed": {
        const reason = message.value.reason;
        // Refused because the file changed: that change is still to be caught up with.
        if (reason === "changedOnDisk") instance.diskCheckWaiting = true;
        const request = yield* hear(
          instance,
          message.value.id,
          reason === "images" || reason === "catalogs"
            ? { _tag: "held", edits: reason, images: message.value.images ?? null }
            : { _tag: "refused", why: reason },
        );
        if (request !== undefined) yield* Queue.offer(request.replies, "quitFailed");
        return;
      }
      case "reply": {
        const request = instance.requests.get(message.value.id);
        instance.requests.delete(message.value.id);
        if (request) yield* Deferred.succeed(request, message.value.result);
        return;
      }
    }
  });

  const connectControl = Effect.fn("HostedBlender.connectControl")(
    function* (instance: Instance, socketPath: string) {
      const socket = yield* NodeSocket.makeNet({ path: socketPath });
      // The socket appears once Blender has loaded the file and run the add-on.
      const reader = yield* socket.reader.pipe(
        Effect.retry({
          schedule: Schedule.spaced(CONTROL_RETRY_INTERVAL),
          times: CONTROL_CONNECT_ATTEMPTS,
        }),
      );
      const writer = yield* socket.writer;
      const closed = yield* Deferred.make<void>();
      yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined));
      instance.control = { write: (line) => writer.write(line).pipe(Effect.ignore), closed };
      yield* Deferred.succeed(instance.controlReady, undefined);
      // Its last thread left before T3 could ask it to quit; ask now.
      if (instance.retryQuit) yield* retryQuit(instance).pipe(Effect.forkIn(serviceScope));
      // Revoked before the add-on could hear it; a grant waits for its first state.
      if (instance.agentListenerRevoked && hookSupports(instance.profile, "agentAccess")) {
        yield* instance.control.write(STOP_AGENT_LISTENER);
      }
      yield* syncProgramAgentAccess(instance);
      const decoder = new TextDecoder();
      let buffer = "";
      return yield* Effect.forever(
        reader.pull.pipe(
          Effect.flatMap((chunks) => {
            for (const chunk of chunks) {
              buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
            }
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";
            return Effect.forEach(
              lines,
              (line) =>
                handleControlLine(instance, line).pipe(Effect.andThen(retryOwedClose(instance))),
              { discard: true },
            );
          }),
        ),
      );
    },
    // The connection's own scope: when Blender's end closes, `quit` stops waiting on it.
    Effect.scoped,
    (effect, instance) =>
      effect.pipe(
        Effect.ensuring(
          Effect.suspend(() => {
            // Nothing more will answer the requests still waiting.
            instance.requests.clear();
            instance.control = null;
            instance.programAgentAccess = null;
            // A Blender T3 is closing drops this connection as it goes; that isn't a loss the
            // agent should work around, and its access already ended with the close.
            const closing = closingByT3(instance);
            if (!closing) instance.controlLost = true;
            // The add-on closes its listener when this connection drops, and nothing reopens it.
            if (!instance.agentListenerRevoked && instance.agentListener !== "off") {
              instance.agentAccessEnded = closing ? "revoked" : "connectionLost";
            }
            instance.agentListenerRevoked = true;
            const wasActing = instance.agentActing;
            instance.agentActing = false;
            // Another hook's word on unsaved goes with a connection lost while T3 isn't closing
            // it: the title says again. As T3 closes it, the hook's last word stands.
            const stateLost =
              !closing && instance.stateReported && !hasBlenderExtension(instance.profile);
            return setAgentListener(instance, "off").pipe(
              Effect.andThen(wasActing ? publishNow() : Effect.void),
              Effect.andThen(stateLost ? forgetHookState(instance) : Effect.void),
            );
          }),
        ),
      ),
  );

  // Every client watching the running list hears each change: only one worth showing is sent.
  const showMemory = Effect.fnUntraced(function* (
    instance: Instance,
    memoryBytes: number,
    gpuMemoryBytes: number | null,
  ) {
    const moved = (now: number | null, before: number | null) =>
      now === null || before === null ? now !== before : worthReporting(now, before);
    if (
      !moved(memoryBytes, instance.memoryBytes) &&
      !moved(gpuMemoryBytes, instance.gpuMemoryBytes)
    ) {
      return;
    }
    instance.memoryBytes = memoryBytes;
    instance.gpuMemoryBytes = gpuMemoryBytes;
    yield* publishRunning();
    const stats = statsMessage(instance);
    if (stats && instance.viewers.length > 0) yield* broadcast(instance, stats);
  });

  /** Every thread using the program, which counts once however many share it. */
  const holdersOf = (instance: Instance) =>
    [
      ...new Set([
        ...(instance.role === "working" ? [instance.threadId] : []),
        ...instance.sharers.keys(),
        ...instance.masterThreads,
      ]),
    ].join(", ");

  // Links are skipped, so nothing in the copy leads back to the desktop Blender's files.
  // Each folder level shares the first-use copy's span.
  const copyWithoutLinks: (from: string, to: string) => Effect.Effect<void, PlatformError> =
    Effect.fnUntraced(function* (from: string, to: string) {
      yield* fileSystem.makeDirectory(to, { recursive: true });
      for (const entry of yield* fileSystem.readDirectory(from)) {
        const source = path.join(from, entry);
        const info = yield* fileSystem.lstat(source);
        if (info.type === "Directory") yield* copyWithoutLinks(source, path.join(to, entry));
        else if (info.type === "File") yield* fileSystem.copyFile(source, path.join(to, entry));
      }
    });

  const userBlenderSettings = Effect.fnUntraced(function* () {
    const configHome = environment.XDG_CONFIG_HOME || path.join(homeDirectory, ".config");
    const source = path.join(configHome, "blender");
    const version = newestBlenderConfigVersion(
      yield* fileSystem.readDirectory(source).pipe(Effect.orElseSucceed(() => [])),
    );
    return version === undefined ? undefined : path.join(source, version);
  });

  // Blender Lab is never kept in the settings copy, where Blender could load it at startup.
  const removeBlenderLab = Effect.fnUntraced(function* (userResources: string) {
    const extensions = path.join(userResources, "extensions");
    const repos = yield* fileSystem.readDirectory(extensions).pipe(Effect.orElseSucceed(() => []));
    for (const repo of repos) {
      yield* fileSystem.remove(path.join(extensions, repo, "mcp"), {
        recursive: true,
        force: true,
      });
    }
  });

  // What a folder holds, links left out as copyWithoutLinks leaves them, to tell a whole copy.
  // Each folder level shares the snapshot's span.
  const listFolder: (
    dir: string,
    relative?: string,
  ) => Effect.Effect<ReadonlyArray<string>, PlatformError> = Effect.fnUntraced(function* (
    dir: string,
    relative = "",
  ) {
    const entries: Array<string> = [];
    for (const entry of (yield* fileSystem.readDirectory(path.join(dir, relative))).toSorted()) {
      const child = path.join(relative, entry);
      const info = yield* fileSystem.lstat(path.join(dir, child));
      if (info.type === "Directory") entries.push(`${child}/`, ...(yield* listFolder(dir, child)));
      else if (info.type === "File") {
        const mtime = Option.getOrUndefined(info.mtime)?.getTime() ?? 0;
        entries.push(`${child} ${String(info.size)} ${mtime}`);
      }
    }
    return entries;
  });
  const withoutTimes = (entries: ReadonlyArray<string>) =>
    entries.map((entry) => entry.replace(/ \d+$/, ""));

  /**
   * The user's Blender Lab, copied into a launch's private folder for that Blender alone, or
   * null with none installed or none that holds still while it is copied.
   */
  const snapshotBlenderLab = Effect.fnUntraced(function* (stateDir: string) {
    const settings = yield* userBlenderSettings();
    if (settings === undefined) return null;
    const extensions = path.join(settings, "extensions");
    const repos = (yield* fileSystem
      .readDirectory(extensions)
      .pipe(Effect.orElseSucceed(() => []))).toSorted(
      (a, b) =>
        Number(b === "lab_blender_org") - Number(a === "lab_blender_org") ||
        (a < b ? -1 : a > b ? 1 : 0),
    );
    let installed: string | undefined;
    for (const repo of repos) {
      const candidate = path.join(extensions, repo, "mcp");
      const info = yield* fileSystem.lstat(candidate).pipe(Effect.option);
      const manifest = path.join(candidate, "blender_manifest.toml");
      if (
        Option.isSome(info) &&
        info.value.type === "Directory" &&
        (yield* fileSystem.exists(manifest))
      ) {
        installed = candidate;
        break;
      }
    }
    if (installed === undefined) return null;
    const snapshot = path.join(stateDir, "blender-lab");
    const copy = path.join(snapshot, "mcp");
    for (let attempt = 0; attempt < 3; attempt++) {
      yield* fileSystem.remove(snapshot, { recursive: true, force: true });
      yield* fileSystem.makeDirectory(snapshot, { recursive: true });
      const before = yield* listFolder(installed);
      yield* copyWithoutLinks(installed, copy);
      const after = yield* listFolder(installed);
      const copied = yield* listFolder(copy);
      // Unchanged while it was copied, and all of it copied: one version, whole.
      if (
        before.join("\n") === after.join("\n") &&
        withoutTimes(before).join("\n") === withoutTimes(copied).join("\n")
      ) {
        return snapshot;
      }
    }
    yield* Effect.logWarning("hosted Blender's copy of Blender Lab's MCP kept changing");
    return null;
  });

  // Runs before Blender enables add-ons, so Blender Lab never registers from these settings.
  const writeStartupGate = Effect.fnUntraced(function* (userResources: string) {
    const startup = path.join(userResources, "scripts", "startup");
    yield* fileSystem.makeDirectory(startup, { recursive: true });
    const gate = path.join(startup, "t3_hosted_gate.py");
    yield* fileSystem.writeFileString(`${gate}.partial`, HOSTED_STARTUP_GATE_SOURCE);
    yield* fileSystem.rename(`${gate}.partial`, gate);
  });

  /** T3's own copy of the user's newest Blender settings, made on first use. */
  const ensureUserResources = userResourcesLock.withPermits(1)(
    Effect.gen(function* () {
      const legacy = path.join(legacyRootDir, "user-resources");
      // The copy an earlier build made keeps the preferences the person set in it since.
      const target =
        !(yield* fileSystem.exists(path.join(rootDir, "user-resources"))) &&
        (yield* fileSystem.exists(legacy))
          ? legacy
          : path.join(rootDir, "user-resources");
      if (!(yield* fileSystem.exists(target))) {
        const settings = yield* userBlenderSettings();
        const partial = `${target}.partial`;
        yield* fileSystem.remove(partial, { recursive: true, force: true });
        if (settings === undefined) {
          yield* fileSystem.makeDirectory(partial, { recursive: true });
        } else {
          yield* copyWithoutLinks(settings, partial);
        }
        yield* removeBlenderLab(partial);
        yield* fileSystem.rename(partial, target);
      }
      // Copies made before T3 kept Blender Lab out still hold it.
      yield* removeBlenderLab(target);
      yield* writeStartupGate(target);
      return target;
    }),
  );

  const run = Effect.fn("HostedBlender.run")(
    function* (instance: Instance, tools: { readonly helper: string; readonly program: string }) {
      yield* Effect.annotateCurrentSpan({ threadId: instance.threadId });
      // First, before anything waits: it takes over an admitted open's place at once, and lets
      // go last, once the program has ended. Sampled from the helper down once it has started.
      if (Option.isSome(budgets)) {
        yield* budgets.value.track({
          id: instance.holdId,
          profile: instance.profile,
          program: ProgramBudgets.programLabel(instance.profile, instance.blendPath),
          holder: () => holdersOf(instance),
          root: () => instance.helperPid,
          onSample: (sample) =>
            showMemory(instance, sample.memoryBytes, sample.gpuMemoryBytes ?? null),
        });
      }
      // Everything a launch writes (labwc config, Blender's TMPDIR) goes when it ends, once
      // what it leaves to reopen is kept. Until then, the next start can still salvage it.
      const launchesDir = launchesDirOf(instance.profile);
      yield* fileSystem.makeDirectory(launchesDir, { recursive: true });
      const stateDir = yield* fileSystem.makeTempDirectory({ directory: launchesDir });
      instance.stateDir = stateDir;
      if ((instance.profile.launch.tempDirEnv?.length ?? 0) > 0) {
        // A Reopen launches on the folder its record names; otherwise the thread's own. Taken
        // as it is chosen, before anything waits, so no two programs ever share one.
        const programTemp = reserveProgramTemp(
          instance,
          instance.programTemp ??
            threadTempOf(
              instance.profile,
              instance.role === "master"
                ? `master-${NodeCrypto.createHash("sha256").update(instance.blendPath).digest("hex")}`
                : threadTempName(instance.threadId),
            ),
        );
        instance.programTemp = programTemp;
        yield* fileSystem.makeDirectory(programTemp, { recursive: true });
        yield* fileSystem.chmod(programTemp, 0o700);
      }
      // Runs once the helper and Blender have stopped: a closed or crashed Blender's quit copy
      // or newest autosave of the file it ended on is kept as that file's copy. A restore that
      // never succeeded leaves the copy it came from alone.
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          // Still writing its copy, which the next start's salvage keeps.
          if (instance.released) return;
          const intent = quitEndingOf(instance);
          const held = intent.discarded ? copyHeld(instance) : null;
          // A close it answered by exiting cleanly, as its ✕ would.
          const exit = instance.blenderExit;
          if (
            !hookSupports(instance.profile, "quit") &&
            closeInEffect(instance.closing) &&
            intent.stoppedBy === null &&
            !instance.windowless &&
            exit !== null &&
            exit.signal === null &&
            exit.code === 0
          ) {
            yield* closeAnswered(instance, "observed");
          }
          // Only a hook that reloads stages copies there; another program's own files aren't.
          if (
            hookSupports(instance.profile, "reload") ||
            hookSupports(instance.profile, "restore")
          ) {
            yield* keepStagedLeft({
              owner: ownerOf(instance),
              role: instance.role,
              workspaceRoot: instance.workspaceRoot,
              tmpDir: path.join(stateDir, "tmp"),
              staging: stagingOf(instance.profile, instance.authorizedRestores),
            });
          }
          const clean =
            closeInEffect(instance.closing) && instance.closing?.cleanAsWindowsWent != null
              ? instance.closing.cleanAsWindowsWent
              : instance.clean;
          const ending = !hookSupports(instance.profile, "quit")
            ? hooklessEndingOf({
                wasRunning: instance.status === "running",
                stoppedBy: intent.stoppedBy,
                windowless: instance.windowless,
                closing: closeInEffect(instance.closing),
                exit: instance.blenderExit,
              })
            : endingOf({
                wasRunning: instance.status === "running",
                ending: intent.ending,
                quitting: intent.quitting,
                blenderExit: instance.blenderExit,
              });
          yield* applyCleanup(
            {
              threadId: ownerOf(instance),
              profile: instance.profile,
              endFile: instance.endFile,
              tmpDir: path.join(stateDir, "tmp"),
              retires: intent.discarded ? held : instance.retires,
              ...(instance.role === "master" ? { master: instance.blendPath } : {}),
            },
            cleanupOf({
              restore: instance.restore,
              saved: instance.saved,
              clean,
              discarded: intent.discarded,
              ending,
            }),
          );
          // Kept after a crash or a forced stop, named by the file's record for Reopen to launch
          // on; a normal exit (the program's own quit, or its close), a discard or a start that
          // failed leaves nothing the program would recover.
          if (instance.programTemp !== null) {
            const exit = instance.blenderExit;
            const exitedNormally =
              exit !== null && exit.signal === null && exit.code === 0 && intent.stoppedBy === null;
            const folder = instance.programTemp;
            const changed = yield* recordLock.withPermits(1)(
              intent.discarded || exitedNormally || ending === "failed"
                ? dropProgramTemp(folder, instance)
                : nameProgramTemp(instance, folder, {
                    kind: ending === "crashed" ? "crashed" : "closed",
                    clean,
                  }),
            );
            if (changed) yield* publishNow();
          }
          yield* fileSystem.remove(stateDir, { recursive: true, force: true });
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("couldn't keep a hosted Blender's recovery copy", { cause }),
          ),
        ),
      );
      yield* writeRunFacts(instance);
      yield* writeLaunchRecord(instance);
      // Any profile's hook is reached over the control socket; Blender's extension also brings
      // T3's control add-on and the settings copy it starts with.
      const hooked = instance.profile.hook !== undefined;
      const blender = hasBlenderExtension(instance.profile);
      const addonPath = path.join(stateDir, "t3_control.py");
      if (blender) yield* fileSystem.writeFileString(addonPath, CONTROL_ADDON_SOURCE);
      const userResources = blender ? yield* ensureUserResources : "";
      // Unix socket paths are capped near 108 bytes, so the control socket and the helper's
      // Wayland runtime live in a short private dir.
      const controlDir = yield* fileSystem.makeTempDirectoryScoped({
        directory: runtimeParent(environment.XDG_RUNTIME_DIR),
        prefix: "t3hb-",
      });
      yield* fileSystem.chmod(controlDir, 0o700);
      const controlSocket = path.join(controlDir, "control.sock");
      instance.controlDir = controlDir;
      // A master is shared, so its listener gets a private port its agents' ports relay to.
      const agentPort =
        !blender || Option.isNone(agents)
          ? null
          : instance.role === "master"
            ? (yield* agents.value.agentsAllowed)
              ? yield* agents.value.reservePrivatePort
              : null
            : instance.agentWorkingCopy
              ? yield* agents.value.listenerPort(instance.threadId)
              : null;
      if (agentPort === null) yield* setAgentListener(instance, "off");
      const mcpSnapshot =
        agentPort === null
          ? null
          : yield* snapshotBlenderLab(stateDir).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("hosted Blender could not copy Blender Lab's MCP", {
                  cause,
                }).pipe(Effect.as(null)),
              ),
            );
      instance.agentListenerGranted = agentPort !== null;
      // Blender's add-on always takes a port; one nobody granted is never listened on.
      const addonPort = agentPort ?? (blender ? yield* net.reserveLoopbackPort() : 0);
      // Another program's MCP listens where its launch says; agents reach it only by a grant.
      instance.mcpPort =
        blender || instance.profile.mcp === undefined
          ? agentPort
          : yield* net.reserveLoopbackPort();
      const shell = yield* ThreadManagementService.ThreadManagementService.pipe(
        Effect.flatMap((threads) => threads.getThreadShell(instance.threadId)),
        Effect.orElseSucceed(() => null),
        Effect.provideContext(lookupContext),
      );
      // The file `open` checked must still be that file, not a link swapped in since. An empty
      // start has none.
      if (
        instance.blendPath !== "" &&
        (yield* fileSystem.realPath(instance.blendPath)) !== instance.blendPath
      ) {
        return yield* Effect.logWarning("hosted Blender's file changed before it started");
      }
      // Read before Blender reads it, so a change made meanwhile still counts as one.
      const revision = yield* readFileRevision(instance.blendPath);

      const args = blender
        ? helperArguments(
            {
              stateDir,
              userResources,
              blender: tools.program,
              addonPath,
              blendPath: instance.blendPath,
              controlSocket,
              mcpPort: addonPort,
              recover: instance.recover,
              revision,
              mcpListen: agentPort !== null,
              timeline: (instance.sentTimeline = yield* timelineShown),
              ...(mcpSnapshot === null ? {} : { mcpSnapshot }),
              // Plan mode is read-only, whatever the runtime mode. A master serves threads of
              // any mode, so its embedded scripts never run.
              autoRun:
                instance.role === "working" &&
                shell?.runtimeMode === "full-access" &&
                shell.interactionMode !== "plan",
              ...INITIAL_SIZE,
            },
            instance.profile,
          )
        : programHelperArguments(instance.profile, {
            stateDir,
            // Where the helper puts the program's TMPDIR (its `Paths::tmp`).
            privateTemp: path.join(stateDir, "tmp"),
            ...(instance.programTemp === null ? {} : { threadTemp: instance.programTemp }),
            program: tools.program,
            instanceId: instance.instanceId,
            ...(environment.XDG_RUNTIME_DIR ? { userRuntime: environment.XDG_RUNTIME_DIR } : {}),
            ...(instance.mcpPort === null ? {} : { port: instance.mcpPort }),
            ...(instance.profile.project.kind === "folder"
              ? { folder: instance.blendPath }
              : instance.blendPath === ""
                ? {}
                : { file: instance.blendPath }),
            ...INITIAL_SIZE,
          });
      const handle = yield* Effect.acquireRelease(
        spawner.spawn(
          ChildProcess.make(tools.helper, args, {
            cwd: stateDir,
            env: {
              ...helperEnvironment(environment),
              XDG_RUNTIME_DIR: controlDir,
              // Passed on to the program, so an MCP the agent wires can find this run.
              T3_PROGRAM_PROFILE: instance.profile.id,
              T3_PROGRAM_INSTANCE_ID: instance.instanceId,
              // The helper hands its own variables on to the program.
              ...(hooked && !blender ? { [CONTROL_SOCKET_ENV]: controlSocket } : {}),
            },
            stdin: { stream: "pipe", endOnDone: false },
            stdout: "pipe",
            stderr: "pipe",
            killSignal: "SIGTERM",
            forceKillAfter: Duration.seconds(10),
          }),
        ),
        // Asked to quit, the helper stops Blender and labwc and removes its runtime itself;
        // killing its process group would take its labwc watchdog down first. Out of time on
        // shutdown, it gets a moment, then the group is killed.
        (child) =>
          // Released, it outlives T3: nothing may signal its process group, Blender's included.
          instance.released
            ? child.unref.pipe(Effect.ignore)
            : Stream.run(
                Stream.encodeText(Stream.make(encodeHelperCommand({ type: "quit" }))),
                child.stdin,
              ).pipe(
                Effect.andThen(child.exitCode),
                Effect.timeout(instance.stopNow ? SHUTDOWN_STOP_TIMEOUT : HELPER_QUIT_TIMEOUT),
                Effect.catch(() =>
                  child.kill(
                    instance.stopNow
                      ? { killSignal: "SIGKILL", forceKillAfter: SHUTDOWN_STOP_TIMEOUT }
                      : undefined,
                  ),
                ),
                Effect.ignore,
              ),
      );
      instance.helperPid = handle.pid;
      yield* launchRecordGate();
      yield* writeLaunchRecord(instance);
      const stdinLock = yield* Semaphore.make(1);
      instance.helper = (command) =>
        stdinLock
          .withPermits(1)(
            Stream.run(Stream.encodeText(Stream.make(encodeHelperCommand(command))), handle.stdin),
          )
          .pipe(Effect.ignore);

      // A start that gives up ends the run, so the scope's graceful quit stops the helper.
      // Other than Blender, only a program that never showed a window fails to start: one with a
      // window, matched or not, may hold the person's work.
      const gaveUp = yield* Deferred.make<void>();
      yield* Effect.sleep(blender ? START_TIMEOUT : hooklessTimings.start).pipe(
        Effect.andThen(
          Effect.suspend(() =>
            instance.status === "running" || instance.windowSeen
              ? Effect.void
              : Deferred.succeed(gaveUp, undefined),
          ),
        ),
        Effect.forkScoped,
      );
      // Blender and labwc write here; unread, it would pile up in memory for the whole session.
      yield* handle.stderr.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runForEach((line) => Effect.logDebug("hosted Blender output", { line })),
        Effect.ignore,
        Effect.forkScoped,
      );
      const reader = new HelperPacketReader();
      const reading = yield* handle.stdout.pipe(
        Stream.runForEach((chunk) =>
          Effect.try({
            try: () => reader.push(chunk),
            catch: (cause) =>
              isHelperPacketError(cause) ? cause : new HelperPacketError({ length: -1 }),
          }).pipe(
            Effect.flatMap((packets) =>
              Effect.forEach(packets, (packet) => handlePacket(instance, packet), {
                discard: true,
              }),
            ),
          ),
        ),
        Effect.catch((cause) =>
          Effect.logWarning("hosted Blender's hidden display stream failed", { cause }),
        ),
        Effect.forkScoped,
      );
      if (hooked) {
        yield* connectControl(instance, controlSocket).pipe(Effect.ignore, Effect.forkScoped);
      }
      // A program whose hook can't quit it that runs on with no window left (a Wine program that
      // swallowed its crash, or one hidden to a tray) is stopped, once it has had a window.
      const windowless = yield* Deferred.make<void>();
      if (!hookSupports(instance.profile, "quit")) {
        // Closing or not: one still writing its file as it exits has the same grace, and a
        // window coming back starts it over.
        let seen = false;
        yield* SubscriptionRef.changes(instance.windows).pipe(
          Stream.map((windows) => {
            seen ||= windows.length > 0;
            return seen && windows.length === 0;
          }),
          Stream.changes,
          Stream.switchMap((none) =>
            none ? Stream.fromEffect(Effect.sleep(hooklessTimings.windowless)) : Stream.empty,
          ),
          Stream.runHead,
          Effect.andThen(Deferred.succeed(windowless, undefined)),
          Effect.forkScoped,
        );
      }
      // The open file's folder is watched, never the file read: its revision is a stat away.
      yield* Stream.fromEffect(Deferred.await(instance.controlReady)).pipe(
        Stream.flatMap(() => SubscriptionRef.changes(instance.watched)),
        Stream.changesWith((a, b) => a.join("\n") === b.join("\n")),
        Stream.switchMap((files) =>
          files.length === 0
            ? Stream.empty
            : watcher.changes(files, Stream.fromQueue(instance.diskNudges)),
        ),
        Stream.runForEach(() => checkDisk(instance)),
        Effect.forkScoped,
      );
      const exitCode = yield* Effect.raceFirst(
        handle.exitCode,
        Effect.raceFirst(
          Deferred.await(gaveUp).pipe(Effect.as("gave up" as const)),
          Deferred.await(windowless).pipe(
            Effect.andThen(
              Effect.sync(() => {
                instance.windowless = true;
                return "no window left" as const;
              }),
            ),
          ),
        ),
      );
      // A discard counts once Blender has taken it for the named file; an exit before is a crash.
      instance.exitQuits = [...instance.quits.values()].map((quit) => ({
        quit,
        phase: quit.phase,
      }));
      if (exitCode !== 0) {
        yield* Effect.logWarning("hosted Blender's hidden display exited", { exitCode });
      }
      // Without a hook that quits it, the helper's last packet, the program's exit status,
      // decides how it ended, and can still be unread as the helper exits.
      if (!hookSupports(instance.profile, "quit") && typeof exitCode === "number") {
        yield* Fiber.await(reading).pipe(Effect.timeoutOption(CONTROL_DRAIN_TIMEOUT));
      }
      // The add-on's last lines (the file it had open, a save) can still be unread when the
      // helper exits; its connection closes once they are, and the cleanup needs them.
      const control = instance.control;
      if (control !== null) {
        yield* Deferred.await(control.closed).pipe(Effect.timeoutOption(CONTROL_DRAIN_TIMEOUT));
      }
    },
    Effect.scoped,
    (effect, instance) =>
      effect.pipe(
        Effect.catch((cause) => Effect.logWarning("hosted Blender failed", { cause })),
        Effect.ensuring(
          Effect.gen(function* () {
            instances.delete(instance.key);
            if (
              !hasBlenderExtension(instance.profile) &&
              instance.mcpPort !== null &&
              Option.isSome(agents)
            ) {
              yield* agents.value.programAccessEnded({
                profile: instance.profile.id,
                grant: instance.launchId,
              });
            }
            yield* settle(instance.session.close());
            if (instance.status === "starting" && !quitAsked(instance)) {
              if (instance.role === "working") failStart(instance.threadId, instance.profile.id);
              else failedMasters.set(instance.blendPath, instance.profile.id);
            }
            instance.agentThreads.clear();
            yield* syncForwards(instance);
            yield* Effect.forEach(
              instance.viewers,
              (viewer) => Queue.offer(viewer.queue, { _tag: "stopped" }),
              { discard: true },
            );
            yield* publishNow();
            yield* Deferred.succeed(instance.ended, undefined);
            // However it ended, a finished thread's copy leaves the project again, as at settle;
            // never while a Blender released at shutdown still writes it.
            if (instance.role === "working" && !instance.released && !shuttingDown) {
              yield* holdFinished(instance.threadId).pipe(Effect.forkIn(serviceScope));
            }
          }),
        ),
      ),
  );

  /** Whose copies a run's end keeps: its thread's, or every master's one owner. */
  const ownerOf = (instance: Instance) =>
    instance.role === "master" ? MASTER_OWNER : instance.threadId;

  const threadRoot = (threadId: ThreadId) =>
    threadWorkspaceRoot(threadId).pipe(Effect.provideContext(lookupContext));

  /**
   * A `.blend` the thread may open: inside its workspace, really (no symlink out), and a file.
   * Opening is the pane's first use, by a caller allowed to start programs here.
   */
  /** What a launch needs here, or why none can start: never anything about the file. */
  const launchTools = Effect.fnUntraced(function* () {
    yield* setup.ensureCheckedForOpen;
    const tools = yield* setup.readiness.pipe(Stream.runHead, Effect.map(Option.getOrNull));
    if (switchedOff) return yield* new HostedBlenderError({ reason: "notSetUp" });
    if (tools?.status !== "ok") {
      return yield* new HostedBlenderError({ reason: tools?.status ?? "notSetUp" });
    }
    return tools;
  });

  /** The program the profile's `find` resolves to, as Settings and confirmation find it. */
  const findProgram = (profile: HostedProgramProfile) =>
    findProfileProgram(profile, environment).pipe(
      Effect.filterOrFail(
        (found): found is string => found !== undefined,
        () => new HostedBlenderError({ reason: "programNotFound" }),
      ),
    );

  /**
   * The helper and the program a launch runs. Blender needs its own setup; another program needs
   * only the hidden display, so setup missing nothing but Blender is enough for it.
   */
  const toolsFor = Effect.fnUntraced(function* (profile: HostedProgramProfile) {
    if (hasBlenderExtension(profile)) {
      const ready = yield* launchTools();
      return { helper: ready.helper, program: ready.blender };
    }
    yield* setup.ensureCheckedForOpen;
    const readiness = yield* setup.readiness.pipe(Stream.runHead, Effect.map(Option.getOrNull));
    if (switchedOff) return yield* new HostedBlenderError({ reason: "notSetUp" });
    const onlyBlender =
      readiness?.status === "notSetUp" &&
      readiness.missing.length > 0 &&
      readiness.missing.every((requirement) => requirement === "blender");
    if (readiness?.status !== "ok" && !onlyBlender) {
      return yield* new HostedBlenderError({ reason: readiness?.status ?? "notSetUp" });
    }
    const helper =
      readiness?.status === "ok"
        ? readiness.helper
        : Option.isNone(hiddenDisplay)
          ? yield* new HostedBlenderError({ reason: "notSetUp" })
          : yield* hiddenDisplay.value.resolve.pipe(
              Effect.mapError(() => new HostedBlenderError({ reason: "notSetUp" })),
            );
    return { helper, program: yield* findProgram(profile) };
  });

  /**
   * Profile `id` as it is now: a reopen runs today's settings, never the ones of the launch it
   * reopens, and nothing for a profile since deleted. Read from the caller's context; without
   * the profiles service (a narrow test), `launched`, or the profile this server knows by `id`.
   */
  const currentProfileOf = Effect.fnUntraced(function* (
    id: string,
    launched: HostedProgramProfile | null,
  ) {
    const profiles = yield* Effect.serviceOption(HostedProgramProfiles.HostedProgramProfiles);
    if (Option.isNone(profiles)) return launched ?? profileNamed(id) ?? BLENDER_PROFILE;
    const current = yield* profiles.value
      .get(id)
      .pipe(Effect.mapError(() => new HostedBlenderError({ reason: "unavailable" })));
    if (current === undefined) return yield* new HostedBlenderError({ reason: "profileDeleted" });
    knownProfiles.set(current.profile.id, current.profile);
    return current.profile;
  });

  /** The open's own check under the launch reservation; none lets every launch through. */
  const authorizeOf = (
    options: LaunchOptions | undefined,
  ): Effect.Effect<void, HostedBlenderError> => options?.authorize ?? Effect.void;

  // Runs inside open's or openMaster's span.
  const checkedBlend = Effect.fnUntraced(function* (
    threadId: ThreadId,
    relativePath: string | undefined,
    profile: HostedProgramProfile,
  ) {
    if (namesUnwrittenPlugin(profile)) {
      return yield* new HostedBlenderError({ reason: "hookPluginUnwritten" });
    }
    const tools = yield* toolsFor(profile);
    const { kind, extensions } = profile.project;
    // A project naming no extensions takes any file or folder: an Ableton set is a folder.
    if (
      kind !== "none" &&
      (relativePath === undefined ||
        (extensions.length > 0 && !isProjectFile(profile, relativePath)))
    ) {
      return yield* new HostedBlenderError({ reason: "notBlendFile" });
    }
    const root = yield* threadRoot(threadId);
    if (root === undefined) return yield* new HostedBlenderError({ reason: "threadNotFound" });
    // No project: it starts empty, named by its program, with no file of its own.
    if (kind === "none" || relativePath === undefined) {
      const realRoot = yield* fileSystem
        .realPath(root)
        .pipe(Effect.mapError(() => new HostedBlenderError({ reason: "fileNotFound" })));
      return { tools, profile, relativePath: profile.name, blendPath: "", root: realRoot };
    }
    // No cause on these: the error reaches the browser, and the reason says what was wrong.
    // `.` is the workspace itself, which a folder project may be.
    const resolved =
      kind === "folder" && relativePath === "."
        ? { absolutePath: root, relativePath: "." }
        : yield* workspacePaths
            .resolveRelativePathWithinRoot({ workspaceRoot: root, relativePath })
            .pipe(Effect.mapError(() => new HostedBlenderError({ reason: "notInWorkspace" })));
    // A symlink inside the workspace must not reach a file outside it.
    const real = yield* Effect.all([
      fileSystem.realPath(root),
      fileSystem.realPath(resolved.absolutePath),
    ]).pipe(Effect.mapError(() => new HostedBlenderError({ reason: "fileNotFound" })));
    // Held copies are T3's, never a file to open or a master.
    if (
      !isWithinRoot(path, real[1], real[0]) ||
      isWithinRoot(path, real[1], path.join(real[0], HELD_FOLDER))
    ) {
      return yield* new HostedBlenderError({ reason: "notInWorkspace" });
    }
    const stat = yield* fileSystem
      .stat(real[1])
      .pipe(Effect.mapError(() => new HostedBlenderError({ reason: "fileNotFound" })));
    if (stat.type !== (kind === "folder" ? "Directory" : "File")) {
      return yield* new HostedBlenderError({ reason: "fileNotFound" });
    }
    return {
      tools,
      profile,
      relativePath: resolved.relativePath,
      blendPath: real[1],
      root: real[0],
    };
  });

  // Runs inside open's or openMaster's span; the instance's own work has HostedBlender.run.
  /** A file's device and inode, so a hard link to it is the same file. */
  const fileIdentity = (file: string) =>
    fileSystem.stat(file).pipe(
      Effect.map((info) => (Option.isSome(info.ino) ? `${info.dev}:${info.ino.value}` : file)),
      Effect.orElseSucceed(() => null),
    );

  /**
   * A hosted Blender, other than `except`, launching on this file or with it open now, or one
   * released at shutdown still running with it open (`released`).
   */
  // Runs inside open's or openMaster's span.
  const claimedBy = Effect.fnUntraced(function* (blendPath: string, except?: Instance) {
    const wanted = yield* fileIdentity(blendPath);
    for (const { file } of releasedLaunches.values()) {
      if (file === null) continue;
      if (file === blendPath || (wanted !== null && (yield* fileIdentity(file)) === wanted)) {
        return "released" as const;
      }
    }
    for (const file of reserved) {
      if (file === blendPath || (wanted !== null && (yield* fileIdentity(file)) === wanted)) {
        return file;
      }
    }
    for (const other of instances.values()) {
      if (other === except) continue;
      const files = new Set([other.blendPath]);
      if (typeof other.openFile === "string") files.add(other.openFile);
      for (const file of files) {
        if (file === blendPath) return other;
        if (wanted !== null && (yield* fileIdentity(file)) === wanted) return other;
      }
    }
    return undefined;
  });

  /** Reserves a person's open under `id`, or refuses it with who holds what it needs. */
  const reserveFor = Effect.fnUntraced(function* (
    profile: HostedProgramProfile,
    id: string,
    threadId: ThreadId,
    file: string | undefined,
  ) {
    if (Option.isNone(budgets)) return;
    const shortfall = yield* budgets.value.reserve({
      id,
      profile,
      program: ProgramBudgets.programLabel(profile, file ?? null),
      holder: threadId,
    });
    if (shortfall !== undefined) {
      return yield* new HostedBlenderError({
        reason: "notEnoughMemory",
        memoryShort: shortfall.short,
        memoryHolders: shortfall.holders,
      });
    }
  });

  /**
   * Runs a person's open on memory reserved for it first, under the id its launch takes over.
   * The release is in place before the reservation is made, and lets go only of a reservation
   * nothing took over.
   */
  const reserving = <A, E, R>(
    profile: HostedProgramProfile,
    threadId: ThreadId,
    file: string | undefined,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | HostedBlenderError, R> =>
    Option.isNone(budgets)
      ? effect
      : Effect.acquireUseRelease(
          Effect.gen(function* () {
            const id = `reserved-${NodeCrypto.randomUUID()}`;
            yield* reserveFor(profile, id, threadId, file);
            return id;
          }),
          (id) =>
            effect.pipe(
              Effect.provideService(MemoryCheck, "skip"),
              Effect.provideService(AdmittedHold, id),
            ),
          (id) => budgets.value.unreserve(id),
        );

  const startInstance: (
    input: {
      readonly role: HostedBlenderRole;
      readonly threadId: ThreadId;
      readonly profile: HostedProgramProfile;
      readonly relativePath: string;
      readonly blendPath: string;
      readonly agentWorkingCopy: boolean;
      readonly workspaceRoot: string;
      readonly recover: string | null;
      readonly shareable?: boolean;
      readonly programTemp?: string;
    },
    tools: { readonly helper: string; readonly program: string },
  ) => Effect.Effect<Instance, HostedBlenderError> = Effect.fnUntraced(function* (
    input: {
      readonly role: HostedBlenderRole;
      readonly threadId: ThreadId;
      readonly profile: HostedProgramProfile;
      readonly relativePath: string;
      readonly blendPath: string;
      readonly agentWorkingCopy: boolean;
      /** The workspace's real path, which the open file is named under. */
      readonly workspaceRoot: string;
      /** A recovery copy or autosave to restore over the file. */
      readonly recover: string | null;
      /** Other threads opening the same file directly join it. */
      readonly shareable?: boolean;
      /** The program's own temp folder a kept record names, for its recovery to find again. */
      readonly programTemp?: string;
    },
    tools: { readonly helper: string; readonly program: string },
  ) {
    // Checked as the launch is reserved, with no wait since: a switch-off scan either sees it
    // or it never starts.
    if (switchedOff) return yield* new HostedBlenderError({ reason: "notSetUp" });
    const memoryCheck = yield* MemoryCheck;
    if (memoryCheck === "join") return yield* new HostedBlenderError({ reason: "needsAdmission" });
    // A person is asked before a program that would crowd the machine opens; never queued. What
    // it needs is reserved first, and the launch takes the reservation over.
    if (Option.isSome(budgets) && memoryCheck === "ask") {
      return yield* reserving(
        input.profile,
        input.threadId,
        input.blendPath,
        startInstance(input, tools),
      );
    }
    const admittedHold = yield* AdmittedHold;
    const agentSince = yield* AgentOpenSince;
    const instanceId = NodeCrypto.randomUUID();
    // Blender's version as setup found it now: a test of this launch is of that build.
    const version = hasBlenderExtension(input.profile) ? yield* setupBlenderVersion : undefined;
    const empty = input.blendPath === "";
    const launchFile: KeptFile =
      input.role === "master"
        ? masterFileOf(input.blendPath)
        : empty
          ? { kind: "untitled" }
          : { kind: "workspace", relativePath: input.relativePath };
    const instance: Instance = {
      key:
        input.role === "master"
          ? masterKey(input.blendPath)
          : workingKey(input.threadId, input.profile.id),
      role: input.role,
      threadId: input.threadId,
      sharers: new Map(),
      shareable: input.shareable === true,
      workingOnOriginal: input.profile.project.kind === "folder",
      helperPid: null,
      launchLock: yield* Semaphore.make(1),
      masterThreads: new Set(input.role === "master" ? [input.threadId] : []),
      agentThreads: new Set(),
      forwards: new Map(),
      launchId: `launch-${++launches}`,
      relativePath: input.relativePath,
      blendPath: input.blendPath,
      profile: input.profile,
      windows: yield* SubscriptionRef.make<ReadonlyArray<HelperWindow>>([]),
      closing: null,
      outcomeLock: yield* Semaphore.make(1),
      windowSeen: false,
      titleSpoke: false,
      titleSince: null,
      settled: empty || input.profile.window.titleSettleMs === undefined,
      settledSignal: yield* Deferred.make<void>(),
      settleTimer: null,
      settleTitle: null,
      programTemp: input.programTemp ?? null,
      windowless: false,
      ended: yield* Deferred.make<void>(),
      viewers: [],
      status: "starting",
      stateReported: false,
      dirty: false,
      pid: null,
      stats: null,
      memoryBytes: null,
      gpuMemoryBytes: null,
      holdId: admittedHold ?? instanceId,
      viewport: null,
      output: null,
      shownViewport: null,
      sentTimeline: true,
      words: yield* Semaphore.make(1),
      captureLive: false,
      lastKeyframeRequest: Number.NEGATIVE_INFINITY,
      keyframeDeferred: false,
      controlDir: null,
      capture: null,
      helper: () => Effect.void,
      control: null,
      quit: null,
      quits: new Map(),
      pendingSave: null,
      requests: new Map(),
      saves: new Map(),
      asked: new Map(),
      authorizedRestores: new Set(),
      hitsLock: yield* Semaphore.make(1),
      lastRequestId: 0,
      fiber: null,
      blenderExit: null,
      recover: input.recover,
      saved: false,
      // Blender's add-on says when it loaded the file; any other program's files count from its
      // launch, so a crash file an earlier run left is never taken for this one's.
      endFile: {
        file: launchFile,
        path: input.blendPath,
        since: hasBlenderExtension(input.profile) ? 0 : yield* Clock.currentTimeMillis,
      },
      // Nothing has said yet: until a hook's `state` does, only a title marker can. Blender's add-on
      // is taken as clean until it reports, as ever.
      clean: hasBlenderExtension(input.profile) ? false : "unknown",
      loadedAt: undefined,
      exitQuits: null,
      stopNow: false,
      released: false,
      restore: input.recover === null ? "none" : "pending",
      shown: false,
      controlReady: yield* Deferred.make<void>(),
      stateDir: null,
      agentWorkingCopy: input.agentWorkingCopy,
      agentListener: "starting",
      agentListenerSettled: yield* Deferred.make<void>(),
      agentListenerRevoked: false,
      agentAccessEnded: null,
      agentListenerGranted: false,
      agentListenerGrantSent: false,
      controlLost: false,
      mcpPort: null,
      forwardLock: yield* Semaphore.make(1),
      retryQuit: false,
      desktopUnchecked: false,
      // An empty start has nothing open, as the program says when it says nothing.
      openFile: empty ? null : undefined,
      openRealPath: empty ? null : input.blendPath,
      watched: yield* SubscriptionRef.make<ReadonlyArray<string>>(empty ? [] : [input.blendPath]),
      stale: false,
      reloadKept: null,
      heldEdits: null,
      staleBlocked: null,
      diskCheckWaiting: false,
      keptReload: null,
      contained: null,
      restoring: false,
      retires: null,
      diskNudges: yield* Queue.sliding<void>(1),
      workspaceRoot: input.workspaceRoot,
      mcpVersion: null,
      agentActing: false,
      programAgentAccess: null,
      instanceId,
      agentCalls: 0,
      inputLock: yield* Semaphore.make(1),
      frames: new Map(),
      lastShot: null,
      lastFrame: null,
      program: tools.program,
      ...(version === undefined ? {} : { version }),
      windowMatched: false,
      testReported: new Set(),
      keymap: null,
      session: new SessionControl(null),
      held: new HeldInput(),
      cursorCaptured: false,
      displaySize: "",
      capturing: false,
      bitrate: new BitrateControl(),
      bitrateLead: null,
    };
    // A copy a reload kept waits for the person, offered while this Blender runs the file as on
    // disk.
    const waiting = records.get(ownerOf(instance))?.get(copyKeyOf(input.profile.id, launchFile));
    if (input.recover === null && waiting?.reloaded === true && waiting.recovery) {
      instance.reloadKept = { key: copyKeyOf(input.profile.id, launchFile), at: waiting.keptAt };
    }
    // With no wait since the check: a settlement either marked the thread first, and nothing
    // starts, or finds this program registered and closes it.
    if (agentSince !== undefined && (endedAt.get(input.threadId) ?? 0) > agentSince) {
      return yield* new HostedBlenderError({ reason: "threadEnded" });
    }
    instances.set(instance.key, instance);
    yield* publishNow();
    // Started now, so a quit straight after still runs its cleanup; a fiber interrupted before
    // it starts never does. Beside the other runs, so a shutdown ends it with its copy.
    instance.fiber = yield* run(instance, tools).pipe(
      Effect.forkIn(runScope, { startImmediately: true }),
    );
    return instance;
  });

  const open: HostedBlender["Service"]["open"] = Effect.fn("HostedBlender.open")(function* (
    { threadId, relativePath, desktop: choice, workingCopy },
    options,
  ) {
    yield* Effect.annotateCurrentSpan({ threadId, desktop: choice ?? "ask" });
    yield* afterSalvage;
    const profile = options?.profile ?? BLENDER_PROFILE;
    knownProfiles.set(profile.id, profile);
    // Move into T3 for a file the thread hasn't made its master yet: opening it as the master
    // finds it on the desktop, and the Move hands it over from there.
    if (choice === "move") {
      if (relativePath === undefined) {
        return yield* new HostedBlenderError({ reason: "notBlendFile" });
      }
      // The master is stored by the path the workspace check gives, which the Move must name.
      const chosen = (yield* checkedBlend(threadId, relativePath, BLENDER_PROFILE)).relativePath;
      // Moving was agreed as the exception: never asked about memory, before or after the desktop
      // Blender saves and quits.
      return yield* Effect.gen(function* () {
        yield* openMasterFile({ threadId, relativePath: chosen }, { desktopOnly: true }, undefined);
        return yield* moveIntoT3({ threadId, relativePath: chosen });
      }).pipe(Effect.provideService(MemoryCheck, "skip"));
    }
    // The profile's default unless the open says: a folder (gigabytes of media, perhaps) or an
    // empty start is never copied, and asked for, a copy is refused.
    const copy =
      (workingCopy ?? profile.project.defaultOpen === "workingCopy") &&
      profile.project.kind === "file";
    if (workingCopy === true && !copy) {
      return yield* new HostedBlenderError({ reason: "workingCopyUnsupported" });
    }
    // A person's open that will start a program reserves its memory before any copy is made or
    // moved back, so a refusal leaves nothing changed on disk. The launch then takes it over.
    const asking = Option.isSome(budgets) && (yield* MemoryCheck) === "ask";
    const rest = opening(threadId, relativePath, choice, copy, profile, options);
    if (!asking) return yield* rest;
    const reused =
      instanceFor(threadId, undefined, profile.id) !== undefined ||
      (!copy &&
        relativePath !== undefined &&
        (yield* joinsRunning({ threadId, profile, role: "working", relativePath })));
    if (!reused) return yield* reserving(profile, threadId, relativePath, rest);
    // Expected to reuse a running program, which the launch confirms under its locks: one that
    // has gone meanwhile is opened again, on memory reserved before its copy is touched.
    return yield* rest.pipe(
      Effect.provideService(MemoryCheck, "join"),
      Effect.catchIf(
        (error) => error.reason === "needsAdmission",
        () => reserving(profile, threadId, relativePath, rest),
      ),
    );
  });

  /** The rest of an open, once its memory is settled. */
  // Runs inside open's span.
  const opening = Effect.fnUntraced(function* (
    threadId: ThreadId,
    relativePath: string | undefined,
    choice: HostedBlenderOpenFileInput["desktop"],
    copy: boolean,
    profile: HostedProgramProfile,
    options: Parameters<HostedBlender["Service"]["open"]>[1],
  ) {
    const target = copy ? yield* prepareWorkingCopy(threadId, relativePath, profile) : relativePath;
    yield* openingCopy(
      threadId,
      target ?? "",
      profile.id,
      Effect.gen(function* () {
        const checked = yield* checkedBlend(threadId, target, profile);
        // The exact executable its caller approved, never one `find` resolves now.
        const file =
          options?.program === undefined
            ? checked
            : { ...checked, tools: { ...checked.tools, program: options.program } };
        if (releasedHolds(threadId, copyKeyOf(file.profile.id, workingFileOf(file)))) {
          return yield* new HostedBlenderError({ reason: "stillSaving" });
        }
        // A working copy is its own file, which no desktop Blender has open.
        if (
          hasBlenderExtension(profile) &&
          !copy &&
          options?.agentWorkingCopy !== true &&
          choice === undefined
        ) {
          yield* refuseOnDesktop(threadId, file.blendPath);
        }
        const selecting = yield* copyToSelect(threadId, file, false);
        yield* claimLock.withPermits(1)(
          Effect.andThen(
            authorizeOf(options),
            startWorking(threadId, file, null, false, options?.agentWorkingCopy === true, !copy),
          ),
        );
        if (selecting !== undefined) yield* commitCopy(threadId, selecting, file.root);
      }),
    );
  });

  /**
   * The thread's working copy T3 recorded at `file`, if it is one, once the thread may take it as
   * its copy: a master Blender of another file the thread alone has open, with work not known to
   * be saved, keeps the thread on that master. Nothing changes until `commitCopy`.
   */
  // Runs inside open's or reopen's span.
  const copyToSelect = Effect.fnUntraced(function* (
    threadId: ThreadId,
    file: { readonly blendPath: string; readonly relativePath: string },
    /** Reopen may start while the file's copy waits, as `startWorking` takes it. */
    allowPendingRecovery: boolean,
  ) {
    const id = workingCopyId(threadId, file.blendPath);
    const record = workingCopies.get(id);
    if (record === undefined) return undefined;
    // Every refusal the start would give, before the thread's master is touched.
    const existing = instanceFor(threadId, undefined, record.profile);
    if (existing !== undefined && existing.blendPath !== file.blendPath) {
      return yield* new HostedBlenderError({ reason: "otherFileOpen" });
    }
    if (existing === undefined) {
      const key = copyKeyOf(record.profile, workingFileOf(file));
      if (!allowPendingRecovery && records.get(threadId)?.get(key)?.recovery === true) {
        return yield* new HostedBlenderError({ reason: "recoveryPending" });
      }
      const claim = yield* claimedBy(file.blendPath);
      if (claim === "released") return yield* new HostedBlenderError({ reason: "stillSaving" });
      if (claim !== undefined) {
        return yield* new HostedBlenderError({ reason: "openInAnotherThread" });
      }
    }
    // Only this program's master: another program's master and copy are never touched.
    yield* inThreadQueue(threadId)(
      Effect.gen(function* () {
        const previous = masterOf(threadId, record.profile);
        if (previous === undefined || previous.blendPath === record.master) return;
        const running = masterInstanceOf(previous);
        if (
          running?.masterThreads.has(threadId) === true &&
          running.masterThreads.size === 1 &&
          (running.dirty || running.clean !== true)
        ) {
          return yield* new HostedBlenderError({ reason: "masterUnsaved" });
        }
        // The thread leaves its master first; one that stays (asked to close, it didn't) keeps
        // the thread on it, and the copy isn't opened.
        yield* leave(previous);
        if (masterOf(threadId, record.profile)?.blendPath === previous.blendPath) {
          return yield* new HostedBlenderError({ reason: "masterUnsaved" });
        }
      }),
    );
    return { id, record };
  });

  /**
   * The open was accepted: the copy is the thread's copy-back target, and its master the thread's,
   * on the Master side, in place of one chosen before.
   */
  // Runs inside open's or reopen's span.
  const commitCopy = Effect.fnUntraced(function* (
    threadId: ThreadId,
    selected: { readonly id: string; readonly record: WorkingCopyRecord },
    root: string,
  ) {
    const { id, record } = selected;
    const master = path.relative(root, record.master);
    // Another master chosen while the old one let go is the person's: it stays, and the copy
    // just started for this one closes again.
    const taken = yield* inThreadQueue(threadId)(
      Effect.sync(() => {
        const current = masterOf(threadId, record.profile);
        return current !== undefined && current.blendPath !== record.master;
      }),
    );
    if (taken) {
      const started = instanceFor(threadId, undefined, record.profile);
      if (started?.blendPath === record.path) {
        yield* quitInstance(started, false, false, undefined).pipe(
          Effect.ignore,
          Effect.forkIn(serviceScope),
        );
      }
      return yield* new HostedBlenderError({ reason: "otherFileOpen" });
    }
    // Under the claim lock, which copy-back's last check before its rename takes too.
    yield* claimLock.withPermits(1)(
      Effect.sync(() => selectedCopies.set(programSlot(threadId, record.profile), id)),
    );
    yield* SubscriptionRef.update(copyTargets, (targets) =>
      new Map(targets).set(threadId, [
        ...(targets.get(threadId) ?? []).filter((target) => target.profile !== record.profile),
        {
          copy: id,
          master,
          profile: record.profile,
          relativePath: path.relative(root, record.path),
        },
      ]),
    );
    yield* inThreadQueue(threadId)(
      Effect.gen(function* () {
        const previous = masterOf(threadId, record.profile);
        // Chosen meanwhile, after the check above: the person's choice stands.
        if (previous !== undefined) return;
        setMaster({
          threadId,
          blendPath: record.master,
          relativePath: master,
          desktop: null,
          desktopDirty: false,
          desktopPath: null,
          agentSession: null,
          chosen: false,
          profile: profileNamed(record.profile) ?? BLENDER_PROFILE,
        });
        heldStale = true;
        yield* publishNow();
      }),
    );
    yield* checkMasters(record.master).pipe(Effect.forkIn(serviceScope));
  });

  /** What a working program's copies name its file by: an empty start's is untitled. */
  const workingFileOf = (file: {
    readonly relativePath: string;
    readonly blendPath: string;
  }): KeptFile =>
    file.blendPath === ""
      ? { kind: "untitled" }
      : { kind: "workspace", relativePath: file.relativePath };

  /**
   * The thread's working copy of the file at `relativePath`, its master, made beside it unless
   * there, after putting it back if held; the name to open. A file named as the thread's copy, or
   * recorded as a working copy, opens as it is, once put back if held and found to be a file of
   * its own: neither a link to its master nor the master by another name.
   */
  // Runs inside open's span.
  const prepareWorkingCopy = Effect.fnUntraced(function* (
    threadId: ThreadId,
    relativePath: string | undefined,
    profile: HostedProgramProfile,
  ) {
    const tag = WorkingCopies.threadTag(threadId);
    const root = relativePath === undefined ? undefined : yield* threadRoot(threadId);
    if (relativePath !== undefined && root !== undefined) {
      // The name as given, its folder resolved but never the file itself.
      const wanted = path.resolve(yield* realPathOr(root), relativePath);
      const named = path.join(yield* realPathOr(path.dirname(wanted)), path.basename(wanted));
      const recorded = [...workingCopies.values()].find((record) => record.path === named);
      // Another program's copy opens only in its own program.
      if (recorded !== undefined && recorded.profile !== profile.id) {
        return yield* new HostedBlenderError({ reason: "copyNotSeparate" });
      }
      if (recorded !== undefined || copyStemOf(profile, path.basename(named), tag) !== undefined) {
        if (recorded?.threadId === threadId) yield* putBackHeld({ threadId, path: named });
        const masters = yield* withFiles(WorkingCopies.namedCopyMasters(named, profile, tag));
        yield* withFiles(
          WorkingCopies.assertSeparateCopy(
            named,
            recorded === undefined ? masters : [...masters, recorded.master],
          ),
        ).pipe(Effect.mapError(() => new HostedBlenderError({ reason: "copyNotSeparate" })));
        return relativePath;
      }
    }
    const master = yield* checkedBlend(threadId, relativePath, profile);
    const folder = path.dirname(master.blendPath);
    const masterName = path.basename(master.blendPath);
    // A copy recorded under the name an earlier build gave it is still the thread's copy.
    const earlierName = earlierWorkingCopyNameOf(profile, masterName, tag);
    const earlier = earlierName === undefined ? undefined : path.join(folder, earlierName);
    const earlierRecord =
      earlier === undefined ? undefined : workingCopies.get(workingCopyId(threadId, earlier));
    const copyPath =
      earlier !== undefined &&
      earlierRecord?.master === master.blendPath &&
      earlierRecord.profile === profile.id
        ? earlier
        : path.join(folder, workingCopyNameOf(profile, masterName, tag));
    const copyRelative = path.relative(master.root, copyPath);
    yield* putBackOwned(threadId, copyPath, { profile: profile.id, master: master.blendPath });
    yield* makeWorkingCopy({
      threadId,
      master: master.blendPath,
      path: copyPath,
      relativePath: copyRelative,
      profile,
    });
    return copyRelative;
  });

  /**
   * The desktop Blender has this file open, by any name: a second Blender on it would lose
   * whichever's work saves first, so the person chooses. One T3 can't ask opens as before.
   */
  // Runs inside open's span.
  const refuseOnDesktop = Effect.fnUntraced(function* (threadId: ThreadId, blendPath: string) {
    // The thread's Blender already has a file open: opening starts nothing new.
    if (Option.isNone(desktop) || instanceFor(threadId, undefined, BLENDER_PROFILE_ID)) return;
    const probe = yield* desktop.value.probe.pipe(Effect.timeoutOption(DESKTOP_PROBE_DEADLINE));
    if (
      Option.isSome(probe) &&
      probe.value._tag === "open" &&
      (yield* sameFile(probe.value.filepath, blendPath))
    ) {
      return yield* new HostedBlenderError({
        reason: probe.value.dirty ? "desktopUnsaved" : "desktopOpen",
      });
    }
  });

  /** The thread's working programs, its own and those it shares: Blender first, then by start. */
  const workingOf = (threadId: string) =>
    Array.from(instances.values())
      .filter(
        (instance) =>
          instance.role === "working" &&
          (instance.threadId === threadId ||
            Array.from(instance.sharers.keys()).some((sharer) => sharer === threadId)),
      )
      .toSorted(
        (a, b) =>
          Number(b.profile.id === BLENDER_PROFILE_ID) - Number(a.profile.id === BLENDER_PROFILE_ID),
      );

  /**
   * The program an unnamed request means: Blender while the thread has anything of it, else the
   * first program it shows. Clients name the program; only older Blender-only clients don't.
   */
  const shownProfileOf = (threadId: string) => {
    const programs = programStates().get(threadId);
    if (programs === undefined || programs.has(BLENDER_PROFILE_ID)) return BLENDER_PROFILE_ID;
    return programs.keys().next().value ?? BLENDER_PROFILE_ID;
  };

  /**
   * The thread's working program of `profileId`, or without one Blender, else the first started;
   * or the master Blender it uses.
   */
  const instanceFor = (
    threadId: string,
    role: HostedBlenderRole | undefined,
    profileId?: HostedProgramProfileId,
  ) => {
    if (role !== "master") {
      const working = workingOf(threadId);
      return profileId === undefined
        ? working[0]
        : working.find((instance) => instance.profile.id === profileId);
    }
    // Unnamed, whichever master program the thread runs.
    const known =
      profileId === undefined
        ? mastersOf(threadId as ThreadId)
        : [masterOf(threadId as ThreadId, profileId)].filter((master) => master !== undefined);
    return known
      .map(masterInstanceOf)
      .find(
        (master) =>
          master?.masterThreads.has(threadId as ThreadId) === true &&
          (profileId === undefined || master.profile.id === profileId),
      );
  };

  /** The thread's working Blender on `file`; runs inside open's or reopen's span. */
  /**
   * Whether a program has `blendPath` open now, for another thread to join it. A hook says which
   * file; without one only its main window's title, as the profile's rule names it, can: it must
   * still name the file. Until its title first names its launch file, that file is the one.
   */
  const stillOpen = Effect.fnUntraced(function* (instance: Instance, blendPath: string) {
    if (unsavedFromHook(instance)) {
      return (
        (instance.openFile === undefined ? instance.blendPath : instance.openRealPath) === blendPath
      );
    }
    if (instance.blendPath !== blendPath) return false;
    const main = namedMainWindowOf(instance.profile, yield* SubscriptionRef.get(instance.windows));
    if (main === undefined) return instance.status === "starting";
    if (titleNames(instance.profile, main.title, blendPath)) return true;
    const now = yield* Clock.currentTimeMillis;
    return (
      !instance.titleSpoke &&
      instance.titleSince !== null &&
      now - instance.titleSince < Duration.toMillis(TITLE_SPEAKS_WITHIN)
    );
  });

  /** A main window's title names `blendPath`: whole, or without its extension where it leaves those off. */
  const titleNames = (profile: HostedProgramProfile, title: string, blendPath: string) => {
    const named = titledName(profile, title);
    const name = path.basename(blendPath);
    return (
      named !== undefined &&
      (named === name ||
        (!isProjectFile(profile, named) && named === recoveryStemOf(profile, name)))
    );
  };

  const startWorking = Effect.fnUntraced(function* (
    threadId: ThreadId,
    file: Effect.Success<ReturnType<typeof checkedBlend>>,
    recover: string | null,
    /** Reopen may start while the file's copy waits; open may not, since its end replaces it. */
    allowPendingRecovery: boolean,
    /** An agent's `blender_start`: only then may the agent's listener be granted. */
    agentWorkingCopy: boolean,
    /** Opened as it is, not as a working copy: other threads opening it so share it. */
    direct: boolean,
    /** The program's own temp folder its file's record names, for a Reopen. */
    programTemp?: string,
  ) {
    // Checked together, with no wait before the launch is reserved. One program of each profile
    // per thread; other profiles run beside it.
    const existing = instanceFor(threadId, undefined, file.profile.id);
    if (existing) {
      if (
        existing.threadId === threadId
          ? existing.relativePath === file.relativePath
          : existing.blendPath === file.blendPath
      ) {
        return cancelOwedClose(existing);
      }
      return yield* new HostedBlenderError({ reason: "otherFileOpen" });
    }
    // Its end would keep a newer copy of the same file; other files' copies are never touched.
    const key = copyKeyOf(file.profile.id, workingFileOf(file));
    if (!allowPendingRecovery && records.get(threadId)?.get(key)?.recovery === true) {
      return yield* new HostedBlenderError({ reason: "recoveryPending" });
    }
    // Opened as it is, a project file is the one program of every thread that opens it so. A
    // working copy, or the agent's own launch, is its thread's alone. Blender's hook saves and
    // switches files for one thread, so Blender shares through its master instead.
    const shareable =
      direct &&
      !agentWorkingCopy &&
      !hasBlenderExtension(file.profile) &&
      file.blendPath !== "" &&
      ![...workingCopies.values()].some((record) => record.path === file.blendPath);
    // One file is open in at most one hosted program, which threads may share as above. An empty
    // start has no file.
    const claim = file.blendPath === "" ? undefined : yield* claimedBy(file.blendPath);
    if (claim === "released") return yield* new HostedBlenderError({ reason: "stillSaving" });
    if (
      shareable &&
      typeof claim === "object" &&
      claim.shareable &&
      claim.profile.id === file.profile.id &&
      (yield* stillOpen(claim, file.blendPath))
    ) {
      claim.sharers.set(threadId, file.relativePath);
      clearFailedStart(threadId, file.profile.id);
      cancelOwedClose(claim);
      yield* syncProgramAgentAccess(claim);
      return yield* publishNow();
    }
    if (claim !== undefined) {
      return yield* new HostedBlenderError({ reason: "openInAnotherThread" });
    }
    clearFailedStart(threadId, file.profile.id);
    yield* startInstance(
      {
        role: "working",
        threadId,
        profile: file.profile,
        relativePath: file.relativePath,
        blendPath: file.blendPath,
        agentWorkingCopy,
        workspaceRoot: file.root,
        recover,
        shareable,
        ...(programTemp === undefined ? {} : { programTemp }),
      },
      file.tools,
    );
  });

  const reopen: HostedBlender["Service"]["reopen"] = Effect.fn("HostedBlender.reopen")(function* (
    { threadId, key, restore, role, replaceUnsaved, profile: named },
    options,
  ) {
    yield* Effect.annotateCurrentSpan({ threadId, restore, role, profile: named });
    // A copy belongs to the program that kept it: one named for another is not this one's.
    if (named !== undefined && role !== "master" && cardProfileOf(threadId, key) !== named) {
      return yield* new HostedBlenderError({ reason: "nothingToReopen" });
    }
    yield* afterSalvage;
    if (releasedHolds(role === "master" ? MASTER_OWNER : threadId, key)) {
      return yield* new HostedBlenderError({ reason: "stillSaving" });
    }
    // A running program restores the copy a reload kept in place; nothing else reopens it. A
    // copy belongs to the program that kept it: a master's, to the program named, or whose
    // master's copy, or running master's own file, the key is.
    const masterProgram =
      role !== "master"
        ? undefined
        : (named ??
          options?.profile?.id ??
          masterCopyNamed(threadId, key)?.known.profile.id ??
          mastersOf(threadId).find((known) => {
            const instance = instanceFor(threadId, "master", known.profile.id);
            return (
              instance !== undefined &&
              copyKeyOf(instance.profile.id, instance.endFile.file) === key
            );
          })?.profile.id);
    const running =
      role === "master"
        ? masterProgram === undefined
          ? undefined
          : instanceFor(threadId, role, masterProgram)
        : instanceFor(threadId, undefined, cardProfileOf(threadId, key));
    if (running !== undefined) {
      cancelOwedClose(running);
      return yield* restoreInPlace(running, key, restore, replaceUnsaved === true);
    }
    if (role === "master") {
      const copy = masterCopyNamed(threadId, key, masterProgram);
      if (copy === undefined || copy.key !== key) {
        return yield* new HostedBlenderError({ reason: "nothingToReopen" });
      }
      // A launch pinned for another program than the one that kept the copy starts nothing.
      if (options?.profile !== undefined && options.profile.id !== copy.known.profile.id) {
        return yield* new HostedBlenderError({ reason: "nothingToReopen" });
      }
      // Another file's copy can't be restored as this master; the card says where it is.
      if (!copy.own) return yield* new HostedBlenderError({ reason: "notInWorkspace" });
      // Only Blender's hook restores kept changes as its program starts; otherwise the copy stays
      // where it is (another hook restores into a running program).
      if (restore && copy.record.recovery && !hasBlenderExtension(copy.known.profile)) {
        return yield* new HostedBlenderError({
          reason: "restoreUnavailable",
          copyPath: sessionPath(MASTER_OWNER, key),
        });
      }
      failedRestores.delete(copyId(MASTER_OWNER, key));
      // The profile its launch was pinned with, which its `authorize` checks; else as it is now.
      const masterProfile =
        options?.profile ?? (yield* currentProfileOf(copy.known.profile.id, copy.known.profile));
      // Restored in the master Blender, which this thread joins; others then join it as usual.
      return yield* openMasterFile(
        { threadId, relativePath: copy.known.relativePath },
        {
          profile: masterProfile,
          ...(options?.program === undefined ? {} : { program: options.program }),
          ...(options?.authorize === undefined ? {} : { authorize: options.authorize }),
        },
        restore && copy.record.recovery ? sessionPath(MASTER_OWNER, key) : null,
      ).pipe(
        Effect.tap(() => Effect.sync(() => missingOriginals.delete(copyId(MASTER_OWNER, key)))),
        Effect.tapError((error) => noteMissing(error, MASTER_OWNER, key)),
      );
    }
    const record = records.get(threadId)?.get(key);
    // A held working copy shows as a copy of its own, with no unsaved work to restore.
    const held = (heldCardsByThread().get(threadId) ?? []).find((card) => card.key === key);
    const file = record?.file ?? held?.file;
    if (file === undefined) return yield* new HostedBlenderError({ reason: "nothingToReopen" });
    // T3 opens only workspace files, so only there can it check where a restore would save.
    if (file.kind !== "workspace") {
      return yield* new HostedBlenderError({ reason: "notInWorkspace" });
    }
    // In the program that left it, as its record or its held copy names it.
    const heldRecord = [...workingCopies.values()].find(
      (copy) => copy.threadId === threadId && copy.relativePath === file.relativePath,
    );
    if (options?.profile !== undefined) knownProfiles.set(options.profile.id, options.profile);
    // By the id its card names: after a restart, a profile settings hold may be one this server
    // has not launched yet.
    const id = record?.profile ?? heldRecord?.profile ?? BLENDER_PROFILE.id;
    // A launch pinned for another program than the one that kept the copy starts nothing; one
    // pinned for it runs that very profile, which its `authorize` checks.
    if (options?.profile !== undefined && options.profile.id !== id) {
      return yield* new HostedBlenderError({ reason: "nothingToReopen" });
    }
    const profile = options?.profile ?? (yield* currentProfileOf(id, profileNamed(id)));
    // Only Blender's hook restores kept changes as its program starts; otherwise the copy stays
    // where it is (another hook restores into a running program).
    if (restore && record?.recovery === true && !hasBlenderExtension(profile)) {
      return yield* new HostedBlenderError({
        reason: "restoreUnavailable",
        copyPath: sessionPath(threadId, key),
      });
    }
    // A copy held since the thread finished goes back first, for its unsaved work to land on.
    yield* openingCopy(
      threadId,
      file.relativePath,
      profile.id,
      Effect.gen(function* () {
        const found = yield* checkedBlend(threadId, file.relativePath, profile).pipe(
          Effect.tapError((error) => noteMissing(error, threadId, key)),
        );
        // The exact executable its person approved, never one `find` resolves now.
        const checked =
          options?.program === undefined
            ? found
            : { ...found, tools: { ...found.tools, program: options.program } };
        failedRestores.delete(copyId(threadId, key));
        if (missingOriginals.delete(copyId(threadId, key))) yield* publishNow();
        const selecting = yield* copyToSelect(threadId, checked, true);
        // The record stays until this Blender ends too, so a restore that fails keeps its copy.
        yield* claimLock.withPermits(1)(
          Effect.andThen(
            authorizeOf(options),
            startWorking(
              threadId,
              checked,
              restore && record?.recovery === true ? sessionPath(threadId, key) : null,
              true,
              // Reopening from the pane is the person's: like any file they open, it never
              // listens for the agent, which calls blender_start again to get its copy back.
              options?.agentWorkingCopy === true,
              true,
              record?.programTemp,
            ),
          ),
        );
        if (selecting !== undefined) yield* commitCopy(threadId, selecting, checked.root);
      }),
    );
  });

  /** A Reopen that found the copy's file gone: the pane then shows where the copy is. */
  const noteMissing = (error: HostedBlenderError, owner: string, key: string) =>
    Effect.suspend(() => {
      const id = copyId(owner, key);
      if (error.reason !== "fileNotFound" || missingOriginals.has(id)) return Effect.void;
      missingOriginals.add(id);
      return publishNow();
    });

  /** The copy of the open file put back over it, unsaved, as a launch's restore would. */
  // Runs inside reopen's span.
  const restoreInPlace = Effect.fnUntraced(function* (
    instance: Instance,
    key: string,
    restore: boolean,
    replaceUnsaved: boolean,
  ) {
    const owner = ownerOf(instance);
    const filepath = instance.openFile;
    const record = records.get(owner)?.get(key);
    if (
      !restore ||
      typeof filepath !== "string" ||
      key !== copyKeyOf(instance.profile.id, instance.endFile.file) ||
      record?.recovery !== true
    ) {
      return;
    }
    // Two panes of a shared master confirming at once: the second would stage the first's
    // restored work over what the first displaced.
    if (instance.restoring) return yield* new HostedBlenderError({ reason: "restoreFailed" });
    instance.restoring = true;
    // Finished, and the flag held until what it displaced is kept, whether or not the caller
    // still waits: Blender restores once asked.
    const restoring = Effect.gen(function* () {
      const answer = yield* ask(
        instance,
        {
          type: "restore",
          path: sessionPath(owner, key),
          filepath,
          replace: replaceUnsaved,
        },
        RestoreAnswer,
        // A large file takes as long as it takes in Blender; another hook gets T3's own bound.
        // What another hook stages for this restore is kept only if T3 let it replace unsaved
        // work, recorded before it is sent so the end of the run and salvage read the same.
        hasBlenderExtension(instance.profile)
          ? { untimed: true }
          : {
              timeout: hooklessTimings.hookAnswer,
              ...(replaceUnsaved
                ? { beforeSend: (id: number) => authorizeRestore(instance, id) }
                : {}),
            },
      );
      if (answer.outcome !== "restored") return answer;
      instance.contained = { keptAt: record.keptAt, loadedAt: answer.loadedAt };
      // What the restore replaced is the file's copy now, offered as the restored one was: the
      // same step undoes it. Only work it was asked to replace is any.
      const kept =
        answer.copy == null || !replaceUnsaved
          ? null
          : yield* keepReloadCopy(instance, answer.copy, answer.filepath ?? filepath);
      instance.reloadKept =
        kept === null ? null : { key: kept, at: yield* Clock.currentTimeMillis };
      yield* publishNow();
      return answer;
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          instance.restoring = false;
        }),
      ),
    );
    const answer = yield* Fiber.join(
      yield* restoring.pipe(Effect.forkIn(serviceScope, { startImmediately: true })),
    );
    switch (answer.outcome) {
      case "otherFile":
        return yield* new HostedBlenderError({ reason: "openFileChanged" });
      case "unsaved":
        return yield* new HostedBlenderError({ reason: "restoreReplacesUnsaved" });
      case "unkeepable":
        return yield* new HostedBlenderError({ reason: "unkeepableEdits" });
      case "failed":
        return yield* new HostedBlenderError({ reason: "restoreFailed" });
    }
  });

  const dismiss: HostedBlender["Service"]["dismiss"] = Effect.fn("HostedBlender.dismiss")(
    function* ({ threadId, key, role, keptAt, profile }) {
      yield* Effect.annotateCurrentSpan({ threadId, role, profile });
      yield* afterSalvage;
      // A Blender released at shutdown is still writing that copy, which would come back.
      if (key !== undefined && releasedHolds(role === "master" ? MASTER_OWNER : threadId, key)) {
        return yield* new HostedBlenderError({ reason: "stillSaving" });
      }
      if (role === "master") {
        const copy = masterCopyNamed(threadId, key, profile);
        if (copy === undefined || copy.key !== key) return;
        if (masterInstanceOf(copy.known) !== undefined) return;
        // A copy kept since the person chose to discard is one they never saw: it stays.
        if (yield* forgetCopy(MASTER_OWNER, copy.key, keptAt)) yield* publishNow();
        return;
      }
      // A copy is its program's, and Discard named for another leaves it; a failed start is the
      // named program's, else the one shown first.
      if (key !== undefined && profile !== undefined && cardProfileOf(threadId, key) !== profile) {
        return;
      }
      const profileId =
        key === undefined ? (profile ?? shownProfileOf(threadId)) : cardProfileOf(threadId, key);
      if (instanceFor(threadId, undefined, profileId) !== undefined) return;
      const changed =
        key === undefined
          ? clearFailedStart(threadId, profileId)
          : yield* forgetCopy(threadId, key, keptAt);
      if (changed) yield* publishNow();
    },
  );

  const keptCopies: HostedBlender["Service"]["keptCopies"] = (threadId) =>
    Effect.sync(() => copiesOf(threadId));

  // Last resort: the helper stops Blender with SIGTERM, then SIGKILL, as the quit T3 asked.
  const forceQuit = Effect.fn("HostedBlender.forceQuit")(function* (
    instance: Instance,
    request: QuitRequest,
  ) {
    if (quitLive(request)) request.phase = "stopping";
    if (instance.fiber) yield* Fiber.interrupt(instance.fiber);
  });

  /**
   * How an ending waits: until `until` (epoch ms). Settling never stops a Blender that said it is
   * saving or writing its quit copy; a shutdown has one deadline for everything, then stops it.
   */
  interface Deadline {
    readonly until: number;
    readonly shutdown: boolean;
  }

  const deadlineIn = (timeout: Duration.Input, shutdown: boolean) =>
    Clock.currentTimeMillis.pipe(
      Effect.map((now): Deadline => ({ until: now + Duration.toMillis(timeout), shutdown })),
    );

  const within = <A, E>(effect: Effect.Effect<A, E>, deadline: Deadline) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) => effect.pipe(Effect.timeoutOption(Math.max(0, deadline.until - now)))),
    );

  const pastDeadline = Effect.fnUntraced(function* (
    instance: Instance,
    deadline: Deadline,
    request: QuitRequest,
  ) {
    if (!deadline.shutdown && acknowledged(instance)) {
      // Another hook said it is quitting but may never finish: T3 stops waiting, and says so,
      // but never stops it. Only a deleted thread waits it out, as for Blender.
      if (quitsByOtherHook(instance) && request.by !== "deleted") {
        const ended = yield* Deferred.await(instance.ended).pipe(
          Effect.timeoutOption(hooklessTimings.hookAnswer),
        );
        return Option.isSome(ended) ? undefined : ("inProgress" as const);
      }
      return yield* Deferred.await(instance.ended);
    }
    // T3 is exiting, but this Blender said it is saving or writing its quit copy, which is then
    // the only copy of its latest work: it is left to finish, never stopped mid-write.
    if (deadline.shutdown && acknowledged(instance)) {
      instance.released = true;
      // Before the outcome, so a salvage that reads `released` reads the discard with it.
      yield* writeRunFacts(instance);
      if (instance.stateDir !== null) {
        yield* fileSystem
          .writeFileString(path.join(instance.stateDir, "outcome"), "released")
          .pipe(Effect.ignore);
      }
      yield* instance.helper({ type: "detach" });
      return yield* forceQuit(instance, request);
    }
    // Saves go through a temporary file, so stopping Blender never damages the user's file.
    instance.stopNow = deadline.shutdown;
    // A program its hook can't quit says nothing of it as it dies: the record says T3 stopped
    // it, whichever close it was waiting on.
    if (!hookSupports(instance.profile, "quit")) {
      yield* newQuit(instance, "stop", deadline.shutdown ? "shutdown" : "deleted", {
        phase: "stopping",
      });
    }
    yield* forceQuit(instance, request);
  });

  /** Past the deadline a held quit leaves a Blender that never said it is quitting running. */
  const awaitEnded = Effect.fnUntraced(function* (
    instance: Instance,
    deadline: Deadline,
    request: QuitRequest,
    hold = false,
  ) {
    const ended = yield* within(Deferred.await(instance.ended), deadline);
    if (Option.isSome(ended)) return;
    if (hold && !deadline.shutdown && !acknowledged(instance)) return "noReply" as const;
    return yield* pastDeadline(instance, deadline, request);
  });

  /**
   * Asks the add-on to quit without saving, waiting until the deadline for it to connect. One
   * that may leave Blender open (a discard, a held quit) is refused by the add-on once T3 has
   * stopped waiting, so what T3 then says stays true.
   */
  const sendQuit = Effect.fnUntraced(function* (
    instance: Instance,
    request: QuitRequest,
    deadline: Deadline,
  ) {
    request.phase = "asking";
    request.deadline = deadline.until;
    const connected = yield* within(Deferred.await(instance.controlReady), deadline).pipe(
      Effect.raceFirst(Deferred.await(instance.ended).pipe(Effect.as(Option.none()))),
    );
    const control = instance.control;
    if (Option.isNone(connected) || control === null) return false;
    instance.asked.set(request.id, "quit");
    // Short of T3's own deadline, so an answer to one Blender takes reaches T3 before it.
    yield* control
      .write(
        quitLine(instance.profile, {
          ...request,
          deadline: deadline.until - Duration.toMillis(QUIT_ANSWER_MARGIN),
        }),
      )
      .pipe(Effect.raceFirst(Deferred.await(control.closed)));
    return true;
  });

  /** The file a Save and quit Blender began is saving, until it fails. */
  const savingFileOf = (instance: Instance) => {
    const heard = instance.pendingSave?.request.heard;
    return heard?._tag === "saving" || heard?._tag === "saved" ? heard.filepath : null;
  };

  /**
   * The person's Quit without saving, or a quit of a Blender still starting. A discard names the
   * file the dialog showed: Blender refuses it with another open, and stays open.
   */
  const quitWithoutSaving = Effect.fn("HostedBlender.quitWithoutSaving")(function* (
    instance: Instance,
    filepath?: string,
    /** The person's discard, which stops only a Blender that confirmed it. */
    discard = false,
  ) {
    // The person's last discard went unheard; another unheard one stops Blender.
    const previous = instance.quit;
    const askedBefore =
      discard &&
      previous?.kind === "discard" &&
      previous.phase === "gaveUp" &&
      previous.heard._tag === "nothing";
    const deadline = yield* deadlineIn(quitTimeoutOf(instance), false);
    const request = yield* newQuit(instance, discard ? "discard" : "stop", "person", {
      filepath,
      deadline,
    });
    return yield* Effect.gen(function* () {
      // The add-on ends the agent's grant as it takes the quit; one that leaves Blender open
      // leaves the grant too. A Blender T3 stops loses it here.
      const stop = revokeAgentListener(instance).pipe(Effect.andThen(forceQuit(instance, request)));
      // A program its hook can't quit is only quit so while still starting, with no window.
      if (!hookSupports(instance.profile, "quit")) return yield* stop;
      // Quitting a Blender still starting has nothing of its session to keep. A discard its
      // dropped connection can't carry is unconfirmed like any other, never a stop.
      const connected = yield* Deferred.isDone(instance.controlReady);
      if (instance.control === null && !(discard && connected)) return yield* stop;
      const sent = instance.control !== null && (yield* sendQuit(instance, request, deadline));
      if (!sent && !discard) return yield* stop;
      const outcome = sent
        ? yield* within(
            Effect.raceFirst(
              Deferred.await(instance.ended).pipe(Effect.as("ended" as const)),
              Deferred.await(request.settled).pipe(Effect.as("settled" as const)),
            ),
            deadline,
          )
        : Option.none();
      if (Option.isSome(outcome) && outcome.value === "ended") return;
      if (request.heard._tag === "refused") {
        request.phase = "gaveUp";
        stopWaiting(instance, request.id);
        yield* stayOpen(instance);
        return yield* new HostedBlenderError({ reason: "openFileChanged" });
      }
      // Unheard, the discard may still be waiting in a busy Blender that has another file open
      // by now, so nothing is stopped as a discard, and the add-on refuses it once it is read.
      // A Save and quit stuck saving the named file is that file's, and Blender can't open another.
      const saving = savingFileOf(instance);
      // Another hook confirms a discard only by taking that discard.
      const confirmed = hasBlenderExtension(instance.profile)
        ? tracked(instance).some((quit) => quit.heard._tag === "accepted") ||
          (saving !== null && (filepath === undefined || saving === filepath))
        : request.heard._tag === "accepted";
      if (discard && !confirmed) {
        request.phase = "gaveUp";
        // From now, before anything waits: a late acceptance must not make it a discard.
        stopWaiting(instance, request.id);
        // Another hook never said which file it would discard: it is never stopped for one.
        if (!askedBefore || !hasBlenderExtension(instance.profile)) {
          yield* stayOpen(instance);
          return yield* new HostedBlenderError({ reason: "discardUnconfirmed" });
        }
        // Asked twice and silent both times: stopped, but ended as a crash is, so what it last
        // autosaved is kept and only Discard on its card, naming the file, removes it.
        yield* revokeAgentListener(instance);
        if (instance.fiber) yield* Fiber.interrupt(instance.fiber);
        return;
      }
      // It said it is quitting the file the person chose to lose, or this is no discard: past
      // the deadline it is stopped; saves never damage the file. Never another program on its
      // hook's word alone: it runs on, still quitting.
      if (discard && !hasBlenderExtension(instance.profile)) {
        return yield* new HostedBlenderError({ reason: "quitInProgress" });
      }
      return yield* stop;
    }).pipe(Effect.ensuring(doneWaiting(instance, request)));
  });

  /**
   * Quits without saving, so Blender writes its quit copy, which the run keeps to reopen. With
   * `hold`, a Blender with edits outside the .blend stays open, and this returns which; one
   * that doesn't answer stays open too, returning `noReply`.
   */
  const end = Effect.fn("HostedBlender.end")(function* (
    instance: Instance,
    given: Deadline,
    by: QuitRequest["by"],
    hold = false,
  ) {
    yield* Effect.annotateCurrentSpan({ threadId: instance.threadId, shutdown: given.shutdown });
    // Gone already: how it ended was settled when the helper exited.
    if (instance.exitQuits !== null) return yield* Deferred.await(instance.ended);
    // A held quit may leave Blender open for the agent to save what holds it: the add-on ends
    // the grant itself once it quits. Any other close is no longer the agent's.
    const holds = hold && !shuttingDown && !given.shutdown;
    if (!holds) yield* revokeAgentListener(instance);
    // A close already under way answers this one too; a background one is owed if it goes unheard.
    const live = instance.quit;
    if (live?.kind === "close" && quitLive(live)) {
      if (live.by === "person" && (by === "settle" || by === "switchOff")) live.by = by;
      // Blender's answer to that close answers this one: the edits that hold it, or too late.
      const answered = holds
        ? yield* within(
            Effect.raceFirst(
              Deferred.await(instance.ended).pipe(Effect.as(false)),
              Deferred.await(live.settled).pipe(Effect.as(true)),
            ),
            given,
          )
        : Option.none();
      if (Option.isSome(answered) && answered.value) {
        return live.heard._tag === "held" ? live.heard.edits : ("expired" as const);
      }
      return yield* awaitEnded(instance, given, live, holds);
    }
    // Marked first, so a connection dropping during the stop reads as this close, not a loss.
    const request = yield* newQuit(instance, "close", by, { hold: holds, phase: "queued" });
    return yield* closeWith(instance, request, given, holds).pipe(
      Effect.ensuring(doneWaiting(instance, request)),
    );
  });

  // Runs inside end's span.
  const closeWith = Effect.fnUntraced(function* (
    instance: Instance,
    request: QuitRequest,
    given: Deadline,
    holds: boolean,
  ) {
    let deadline = given;
    // A Save and quit already under way decides first; only a failed one leaves work to keep.
    // Settling waits however long a save Blender has begun takes; one still queued in a busy
    // Blender, never begun by the deadline, is left to run if this close holds, and otherwise
    // stopped as any unanswered quit is. A shutdown keeps its one deadline.
    const pending = instance.pendingSave;
    if (pending !== null) {
      const answered = yield* within(Deferred.await(pending.done), deadline);
      if (Option.isNone(answered) && (deadline.shutdown || !acknowledged(instance))) {
        if (holds) return yield* keepOpen(instance, request, "noReply");
        return yield* pastDeadline(instance, deadline, request);
      }
      const saved = Option.isSome(answered) ? answered.value : yield* Deferred.await(pending.done);
      if (saved) return yield* awaitEnded(instance, deadline, request);
      // Blender stays open after a failed save; the recovery quit gets a deadline of its own.
      if (!deadline.shutdown) deadline = yield* deadlineIn(quitTimeoutOf(instance), false);
      // A save lost with its connection usually means Blender is gone (a crash): its run ends
      // on its own and keeps what it left as such.
      const control = instance.control;
      if (control === null || (yield* Deferred.isDone(control.closed))) {
        const ended = yield* within(Deferred.await(instance.ended), deadline);
        if (Option.isSome(ended)) return;
      }
    }
    request.phase = "asking";
    if (instance.stateDir !== null && hookSupports(instance.profile, "quit")) {
      // If the server stops before this run ends, the next start still reads it as closed.
      yield* fileSystem
        .writeFileString(path.join(instance.stateDir, "outcome"), "closing")
        .pipe(Effect.ignore);
    }
    if (!hookSupports(instance.profile, "quit")) {
      const answer = yield* askClose(instance, request, deadline);
      if (answer === "ended") return;
      // A close is sent once and never on T3's clock: the person answers the program's own
      // prompt in the pane. One closing out of sight has the windowless grace to finish.
      if (holds) {
        if (answer === "finishing") return;
        request.phase = "gaveUp";
        // It stays open: a save confirmed for this close no longer has the last word.
        instance.saved = false;
        yield* stayOpen(instance);
        return answer === "noAnswer"
          ? ("noReply" as const)
          : answer === "prompt"
            ? undefined
            : answer;
      }
      // T3 stopping or a deleted thread: after the wait T3 stops it.
      return yield* awaitEnded(instance, deadline, request);
    }
    // A Blender still starting has until the deadline to connect, so its session is kept.
    // One still loading by then is left to load, as a busy one is.
    if (!(yield* sendQuit(instance, request, deadline))) {
      if (holds && !(yield* Deferred.isDone(instance.ended))) {
        return yield* keepOpen(instance, request, "noReply");
      }
      return yield* pastDeadline(instance, deadline, request);
    }
    if (holds) {
      const outcome = yield* within(
        Effect.raceFirst(
          Deferred.await(instance.ended).pipe(Effect.as(false)),
          Deferred.await(request.settled).pipe(Effect.as(true)),
        ),
        deadline,
      );
      if (Option.isNone(outcome)) {
        // Busy past the deadline (a render, a bake, a long load): left as it is, and the
        // add-on refuses the quit once it reads it.
        if (!acknowledged(instance) && !shuttingDown) {
          return yield* keepOpen(instance, request, "noReply");
        }
        return yield* pastDeadline(instance, deadline, request);
      }
      if (!outcome.value) return;
      const heard = request.heard;
      if (heard._tag !== "held") return yield* keepOpen(instance, request, "expired");
      // T3 stopping meanwhile can't wait for the edits to be saved.
      if (shuttingDown) {
        const again = yield* newQuit(instance, "close", "shutdown");
        return yield* Effect.gen(function* () {
          yield* sendQuit(instance, again, deadline);
          return yield* awaitEnded(instance, deadline, again);
        }).pipe(Effect.ensuring(doneWaiting(instance, again)));
      }
      return yield* keepOpen(instance, request, heard.edits);
    }
    return yield* awaitEnded(instance, deadline, request, holds);
  });

  /**
   * Asks a program without a hook to close, as a click on its ✕ does, and reads what it did from
   * its windows and its exit: it ended, opened its own prompt over its main window, lost its
   * windows while still running, or showed nothing within the answer window.
   */
  const askClose = Effect.fnUntraced(function* (
    instance: Instance,
    request: QuitRequest,
    given: Deadline,
  ) {
    const listed = yield* SubscriptionRef.get(instance.windows);
    const previous = instance.closing;
    // Its prompt from an earlier close is still up, which another close would only cancel.
    if (previous?.shown === "prompt" && listed.some((window) => window.id === previous.prompt)) {
      return "prompt" as const;
    }
    const closing: Closing = {
      id: request.id,
      request,
      ack: yield* Deferred.make<number | null>(),
      before: new Set(listed.map((window) => window.id)),
      main: null,
      shown: "sent",
      prompt: null,
      cleanAsWindowsWent: null,
    };
    instance.closing = closing;
    yield* syncOutcome(instance);
    // In turn with input, so a close never lands inside an agent's keys or a drag; the wait for
    // that turn counts against the caller's deadline, never the program's answer window.
    const dispatched = yield* within(
      instance.inputLock.withPermits(1)(instance.helper({ type: "close", id: closing.id })),
      given,
    );
    // One answer window for the helper's word and the program's, from the close going out.
    const now = yield* Clock.currentTimeMillis;
    const answerTimeoutMs = instance.profile.close?.answerTimeoutMs;
    const deadline = {
      until: Math.min(
        now +
          (answerTimeoutMs === undefined
            ? Duration.toMillis(hooklessTimings.answer)
            : answerTimeoutMs),
        given.until,
      ),
      shutdown: given.shutdown,
    };
    const answered = yield* within(
      Effect.gen(function* () {
        if (Option.isNone(dispatched)) return yield* Effect.never;
        const main = yield* Effect.raceFirst(
          Deferred.await(closing.ack).pipe(Effect.asSome),
          Deferred.await(instance.ended).pipe(Effect.as(Option.none<number | null>())),
        );
        if (Option.isNone(main)) return "ended" as const;
        const asked = main.value;
        if (asked === null) return "noWindow" as const;
        const prompt = SubscriptionRef.changes(instance.windows).pipe(
          Stream.map((windows) =>
            windows.find((window) => window.parent === asked && !closing.before.has(window.id)),
          ),
          Stream.filter((window): window is HelperWindow => window !== undefined),
          Stream.runHead,
        );
        const shown = yield* Effect.raceFirst(
          Deferred.await(instance.ended).pipe(Effect.as(Option.none<HelperWindow>())),
          prompt,
        );
        if (Option.isNone(shown)) return "ended" as const;
        closing.prompt = shown.value.id;
        return "prompt" as const;
      }),
      deadline,
    );
    const answer = Option.isSome(answered)
      ? answered.value
      : (yield* SubscriptionRef.get(instance.windows)).length === 0
        ? ("finishing" as const)
        : // A prompt drawn inside the main window, a busy program, or a close it ignores: the
          // pane shows which, and a prompt window that opens later still counts as the prompt.
          ("noAnswer" as const);
    if (answer !== "ended") closing.shown = answer;
    if (answer === "prompt") yield* closeAnswered(instance, "observed");
    yield* syncOutcome(instance);
    yield* publishNow();
    return answer;
  });

  /**
   * Saves through the profile's save shortcut, sent as keys, and confirms it by the title marker
   * clearing or the file changing on disk. False when neither showed in time.
   */
  const saveWithShortcut = Effect.fn("HostedBlender.saveWithShortcut")(function* (
    instance: Instance,
  ) {
    const shortcut = instance.profile.quit?.saveShortcut;
    const keys = shortcut === undefined ? null : comboKeys(shortcut);
    if (keys === null) return yield* new HostedBlenderError({ reason: "saveUnsupported" });
    const marker = instance.profile.window.unsavedTitleMarker;
    // A title still loading its file may lose its marker as the load ends, never by a save: no
    // keys go until it has settled, and one that never does confirms nothing.
    if (!instance.settled) {
      const settled = yield* Deferred.await(instance.settledSignal).pipe(
        Effect.timeoutOption(hooklessTimings.saveConfirm),
      );
      if (Option.isNone(settled)) return false;
    }
    const titleSaysClean = Effect.map(SubscriptionRef.get(instance.windows), (windows) => {
      const main = namedMainWindowOf(instance.profile, windows);
      return marker !== undefined && main !== undefined && !main.title.includes(marker);
    });
    // Clean by its title: there is nothing to save.
    if (yield* titleSaysClean) return true;
    const revision = yield* readFileRevision(instance.blendPath);
    // In turn with input, on the layout the shortcut's keys are named for.
    yield* instance.inputLock.withPermits(1)(
      withPlainUs(
        instance,
        Effect.gen(function* () {
          for (const code of keys) yield* instance.helper({ type: "key", code, pressed: true });
          for (const code of keys.toReversed()) {
            yield* instance.helper({ type: "key", code, pressed: false });
          }
        }),
      ),
    );
    const saved = Effect.gen(function* () {
      if (yield* titleSaysClean) return true;
      // A file gone or unreadable is no proof of a save.
      const now = yield* readFileRevision(instance.blendPath);
      return now !== null && now !== revision;
    });
    const confirmed = yield* saved.pipe(
      Effect.repeat({ schedule: Schedule.spaced(SAVE_CHECK_INTERVAL), until: (done) => done }),
      Effect.timeoutOption(hooklessTimings.saveConfirm),
    );
    if (Option.isNone(confirmed)) return false;
    instance.saved = true;
    return true;
  });

  /**
   * Saves in place through the hook's core `save`, answered by its id. Unanswered in time, or
   * with the connection gone, the save is unconfirmed: the program may still be writing.
   */
  const saveWithHook = Effect.fn("HostedBlender.saveWithHook")(function* (instance: Instance) {
    const control = instance.control;
    if (control === null) return "unconfirmed" as const;
    instance.lastRequestId += 1;
    const id = instance.lastRequestId;
    const answer = yield* Deferred.make<boolean>();
    instance.saves.set(id, answer);
    instance.asked.set(id, "save");
    const answered = yield* control.write(`${encodeSave({ type: "save", id })}\n`).pipe(
      Effect.andThen(Deferred.await(answer)),
      Effect.raceFirst(Deferred.await(control.closed).pipe(Effect.as(null))),
      Effect.timeoutOption(hooklessTimings.hookAnswer),
      Effect.ensuring(
        Effect.sync(() => {
          instance.saves.delete(id);
          stopWaiting(instance, id);
        }),
      ),
    );
    if (Option.isNone(answered) || answered.value === null) return "unconfirmed" as const;
    return answered.value ? ("saved" as const) : ("failed" as const);
  });

  /**
   * Blender held its quit, never answered it, or read it too late (`expired`), and stays as it
   * was before the close. A background close it never took is owed, to run again once it
   * answers.
   */
  const keepOpen = Effect.fnUntraced(function* (
    instance: Instance,
    request: QuitRequest,
    why: UnkeepableEdits | "noReply" | "expired",
  ) {
    request.phase =
      (why === "noReply" || why === "expired") &&
      (request.by === "settle" || request.by === "switchOff")
        ? "owed"
        : "gaveUp";
    stopWaiting(instance, request.id);
    if (instance.stateDir !== null) {
      yield* fileSystem
        .remove(path.join(instance.stateDir, "outcome"), { force: true })
        .pipe(Effect.ignore);
    }
    yield* stayOpen(instance);
    // Blender answered once T3 had stopped waiting (read it too late), so it is free now.
    if (request.heard._tag !== "nothing") yield* retryOwedClose(instance);
    return why;
  });

  /**
   * Another hook gone while its program runs on no longer has the word: unsaved is the title's
   * or unknown, and nothing it said holds a close. Published whatever the title then says.
   */
  const forgetHookState = (instance: Instance) =>
    Effect.suspend(() => {
      instance.stateReported = false;
      instance.heldEdits = null;
      return SubscriptionRef.get(instance.windows);
    }).pipe(
      Effect.map((windows) => {
        instance.clean = titleSays(instance.profile, windows);
        instance.dirty = instance.clean === false;
        // As in `noteWindows`: edited since a confirmed save, which no longer has the last word.
        if (instance.clean === false) instance.saved = false;
      }),
      Effect.andThen(publishNow()),
    );

  /**
   * A quit left Blender open: what it held back while closing catches up. Another hook that went
   * away meanwhile no longer has the word on unsaved; its last report stood only for the exit.
   */
  const stayOpen = (instance: Instance) =>
    Effect.suspend(() =>
      hasBlenderExtension(instance.profile) || instance.control !== null || !instance.stateReported
        ? Effect.void
        : forgetHookState(instance),
    ).pipe(
      Effect.andThen(applyCapture(instance)),
      Effect.andThen(checkWaitingDisk(instance)),
      Effect.andThen(publishNow()),
      // Beside the caller, which a write to a Blender gone meanwhile must not hold up.
      Effect.andThen(resendWords(instance, false).pipe(Effect.forkIn(serviceScope))),
      Effect.asVoid,
    );

  /**
   * The thread stops using a program other threads opened too, which stays theirs: true when it
   * did. The thread that opened it hands it to the next.
   */
  const leaveShared = Effect.fnUntraced(function* (instance: Instance, threadId: ThreadId) {
    if (instance.sharers.delete(threadId)) {
      yield* endProgramAccess(instance, { threadId, role: "working" });
      yield* syncProgramAgentAccess(instance);
      yield* publishNow();
      return true;
    }
    const [next] = instance.sharers;
    if (instance.role !== "working" || instance.threadId !== threadId || next === undefined) {
      return false;
    }
    const [nextThread, nextPath] = next;
    // Whatever the leaving thread's agent was granted ends with it.
    yield* revokeAgentListener(instance);
    instance.sharers.delete(nextThread);
    instances.delete(instance.key);
    instance.key = workingKey(nextThread, instance.profile.id);
    instance.threadId = nextThread;
    instance.relativePath = nextPath;
    if (instance.endFile.file.kind === "workspace") {
      instance.endFile = {
        ...instance.endFile,
        file: { kind: "workspace", relativePath: nextPath },
      };
    }
    instances.set(instance.key, instance);
    // Published once the program is its next owner's, so no grant reads the one leaving.
    yield* endProgramAccess(instance, { threadId, role: "working" });
    yield* syncProgramAgentAccess(instance);
    // Its end keeps its copy for its owner then, and a start after a crash salvages it for the
    // owner its launch folder names: the new one.
    yield* writeLaunchRecord(instance).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("couldn't pass a shared program's launch record on", { cause }),
      ),
    );
    yield* publishNow();
    return true;
  });

  /**
   * The launch folder's record of whose run it is, written whole from the instance as it is now:
   * a start's pid and a shared program's new owner each go through here, one at a time, so
   * neither writes over the other with what it read before.
   */
  const writeLaunchRecord = (instance: Instance) =>
    instance.launchLock.withPermits(1)(
      Effect.suspend(() => {
        const stateDir = instance.stateDir;
        if (stateDir === null) return Effect.void;
        return writeAtomically(path.join(stateDir, "launch.json"), (to) =>
          fileSystem.writeFileString(
            to,
            encodeLaunchRecord({
              threadId: ownerOf(instance),
              relativePath: instance.relativePath,
              role: instance.role,
              workspaceRoot: instance.workspaceRoot,
              ...(instance.helperPid === null ? {} : { helperPid: instance.helperPid }),
              // Blender's launches are written as they always were, so older builds read them
              // alike; another program's name it, and whether its hook stages copies.
              ...(hasBlenderExtension(instance.profile)
                ? {}
                : {
                    profile: instance.profile.id,
                    ...(hookSupports(instance.profile, "reload") ||
                    hookSupports(instance.profile, "restore")
                      ? {
                          stagedExtensions: instance.profile.project.extensions,
                          ...(hookSupports(instance.profile, "reload") ? { reloads: true } : {}),
                        }
                      : {}),
                  }),
            }),
          ),
        );
      }),
    );

  const closeOnSettle: HostedBlender["Service"]["closeOnSettle"] = Effect.fn(
    "HostedBlender.closeOnSettle",
  )(function* ({ threadId }) {
    yield* Effect.annotateCurrentSpan({ threadId });
    yield* markEnded(threadId);
    const running = workingOf(threadId);
    // With a program, its end holds the copy, however long a held close keeps it open.
    if (running.length === 0)
      return yield* holdFinished(threadId).pipe(Effect.forkIn(serviceScope));
    for (const instance of running) {
      if (!(yield* leaveShared(instance, threadId))) yield* closeInstance(instance, "settle");
    }
  });

  const forgetThread: HostedBlender["Service"]["forgetThread"] = Effect.fn(
    "HostedBlender.forgetThread",
  )(function* ({ threadId }) {
    yield* Effect.annotateCurrentSpan({ threadId });
    yield* markEnded(threadId);
    const owned: Array<Instance> = [];
    for (const found of workingOf(threadId)) {
      if (!(yield* leaveShared(found, threadId))) owned.push(found);
    }
    yield* Effect.gen(function* () {
      yield* Effect.forEach(
        owned,
        Effect.fnUntraced(function* (instance) {
          // A shared program has the project's own file open, which the person decides about
          // at its prompt, as a settle leaves it; a thread's own file it ends.
          yield* end(
            instance,
            yield* deadlineIn(QUIT_TIMEOUT, false),
            "deleted",
            instance.shareable,
          );
          // Its end keeps its copy before `ended`, so that copy goes too.
          yield* Deferred.await(instance.ended);
        }),
        { concurrency: "unbounded", discard: true },
      );
      yield* afterSalvage;
      failedStarts.delete(threadId);
      yield* recordLock.withPermits(1)(
        Effect.gen(function* () {
          // Its programs' own recovery folders go too: the thread's own, and those its cards named,
          // but never one a running program (a shared one it handed on) or another thread's card
          // still uses.
          const temps = new Set([
            ...[...(records.get(threadId)?.values() ?? [])].flatMap((record) =>
              record.programTemp === undefined ? [] : [record.programTemp],
            ),
            ...[...knownProfiles.values()].map((profile) =>
              threadTempOf(profile, threadTempName(threadId)),
            ),
          ]);
          records.delete(threadId);
          for (const temp of temps) {
            const namedElsewhere = [...records.values()].some((kept) =>
              [...kept.values()].some((record) => record.programTemp === temp),
            );
            if (!namedElsewhere) yield* dropProgramTemp(temp);
          }
          const folder = recoveryFolder(threadId);
          for (const legacy of legacyFolders) {
            if (legacy.startsWith(`${folder}${path.sep}`)) legacyFolders.delete(legacy);
          }
          yield* Effect.forEach(
            [...new Set([rootDir, legacyRootDir])],
            (root) => fileSystem.remove(path.join(root, folder), { recursive: true, force: true }),
            { discard: true },
          );
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("couldn't remove a deleted thread's hosted Blender copies", {
              cause,
            }),
          ),
        ),
      );
      // Its held copy goes, and so does a copy still in the project, as a start's pass would.
      yield* Effect.forEach(
        [...workingCopies].filter(([, record]) => record.threadId === threadId),
        ([id]) =>
          onCopy(id, (record) =>
            record.state === "held" ? dropWorkingCopy(id) : deleteFromProject(id, record),
          ).pipe(Effect.catch(logHeldFailure)),
      );
      yield* publishNow();
    }).pipe(Effect.forkIn(serviceScope));
  });

  /**
   * Ends it as a settle does, without waiting: a working Blender or a master. Started at once,
   * so the close is recorded before anything else asks.
   */
  const closeInstance = Effect.fnUntraced(function* (
    instance: Instance,
    by: "settle" | "switchOff",
  ) {
    const deadline = yield* deadlineIn(quitTimeoutOf(instance), false);
    yield* end(instance, deadline, by, true).pipe(
      Effect.forkIn(serviceScope, { startImmediately: true }),
    );
  });

  /**
   * A background close Blender was too busy to answer runs again once it answers anything, as
   * the same held close, if what asked for it still holds. A pane on screen or the agent acting
   * means it is in use again.
   */
  const retryOwedClose = (instance: Instance): Effect.Effect<void> =>
    Effect.suspend(() => {
      const owed = instance.quit;
      if (owed === null || owed.phase !== "owed" || closingByT3(instance)) return Effect.void;
      owed.phase = "gaveUp";
      if (paneShown(instance) || agentLocked(instance)) return Effect.void;
      const by = owed.by === "switchOff" ? "switchOff" : "settle";
      return closeStillWanted(instance, by).pipe(
        Effect.flatMap((wanted) => (wanted ? closeInstance(instance, by) : Effect.void)),
      );
    });

  /** What asked for a background close still holds: its thread settled or archived, or the switch off. */
  const closeStillWanted = (instance: Instance, by: "settle" | "switchOff") =>
    by === "switchOff" ? Effect.sync(() => switchedOff) : threadFinished(instance.threadId);

  /** The thread is settled or archived now. */
  const threadFinished = (threadId: ThreadId) =>
    ThreadManagementService.ThreadManagementService.pipe(
      Effect.flatMap((threads) => threads.getThreadShell(threadId)),
      Effect.map(
        (shell) =>
          shell !== null && (shell.archivedAt !== null || shell.settledOverride === "settled"),
      ),
      Effect.orElseSucceed(() => false),
      Effect.provideContext(lookupContext),
    );

  /** Blender is in use again: a background close it still owes won't run. */
  const cancelOwedClose = (instance: Instance, by?: "switchOff") => {
    const owed = instance.quit;
    if (owed?.phase === "owed" && (by === undefined || owed.by === by)) owed.phase = "gaveUp";
  };

  // Another program's own listener follows its profile's "Allow agents", as the switch says.
  // A profile whose MCP confirmation is withdrawn, or comes back, moves its listener as well.
  const profilesSeen = (yield* AgentProfiles).changes;
  const programAccessChanges = yield* settings.subscribeChanges;
  yield* Stream.merge(programAccessChanges, profilesSeen).pipe(
    Stream.runForEach(() =>
      Effect.forEach([...instances.values()], syncProgramAgentAccess, { discard: true }),
    ),
    Effect.forkIn(serviceScope),
  );

  // The Timeline switch reaches every running Blender at once, without a restart.
  const settingsChanges = yield* settings.subscribeChanges;
  yield* settingsChanges.pipe(
    Stream.map((value) => value.hostedPrograms.extensions.blender.timeline),
    Stream.changes,
    Stream.runForEach(() =>
      Effect.forEach([...instances.values()], sendTimeline, { discard: true }),
    ),
    Effect.forkIn(serviceScope),
  );

  const setTimeline: HostedBlender["Service"]["setTimeline"] = Effect.fn(
    "HostedBlender.setTimeline",
  )(function* (shown) {
    yield* settings.updateSettings({
      hostedPrograms: { extensions: { blender: { timeline: shown } } },
    });
  });

  // Switching Hosted Blender off closes every hosted Blender as a settle does, copies kept.
  // Set before the scan, which an open checks as it reserves its launch, so none slips past.
  yield* setup.readiness.pipe(
    Stream.map(
      (readiness) => readiness.status === "notSetUp" && readiness.missing.includes("enabled"),
    ),
    Stream.changes,
    Stream.runForEach((off) => {
      switchedOff = off;
      if (!off) {
        for (const instance of instances.values()) cancelOwedClose(instance, "switchOff");
        return Effect.void;
      }
      return Effect.forEach([...instances.values()], (instance) =>
        closeInstance(instance, "switchOff"),
      );
    }),
    Effect.forkIn(serviceScope),
  );

  // Added after `runScope`, so on shutdown every Blender gets to save its copy first, all
  // within one deadline.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      shuttingDown = true;
      const deadline = yield* deadlineIn(SHUTDOWN_QUIT_TIMEOUT, true);
      yield* Effect.forEach(instances.values(), (instance) => end(instance, deadline, "shutdown"), {
        concurrency: "unbounded",
        discard: true,
      });
    }),
  );

  const quit: HostedBlender["Service"]["quit"] = Effect.fn("HostedBlender.quit")(function* (
    { threadId, save, discard, openFile, role, master },
    options,
  ) {
    const asked = options?.profile;
    yield* Effect.annotateCurrentSpan({ threadId, save, role, profile: asked });
    // A master by its own key, from the Running Blenders list: it may have no thread left.
    const byKey = master === undefined ? undefined : instances.get(master);
    const found = byKey?.role === "master" ? byKey : instanceFor(threadId, role, asked);
    // Another program in that role is not the one asked for.
    if (
      asked !== undefined &&
      (found !== undefined
        ? found.profile.id !== asked
        : byKey === undefined && instanceFor(threadId, role) !== undefined)
    ) {
      return yield* new HostedBlenderError({ reason: "notRunning" });
    }
    const instance = found;
    // Nothing running: a stale Quit never touches what an ended Blender kept. Discard does.
    if (instance === undefined) {
      // The asked program's master, else the thread's master whose start failed.
      const known =
        role !== "master"
          ? undefined
          : asked !== undefined
            ? masterOf(threadId, asked)
            : mastersOf(threadId).find((master) => failedMasters.has(master.blendPath));
      const failed =
        role === "master"
          ? known === undefined
            ? false
            : asked === undefined || failedMasters.get(known.blendPath) === asked
          : asked === undefined || failedStarts.get(threadId)?.has(asked) === true;
      if (asked !== undefined && !failed) {
        return yield* new HostedBlenderError({ reason: "notRunning" });
      }
      const cleared =
        role === "master"
          ? known !== undefined && failedMasters.delete(known.blendPath)
          : clearFailedStart(threadId, asked ?? shownProfileOf(threadId));
      if (!cleared) return;
      return yield* publishNow();
    }
    const quitting = Effect.gen(function* () {
      // A program other threads share stays theirs: this thread's quit takes it out, after
      // saving if asked.
      if (
        instance.role === "working" &&
        (instance.sharers.size > 0 || instance.threadId !== threadId)
      ) {
        if (save) {
          // Through its hook if it saves, otherwise its shortcut; Blender's is never shared.
          const saved = hasBlenderExtension(instance.profile)
            ? "unsupported"
            : hookSupports(instance.profile, "save")
              ? yield* saveWithHook(instance)
              : (yield* saveWithShortcut(instance))
                ? "saved"
                : "unconfirmed";
          if (saved !== "saved") {
            return yield* new HostedBlenderError({
              reason:
                saved === "unsupported"
                  ? "saveUnsupported"
                  : saved === "failed"
                    ? "saveFailed"
                    : "saveNotConfirmed",
            });
          }
        }
        if (yield* leaveShared(instance, threadId)) return;
      }
      return yield* quitInstance(instance, save, discard === true, openFile);
    });
    // An agent's save sends keys; nobody else's may land among them.
    return yield* options?.agent === true && save ? withAgentLock(instance, quitting) : quitting;
  });

  // Runs inside quit's span.
  const quitInstance = Effect.fnUntraced(function* (
    instance: Instance,
    save: boolean,
    /** The person's Quit without saving. */
    discard: boolean,
    /** The file the dialog named: either choice is refused once Blender has another open. */
    openFile: KeptFile | undefined,
  ) {
    const control = instance.control;
    const saveFailed = new HostedBlenderError({ reason: "saveFailed" });
    // A person's quit owes no retry of a close that got no answer.
    if (instance.quit?.phase === "owed") instance.quit.phase = "gaveUp";
    // Without a hook that quits it every quit is a close, after a save through the hook or the
    // shortcut if asked: the program's own prompt decides what a discard loses.
    if (!hookSupports(instance.profile, "quit")) {
      // A program with a window is never stopped: one T3 still counts as starting is closed too.
      const windowed = (yield* SubscriptionRef.get(instance.windows)).length > 0;
      if (instance.status === "starting" && !windowed) return yield* quitWithoutSaving(instance);
      if (save) {
        const saved = hookSupports(instance.profile, "save")
          ? yield* saveWithHook(instance)
          : (yield* saveWithShortcut(instance))
            ? "saved"
            : "unconfirmed";
        if (saved === "failed") return yield* saveFailed;
        if (saved === "unconfirmed") {
          return yield* new HostedBlenderError({ reason: "saveNotConfirmed" });
        }
      }
      const answer = yield* end(
        instance,
        yield* deadlineIn(quitTimeoutOf(instance), false),
        "person",
        true,
      );
      // A prompt that came as the answer window closed is the answer all the same.
      if ((answer === "noReply" || answer === "expired") && instance.closing?.shown !== "prompt") {
        return yield* new HostedBlenderError({ reason: "quitUnanswered" });
      }
      if (answer === "noWindow")
        return yield* new HostedBlenderError({ reason: "noWindowToClose" });
      return;
    }
    let filepath: string | undefined;
    if (openFile !== undefined) {
      const open = openFileOf(instance).openFile;
      if (open === undefined || fileKeyOf(open) !== fileKeyOf(openFile)) {
        return yield* new HostedBlenderError({ reason: "openFileChanged" });
      }
      filepath = instance.openFile ?? "";
    }
    // Only the person's choice in the save/discard dialog discards. Any other quit without
    // saving (a file the client believed clean, an agent's) ends as a settle does, so what
    // Blender says as it quits decides what is kept. One still starting has no session yet.
    if (!save && (discard || instance.status === "starting")) {
      return yield* quitWithoutSaving(instance, discard ? filepath : undefined, discard);
    }
    if (!save) {
      const held = yield* end(
        instance,
        yield* deadlineIn(quitTimeoutOf(instance), false),
        "person",
        true,
      );
      if (held === "inProgress") return yield* new HostedBlenderError({ reason: "quitInProgress" });
      if (held === "noReply" || held === "expired") {
        return yield* new HostedBlenderError({ reason: "quitUnanswered" });
      }
      if (held === "noWindow") return yield* new HostedBlenderError({ reason: "noWindowToClose" });
      if (typeof held === "string") return yield* unkeepableError(held);
      return;
    }
    // Save and quit never stops Blender before the add-on says the file is saved. A save
    // already asked for answers every caller, until Blender exits or it fails.
    let pending = instance.pendingSave;
    if (pending === null) {
      if (control === null) return yield* saveFailed;
      const request = yield* newQuit(instance, "save", "person", { filepath, phase: "queued" });
      const started = { request, done: yield* Deferred.make<boolean>() };
      pending = started;
      instance.pendingSave = started;
      const clear = Effect.suspend(() => {
        // The wait is over, before anything else: a late save must not count as this one.
        stopWaiting(instance, request.id);
        if (instance.pendingSave !== started) return Effect.void;
        instance.pendingSave = null;
        request.phase = "gaveUp";
        // Blender stays open after a failed save: capture follows the panes again, a change on
        // disk seen meanwhile, or that refused it, is caught up with, and held words go again.
        return stayOpen(instance);
      });
      yield* saveThenQuit(instance, control, request).pipe(
        // Only a failure clears it, before answering, so a retry starts a new save.
        Effect.tap((saved) => (saved ? Effect.void : clear)),
        Effect.flatMap((saved) => Deferred.succeed(started.done, saved)),
        Effect.onInterrupt(() => clear.pipe(Effect.andThen(Deferred.succeed(started.done, false)))),
        Effect.ensuring(doneWaiting(instance, request)),
        // Beside the runs, so a shutdown's endings still see the save through.
        Effect.forkIn(runScope),
      );
    }
    if (!(yield* Deferred.await(pending.done))) {
      const heard = pending.request.heard;
      // Another hook that hasn't said it saved, or never finished: T3 can't tell.
      if (quitsByOtherHook(instance) && (heard._tag === "nothing" || heard._tag === "saving")) {
        return yield* new HostedBlenderError({ reason: "saveNotConfirmed" });
      }
      return yield* heard._tag === "refused" &&
      (heard.why === "changedOnDisk" || heard.why === "openFileChanged")
        ? new HostedBlenderError({ reason: heard.why })
        : heard._tag === "held"
          ? unkeepableError(heard.edits, heard.images)
          : saveFailed;
    }
    // Saved, Blender quits: the agent's access ends with it.
    yield* revokeAgentListener(instance);
    const ended = yield* Deferred.await(instance.ended).pipe(
      Effect.timeoutOption(quitTimeoutOf(instance)),
    );
    if (Option.isNone(ended)) {
      // Another program is never stopped on its hook's word alone: it runs on, still quitting.
      if (quitsByOtherHook(instance)) {
        return yield* new HostedBlenderError({ reason: "quitInProgress" });
      }
      yield* forceQuit(instance, pending.request);
    }
  });

  const saveThenQuit = Effect.fn("HostedBlender.saveThenQuit")(function* (
    instance: Instance,
    connection: ControlConnection,
    request: QuitRequest,
  ) {
    // Until T3 has confirmed a restore, saving could write the copy somewhere else, or write
    // the file as saved over the copy's changes: checked right before the save goes out.
    if (instance.restore === "pending" || instance.restore === "failed") return false;
    request.phase = "asking";
    const deadline = yield* deadlineIn(quitTimeoutOf(instance), false);
    instance.asked.set(request.id, "saveAndQuit");
    const saved = requestSave({
      connection,
      replies: request.replies,
      ended: Deferred.await(instance.ended),
      command: quitLine(instance.profile, {
        ...request,
        deadline: deadline.until - Duration.toMillis(QUIT_ANSWER_MARGIN),
      }),
      writeTimeout: CONTROL_REPLY_TIMEOUT,
    });
    // Blender's save is waited out however long it takes; another hook's, only so long.
    return quitsByOtherHook(instance)
      ? yield* saved.pipe(
          Effect.timeoutOption(hooklessTimings.hookAnswer),
          Effect.map(Option.getOrElse(() => false)),
        )
      : yield* saved;
  });

  // A running Blender stays visible, and can be quit, even after setup or the switch changes.
  // From after the salvage, so a copy it keeps never first shows as nothing kept.
  const threadState: HostedBlender["Service"]["threadState"] = (threadId) =>
    Stream.zipLatest(
      Stream.zipLatest(
        Stream.zipLatest(setup.readiness, SubscriptionRef.changes(states)),
        SubscriptionRef.changes(heldBehinds),
      ),
      SubscriptionRef.changes(copyTargets),
    ).pipe(
      // A pane showing is a moment to look at the thread's master, which nothing watches for
      // this: a desktop Blender's copy back tells T3 nothing.
      Stream.onStart(
        afterSalvage.pipe(
          Effect.andThen(
            Effect.suspend(() =>
              Effect.forEach(
                mastersOf(threadId),
                (known) => checkMasters(known.blendPath).pipe(Effect.forkIn(serviceScope)),
                { discard: true },
              ),
            ),
          ),
        ),
      ),
      Stream.map(([[[readiness, running], behinds], targets]): HostedBlenderThreadState => {
        const published = running.get(threadId);
        const state: HostedBlenderThreadState =
          published?.blender ?? (readiness.status === "ok" ? { status: "stopped" } : readiness);
        if (state.status === "unavailable") return state;
        const heldBehind = behinds.get(threadId);
        const [target, ...moreTargets] = targets.get(threadId) ?? [];
        const [first, ...rest] = published?.others ?? [];
        return {
          ...state,
          ...(heldBehind === undefined ? {} : { heldBehind }),
          ...(target === undefined ? {} : { copyTargets: [target, ...moreTargets] }),
          ...(first === undefined ? {} : { others: [first, ...rest] }),
        };
      }),
      Stream.changesWith(sameState),
    );

  const detach = Effect.fnUntraced(function* (instance: Instance, entry: ViewerEntry) {
    const index = instance.viewers.indexOf(entry);
    if (index >= 0) instance.viewers.splice(index, 1);
    yield* Queue.shutdown(entry.queue);
    // Its pause (and the encoder it gives back) goes first: the program a rail switch shows next
    // may be asking for an encoder now, before this one's input is let go.
    yield* applyCapture(instance);
    yield* releaseControl(instance, entry);
    yield* applySize(instance);
    yield* panesGone(instance);
  });

  // Showing a pane joins on a keyframe, as attaching does; a hidden pane gets no frames.
  const setVisible = Effect.fn("HostedBlender.setVisible")(function* (
    instance: Instance,
    entry: ViewerEntry,
    visible: boolean,
  ) {
    if (entry.visible === visible) return;
    entry.visible = visible;
    entry.flow.resync();
    if (visible) entry.shownAt = nextShownAt++;
    yield* applyCapture(instance);
    yield* applySize(instance);
    if (visible) {
      yield* joinOnKeyframe(instance);
      yield* askReload(instance);
    } else {
      yield* panesGone(instance);
    }
  });

  // Acks arrive for every frame; they share the viewer's stream span.
  const ackFrame = Effect.fnUntraced(function* (instance: Instance, entry: ViewerEntry) {
    const now = yield* Clock.currentTimeMillis;
    const { send, latencyMs, requestKeyframe: wantsKeyframe } = entry.flow.ack(now);
    for (const frame of send) yield* Queue.offer(entry.queue, { _tag: "frame", data: frame.data });
    if (wantsKeyframe) yield* requestKeyframe(instance);
    if (latencyMs === null || leadViewer(instance) !== entry) return;
    if (instance.bitrateLead !== entry.id) {
      instance.bitrateLead = entry.id;
      instance.bitrate.reset();
    }
    yield* setBitrate(instance, instance.bitrate.ack(latencyMs, now));
  });

  const attachViewer: HostedBlender["Service"]["attachViewer"] = Effect.fn(
    "HostedBlender.attachViewer",
  )(function* (threadId, { canOperate, role, visible = true, profile }) {
    yield* Effect.annotateCurrentSpan({ threadId, canOperate, role, visible, profile });
    const instance = instanceFor(threadId, role, profile);
    // Nor a viewer: the master may still quit under it.
    if (instance === undefined || cancellingQuit(instance)) return { _tag: "stopped" as const };
    if (instance.viewers.length >= MAX_VIEWERS) return { _tag: "full" as const };
    const entry: ViewerEntry = {
      id: `viewer-${nextViewerId++}`,
      canOperate,
      // ViewerFlow bounds the frames queued here; the rest are small, infrequent messages.
      queue: yield* Queue.unbounded<HostedBlenderViewerOutput>(),
      flow: new ViewerFlow(),
      size: null,
      visible,
      shownAt: nextShownAt++,
    };
    instance.viewers.push(entry);
    yield* Effect.addFinalizer(() => detach(instance, entry));
    const initial: HostedBlenderStreamServerMessage[] = [
      controlMessage(instance, entry),
      { type: "cursor", captured: instance.cursorCaptured },
    ];
    if (instance.viewport) initial.push({ type: "viewport", ...instance.viewport });
    const stats = statsMessage(instance);
    if (stats) initial.push(stats);
    yield* Queue.offerAll(
      entry.queue,
      initial.map((message) => ({ _tag: "message" as const, message })),
    );
    yield* applyCapture(instance);
    if (visible) {
      yield* joinOnKeyframe(instance);
      yield* askReload(instance);
    }
    return {
      _tag: "attached" as const,
      viewer: {
        output: entry.queue,
        ack: Effect.suspend(() => ackFrame(instance, entry)),
        resize: (width, height) =>
          Effect.suspend(() => {
            entry.size = { width, height };
            return applySize(instance);
          }),
        setVisible: (visible) => setVisible(instance, entry, visible),
        input: (message) => handleViewerInput(instance, entry, message),
      },
    };
  });

  const runningBlenders: HostedBlender["Service"]["runningBlenders"] = SubscriptionRef.changes(
    running,
  ).pipe(Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)));
  // Each request runs inside its caller's span (captureView, findHits, setView).
  const ask = Effect.fnUntraced(function* <A>(
    instance: Instance | undefined,
    body: ControlRequestBody,
    result: Schema.Decoder<A>,
    options: {
      /** One slot of this is held until the add-on answers or its connection closes. */
      readonly slot?: Semaphore.Semaphore;
      /** Waits for the add-on's answer however long it takes; the caller bounds the wait. */
      readonly untimed?: boolean;
      /** How long to wait for the answer, when not the usual. */
      readonly timeout?: Duration.Input;
      /** Runs with the request's id before it is sent. */
      readonly beforeSend?: (id: number) => Effect.Effect<void>;
    } = {},
  ) {
    const { slot } = options;
    if (instance === undefined || instance.status !== "running") {
      return yield* new HostedBlenderError({ reason: "notRunning" });
    }
    const control = instance.control;
    // A core `restore` needs a hook that speaks it; the rest are Blender's own.
    const answers =
      body.type === "restore"
        ? hookSupports(instance.profile, "restore")
        : hasBlenderExtension(instance.profile);
    if (control === null || !answers) {
      return yield* new HostedBlenderError({ reason: "noReply" });
    }
    const reply = yield* Deferred.make<unknown>();
    const closed = Deferred.await(control.closed);
    let sentId: number | undefined;
    const send = Effect.suspend(() => {
      instance.lastRequestId += 1;
      const id = instance.lastRequestId;
      sentId = id;
      instance.requests.set(id, reply);
      instance.asked.set(id, "request");
      return (options.beforeSend?.(id) ?? Effect.void).pipe(
        Effect.andThen(control.write(`${encodeControlRequest({ ...body, id })}\n`)),
        Effect.raceFirst(closed),
      );
    });
    if (slot) {
      // A caller that stops waiting doesn't free the slot: Blender may still be working on it.
      const sent = yield* sendHoldingSlot({
        slot,
        send,
        settled: Effect.raceFirst(Deferred.await(reply), closed),
        scope: serviceScope,
        timeout: CONTROL_REPLY_TIMEOUT,
      });
      if (!sent) return yield* new HostedBlenderError({ reason: "noReply" });
    } else {
      yield* send;
    }
    const answer = yield* Deferred.await(reply).pipe(
      Effect.asSome,
      Effect.raceFirst(closed.pipe(Effect.as(Option.none()))),
      options.untimed
        ? Effect.asSome
        : Effect.timeoutOption(options.timeout ?? CONTROL_REPLY_TIMEOUT),
      Effect.map(Option.flatten),
      // Answered or not, T3 waits no more: a late reply to another hook counts for nothing.
      Effect.ensuring(Effect.sync(() => stopWaiting(instance, sentId))),
    );
    if (Option.isNone(answer)) return yield* new HostedBlenderError({ reason: "noReply" });
    // The add-on answers null when Blender has no viewport window to read or move.
    if (answer.value === null) return yield* new HostedBlenderError({ reason: "noViewport" });
    return yield* Schema.decodeEffect(result)(answer.value).pipe(
      Effect.mapError(() => new HostedBlenderError({ reason: "noReply" })),
    );
  });

  /** The thread's program the agent named: its role's, and only while it runs that profile. */
  /** The target's own program: its profile's, beside whatever else the thread runs. */
  const programFor = (target: ProgramTarget) =>
    instanceFor(target.threadId, target.role, target.profile);

  let frameCaptures = 0;
  /**
   * Has the helper write the display as it is now into the private control folder and reads it.
   * The file goes once read, or once the helper is done with it if T3 stopped waiting.
   */
  const captureOnce = Effect.fn("HostedBlender.captureOnce")(function* (
    instance: Instance,
    dir: string,
  ) {
    const file = path.join(dir, `frame-${++frameCaptures}.png`);
    const noScreenshot = new HostedBlenderError({ reason: "noScreenshot" });
    const written = yield* Deferred.make<
      { readonly width: number; readonly height: number },
      string
    >();
    instance.frames.set(file, written);
    return yield* Effect.gen(function* () {
      yield* instance.helper({ type: "captureFrame", path: file });
      const size = yield* Deferred.await(written).pipe(
        Effect.tapError((message) =>
          Effect.logDebug("the hidden display helper couldn't capture a frame", { message }),
        ),
        Effect.mapError(() => new HostedBlenderError({ reason: "displayNotReady" })),
        Effect.raceFirst(
          Deferred.await(instance.ended).pipe(Effect.andThen(Effect.fail(noScreenshot))),
        ),
        Effect.timeoutOption(FRAME_TIMEOUT),
      );
      if (Option.isNone(size)) {
        yield* Effect.logWarning("the hidden display helper didn't answer a frame capture");
        return yield* noScreenshot;
      }
      // Only the helper writes in that folder; a link or anything odd there is refused.
      const info = yield* fileSystem.lstat(file).pipe(Effect.mapError(() => noScreenshot));
      if (info.type !== "File" || Number(info.size) > MAX_FRAME_BYTES) return yield* noScreenshot;
      const png = yield* fileSystem.readFile(file).pipe(Effect.mapError(() => noScreenshot));
      if (!PNG_SIGNATURE.every((byte, index) => png[index] === byte)) return yield* noScreenshot;
      instance.lastShot = size.value;
      instance.lastFrame = { png, ...size.value };
      return instance.lastFrame;
    }).pipe(
      Effect.ensuring(
        Effect.suspend(() => {
          instance.frames.delete(file);
          return fileSystem.remove(file, { force: true }).pipe(Effect.ignore);
        }),
      ),
    );
  });

  const captureFrame = Effect.fn("HostedBlender.captureFrame")(function* (instance: Instance) {
    const dir = instance.controlDir;
    // Only a helper that has said it is ready can capture.
    if (dir === null || instance.stats === null) {
      return yield* new HostedBlenderError({ reason: "notRunning" });
    }
    // A program counts as running as its window appears, a moment before a window made
    // fullscreen after appearing fills the display; until then the helper has nothing to copy.
    return yield* captureOnce(instance, dir).pipe(
      Effect.retry({
        while: (error) => error.reason === "displayNotReady",
        schedule: Schedule.spaced(FRAME_RETRY_SPACING),
        times: FRAME_RETRIES,
      }),
    );
  });

  /**
   * Runs `effect` on a plain US keymap, which the keys T3 sends are named for, and puts back the
   * viewer's layout after, however it ends.
   */
  const withPlainUs = <A, E>(instance: Instance, effect: Effect.Effect<A, E>) =>
    Effect.suspend(() => {
      const layout = instance.keymap;
      if (layout === null || (layout.layout === "us" && layout.variant === "")) return effect;
      return instance
        .helper({ type: "keymap", layout: "us", variant: "" })
        .pipe(
          Effect.andThen(effect),
          Effect.ensuring(instance.helper({ type: "keymap", ...layout })),
        );
    });

  /**
   * Runs `effect` with viewers locked out, as while the agent acts through the program's MCP:
   * what a viewer holds lets go first, and their input and takeovers are refused until it ends.
   */
  const withAgentLock = <A, E>(instance: Instance, effect: Effect.Effect<A, E>) =>
    Effect.suspend(() => {
      instance.agentCalls += 1;
      return Effect.gen(function* () {
        if (instance.agentCalls === 1) {
          if (instance.session.controller !== null) {
            yield* settle(instance.session.system(() => releaseHeld(instance)));
          }
          yield* publishNow();
        }
        return yield* effect;
      }).pipe(
        Effect.ensuring(
          Effect.suspend(() => {
            instance.agentCalls -= 1;
            return instance.agentCalls === 0 ? publishNow() : Effect.void;
          }),
        ),
      );
    });

  const screenshot: HostedBlender["Service"]["screenshot"] = Effect.fn("HostedBlender.screenshot")(
    function* (target) {
      yield* Effect.annotateCurrentSpan({ threadId: target.threadId, profile: target.profile });
      const instance = programFor(target);
      if (instance === undefined) return yield* new HostedBlenderError({ reason: "notRunning" });
      return yield* captureFrame(instance);
    },
  );

  const input: HostedBlender["Service"]["input"] = Effect.fn("HostedBlender.input")(
    function* (target) {
      yield* Effect.annotateCurrentSpan({ threadId: target.threadId, profile: target.profile });
      const instance = programFor(target);
      if (instance === undefined || instance.stats === null) {
        return yield* new HostedBlenderError({ reason: "notRunning" });
      }
      // One call at a time, so one never puts the viewer's layout back while another types.
      return yield* instance.inputLock.withPermits(1)(
        Effect.gen(function* () {
          if (target.guard !== undefined) yield* target.guard;
          if (programFor(target) !== instance) {
            return yield* new HostedBlenderError({ reason: "notRunning" });
          }
          // Points are in the agent's latest screenshot, which the display may have outgrown.
          const shot = instance.lastShot;
          const output = instance.output;
          const planned = inputSteps(
            target.actions,
            shot === null || output === null
              ? { x: 1, y: 1 }
              : { x: output.width / shot.width, y: output.height / shot.height },
          );
          if ("unsupported" in planned) {
            return yield* new HostedBlenderError({
              reason: "inputUnsupported",
              key: planned.unsupported,
            });
          }
          // What the agent holds down, let go of however the call ends, before anyone else acts.
          const presses = new AgentPresses();
          const sent = Effect.forEach(
            planned.steps,
            (step) =>
              step._tag === "pause"
                ? Effect.sleep(Duration.millis(step.millis))
                : presses.send(step.command, instance.helper),
            { discard: true },
          ).pipe(Effect.ensuring(presses.releaseAll(instance.helper)));
          return yield* withAgentLock(
            instance,
            Effect.gen(function* () {
              yield* sendsKeys(target.actions) ? withPlainUs(instance, sent) : sent;
              yield* Effect.sleep(INPUT_SETTLE);
              return yield* captureFrame(instance);
            }),
          );
        }),
      );
    },
  );

  const programs: HostedBlender["Service"]["programs"] = Effect.fn("HostedBlender.programs")(
    function* (threadId) {
      yield* Effect.annotateCurrentSpan({ threadId });
      // Every master the thread runs, one per program.
      const masters = mastersOf(threadId).flatMap((known) => {
        const master = instanceFor(threadId, "master", known.profile.id);
        return master === undefined ? [] : [master];
      });
      return [...workingOf(threadId), ...masters].flatMap((instance): Array<RunningProgram> => {
        const role = instance.role;
        const open = instance.openFile;
        // A hook names the open file once it has said; before that, and without one, the launch's.
        const file =
          open === undefined ? (instance.blendPath === "" ? null : instance.blendPath) : open;
        const folderProject = instance.profile.project.kind === "folder";
        // As the pane shows it: the hook's word once it has said, else the title's.
        const unsaved = unsavedFromHook(instance)
          ? !instance.stateReported
            ? "unknown"
            : instance.dirty
              ? "yes"
              : "no"
          : instance.clean === "unknown"
            ? "unknown"
            : instance.clean
              ? "no"
              : "yes";
        return [
          {
            role,
            profile: instance.profile,
            status: cancellingQuit(instance) ? "starting" : instance.status,
            file: folderProject ? null : file,
            folder: folderProject
              ? instance.blendPath || null
              : file === null || file === ""
                ? null
                : path.dirname(file),
            unsaved,
            waitingAtPrompt: waitingAtPrompt(instance),
            instanceId: instance.instanceId,
            port: instance.mcpPort,
            softwareEncode: instance.stats?.softwareEncode === true,
            memoryBytes: instance.memoryBytes,
            gpuMemoryBytes: instance.gpuMemoryBytes,
          },
        ];
      });
    },
  );

  const keptPrograms: HostedBlender["Service"]["keptPrograms"] = Effect.fn(
    "HostedBlender.keptPrograms",
  )(function* (threadId) {
    yield* Effect.annotateCurrentSpan({ threadId });
    const working: Array<KeptProgram> = [
      ...Array.from(failedStarts.get(threadId) ?? [], (failed) => ({
        role: "working" as const,
        status: "failed" as const,
        profile: failed,
      })),
      ...Array.from(records.get(threadId)?.values() ?? [])
        .toSorted((a, b) => b.keptAt - a.keptAt)
        .map((record) => ({
          role: "working" as const,
          status: record.kind,
          profile: record.profile,
          file: record.file,
          recovery: record.recovery,
        })),
      ...[...workingCopies.values()]
        .filter((record) => record.threadId === threadId && record.state === "held")
        .map((record) => ({
          role: "working" as const,
          status: "held" as const,
          profile: record.profile,
          path: record.path,
        })),
    ];
    // Each master not running for the thread: a failed start, else what its last run left.
    const masters = mastersOf(threadId).flatMap((known): ReadonlyArray<KeptProgram> => {
      if (instanceFor(threadId, "master", known.profile.id) !== undefined) return [];
      const failedMaster = failedMasters.get(known.blendPath);
      if (failedMaster !== undefined) {
        return [{ role: "master" as const, status: "failed" as const, profile: failedMaster }];
      }
      const copy = masterCopyOf(known);
      if (copy === undefined) return [];
      return [
        {
          role: "master" as const,
          status: copy.record.kind,
          profile: copy.record.profile,
          file: copy.own
            ? ({ kind: "workspace", relativePath: known.relativePath } as const)
            : copy.record.file,
          recovery: copy.record.recovery,
        },
      ];
    });
    return [...working, ...masters];
  });

  const captureView: HostedBlender["Service"]["captureView"] = Effect.fn(
    "HostedBlender.captureView",
  )(function* (threadId, role) {
    yield* Effect.annotateCurrentSpan({ threadId, role });
    // Blender's own: only its add-on captures a view.
    const instance = instanceFor(threadId, role, BLENDER_PROFILE_ID);
    if (instance === undefined || instance.controlDir === null) {
      return yield* new HostedBlenderError({ reason: "notRunning" });
    }
    // Rendering blocks Blender, so one screenshot renders at a time; callers meanwhile share it.
    if (instance.capture === null) {
      const capture = yield* Deferred.make<RenderedCapture, HostedBlenderError>();
      instance.capture = capture;
      yield* renderScreenshot(instance, instance.controlDir, capture).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (instance.capture === capture) instance.capture = null;
          }),
        ),
        Effect.forkIn(serviceScope),
      );
    }
    const captured = yield* Deferred.await(instance.capture).pipe(
      Effect.timeoutOption(CONTROL_REPLY_TIMEOUT),
    );
    if (Option.isNone(captured)) return yield* new HostedBlenderError({ reason: "noReply" });
    const { filepath, ...view } = captured.value;
    if (filepath === undefined) return view;
    // The master file goes by each thread's own name for it.
    const known = instance.role === "master" ? masterOf(threadId, instance.profile.id) : undefined;
    const openFile: KeptFile =
      known !== undefined && filepath === instance.blendPath
        ? { kind: "workspace", relativePath: known.relativePath }
        : keptFileOf(filepath, instance.workspaceRoot, path.relative);
    return { ...view, openFile };
  });

  /**
   * Has the add-on render the viewport into the private control folder and answers `capture`.
   * It waits for Blender however long the render takes, so the file is removed only once
   * Blender is done with it, whoever stopped waiting.
   */
  const renderScreenshot = Effect.fnUntraced(function* (
    instance: Instance,
    controlDir: string,
    capture: Deferred.Deferred<RenderedCapture, HostedBlenderError>,
  ) {
    screenshots += 1;
    const file = path.join(controlDir, `view-${screenshots}.png`);
    const noScreenshot = new HostedBlenderError({ reason: "noScreenshot" });
    const outcome = yield* Effect.gen(function* () {
      // Blender renders the viewport region with the camera it reports, so the two always agree.
      const view = yield* ask(
        instance,
        { type: "view", screenshot: path.basename(file) },
        AddonViewCapture,
        { untimed: true },
      );
      if (view.screenshot === null) return yield* noScreenshot;
      // Only Blender writes in that folder; a link or anything odd there is refused.
      const info = yield* fileSystem.lstat(file).pipe(Effect.mapError(() => noScreenshot));
      if (info.type !== "File" || Number(info.size) > MAX_SCREENSHOT_BYTES) {
        return yield* noScreenshot;
      }
      const png = yield* fileSystem.readFile(file).pipe(Effect.mapError(() => noScreenshot));
      if (!PNG_SIGNATURE.every((byte, index) => png[index] === byte)) return yield* noScreenshot;
      return {
        ...view,
        screenshot: {
          ...view.screenshot,
          dataUrl: `data:image/png;base64,${Buffer.from(png).toString("base64")}`,
        },
      };
    }).pipe(Effect.exit);
    yield* Effect.forEach(
      [file, `${file}.part`],
      (leftover) => fileSystem.remove(leftover, { force: true }).pipe(Effect.ignore),
      { discard: true },
    );
    yield* Deferred.done(capture, outcome);
  });

  const findHits: HostedBlender["Service"]["findHits"] = Effect.fn("HostedBlender.findHits")(
    function* ({ threadId, projection, marks, role, scene }) {
      yield* Effect.annotateCurrentSpan({ threadId, marks: marks.length, role });
      const instance = instanceFor(threadId, role, BLENDER_PROFILE_ID);
      if (instance === undefined) return yield* new HostedBlenderError({ reason: "notRunning" });
      const hits = yield* ask(
        instance,
        { type: "hits", ...projection, scene, marks },
        Schema.Union([HostedBlenderHits, Schema.Literal("sceneChanged")]),
        { slot: instance.hitsLock },
      );
      if (hits === "sceneChanged") return yield* new HostedBlenderError({ reason: "sceneChanged" });
      return hits;
    },
  );

  const setView: HostedBlender["Service"]["setView"] = Effect.fn("HostedBlender.setView")(
    function* ({ threadId, relativePath, view, role }) {
      yield* Effect.annotateCurrentSpan({ threadId, role });
      // The link was routed here on the client's last word on the file; Blender may have moved on,
      // so the add-on compares the file it has open now as it moves the camera.
      const instance = instanceFor(threadId, role, BLENDER_PROFILE_ID);
      const root = yield* threadRoot(threadId);
      const filepath = yield* realPathOr(path.resolve(root ?? "/", relativePath));
      const moved = yield* ask(
        instance,
        { type: "setView", ...view, filepath },
        Schema.Union([Schema.Literal(true), Schema.Literal("otherFile")]),
      );
      if (moved === "otherFile") return yield* new HostedBlenderError({ reason: "otherFileOpen" });
    },
  );

  const agentListener: HostedBlender["Service"]["agentListener"] = Effect.fn(
    "HostedBlender.agentListener",
  )(function* (threadId, options) {
    const instance = instanceFor(threadId, options?.role, options?.profile ?? BLENDER_PROFILE_ID);
    if (instance === undefined) return null;
    const listener =
      options?.wait === false
        ? instance.agentListener
        : yield* awaitAgentListener({
            settled: Deferred.await(instance.agentListenerSettled).pipe(
              Effect.raceFirst(Deferred.await(instance.ended)),
            ),
            current: () => instance.agentListener,
            timeout: AGENT_LISTENER_TIMEOUT,
            revoke: revokeAgentListener(instance),
          });
    // A master's listener reaches this thread only through its own port.
    const state =
      instance.role === "working" || listener !== "ready"
        ? listener
        : !instance.agentThreads.has(threadId)
          ? "off"
          : instance.forwards.has(threadId)
            ? "ready"
            : "failed";
    return {
      state,
      ended: agentAccessEndedFor(
        instance.controlLost,
        instance.agentAccessEnded ??
          (instance.role === "master" && state === "off" ? "revoked" : null),
      ),
      openFile: instance.openFile,
      mcpVersion: instance.mcpVersion,
    };
  });

  const programGrant: HostedBlender["Service"]["programGrant"] = Effect.fn(
    "HostedBlender.programGrant",
  )(function* ({ threadId, role, profile, session }) {
    yield* Effect.annotateCurrentSpan({ threadId, role, profile });
    const held = () => {
      const instance = instanceFor(threadId, role, profile);
      return instance === undefined ||
        instance.profile.id !== profile ||
        hasBlenderExtension(instance.profile) ||
        instance.mcpPort === null ||
        quitAsked(instance) ||
        // A working program's agents are those of the threads holding it: its owner and sharers.
        (role === "working" && instance.threadId !== threadId && !instance.sharers.has(threadId)) ||
        // A shared master's, as Blender's relays: only the session that opened it for this thread.
        (role === "master" && masterOf(threadId, profile)?.agentSession !== session)
        ? undefined
        : instance;
    };
    const before = held();
    if (before === undefined) return { _tag: "none" } as const;
    // A session that started since the last sync may hold the MCP now.
    yield* syncProgramAgentAccess(before);
    // A leave, release or quit while that ran takes the grant with it.
    const instance = held();
    const port = instance?.mcpPort ?? null;
    if (instance === undefined || instance !== before || port === null) {
      return { _tag: "none" } as const;
    }
    const open = instance.openFile ?? (instance.blendPath === "" ? null : instance.blendPath);
    const folderProject = instance.profile.project.kind === "folder";
    const file = folderProject ? "" : (open ?? "");
    return {
      _tag: "granted",
      grant: instance.launchId,
      port,
      values: {
        port,
        instanceId: instance.instanceId,
        file,
        folder: folderProject ? instance.blendPath : file === "" ? "" : path.dirname(file),
      },
    } as const;
  });

  const agentGrant: HostedBlender["Service"]["agentGrant"] = Effect.fn("HostedBlender.agentGrant")(
    function* ({ threadId, role, session, profile }) {
      const instance = instanceFor(threadId, role, profile);
      const live =
        instance !== undefined &&
        instance.agentListener === "ready" &&
        !instance.agentListenerRevoked &&
        instance.mcpPort !== null;
      // Only the thread whose launch listens; another sharing the program has no grant.
      if (live && instance.role === "working" && instance.threadId === threadId) {
        cancelOwedClose(instance);
        return { _tag: "granted", grant: instance.launchId, port: instance.mcpPort! } as const;
      }
      // A master is reached only through the relay opened for this very session.
      const relay = live ? instance.forwards.get(threadId) : undefined;
      if (relay !== undefined && relay.session === session) {
        if (instance !== undefined) cancelOwedClose(instance);
        return { _tag: "granted", grant: relay.id, port: relay.listenPort } as const;
      }
      return {
        _tag: "none",
        relativePath: instance?.relativePath ?? null,
        listener: yield* agentListener(threadId, {
          wait: false,
          role,
          ...(profile === undefined ? {} : { profile }),
        }),
      } as const;
    },
  );

  if (Option.isSome(agents)) {
    yield* agents.value.revocations.pipe(
      Stream.runForEach((revocation) =>
        Effect.gen(function* () {
          // Only what the ended session was granted: a newer session keeps its own.
          const ended = (session: string | null | undefined) =>
            revocation === null ||
            revocation.session === undefined ||
            session === undefined ||
            session === revocation.session;
          const forThread = (threadId: ThreadId) =>
            revocation === null || threadId === revocation.threadId;
          // An ended session's request is forgotten wherever it waits: desktop, stopped or joined.
          // Blender's switch (null) is Blender's alone; another program's grants end on its own.
          for (const known of threadMasters.values()) {
            if (revocation === null && !hasBlenderExtension(known.profile)) continue;
            if (forThread(known.threadId) && ended(known.agentSession)) known.agentSession = null;
          }
          yield* Effect.forEach(
            [...instances.values()],
            (instance) => {
              if (revocation === null) return revokeAgentListener(instance);
              // A working copy's grant lasts for its launch, as a master's does: the ended
              // session loses its own Blender Lab server, and the thread's next session reaches
              // the same Blender through a new one.
              if (instance.role === "working") return Effect.void;
              // One thread's access to a shared master ends, its relay at once; others keep theirs.
              // A relay opened for the ended session closes even when a newer grant is recorded;
              // the sync then opens a fresh one for that grant.
              const known = masterOf(revocation.threadId, instance.profile.id);
              const relay = instance.forwards.get(revocation.threadId);
              const stale = relay !== undefined && ended(relay.session);
              if (known?.agentSession == null) instance.agentThreads.delete(revocation.threadId);
              if (stale) instance.forwards.delete(revocation.threadId);
              return (stale ? Scope.close(relay.scope, Exit.void) : Effect.void).pipe(
                Effect.andThen(syncForwards(instance)),
              );
            },
            { discard: true },
          );
          // Another program's own listener closes once no session may reach it.
          yield* Effect.forEach([...instances.values()], syncProgramAgentAccess, {
            discard: true,
          });
        }),
      ),
      Effect.forkIn(serviceScope),
    );
  }

  /**
   * Each master file has one queue: joins, leaves, quit decisions and moves for it run one at a
   * time, and a thread's own choice of master changes one at a time too.
   */
  const masterQueues = yield* KeyedLock.make<string>();
  const threadQueues = yield* KeyedLock.make<ThreadId>();
  const inMasterQueue =
    (blendPath: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      masterQueues.withLock(blendPath, effect);
  const inThreadQueue =
    (threadId: ThreadId) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      threadQueues.withLock(threadId, effect);

  /** The same file, by device and inode where they can be read. */
  const sameFile = Effect.fnUntraced(function* (a: string, b: string) {
    const [left, right] = yield* Effect.all([fileIdentity(a), fileIdentity(b)]);
    return left !== null ? left === right : (yield* realPathOr(a)) === (yield* realPathOr(b));
  });

  const realPathOr = (file: string) =>
    fileSystem.realPath(file).pipe(Effect.orElseSucceed(() => file));

  const openMaster: HostedBlender["Service"]["openMaster"] = Effect.fn("HostedBlender.openMaster")(
    function* (input, options) {
      yield* Effect.annotateCurrentSpan({
        threadId: input.threadId,
        agent: options?.agentSession !== undefined,
      });
      return yield* openMasterFile(input, options, undefined);
    },
  );

  /**
   * `recover` restores the master's copy as Reopen does; `undefined` is an ordinary open, which
   * a waiting copy of the master file shows first.
   */
  const openMasterFile = Effect.fnUntraced(function* (
    { threadId, relativePath }: { readonly threadId: ThreadId; readonly relativePath: string },
    /** `desktopOnly`: the preview's Move, which goes ahead only while the desktop Blender has it. */
    options:
      | (LaunchOptions & {
          readonly agentSession?: string;
          readonly desktopOnly?: boolean;
        })
      | undefined,
    recover: string | null | undefined,
  ) {
    yield* afterSalvage;
    // The thread's known master opens in the program its working copy did.
    const profile =
      options?.profile ??
      mastersOf(threadId).find((known) => known.relativePath === relativePath)?.profile ??
      BLENDER_PROFILE;
    const checked = yield* checkedBlend(threadId, relativePath, profile);
    // The exact executable its caller approved, never one `find` resolves now.
    const file =
      options?.program === undefined
        ? checked
        : { ...checked, tools: { ...checked.tools, program: options.program } };
    if (releasedHolds(MASTER_OWNER, copyKeyOf(profile.id, masterFileOf(file.blendPath)))) {
      return yield* new HostedBlenderError({ reason: "stillSaving" });
    }
    // Another program's working copy is never this program's master: checked under the copy's
    // lock, before any master changes or anything starts.
    yield* copyLocks.withLock(
      file.blendPath,
      Effect.suspend(() =>
        [...workingCopies.values()].some(
          (copy) => copy.path === file.blendPath && copy.profile !== file.profile.id,
        )
          ? Effect.fail(new HostedBlenderError({ reason: "copyNotSeparate" }))
          : Effect.void,
      ),
    );
    return yield* inThreadQueue(threadId)(
      Effect.gen(function* () {
        // A refused Move leaves the thread's master as it was.
        if (options?.desktopOnly === true) yield* desktopMoveTarget(file.blendPath);
        // A remembered master reserves nothing: only a running master of the file in another
        // program refuses it, as `joinMaster` checks.
        const previous = masterOf(threadId, file.profile.id);
        if (previous !== undefined && previous.blendPath !== file.blendPath) {
          yield* leave(previous);
          // The pane reaches a master only through its thread; one with unsaved work stays.
          if (masterOf(threadId, file.profile.id)?.blendPath === previous.blendPath) {
            return yield* new HostedBlenderError({ reason: "masterUnsaved" });
          }
        }
        const kept = masterOf(threadId, file.profile.id);
        const known = kept ?? {
          threadId,
          blendPath: file.blendPath,
          relativePath: file.relativePath,
          desktop: null,
          desktopDirty: false,
          desktopPath: null,
          agentSession: null,
          chosen: true,
          profile: file.profile,
        };
        known.chosen = true;
        if (options?.agentSession !== undefined) {
          const before = known.agentSession;
          known.agentSession = options.agentSession;
          // Another session's open moves the master's grant: the one before loses it.
          const master = masterInstanceOf(known);
          if (master !== undefined && before !== null && before !== options.agentSession) {
            yield* endProgramAccess(master, { threadId, role: "master", session: before });
          }
        }
        setMaster(known);
        heldStale = true;
        yield* checkMasters(file.blendPath).pipe(Effect.forkIn(serviceScope));
        return yield* inMasterQueue(file.blendPath)(
          joinMaster(threadId, file, recover, options?.desktopOnly === true, authorizeOf(options)),
        );
      }),
    );
  });

  /**
   * Joins the thread to the master Blender for `file`, starting one if the desktop Blender doesn't
   * have the file. A Blender that starts takes every thread that chose the file, as a Move does.
   */
  // Runs inside openMaster's or moveIntoT3's span, in the master's queue.
  const joinMaster = Effect.fnUntraced(function* (
    threadId: ThreadId,
    file: Effect.Success<ReturnType<typeof checkedBlend>>,
    recover: string | null | undefined = undefined,
    /** Starts and joins nothing unless the desktop Blender still has the file. */
    desktopOnly = false,
    /** Checked under the launch reservation, as an open's `authorize` is. */
    authorize: Effect.Effect<void, HostedBlenderError> = Effect.void,
  ) {
    // Switched off while it waited in the master's queue.
    if (switchedOff) return yield* new HostedBlenderError({ reason: "notSetUp" });
    const existing = instances.get(masterKey(file.blendPath));
    // A master not running whose copy waits shows that copy first; a running one is joined, its
    // copy live in it.
    if (
      existing === undefined &&
      recover === undefined &&
      records.get(MASTER_OWNER)?.get(copyKeyOf(file.profile.id, masterFileOf(file.blendPath)))
        ?.recovery === true
    ) {
      // The thread's Master side now shows that card.
      yield* publishNow();
      return yield* new HostedBlenderError({ reason: "recoveryPending" });
    }
    // One file is never open in two programs: another program's master is never joined.
    if (existing !== undefined && existing.profile.id !== file.profile.id) {
      return yield* new HostedBlenderError({ reason: "masterInOtherProgram" });
    }
    // A quit it may still carry out: nobody is handed this master until that is settled.
    if (existing !== undefined && cancellingQuit(existing)) {
      return yield* new HostedBlenderError({ reason: "masterBusy" });
    }
    // Copy back writes into a master; no other Blender may have its file, by any name. The file
    // is held while the desktop Blender is asked, outside the lock other opens wait on.
    yield* claimLock.withPermits(1)(
      Effect.gen(function* () {
        const claim = yield* claimedBy(file.blendPath, existing);
        if (claim === "released") return yield* new HostedBlenderError({ reason: "stillSaving" });
        if (claim !== undefined) {
          return yield* new HostedBlenderError({ reason: "openInAnotherThread" });
        }
        if (existing === undefined) reserved.add(file.blendPath);
      }),
    );
    const start = Effect.gen(function* () {
      if (existing !== undefined && desktopOnly) {
        return yield* new HostedBlenderError({ reason: "openInAnotherThread" });
      }
      if (existing !== undefined) return { instance: existing, desktopUnchecked: false };
      // Only Blender is asked of the desktop; no other program has a desktop T3 can ask.
      const probe =
        Option.isNone(desktop) || !hasBlenderExtension(file.profile)
          ? Option.some<DesktopBlender.DesktopBlenderProbe>({ _tag: "none" })
          : yield* desktop.value.probe.pipe(Effect.timeoutOption(DESKTOP_PROBE_DEADLINE));
      // The desktop Blender keeps a master it has open, under any name for the same file.
      if (
        Option.isSome(probe) &&
        probe.value._tag === "open" &&
        (yield* sameFile(probe.value.filepath, file.blendPath))
      ) {
        for (const known of threadMasters.values()) {
          if (known.blendPath !== file.blendPath) continue;
          known.desktop = "open";
          known.desktopDirty = probe.value.dirty;
          known.desktopPath = probe.value.filepath;
        }
        return undefined;
      }
      if (desktopOnly) return yield* new HostedBlenderError({ reason: desktopGone(probe) });
      failedMasters.delete(file.blendPath);
      const instance = yield* claimLock.withPermits(1)(
        Effect.andThen(
          authorize,
          Effect.suspend(() => {
            reserved.delete(file.blendPath);
            return startInstance(
              {
                role: "master",
                threadId,
                profile: file.profile,
                relativePath: file.relativePath,
                blendPath: file.blendPath,
                agentWorkingCopy: false,
                workspaceRoot: file.root,
                recover: recover ?? null,
              },
              file.tools,
            );
          }),
        ),
      );
      // A desktop Blender nobody could ask, or one that didn't answer in time.
      instance.desktopUnchecked = Option.isNone(probe) || probe.value._tag === "noAddon";
      return { instance, desktopUnchecked: instance.desktopUnchecked };
    }).pipe(Effect.ensuring(Effect.sync(() => reserved.delete(file.blendPath))));
    const started = yield* start;
    if (started === undefined) {
      yield* publishNow();
      return { _tag: "desktop" as const };
    }
    const instance = started.instance;
    instance.retryQuit = false;
    cancelOwedClose(instance);
    for (const known of threadMasters.values()) {
      const id = known.threadId;
      if (
        known.blendPath !== file.blendPath ||
        known.profile.id !== instance.profile.id ||
        (id !== threadId && (existing !== undefined || !known.chosen))
      ) {
        continue;
      }
      known.desktop = null;
      instance.masterThreads.add(id);
      // Granted only to the agent session that asked, while it is still the thread's.
      if (yield* sessionCurrent(id, instance.profile.id)) instance.agentThreads.add(id);
    }
    yield* maybeGrant(instance);
    yield* syncForwards(instance);
    // A session joining a master already running may hold its program's MCP.
    yield* syncProgramAgentAccess(instance);
    yield* publishNow();
    return { _tag: "hosted" as const, desktopUnchecked: instance.desktopUnchecked };
  });

  /** Why a Move can't go ahead once the desktop Blender doesn't show the file. */
  const desktopGone = (probe: Option.Option<DesktopBlender.DesktopBlenderProbe>) =>
    Option.isSome(probe) && probe.value._tag !== "noAddon"
      ? ("desktopOtherFile" as const)
      : ("desktopUnreachable" as const);

  /**
   * The preview's Move may go ahead: the desktop Blender has the file, and no hosted Blender does,
   * whose saved work the desktop Blender's save would replace. Checked again as the master opens.
   */
  // Runs in the thread's queue, inside open's span.
  const desktopMoveTarget = Effect.fnUntraced(function* (blendPath: string) {
    // By any name for the file, as joinMaster checks it.
    const claim = yield* claimedBy(blendPath);
    if (claim === "released") return yield* new HostedBlenderError({ reason: "stillSaving" });
    if (claim !== undefined) {
      return yield* new HostedBlenderError({ reason: "openInAnotherThread" });
    }
    const probe = Option.isNone(desktop)
      ? Option.none<DesktopBlender.DesktopBlenderProbe>()
      : yield* desktop.value.probe.pipe(Effect.timeoutOption(DESKTOP_PROBE_DEADLINE));
    if (
      Option.isSome(probe) &&
      probe.value._tag === "open" &&
      (yield* sameFile(probe.value.filepath, blendPath))
    ) {
      return;
    }
    return yield* new HostedBlenderError({ reason: desktopGone(probe) });
  });

  type QuitOutcome = "quit" | "refused" | "uncertain";

  /**
   * Asks Blender to quit only if it has nothing unsaved, as its own quit would check. `uncertain`
   * when it can't be asked or doesn't answer: the process is kept.
   */
  // Runs inside the master's queue.
  const quitIfClean = Effect.fnUntraced(function* (instance: Instance) {
    const control = instance.control;
    // An earlier quit still unresolved in Blender stands for this one too: it isn't asked twice.
    if (control === null || !hookSupports(instance.profile, "quit") || cancellingQuit(instance)) {
      return "uncertain" as QuitOutcome;
    }
    const request = yield* newQuit(instance, "ifClean", "settle");
    instance.asked.set(request.id, "quit");
    const ended = Deferred.await(instance.ended).pipe(Effect.as<QuitOutcome>("quit"));
    const deadline = yield* deadlineIn(quitTimeoutOf(instance), false);
    // The write is part of the attempt: a stalled socket counts against its deadline.
    const outcome = yield* control
      .write(
        quitLine(instance.profile, {
          ...request,
          deadline: deadline.until - Duration.toMillis(QUIT_ANSWER_MARGIN),
        }),
      )
      .pipe(
        Effect.andThen(
          Effect.raceFirst(
            ended,
            Deferred.await(request.settled).pipe(Effect.as<QuitOutcome>("refused")),
          ),
        ),
        Effect.timeoutOption(quitTimeoutOf(instance)),
      );
    if (Option.isSome(outcome)) {
      if (outcome.value !== "quit") {
        request.phase = "gaveUp";
        yield* stayOpen(instance);
      }
      yield* doneWaiting(instance, request);
      return outcome.value;
    }
    // No answer in time: the request may still be waiting in a busy Blender. The leave ends
    // here; the master stays unavailable until Blender drops the quit, exits, or its connection
    // closes, so a late quit can't close it under a thread that joins meanwhile.
    request.phase = "cancelling";
    yield* publishNow();
    // A stalled write must not hold the race up.
    yield* control
      .write(`${encodeQuitRequest({ type: "cancelQuit", id: request.id })}\n`)
      .pipe(Effect.forkIn(serviceScope));
    yield* Effect.raceFirst(
      Deferred.await(instance.ended),
      Effect.raceFirst(Deferred.await(request.settled), Deferred.await(control.closed)),
    ).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          if (request.phase === "cancelling") request.phase = "gaveUp";
          return stayOpen(instance);
        }),
      ),
      Effect.ensuring(doneWaiting(instance, request)),
      Effect.forkIn(serviceScope),
    );
    return "uncertain" as QuitOutcome;
  });

  /**
   * A master without a hook, closed as a settle closes it when its title says it is saved: it
   * stays, at its own prompt if it shows one, otherwise.
   */
  // Runs inside the master's queue.
  const closeIfClean = Effect.fnUntraced(function* (instance: Instance) {
    if (instance.dirty || instance.clean !== true) return "refused" as QuitOutcome;
    const deadline = yield* deadlineIn(quitTimeoutOf(instance), false);
    yield* end(instance, deadline, "settle", true);
    const gone = yield* within(Deferred.await(instance.ended), deadline);
    return Option.isSome(gone) ? ("quit" as QuitOutcome) : ("uncertain" as QuitOutcome);
  });

  /**
   * The last thread leaving a master: quits it if clean. It is kept for that thread on unsaved
   * changes, and asked again once T3 can reach it if it couldn't be asked.
   */
  // Runs in the master's queue.
  const decideQuit = Effect.fnUntraced(function* (instance: Instance, threadId: ThreadId) {
    // Blender's add-on quits if clean as it is asked; any other program is closed if known
    // clean, through its hook's close if it quits, otherwise as its ✕ closes it.
    const outcome = hasBlenderExtension(instance.profile)
      ? yield* quitIfClean(instance)
      : yield* closeIfClean(instance);
    instance.retryQuit = outcome === "uncertain";
    const known = masterOf(threadId, instance.profile.id);
    if (outcome === "quit" && known?.blendPath === instance.blendPath) dropMaster(known);
    yield* publishNow();
  });

  /** The thread leaves `known`, in the master's queue, finished even when the caller stops waiting. */
  const leave = Effect.fnUntraced(function* (known: KnownMaster) {
    const threadId = known.threadId;
    const step = inMasterQueue(known.blendPath)(
      Effect.gen(function* () {
        known.agentSession = null;
        const instance = masterInstanceOf(known);
        if (instance !== undefined) {
          yield* endProgramAccess(instance, { threadId, role: "master" });
          yield* syncProgramAgentAccess(instance);
        }
        if (instance === undefined || !instance.masterThreads.has(threadId)) {
          dropMaster(known);
          return yield* publishNow();
        }
        instance.agentThreads.delete(threadId);
        yield* syncForwards(instance);
        if (instance.masterThreads.size > 1) {
          instance.masterThreads.delete(threadId);
          dropMaster(known);
          return yield* publishNow();
        }
        yield* decideQuit(instance, threadId);
      }),
    );
    // Takes its place in the queue now, as called, and finishes even if the caller goes.
    yield* Fiber.join(yield* step.pipe(Effect.forkIn(serviceScope, { startImmediately: true })));
  });

  /** Blender that couldn't be asked to quit is asked again once T3 reaches it. */
  // Runs in the instance's run span, when its control connection comes up.
  const retryQuit = Effect.fnUntraced(function* (instance: Instance) {
    yield* inMasterQueue(instance.blendPath)(
      Effect.suspend(() => {
        const [only] = instance.masterThreads;
        return instance.retryQuit && instance.masterThreads.size === 1 && only !== undefined
          ? decideQuit(instance, only)
          : Effect.void;
      }),
    );
  });

  const releaseMaster: HostedBlender["Service"]["releaseMaster"] = Effect.fn(
    "HostedBlender.releaseMaster",
  )(function* (threadId) {
    yield* inThreadQueue(threadId)(Effect.forEach(mastersOf(threadId), leave, { discard: true }));
  });

  const knownMaster = (threadId: ThreadId, profileId: string = BLENDER_PROFILE_ID) => {
    const known = masterOf(threadId, profileId);
    return known === undefined
      ? Effect.fail(new HostedBlenderError({ reason: "noMaster" }))
      : Effect.succeed(known);
  };

  const knowMaster: HostedBlender["Service"]["knowMaster"] = Effect.fn("HostedBlender.knowMaster")(
    function* ({ threadId, relativePath }, options) {
      yield* Effect.annotateCurrentSpan({ threadId });
      yield* afterSalvage;
      const file = yield* checkedBlend(threadId, relativePath, options?.profile ?? BLENDER_PROFILE);
      yield* knowMasterFile(threadId, file);
    },
  );

  /** The master a working copy was made from, known but not chosen, as `knowMaster` says. */
  const knowMasterFile = Effect.fnUntraced(function* (
    threadId: ThreadId,
    file: {
      readonly relativePath: string;
      readonly blendPath: string;
      readonly profile: HostedProgramProfile;
    },
  ) {
    yield* inThreadQueue(threadId)(
      Effect.suspend(() => {
        const previous = masterOf(threadId, file.profile.id);
        // A master the person or an agent chose stays; switching is an open's.
        if (previous?.blendPath === file.blendPath || previous?.chosen === true) {
          return Effect.void;
        }
        heldStale = true;
        setMaster({
          threadId,
          blendPath: file.blendPath,
          relativePath: file.relativePath,
          desktop: null,
          desktopDirty: false,
          desktopPath: null,
          agentSession: null,
          chosen: false,
          profile: file.profile,
        });
        return publishNow();
      }),
    );
    yield* checkMasters(file.blendPath).pipe(Effect.forkIn(serviceScope));
  });

  const reopenMaster: HostedBlender["Service"]["reopenMaster"] = Effect.fn(
    "HostedBlender.reopenMaster",
  )(function* (threadId, profileId) {
    const known = yield* knownMaster(threadId, profileId);
    yield* openMaster({ threadId, relativePath: known.relativePath }, { profile: known.profile });
  });

  /** What the desktop Blender has now, for every thread that chose this master. */
  // Runs in the master's queue, inside moveIntoT3's span.
  const recheckDesktop = Effect.fnUntraced(function* (blendPath: string) {
    if (Option.isNone(desktop)) return undefined;
    const probe = yield* desktop.value.probe.pipe(Effect.timeoutOption(DESKTOP_PROBE_DEADLINE));
    const open =
      Option.isSome(probe) &&
      probe.value._tag === "open" &&
      (yield* sameFile(probe.value.filepath, blendPath))
        ? probe.value
        : undefined;
    // Its path and unsaved changes go together, and both go when it no longer has the file.
    for (const known of threadMasters.values()) {
      if (known.blendPath !== blendPath) continue;
      known.desktop =
        open !== undefined
          ? "open"
          : Option.isSome(probe) && probe.value._tag === "noAddon"
            ? "noAddon"
            : null;
      known.desktopPath = open?.filepath ?? null;
      known.desktopDirty = open?.dirty ?? false;
    }
    yield* publishNow();
    return open;
  });

  const moveIntoT3: HostedBlender["Service"]["moveIntoT3"] = Effect.fn("HostedBlender.moveIntoT3")(
    function* ({ threadId, relativePath }) {
      yield* Effect.annotateCurrentSpan({ threadId });
      const known = yield* knownMaster(threadId);
      // The user clicked Move for the master they saw; a different one since is refused.
      if (known.relativePath !== relativePath) {
        return yield* new HostedBlenderError({ reason: "masterChanged" });
      }
      if (Option.isNone(desktop)) {
        return yield* new HostedBlenderError({ reason: "desktopUnreachable" });
      }
      const blendPath = known.blendPath;
      yield* inMasterQueue(blendPath)(
        Effect.gen(function* () {
          // Checked in its turn: a leave queued first may have dropped the thread's choice.
          const current = masterOf(threadId);
          if (current !== known || current.relativePath !== relativePath) {
            return yield* new HostedBlenderError({ reason: "masterChanged" });
          }
          // What the desktop Blender has right now, not what T3 saw when it offered the move.
          const open = yield* recheckDesktop(blendPath);
          if (open === undefined) {
            return yield* new HostedBlenderError({
              reason: known.desktop === "noAddon" ? "desktopUnreachable" : "desktopOtherFile",
            });
          }
          // Blender saves by replacing the entry it opened, so under another name for the
          // master, a symlink included, its save would land beside the master rather than in
          // it. The entry is its folder, resolved, and its own name, not resolved.
          const target = path.join(
            yield* realPathOr(path.dirname(open.filepath)),
            path.basename(open.filepath),
          );
          if (target !== blendPath) {
            return yield* new HostedBlenderError({ reason: "desktopAlias" });
          }
          yield* desktop.value.saveAndQuit(target).pipe(
            Effect.tapError(() => recheckDesktop(blendPath)),
            Effect.mapError(
              (error) =>
                new HostedBlenderError({
                  reason:
                    error.reason === "otherFile"
                      ? "desktopOtherFile"
                      : error.reason === "didNotQuit"
                        ? "desktopDidNotQuit"
                        : "desktopUnreachable",
                }),
            ),
          );
          for (const other of threadMasters.values()) {
            if (other.blendPath !== blendPath) continue;
            other.desktop = null;
            other.desktopPath = null;
            other.desktopDirty = false;
          }
          // Handed off: what's at the master's name now is the file Blender saved.
          const saved = yield* fileSystem.stat(blendPath).pipe(Effect.option);
          if (Option.isNone(saved) || saved.value.type !== "File") {
            yield* publishNow();
            return yield* new HostedBlenderError({ reason: "desktopDidNotQuit" });
          }
          // Published first, so a hosted open that fails leaves the pane offering to try again.
          yield* publishNow();
          // The threads that still chose this master go with it, the mover first if it did.
          const mover = masterOf(threadId);
          if (mover?.blendPath === blendPath) mover.chosen = true;
          const movers = [...threadMasters.values()]
            .filter(
              (other) =>
                other.blendPath === blendPath &&
                other.chosen &&
                other.profile.id === BLENDER_PROFILE_ID,
            )
            .toSorted((a) => (a.threadId === threadId ? -1 : 0));
          const first = movers[0];
          if (first === undefined) return;
          const file = yield* checkedBlend(first.threadId, first.relativePath, BLENDER_PROFILE);
          const opened = yield* joinMaster(first.threadId, file);
          if (opened._tag === "desktop") {
            return yield* new HostedBlenderError({ reason: "desktopDidNotQuit" });
          }
        }),
      );
    },
    // Moving was agreed as the exception: the desktop Blender's memory only moves across.
    Effect.provideService(MemoryCheck, "skip"),
  );

  /** The thread as T3 knows it; none when the lookup failed, null when there is no such thread. */
  const threadLookup = (threadId: ThreadId) =>
    ThreadManagementService.ThreadManagementService.pipe(
      Effect.flatMap((threads) => threads.getThreadShell(threadId)),
      Effect.asSome,
      Effect.orElseSucceed(() => Option.none()),
      Effect.provideContext(lookupContext),
    );

  /** Moves one live copy out of the project into T3's state; runs under its copy's lock. */
  const holdCopy = Effect.fnUntraced(function* (id: string, record: WorkingCopyRecord) {
    // A newer save an earlier hold set aside goes back first, once its place is free.
    if (record.aside !== undefined) {
      if ((yield* restoreAside(record)) === "setAside") return yield* noteSetAside(id, record);
      yield* writeWorkingCopy(liveRecord(record));
    }
    const why = yield* notOwnCopy(record);
    // Gone from the project already: nothing is left to hold.
    if (why === "missing") {
      return (yield* filesReachable(record)) ? yield* dropWorkingCopy(id) : undefined;
    }
    if (why !== null) {
      leftInProject.set(id, { at: yield* Clock.currentTimeMillis, setAside: false });
      heldStale = true;
      return yield* Effect.logWarning(
        "left a hosted Blender working copy in the project: T3 can't be sure it is its own",
        { path: record.path, why },
      );
    }
    // A Blender has it open, or one released at shutdown may still be writing it. Every open
    // of a recorded copy takes the same lock, so none starts on it while this moves it.
    if ((yield* claimedBy(record.path)) !== undefined) return;
    const shell = Option.getOrNull(yield* threadLookup(record.threadId));
    const info = yield* fileSystem.stat(record.path);
    // Held on the project's own drive, in its workspace, whenever the workspace is known and
    // its held folder stays inside it.
    const known = workspaceRootOf(record);
    const root = known !== null && (yield* heldFolderInside(known)) ? known : null;
    let holding: WorkingCopyRecord = {
      ...liveRecord(record),
      state: "holding",
      heldAt: yield* Clock.currentTimeMillis,
      masterRevision: yield* readFileRevision(record.master),
      bytes: Number(info.size),
      threadTitle: shell?.title ?? "",
      ...(root === null ? {} : { heldFile: path.join(root, HELD_FOLDER, id, "copy.blend") }),
    };
    const stayLive = writeWorkingCopy(liveRecord(record));
    yield* writeWorkingCopy(holding);
    yield* holdGate(record.path);
    if (!(yield* threadFinished(record.threadId))) return yield* stayLive;
    if (root !== null) {
      yield* prepareHeldFolder(root, payloadOf(id, holding)).pipe(Effect.tapError(() => stayLive));
    }
    // One rename on the same drive, which nothing saved meanwhile can slip past.
    let bytes = yield* renameOut(record.path, payloadOf(id, holding)).pipe(
      Effect.tapError(() => stayLive),
    );
    if (bytes === null) {
      // Across drives (a master reached through a mount): copied into T3's own state instead.
      yield* removeHeldFile(id, holding);
      const { heldFile: _, ...inState } = holding;
      holding = inState;
      yield* writeWorkingCopy(holding);
      const copied = yield* copyOut(record.path, heldFileOf(id)).pipe(
        Effect.tapError(() => stayLive),
      );
      // The copy-out can take a while: a thread made active meanwhile keeps its copy in the project.
      if (copied === null || !(yield* threadFinished(record.threadId))) {
        yield* removeHeldFile(id, holding);
        return yield* stayLive;
      }
      // Named before the file is set aside, so only that file is ever put back from there.
      const aside = asideOf(record.path);
      yield* writeWorkingCopy({ ...holding, aside });
      const taken = yield* takeCopied(record.path, copied);
      if (taken !== "taken") {
        // A newer save came in as it was copied: that stays in the project, and nothing is held.
        yield* removeHeldFile(id, holding);
        if (taken === "setAside") {
          yield* writeWorkingCopy({ ...liveRecord(record), aside });
          yield* noteSetAside(id, record);
        } else {
          yield* stayLive;
        }
        return;
      }
      bytes = copied.size;
    }
    yield* removeBackups(record);
    leftInProject.delete(id);
    yield* writeWorkingCopy({ ...holding, bytes, state: "held" });
  });

  /** Removes a live copy whose thread is gone from the project, if it is provably T3's. */
  const deleteFromProject = Effect.fnUntraced(function* (id: string, record: WorkingCopyRecord) {
    if ((yield* claimedBy(record.path)) !== undefined) return;
    const why = yield* notOwnCopy(record);
    if (why === null) {
      yield* fileSystem.remove(record.path);
      yield* removeBackups(record);
    } else if (why !== "missing") {
      yield* Effect.logWarning(
        "left a deleted thread's hosted Blender working copy: T3 can't be sure it is its own",
        { path: record.path, why },
      );
    }
    yield* dropWorkingCopy(id);
  });

  const logHeldFailure = (cause: unknown) =>
    Effect.logWarning("couldn't move a hosted Blender working copy", { cause });

  /** Runs `act` on the copy's current record under its lock, so a move under way finishes first. */
  const onCopy = <A, E, R>(
    id: string,
    act: (record: WorkingCopyRecord) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A | undefined, E | PlatformError, R> =>
    Effect.suspend(() => {
      const found = workingCopies.get(id);
      if (found === undefined) return Effect.undefined;
      return copyLocks.withLock(
        found.path,
        Effect.suspend(() => {
          const record = workingCopies.get(id);
          // Nothing is mid-move under the lock: a state left between two is a write that failed.
          return record === undefined
            ? Effect.undefined
            : settleMove(id, record).pipe(
                Effect.flatMap((settled) => (settled === null ? Effect.undefined : act(settled))),
              );
        }),
      );
    });

  /** The thread finished, and its Blender with it: its copies leave the project. */
  const holdFinished = Effect.fnUntraced(function* (threadId: ThreadId) {
    yield* afterSalvage;
    const live = [...workingCopies].filter(
      ([, record]) => record.threadId === threadId && record.state === "live",
    );
    if (live.length === 0 || workingOf(threadId).length > 0) return;
    if (!(yield* threadFinished(threadId))) return;
    yield* Effect.forEach(live, ([id]) =>
      onCopy(id, (record) =>
        // A Blender started meanwhile has its copy open again.
        record.state !== "live" || workingOf(threadId).length > 0
          ? Effect.void
          : holdCopy(id, record),
      ).pipe(Effect.catch(logHeldFailure)),
    );
    yield* publishNow();
  });

  /** Checks whether held copies' masters (or `master`'s) changed on disk since they were held. */
  const checkMasters = Effect.fn("HostedBlender.checkHeldMasters")(function* (master?: string) {
    const revisions = new Map<string, string | null>();
    let changed = false;
    for (const [id, record] of workingCopies) {
      if (record.state !== "held" || (master !== undefined && record.master !== master)) continue;
      if (!revisions.has(record.master)) {
        revisions.set(record.master, yield* readFileRevision(record.master));
      }
      const now = revisions.get(record.master) ?? null;
      const behind = now !== null && now !== record.masterRevision;
      if (behind === behindMaster.has(id)) continue;
      changed = true;
      heldStale = true;
      if (behind) behindMaster.add(id);
      else behindMaster.delete(id);
    }
    if (changed) yield* publishNow();
  });

  /**
   * At start and once a day: interrupted moves are finished, copies of finished threads held,
   * of deleted threads deleted, and held copies past the limit or of deleted threads removed.
   * Each copy under its own lock, so one large move holds up no other copy.
   */
  const sweepWorkingCopies = Effect.fn("HostedBlender.sweepWorkingCopies")(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const id of Array.from(workingCopies.keys())) {
      yield* onCopy(id, (record) =>
        Effect.gen(function* () {
          const lookup = yield* threadLookup(record.threadId);
          // Unknown for now: the next pass looks again.
          if (Option.isNone(lookup)) return;
          const shell = lookup.value;
          const gone = shell === null || shell.deletedAt !== null;
          if (record.state === "held") {
            // A payload removed (with its workspace's files) leaves nothing to keep.
            if (
              gone ||
              now >= heldExpiry(record) ||
              (!(yield* fileSystem.exists(payloadOf(id, record))) &&
                (yield* filesReachable(record)))
            ) {
              yield* dropWorkingCopy(id);
            }
            return;
          }
          if (gone) return yield* deleteFromProject(id, record);
          if (
            (shell.archivedAt !== null || shell.settledOverride === "settled") &&
            workingOf(record.threadId).length === 0
          ) {
            yield* holdCopy(id, record);
          }
        }),
      ).pipe(Effect.catch(logHeldFailure));
    }
    yield* checkMasters();
    yield* publishNow();
  });

  const makeWorkingCopy: HostedBlender["Service"]["makeWorkingCopy"] = Effect.fn(
    "HostedBlender.makeWorkingCopy",
  )(function* ({ threadId, master, path: copyPath, relativePath, profile }) {
    yield* afterSalvage;
    yield* besideMaster(copyPath, master);
    knownProfiles.set(profile.id, profile);
    const id = workingCopyId(threadId, copyPath);
    return yield* copyLocks.withLock(
      copyPath,
      Effect.gen(function* () {
        const recorded = workingCopies.get(id);
        // Another program's copy, or a copy of another master, by this name is never taken.
        if (
          recorded !== undefined &&
          (recorded.profile !== profile.id || recorded.master !== master)
        ) {
          return yield* new HostedBlenderError({ reason: "copyNotSeparate" });
        }
        // A held copy is put back, never made again beside it: its place stays free for it.
        if ((recorded?.state ?? "live") !== "live") return false;
        // Read before the copy, so a change to the master meanwhile still counts at copy-back.
        const copiedFrom = yield* readFileRevision(master);
        const created = yield* withFiles(WorkingCopies.createWorkingCopy(master, copyPath)).pipe(
          Effect.mapError(
            (failure) =>
              new HostedBlenderError({
                reason: failure.reason === "notSeparate" ? "copyNotSeparate" : "copyFailed",
              }),
          ),
        );
        // Only a copy T3 made is ever held, deleted or copied back; one there may be the person's.
        if (created) {
          yield* writeWorkingCopy({
            ...(workingCopies.get(id) ?? {
              profile: profile.id,
              threadId,
              master,
              path: copyPath,
              relativePath,
              state: "live",
            }),
            copiedFrom,
          }).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("couldn't record a hosted Blender working copy", { cause }),
            ),
          );
        }
        return created;
      }),
    );
  });

  /**
   * A copy is only ever made or put back in its master's own folder: a profile stored before T3
   * took only a plain name for its copies may still name another.
   */
  const besideMaster = (copyPath: string, master: string) =>
    path.dirname(copyPath) === path.dirname(master)
      ? Effect.void
      : Effect.fail(new HostedBlenderError({ reason: "notInWorkspace" }));

  /** Puts a held copy back; runs under its copy's lock. Null when it isn't held. */
  const putBack = Effect.fnUntraced(
    function* (id: string, found: WorkingCopyRecord) {
      const record = yield* settleMove(id, found);
      if (record?.state !== "held") return null;
      yield* besideMaster(record.path, record.master);
      if (Option.isSome(yield* fileSystem.lstat(record.path).pipe(Effect.option))) {
        return yield* new HostedBlenderError({ reason: "heldCopyInTheWay" });
      }
      const revision = yield* readFileRevision(record.master);
      yield* writeWorkingCopy({ ...record, state: "returning" });
      const held = payloadOf(id, record);
      // On the project's drive it goes back by a link or a rename, as it left: nothing is copied.
      const moved = yield* (
        record.heldFile === undefined
          ? copyHeldBack(held, record.path)
          : linkBack(held, record.path)
      ).pipe(Effect.orElseSucceed(() => "incomplete" as const));
      if (moved !== "published") {
        yield* writeWorkingCopy(record);
        return yield* new HostedBlenderError({
          reason: moved === "inTheWay" ? "heldCopyInTheWay" : "restoreFailed",
        });
      }
      // Returning until the held name is gone; one that can't be removed is tried again next time.
      yield* removeHeldFile(id, record);
      yield* writeWorkingCopy(liveRecord(record));
      behindMaster.delete(id);
      heldStale = true;
      yield* publishNow();
      return { masterChanged: revision !== null && revision !== record.masterRevision };
    },
    Effect.catchIf(
      (error) => !isHostedBlenderError(error),
      (cause) =>
        Effect.logWarning("couldn't put back a hosted Blender working copy", { cause }).pipe(
          Effect.andThen(Effect.fail(new HostedBlenderError({ reason: "restoreFailed" }))),
        ),
    ),
  );

  /** A launch refused anyway leaves a held copy held: only one that can start takes it back. */
  const launchPreflight = Effect.fnUntraced(function* (
    threadId: ThreadId,
    copyPath: string,
    profileId: string,
  ) {
    yield* toolsFor(profileNamed(profileId) ?? BLENDER_PROFILE);
    const running = instanceFor(threadId, undefined, profileId);
    if (running !== undefined && running.threadId === threadId && running.blendPath !== copyPath) {
      return yield* new HostedBlenderError({ reason: "otherFileOpen" });
    }
  });

  const putBackHeld: HostedBlender["Service"]["putBackHeld"] = Effect.fn(
    "HostedBlender.putBackHeld",
  )(function* ({ threadId, path: copyPath }) {
    return yield* putBackOwned(threadId, copyPath);
  });

  /**
   * Puts the thread's held copy at `copyPath` back. With `owner`, only that program's copy of that
   * master: another's is refused under the copy's lock, before anything moves.
   */
  const putBackOwned = Effect.fnUntraced(function* (
    threadId: ThreadId,
    copyPath: string,
    owner?: { readonly profile: string; readonly master: string },
  ) {
    yield* afterSalvage;
    const id = workingCopyId(threadId, copyPath);
    return (
      (yield* onCopy(id, (record) =>
        owner !== undefined && (record.profile !== owner.profile || record.master !== owner.master)
          ? Effect.fail(new HostedBlenderError({ reason: "copyNotSeparate" }))
          : record.state === "held"
            ? launchPreflight(threadId, copyPath, record.profile).pipe(
                Effect.andThen(putBack(id, record)),
              )
            : putBack(id, record),
      ).pipe(
        Effect.catchIf(
          (error) => !isHostedBlenderError(error),
          () => Effect.fail(new HostedBlenderError({ reason: "restoreFailed" })),
        ),
      )) ?? null
    );
  });

  /**
   * Runs an open of the workspace file `relativePath` under the lock of any working copy T3
   * recorded at that place: a move under way finishes first, and a held copy of the thread's
   * goes back before the open. Files T3 never recorded open as before, with no lookup.
   */
  const openingCopy = Effect.fnUntraced(function* <A, E, R>(
    threadId: ThreadId,
    relativePath: string,
    /** The program opening it: a copy recorded for another opens only in its own. */
    profileId: string,
    opening: Effect.Effect<A, E, R>,
  ) {
    const name = path.basename(relativePath);
    if (![...workingCopies.values()].some((record) => path.basename(record.path) === name)) {
      return yield* opening;
    }
    const root = yield* threadRoot(threadId);
    if (root === undefined) return yield* opening;
    const wanted = path.resolve(yield* realPathOr(root), relativePath);
    const copyPath = path.join(yield* realPathOr(path.dirname(wanted)), name);
    return yield* copyLocks.withLock(
      copyPath,
      Effect.gen(function* () {
        const id = workingCopyId(threadId, copyPath);
        const record = workingCopies.get(id);
        // Checked before the copy is put back or any master changes.
        if (
          [...workingCopies.values()].some(
            (copy) => copy.path === copyPath && copy.profile !== profileId,
          )
        ) {
          return yield* new HostedBlenderError({ reason: "copyNotSeparate" });
        }
        if (record !== undefined) {
          yield* launchPreflight(threadId, copyPath, record.profile);
          yield* putBack(id, record);
        }
        // Any recorded copy at that name, before its name is followed: one replaced by a link
        // would open its master as if it were the copy.
        const recorded = [...workingCopies.values()].find((copy) => copy.path === copyPath);
        // One that is gone is the open's to report, as for any file that is gone.
        const there = Option.isSome(yield* fileSystem.lstat(copyPath).pipe(Effect.option));
        if (recorded !== undefined && there) {
          const profile = profileNamed(recorded.profile) ?? BLENDER_PROFILE;
          const masters = yield* withFiles(
            WorkingCopies.namedCopyMasters(
              copyPath,
              profile,
              WorkingCopies.threadTag(recorded.threadId),
            ),
          );
          yield* withFiles(
            WorkingCopies.assertSeparateCopy(copyPath, [...masters, recorded.master]),
          ).pipe(Effect.mapError(() => new HostedBlenderError({ reason: "copyNotSeparate" })));
        }
        return yield* opening;
      }),
    );
  });

  const heldWorkingCopies: HostedBlender["Service"]["heldWorkingCopies"] = (threadId) =>
    Effect.sync(() =>
      [...workingCopies.values()]
        .filter((record) => record.threadId === threadId && record.state === "held")
        .map((record) => record.path),
    );

  const heldCopies: HostedBlender["Service"]["heldCopies"] = SubscriptionRef.changes(heldList).pipe(
    // Opening the list is a moment to look at the masters, which nothing watches for this.
    Stream.onStart(
      afterSalvage.pipe(
        Effect.andThen(checkMasters().pipe(Effect.forkIn(serviceScope))),
        Effect.asVoid,
      ),
    ),
    Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
  );

  /** The copy as the person saw it: one held again since is another hold, left alone. */
  const asSeen = (record: WorkingCopyRecord, heldAt: number) =>
    record.state === "held" && record.heldAt === heldAt;

  const deleteHeld: HostedBlender["Service"]["deleteHeld"] = Effect.fn("HostedBlender.deleteHeld")(
    function* (copies) {
      yield* afterSalvage;
      const failed = yield* Effect.forEach(copies, ({ id, heldAt }) =>
        onCopy(id, (record) => (asSeen(record, heldAt) ? dropWorkingCopy(id) : Effect.void)).pipe(
          Effect.as(false),
          Effect.catch((cause) => logHeldFailure(cause).pipe(Effect.as(true))),
        ),
      );
      yield* publishNow();
      if (failed.some(Boolean)) {
        return yield* new HostedBlenderError({ reason: "heldCopyNotDeleted" });
      }
    },
  );

  const keepHeld: HostedBlender["Service"]["keepHeld"] = Effect.fn("HostedBlender.keepHeld")(
    function* (copies) {
      yield* afterSalvage;
      const failed = yield* Effect.forEach(copies, ({ id, heldAt }) =>
        onCopy(id, (record) =>
          asSeen(record, heldAt) ? writeWorkingCopy({ ...record, kept: true }) : Effect.void,
        ).pipe(
          Effect.as(false),
          Effect.catch((cause) => logHeldFailure(cause).pipe(Effect.as(true))),
        ),
      );
      yield* publishNow();
      if (failed.some(Boolean)) {
        return yield* new HostedBlenderError({ reason: "heldCopyNotKept" });
      }
    },
  );

  // Once salvage has said which files a Blender released at shutdown still writes.
  yield* afterSalvage.pipe(
    Effect.andThen(sweepWorkingCopies().pipe(Effect.repeat(Schedule.spaced(Duration.days(1))))),
    Effect.forkIn(serviceScope),
  );
  yield* Stream.fromQueue(sweepRequests).pipe(
    Stream.runForEach(() => sweepWorkingCopies()),
    Effect.forkIn(serviceScope),
  );

  const copyBack: HostedBlender["Service"]["copyBack"] = Effect.fn("HostedBlender.copyBack")(
    function* ({ threadId, masterRevision, copy, profile = BLENDER_PROFILE_ID }) {
      yield* Effect.annotateCurrentSpan({ threadId, profile });
      yield* afterSalvage;
      // The working copy the thread opened last in the named program, running or not, and only
      // that one: a request naming one program never copies another's back.
      const slot = programSlot(threadId, profile);
      const id = selectedCopies.get(slot);
      const selected = id === undefined ? undefined : workingCopies.get(id);
      if (id === undefined || selected === undefined) {
        return yield* new HostedBlenderError({ reason: "noWorkingCopy" });
      }
      // The person chose this copy's copy-back, and answered about it: another is never taken.
      if (copy !== id) return yield* new HostedBlenderError({ reason: "copyNotCurrent" });
      const agreed = masterRevision;
      return yield* inMasterQueue(selected.master)(
        copyLocks.withLock(
          selected.path,
          Effect.scoped(
            Effect.gen(function* () {
              const record = workingCopies.get(id);
              if (record?.state !== "live" || record.master !== selected.master) {
                return yield* new HostedBlenderError({ reason: "noWorkingCopy" });
              }
              if (record.profile !== profile) {
                return yield* new HostedBlenderError({ reason: "copyNotCurrent" });
              }
              const changed = (now: string) =>
                now !== record.copiedFrom && now !== agreed
                  ? {
                      status: "masterChanged" as const,
                      masterRevision: now,
                      copy: id,
                      master: path.relative(
                        workspaceRootOf(record) ?? path.dirname(record.master),
                        record.master,
                      ),
                    }
                  : null;
              yield* refuseUnsavedCopy(record);
              yield* refuseOpenMaster(record);
              const before = changed(yield* masterRevisionOf(record.master));
              if (before !== null) return before;
              // Read through the copy itself, never a link it has become, and a save of it while
              // it is staged would install its previous version.
              const opened = yield* openMediaFile(record.path).pipe(
                Effect.mapError(() => new HostedBlenderError({ reason: "copyFailed" })),
              );
              if (opened === null) {
                return yield* new HostedBlenderError({ reason: "copyNotSeparate" });
              }
              const source = mediaFileRevision(opened.info);
              const staged = yield* WorkingCopies.stageBesideMaster(opened, record.master).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
                Effect.mapError(() => new HostedBlenderError({ reason: "copyFailed" })),
              );
              const stagedRevision = yield* readFileRevision(staged);
              // Checked again as it is replaced: no hosted program claims a file meanwhile.
              const answer = yield* claimLock.withPermits(1)(
                Effect.gen(function* () {
                  if (selectedCopies.get(slot) !== id) {
                    return yield* new HostedBlenderError({ reason: "copyNotCurrent" });
                  }
                  yield* refuseUnsavedCopy(record);
                  if ((yield* readOwnFileRevision(record.path)) !== source) {
                    return yield* new HostedBlenderError({ reason: "copyChanged" });
                  }
                  if ((yield* claimedBy(record.master)) !== undefined) {
                    return yield* new HostedBlenderError({ reason: "masterOpen" });
                  }
                  const now = changed(yield* masterRevisionOf(record.master));
                  if (now !== null) return now;
                  yield* fileSystem
                    .rename(staged, record.master)
                    .pipe(Effect.mapError(() => new HostedBlenderError({ reason: "copyFailed" })));
                  return null;
                }),
              );
              if (answer !== null) return answer;
              // Only the file T3 put there counts as the copy's: a save landing straight after
              // the rename leaves no revision, so the next copy-back asks first.
              const installed = yield* readFileRevision(record.master);
              const ours =
                installed !== null &&
                stagedRevision !== null &&
                sameContents(installed, stagedRevision);
              // The master was replaced whatever follows: a record that can't be written only
              // means the next copy-back asks first.
              yield* writeWorkingCopy({ ...record, copiedFrom: ours ? installed : null }).pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("copied back, but couldn't record the master's revision", {
                    cause,
                  }),
                ),
              );
              yield* checkMasters(record.master).pipe(Effect.forkIn(serviceScope));
              return { status: "copied" as const };
            }),
          ),
        ),
      );
    },
  );

  /**
   * The working copy as saved is all copy-back takes. Blender's add-on and a hook that reports
   * state say which file is open and whether it is saved: unsaved work, a save under way, or
   * nothing said yet each wait. A program without either may have anything open (another tab,
   * a renamed document, the master itself), so copy-back waits until the thread runs none of it.
   */
  const refuseUnsavedCopy = Effect.fnUntraced(function* (record: WorkingCopyRecord) {
    const profile = profileNamed(record.profile);
    if (profile === null || !(hasBlenderExtension(profile) || hookSupports(profile, "state"))) {
      const open = [...instances.values()].find(
        (instance) =>
          instance.blendPath === record.path ||
          instance.openRealPath === record.path ||
          (instance.profile.id === record.profile &&
            (instance.threadId === record.threadId ||
              instance.sharers.has(record.threadId) ||
              instance.masterThreads.has(record.threadId))),
      );
      if (open === undefined) return;
      return yield* new HostedBlenderError({ reason: "programOpen", program: open.profile.name });
    }
    const running = [...instances.values()].find(
      (instance) => instance.blendPath === record.path || instance.openRealPath === record.path,
    );
    if (running === undefined) return;
    if (running.dirty || running.pendingSave !== null || quitLive(running.quit)) {
      return yield* new HostedBlenderError({ reason: "copyUnsaved" });
    }
    // Blender's add-on, as before; another hook only on its word since this launch, while it is
    // connected: a title marker or a path it named before going quiet says nothing now.
    const shown = hasBlenderExtension(running.profile)
      ? (running.openFile === undefined ? running.blendPath : running.openRealPath) === record.path
      : running.stateReported &&
        running.openFile !== undefined &&
        running.openRealPath === record.path;
    if (running.status !== "running" || running.clean !== true || !shown) {
      return yield* new HostedBlenderError({ reason: "copyUnsavedUnknown" });
    }
  });

  /** Revisions of the same file with the same size and modification time: its contents. */
  const sameContents = (a: string, b: string) =>
    a.split(":").slice(0, 4).join(":") === b.split(":").slice(0, 4).join(":");

  const masterRevisionOf = (master: string) =>
    readFileRevision(master).pipe(
      Effect.filterOrFail(
        (revision): revision is string => revision !== null,
        () => new HostedBlenderError({ reason: "fileNotFound" }),
      ),
    );

  /** A hosted program or the desktop Blender with the master open would save over a copy-back. */
  const refuseOpenMaster = Effect.fnUntraced(function* (record: WorkingCopyRecord) {
    if ((yield* claimedBy(record.master)) !== undefined) {
      return yield* new HostedBlenderError({ reason: "masterOpen" });
    }
    const profile = profileNamed(record.profile);
    if (profile === null || !hasBlenderExtension(profile) || Option.isNone(desktop)) return;
    const probe = yield* desktop.value.probe.pipe(Effect.timeoutOption(DESKTOP_PROBE_DEADLINE));
    if (
      Option.isSome(probe) &&
      probe.value._tag === "open" &&
      (yield* sameFile(probe.value.filepath, record.master))
    ) {
      return yield* new HostedBlenderError({ reason: "masterOpen" });
    }
  });

  const masterState: HostedBlender["Service"]["masterState"] = (
    threadId,
    profileId = BLENDER_PROFILE_ID,
  ) =>
    SubscriptionRef.changes(masterStates).pipe(
      Stream.map(
        (all): HostedBlenderMasterState =>
          all.get(programSlot(threadId, profileId)) ?? { status: "none" },
      ),
      Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
    );

  const joinsRunning: HostedBlender["Service"]["joinsRunning"] = Effect.fn(
    "HostedBlender.joinsRunning",
  )(function* (input) {
    const file = yield* checkedBlend(input.threadId, input.relativePath, input.profile).pipe(
      Effect.option,
    );
    if (Option.isNone(file)) return false;
    const { blendPath } = file.value;
    if (input.role === "master") {
      return instances.get(masterKey(blendPath))?.profile.id === input.profile.id;
    }
    return [...instances.values()].some(
      (instance) =>
        instance.role === "working" &&
        instance.shareable &&
        instance.profile.id === input.profile.id &&
        instance.blendPath === blendPath,
    );
  });

  return HostedBlender.of({
    joinsRunning,
    endedThreads: Stream.fromPubSub(endedThreads),
    endedMark: Effect.sync(() => endings),
    openMaster,
    reopenMaster,
    knowMaster,
    releaseMaster,
    moveIntoT3,
    masterState,
    open,
    copyBack,
    agentListener,
    agentGrant,
    programGrant,
    withProgramAgentLock: Effect.fn("HostedBlender.withProgramAgentLock")(function* <A, E>(
      target: ProgramTarget,
      effect: Effect.Effect<A, E>,
    ) {
      const instance = programFor(target);
      return yield* instance === undefined ? effect : withAgentLock(instance, effect);
    }),
    quit,
    reopen,
    dismiss,
    keptCopies,
    closeOnSettle,
    forgetThread,
    makeWorkingCopy,
    putBackHeld,
    heldWorkingCopies,
    heldCopies,
    deleteHeld,
    keepHeld,
    threadState,
    attachViewer,
    runningBlenders,
    captureView,
    screenshot,
    input,
    programs,
    keptPrograms,
    findHits,
    setView,
    setTimeline,
  });
});

export const layer = Layer.effect(HostedBlender, make);
