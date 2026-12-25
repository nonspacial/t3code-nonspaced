import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  HostedProgramError,
  type HostedBlenderReloadBlocker,
  type HostedBlenderRole,
} from "@t3tools/contracts/hostedBlender";
import { type HostedProgramProfile } from "@t3tools/contracts/hostedProgram";
import type * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import type * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import type * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import type * as Semaphore from "effect/Semaphore";
import type * as SubscriptionRef from "effect/SubscriptionRef";

import type { SessionControl } from "../preview/SessionControl.ts";
import type { AgentListenerState } from "./agentListenerWait.ts";
import type { BitrateControl } from "./Bitrate.ts";
import type { ControlConnection, SaveReply } from "./ControlSave.ts";
import { type HookAsk, hookSupports, type ProgramHook } from "./controlHook.ts";
import type { HeldInput } from "./HeldInput.ts";
import type { HelperCommand, HelperWindow } from "./HelperProtocol.ts";
import type {
  AgentAccessEnded,
  ProgramViewerOutput,
  ProgramFrame,
  ProgramTest,
} from "./HostedProgram.ts";
import type { BlenderExit, EndFile, RestoreState, Unsaved } from "./Recovery.ts";
import type { ViewerFlow } from "./ViewerFlow.ts";
import { isWineDesktopTitle } from "./wineDesktop.ts";

/** A thread's master file in one program: its checked real path, and what T3 last saw of it. */
export interface KnownMaster {
  readonly threadId: ThreadId;
  readonly filePath: string;
  readonly relativePath: string;
  desktop: "open" | "noAddon" | null;
  desktopDirty: boolean;
  /** The desktop Blender's own path for the file, which may be another link to it. */
  desktopPath: string | null;
  /**
   * The provider session whose agent copies back through it, while that stays current. With
   * `shown`, the only reasons the thread keeps its master program running.
   */
  agentSession: string | null;
  /** The person opened it in the pane, and hasn't switched away or quit it since. */
  shown: boolean;
  /**
   * Opened by the person or an agent. Only known (its working copy was made from it), a
   * master is never joined to, nor moved with, a master Blender another thread starts.
   */
  chosen: boolean;
  /** The program its working copy opens in, which opens the master too. */
  profile: HostedProgramProfile;
}

/** A file a thread may open in a profile, checked, and the helper and program its launch runs. */
export interface CheckedFile {
  readonly tools: { readonly helper: string; readonly program: string };
  readonly profile: HostedProgramProfile;
  readonly relativePath: string;
  /** Its real path, or "" for an empty start. */
  readonly filePath: string;
  /** The workspace's real root. */
  readonly root: string;
}

/** A start that shows nothing by then has failed (a broken file, no encoder). */
export const START_TIMEOUT = Duration.seconds(90);

export interface ViewerEntry {
  readonly id: string;
  readonly canOperate: boolean;
  readonly queue: Queue.Queue<ProgramViewerOutput>;
  flow: ViewerFlow;
  size: { readonly width: number; readonly height: number } | null;
  visible: boolean;
  /** When the viewer last opened or showed its pane, as an ordering. */
  shownAt: number;
}

export type UnkeepableEdits = "images" | "catalogs";

/**
 * What Blender has said of a quit: nothing yet; that it is quitting (`accepted`), or saving the
 * named file (`saving`, `saved`); or why it stays open: edits outside the .blend `held` it,
 * it was `refused`, read past its deadline (`expired`), or `cancelled` once T3 gave up.
 */
export type QuitHeard =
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
export interface QuitRequest {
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
export const quitLive = (quit: QuitRequest | null | undefined) =>
  quit != null &&
  (quit.phase === "queued" ||
    quit.phase === "asking" ||
    quit.phase === "stopping" ||
    quit.phase === "cancelling");

export const unkeepableError = (edits: UnkeepableEdits, images?: ReadonlyArray<string> | null) =>
  edits === "images"
    ? new HostedProgramError({ reason: "unsavedImages", ...(images ? { images } : {}) })
    : new HostedProgramError({ reason: "unsavedCatalogs" });

/**
 * A close sent to a program without a hook, as its windows answer it: its prompt, nothing in the
 * answer window, no window left, its prompt cancelled, or no main window to ask. Until cancelled
 * or unsent it is in effect: a clean exit is this close, however long the person took.
 */
export interface Closing {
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

export const closeInEffect = (closing: Closing | null) =>
  closing !== null && closing.shown !== "cancelled" && closing.shown !== "noWindow";

export interface Instance {
  /**
   * Its key in `instances`: the thread for a working Blender, `master:<file>` for a master. A
   * shared direct open passes to one of its sharers when its thread leaves.
   */
  key: string;
  readonly role: HostedBlenderRole;
  /** A working Blender's thread; for a master, the thread that started it. */
  threadId: ThreadId;
  /**
   * Other threads that opened the same file directly, by the path each named it by from its own
   * workspace root: one program for all of them, which the last to leave closes.
   */
  readonly sharers: Map<ThreadId, { readonly relativePath: string; readonly root: string }>;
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
  readonly filePath: string;
  /** The program this instance runs, which says how it launches and what it leaves to recover. */
  readonly profile: HostedProgramProfile;
  /** What its profile's hook means to the service; `CORE_HOOK` without an extension. */
  readonly hook: ProgramHook;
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
  /** The hidden display holds a window: captured, and not closed since. */
  captureLive: boolean;
  lastKeyframeRequest: number;
  /** A keyframe request is waiting out the throttle. */
  keyframeDeferred: boolean;
  /** The private folder of the control socket, where the add-on writes screenshots. */
  controlDir: string | null;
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
  lastRequestId: number;
  fiber: Fiber.Fiber<void> | null;
  blenderExit: BlenderExit | null;
  /** The program's last lines of output as it exited, which say why a start failed. */
  lastOutput: ReadonlyArray<string> | undefined;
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
  /**
   * Its last thread left (`leave`, forgetting the master) or stopped holding it (`release`, still
   * knowing it) while T3 couldn't ask it to quit; asked again once it can.
   */
  retryQuit: false | "leave" | "release";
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
  /** The owner's workspace's real path, which the open file is named under. */
  workspaceRoot: string;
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

/**
 * Unsaved is the hook's word: one whose `state` speaks for the whole run, or another that speaks
 * `state` once it has reported on the connection it has now. Until then, and once it is lost, the
 * title says.
 */
export const unsavedFromHook = (instance: Instance) =>
  hookSupports(instance.profile, "state") &&
  (instance.hook.stateForWholeRun || instance.stateReported);

/** A hook that quits its program, whose answers T3 bounds its own waits on. */
export const quitsByBoundedHook = (instance: Instance) =>
  hookSupports(instance.profile, "quit") && !instance.hook.untimedAnswers;

/**
 * What T3 asked the hook by this id, while it still waits on it: a save until answered or given
 * up on, a request until its reply, a quit while it counts. Anything else is forgotten.
 */
export const liveAsk = (instance: Instance, id: number): HookAsk | undefined => {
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
export const titleSays = (
  profile: HostedProgramProfile,
  windows: ReadonlyArray<HelperWindow>,
): Unsaved => {
  const marker = profile.window.unsavedTitleMarker;
  const main = namedMainWindowOf(profile, windows);
  return marker === undefined || main === undefined ? "unknown" : !main.title.includes(marker);
};

/**
 * T3 has stopped waiting on this request of a bounded hook (answered, timed out or given up on):
 * no later answer about it counts, however long its quit record is kept for the run's end.
 * An untimed hook's requests keep the lifetimes they always had.
 */
export const stopWaiting = (instance: Instance, id: number | undefined) => {
  if (id === undefined || instance.hook.untimedAnswers) return;
  instance.asked.delete(id);
  instance.requests.delete(id);
  instance.saves.delete(id);
};

/** An agent is driving it, through its MCP or T3's own input: viewers keep their hands off. */
export const agentLocked = (instance: Instance) => instance.agentActing || instance.agentCalls > 0;

const mainWindowOf = (windows: ReadonlyArray<HelperWindow>) =>
  windows.find((window) => window.main);

/**
 * The main window, only when it is the one the profile's rule names: without a rule the helper's
 * main window is a guess (a splash, a palette), whose title says nothing of the file, and a Wine
 * desktop's names only the desktop.
 */
export const namedMainWindowOf = (
  profile: HostedProgramProfile,
  windows: ReadonlyArray<HelperWindow>,
) => {
  const { titleMatch, appIdMatch } = profile.window;
  const main = mainWindowOf(windows);
  if (main === undefined || main.parent !== null) return undefined;
  if (titleMatch === undefined && appIdMatch === undefined) return undefined;
  if (isWineDesktopTitle(main.title)) return undefined;
  const titled =
    titleMatch === undefined || main.title.toLowerCase().includes(titleMatch.toLowerCase());
  const named = appIdMatch === undefined || main.appId.toLowerCase() === appIdMatch.toLowerCase();
  return titled && named ? main : undefined;
};

/**
 * A close left it at its own prompt, or with no visible answer, while its file may be unsaved:
 * the person decides there. A clean program slow to exit isn't waiting on anyone.
 */
export const waitingAtPrompt = (instance: Instance) =>
  instance.clean !== true &&
  (instance.closing?.shown === "prompt" || instance.closing?.shown === "noAnswer");
