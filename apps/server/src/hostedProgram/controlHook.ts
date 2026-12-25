import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type HostedProgramError,
  HostedBlenderFindHitsInput,
  HostedBlenderReloadBlocker,
  HostedBlenderSetViewInput,
  HostedBlenderViewProjection,
} from "@t3tools/contracts/hostedBlender";
import {
  type HostedProgramHookMessage,
  type HostedProgramProfile,
} from "@t3tools/contracts/hostedProgram";
import type * as NetService from "@t3tools/shared/Net";
import * as Duration from "effect/Duration";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import type { DesktopBlenderProbe } from "./DesktopBlender.ts";
import type { HostedBlenderPortError } from "./HostedBlenderAgents.ts";
import type { Instance } from "./programInstance.ts";

/**
 * Where a hook without an extension finds the socket. Blender's extension passes it as its own
 * `--t3-control` argument instead, as it did before hooks were general.
 */
export const CONTROL_SOCKET_ENV = "T3_CONTROL_SOCKET";

/**
 * The extension a profile's hook brings, by name. Only shipped profiles have extensions; one a
 * user or agent profile names runs as a plain hook.
 */
export const extensionOf = (profile: HostedProgramProfile) =>
  profile.origin === "shipped" ? profile.hook?.extension : undefined;

/** How long T3 waits for a hook's `reply`, unless a request says otherwise. */
export const CONTROL_REPLY_TIMEOUT = Duration.seconds(5);

/** The profile's hook speaks this core message, and T3 sends it. */
export const hookSupports = (profile: HostedProgramProfile, message: HostedProgramHookMessage) =>
  profile.hook?.supports.includes(message) === true;

/**
 * What the hosted-program service asks of a profile's hook beyond the core protocol below, where
 * an extension (Blender's, in `blenderHook.ts`) differs from every other hook or none
 * (`CORE_HOOK`). The service reads these and never asks which extension a profile names.
 */
export interface ProgramHook {
  /**
   * Its `state` speaks for the open file from launch, and still once its connection is lost.
   * Otherwise a hook's word counts only after its first report on the connection it has now;
   * before that, and once that connection is lost, the title marker says, or nothing does.
   */
  readonly stateForWholeRun: boolean;
  /**
   * It says when the program loaded its file, so the files a run leaves count from that load.
   * Otherwise they count from launch, so one an earlier run left is never taken for this one's.
   */
  readonly reportsLoads: boolean;
  /**
   * T3 waits on its answers as long as they take, and its requests live as long as they always
   * have. Otherwise each wait is bounded (`HooklessTimings.hookAnswer`), and an answer to a
   * request T3 stopped waiting on counts for nothing.
   */
  readonly untimedAnswers: boolean;
  /**
   * Its word that it is quitting or saving the named file lets a discard stop the program, and a
   * second unheard discard stops it. T3 never stops another program on its hook's word alone.
   */
  readonly stopsOnItsWord: boolean;
  /**
   * A direct open of a project file is shared by every thread that opens it so. A hook that
   * saves and switches files for one thread shares only through its master.
   */
  readonly sharesDirectOpens: boolean;
  /** It puts a kept copy back as its program starts; other hooks restore into a running program. */
  readonly restoresAtLaunch: boolean;
  /**
   * Its launch and recovery records and its staged copies' notes are written as builds before
   * hosted programs wrote them, so either build reads the other's.
   */
  readonly legacyRecords: boolean;
  /**
   * Its main window stays hidden, so its windows say nothing: no title marker, prompt or close
   * outcome is read from them.
   */
  readonly hidesMainWindow: boolean;
  /**
   * Agents reach its program through a listener the hook opens once T3 grants it for the launch.
   * Otherwise through the profile's registered MCP, under T3's per-session grant.
   */
  readonly ownsAgentListener: boolean;
  /**
   * The last thread leaving a master asks the hook to quit if clean. Otherwise T3 closes a
   * program it knows is clean as a settle does.
   */
  readonly quitsIfClean: boolean;
  /** The requests it answers with `reply`, beside a core `restore`. */
  readonly requests: ReadonlyArray<ControlRequest["type"]>;
  /** What T3 takes from its `state`. */
  readonly stateOf: (profile: HostedProgramProfile, state: State) => State;
  /** A quit T3 asks of the program, as one line; see `HookQuit`. */
  readonly quitLine: (quit: HookQuit) => string;
  /** What its extension does, for a hook that has one. */
  readonly extension?: HookExtension;
}

/** A launch as an extension readies it: how the helper runs the program, and how long it may take. */
export interface HookLaunch {
  /** The helper's arguments, made once the file's revision is read, just before it starts. */
  readonly args: (input: {
    readonly revision: string | null;
    /** The thread's modes, which say whether the program may run code embedded in a file. */
    readonly shell: { readonly runtimeMode: string; readonly interactionMode: string } | null;
  }) => Effect.Effect<ReadonlyArray<string>>;
  /** What the helper hands on to the program, beside what T3 always passes. */
  readonly env: Readonly<Record<string, string>>;
  /** A start that shows nothing by then has failed. */
  readonly startWithin: Duration.Input;
}

/**
 * What an extension does where the service calls it, beside its hook's facts: it launches its
 * program, and hears what the service hears of the program's display and control connection.
 * Only shipped profiles have one, and each method runs for that extension's programs alone.
 */
export interface HookExtension {
  /** The helper and program its launches run, from its own setup check. */
  readonly tools: Effect.Effect<
    { readonly helper: string; readonly program: string },
    HostedProgramError
  >;
  /** The program's version as its setup found it, which a test of this launch is of. */
  readonly version: Effect.Effect<string | undefined>;
  /** Readies the launch in `stateDir`, the control socket at `controlSocket`. */
  readonly launch: (
    instance: Instance,
    input: {
      readonly stateDir: string;
      readonly controlSocket: string;
      readonly program: string;
      readonly size: { readonly width: number; readonly height: number };
    },
  ) => Effect.Effect<
    HookLaunch,
    PlatformError.PlatformError | NetService.NetError | HostedBlenderPortError
  >;
  /** The hook said hello on a new control connection. */
  readonly connected: (instance: Instance) => Effect.Effect<void>;
  /** The hook reported `state`, before the service takes the core part of it. */
  readonly stateReported: (instance: Instance, state: State) => Effect.Effect<void>;
  /** The hidden display's output, or what it captures, changed size. */
  readonly outputChanged: (instance: Instance) => Effect.Effect<void>;
  /** The hidden display captured a window, or streams its whole output. */
  readonly captured: (instance: Instance) => Effect.Effect<void>;
  /** The captured window closed. */
  readonly captureLost: (instance: Instance) => void;
  /** A quit left the program open: what the extension held back while it closed catches up. */
  readonly stayedOpen: (instance: Instance) => Effect.Effect<void>;
  /**
   * What the person's own desktop copy of the program has open: `none` without one T3 can ask,
   * and nothing when it didn't answer in time.
   */
  readonly probeDesktop: Effect.Effect<Option.Option<DesktopBlenderProbe>>;
  /** Refuses opening `blendPath` while the desktop copy has it open, saying whether unsaved. */
  readonly refuseOnDesktop: (
    threadId: ThreadId,
    blendPath: string,
  ) => Effect.Effect<void, HostedProgramError>;
  /** Refuses a copy-back over `master` while the desktop copy has it open. */
  readonly refuseDesktopMaster: (master: string) => Effect.Effect<void, HostedProgramError>;
}

const QuitHeldEdits = Schema.Literals(["images", "catalogs"]);

const StateMessage = Schema.Struct({
  type: Schema.Literal("state"),
  // Core `state`: the open file ("" for none), whether it is unsaved, and what holds a close.
  filepath: Schema.String,
  dirty: Schema.Boolean,
  /** Edits outside the file held the last quit, and are still unsaved. */
  quitHeld: Schema.optional(QuitHeldEdits),
  /** When the program last loaded a file (open, revert, recover), epoch ms. */
  loadedAt: Schema.optional(Schema.Number),
  /** Core `restore`: how the restore T3 asked for at launch went, once it has run. */
  restore: Schema.optional(Schema.Literals(["ok", "failed"])),
  /** Core `reload`: the file on disk changed since the program read or saved it. */
  stale: Schema.optional(Schema.Boolean),
  /** What holds the reload of a stale file. */
  staleBlocked: Schema.optional(HostedBlenderReloadBlocker),
  // Blender's extension.
  agentListener: Schema.optional(
    Schema.Literals(["off", "starting", "ready", "failed", "untested"]),
  ),
  /** Blender Lab is running agent calls, or just has. */
  agentActing: Schema.optional(Schema.Boolean),
  /** The installed Blender Lab extension's version, when the launch asked for its listener. */
  mcpVersion: Schema.optional(Schema.NullOr(Schema.String)),
  /** The number of the viewport window Blender opened last, announced before it opens. */
  viewport: Schema.optional(Schema.Int),
  /** That window is up and whole, waiting for T3's word that the hidden display has it. */
  viewportWaiting: Schema.optional(Schema.Boolean),
  /** It opened while T3 wasn't connected, so T3 never expected it. */
  viewportAlone: Schema.optional(Schema.Boolean),
});

/**
 * What a hook says, as JSON lines on the socket it listens on: the core protocol any profile's
 * plugin can speak, and Blender's extension. See docs/internals/18_hosted-programs.md.
 */
export const ControlMessage = Schema.Union([
  /** The first line on every connection. */
  Schema.Struct({ type: Schema.Literal("hello"), pid: Schema.Int }),
  StateMessage,
  // Core `reload`.
  /**
   * Unsaved changes of `filepath` kept before a reload, in the program's TMPDIR as `copy`,
   * beside a note naming the file, which salvage reads if T3 never gets to it.
   */
  Schema.Struct({
    type: Schema.Literal("reloading"),
    copy: Schema.String,
    filepath: Schema.String,
  }),
  /** The program reloaded the file from disk; `kept` when its unsaved changes went to a copy first. */
  Schema.Struct({ type: Schema.Literal("reloaded"), kept: Schema.Boolean }),
  /** The agent called while the file on disk wasn't what the program read: T3 looks now. */
  Schema.Struct({ type: Schema.Literal("checkDisk") }),
  // Core `quit`. Every answer about a quit carries the `id` of the request it answers.
  /** The program took a quit without saving, before the slow part of quitting: T3's answer. */
  Schema.Struct({ type: Schema.Literal("quitAccepted"), id: Schema.Int }),
  /** The file and its unsaved bit as the program began to quit without saving: its last word. */
  Schema.Struct({
    type: Schema.Literal("quitting"),
    id: Schema.Int,
    filepath: Schema.String,
    dirty: Schema.Boolean,
  }),
  /** Save and quit began saving this file, which the program can't change until it is saved. */
  Schema.Struct({
    type: Schema.Literal("saving"),
    id: Schema.Int,
    filepath: Schema.optional(Schema.String),
  }),
  /**
   * The file saved, and whether it was unsaved again once the agent's access ended. With
   * `quit` false, a save it stays open after: one made in the program (Ctrl+S), answering no
   * request, or the answer to T3's `save` with that `id`. Otherwise Save and quit's.
   */
  Schema.Struct({
    type: Schema.Literal("saved"),
    id: Schema.optional(Schema.Int),
    filepath: Schema.String,
    dirty: Schema.Boolean,
    quit: Schema.optional(Schema.Boolean),
    /** The load it was saved from, which a state report may not have named yet. */
    loadedAt: Schema.optional(Schema.Number),
  }),
  /** Core `save`: T3's save with this `id` wrote nothing, and the program stays as it was. */
  Schema.Struct({
    type: Schema.Literal("saveFailed"),
    id: Schema.Int,
    reason: Schema.Literals(["saveFailed", "changedOnDisk", "openFileChanged"]),
  }),
  /** `images` and `catalogs`: unsaved edits outside the file held a quit that asked for that. */
  Schema.Struct({
    type: Schema.Literal("quitFailed"),
    id: Schema.Int,
    reason: Schema.Literals([
      "saveFailed",
      "changedOnDisk",
      "openFileChanged",
      "images",
      "catalogs",
    ]),
    /** A save's `images`: the edited images it couldn't save. */
    images: Schema.optional(Schema.Array(Schema.String)),
  }),
  /** A discard named another file than the one the program has open, so it stays open. */
  Schema.Struct({ type: Schema.Literal("discardRefused"), id: Schema.Int }),
  /** `quitIfClean` found unsaved changes, so the program stays open. */
  Schema.Struct({ type: Schema.Literal("quitRefused"), id: Schema.Int }),
  /** A quit T3 gave up on won't be carried out. */
  Schema.Struct({ type: Schema.Literal("quitCancelled"), id: Schema.Int }),
  /** A quit reached the program after its deadline, so it stays open. */
  Schema.Struct({ type: Schema.Literal("quitExpired"), id: Schema.Int }),
  /** The answer to the request with this `id`: a core `restore`, or Blender's view requests. */
  Schema.Struct({ type: Schema.Literal("reply"), id: Schema.Int, result: Schema.Unknown }),
]);
export type State = typeof StateMessage.Type;

export type ControlMessage = typeof ControlMessage.Type;

/** What T3 asked a hook, by id: a quit, a Save and quit, a save, or a request answered by `reply`. */
export type HookAsk = "quit" | "saveAndQuit" | "save" | "request";

const ANSWERS: Partial<Record<ControlMessage["type"], ReadonlyArray<HookAsk>>> = {
  quitAccepted: ["quit"],
  quitting: ["quit"],
  quitRefused: ["quit"],
  discardRefused: ["quit"],
  quitCancelled: ["quit", "saveAndQuit"],
  quitExpired: ["quit", "saveAndQuit"],
  quitFailed: ["quit", "saveAndQuit"],
  saving: ["saveAndQuit"],
  saved: ["save", "saveAndQuit"],
  saveFailed: ["save"],
  reply: ["request"],
};

/**
 * An answer counts only for a request T3 still waits on (`askedOf` knows only those), of a kind
 * it can answer; a save without an id, made in the program, only from a hook that saves.
 */
export const answersAsk = (
  profile: HostedProgramProfile,
  message: ControlMessage,
  askedOf: (id: number) => HookAsk | undefined,
) => {
  const kinds = ANSWERS[message.type];
  if (kinds === undefined) return true;
  const id = "id" in message ? message.id : undefined;
  if (id === undefined) {
    return message.type === "saved" && message.quit === false && hookSupports(profile, "save");
  }
  const asked = askedOf(id);
  if (asked === undefined || !kinds.includes(asked)) return false;
  // A save in place stays open after it; Save and quit's save never does.
  if (message.type === "saved") return (message.quit === false) === (asked === "save");
  return true;
};

export const decodeControlMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(ControlMessage),
);

/**
 * Core `quit`. `filepath`: a quit of this open file only, refused once another is open. `hold`:
 * the program stays open while what holds a close is unsaved. `deadline` (epoch ms): T3 has
 * stopped waiting by then, so the program refuses it after.
 */
const encodeHookQuit = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("quit"),
      id: Schema.Int,
      kind: Schema.Literals(["close", "saveAndQuit", "discard", "quitIfClean"]),
      filepath: Schema.optionalKey(Schema.String),
      hold: Schema.optionalKey(Schema.Boolean),
      deadline: Schema.Number,
    }),
  ),
);
/** A quit T3 gave up on is cancelled by its id, so a late one never closes a master joined since. */
export const encodeQuitRequest = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({ type: Schema.Literals(["quitIfClean", "cancelQuit"]), id: Schema.Int }),
  ),
);

/**
 * A quit T3 asks of the program's hook. `close` keeps what the program keeps as it quits; a
 * `stop` of one still starting is a close to its hook, since T3 decides what is kept.
 */
export interface HookQuit {
  readonly id: number;
  readonly kind: "close" | "discard" | "stop" | "save" | "ifClean";
  readonly filepath?: string | undefined;
  readonly hold: boolean;
  readonly deadline: number;
}

const CORE_QUIT_KINDS = {
  close: "close",
  stop: "close",
  discard: "discard",
  save: "saveAndQuit",
  ifClean: "quitIfClean",
} as const;

/** Every hook but an extension's, and a profile with none: the core protocol and nothing more. */
export const CORE_HOOK: ProgramHook = {
  stateForWholeRun: false,
  reportsLoads: false,
  untimedAnswers: false,
  stopsOnItsWord: false,
  sharesDirectOpens: true,
  restoresAtLaunch: false,
  legacyRecords: false,
  hidesMainWindow: false,
  ownsAgentListener: false,
  quitsIfClean: false,
  requests: [],
  // Only what the core protocol has a hook say.
  stateOf: (profile, state) => ({
    type: state.type,
    filepath: state.filepath,
    dirty: state.dirty,
    ...(state.quitHeld === undefined ? {} : { quitHeld: state.quitHeld }),
    ...(state.loadedAt === undefined ? {} : { loadedAt: state.loadedAt }),
    ...(hookSupports(profile, "reload") && state.stale !== undefined
      ? { stale: state.stale, staleBlocked: state.staleBlocked }
      : {}),
  }),
  quitLine: (quit) =>
    `${encodeHookQuit({
      type: "quit",
      id: quit.id,
      kind: CORE_QUIT_KINDS[quit.kind],
      ...(quit.filepath === undefined ? {} : { filepath: quit.filepath }),
      ...(quit.hold ? { hold: true } : {}),
      deadline: quit.deadline,
    })}\n`,
};

/** Core `save`: saves the open file in place, answered `saved` or `saveFailed` by its id. */
export const encodeSave = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ type: Schema.Literal("save"), id: Schema.Int })),
);

/**
 * Core `reload`: the open file, by its real path, settled on disk at `revision` (null: nothing
 * there); `reload` takes it now, since a pane shows the program. `panesHidden` takes that back.
 */
export const encodeDiskChanged = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("diskChanged"),
      path: Schema.String,
      revision: Schema.NullOr(Schema.String),
      reload: Schema.Boolean,
    }),
  ),
);
export const PANES_HIDDEN = '{"type":"panesHidden"}\n';

/**
 * Core `agentAccess`: the program's own agent listener may start, or must stop. A stop it heard
 * first wins.
 */
const encodeAgentAccess = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({ type: Schema.Literals(["grantAgentListener", "stopAgentListener"]) }),
  ),
);
export const GRANT_AGENT_LISTENER = `${encodeAgentAccess({ type: "grantAgentListener" })}\n`;
export const STOP_AGENT_LISTENER = `${encodeAgentAccess({ type: "stopAgentListener" })}\n`;

/** How a restore in place went; `copy` is the unsaved work it replaced, staged to keep. */
export const RestoreAnswer = Schema.Struct({
  outcome: Schema.Literals(["restored", "otherFile", "unsaved", "unkeepable", "failed"]),
  copy: Schema.optional(Schema.NullOr(Schema.String)),
  filepath: Schema.optional(Schema.String),
  /** When the restore loaded, which marks the scene as holding the restored copy's work. */
  loadedAt: Schema.optional(Schema.Number),
});

/** Requests each answered by one `reply`: a core `restore`, or Blender's viewport window's. */
export const ControlRequest = Schema.Union([
  /**
   * Core `restore`: puts a kept copy back over the open file, unsaved, if `filepath` is still
   * the one open. Unsaved work there is replaced only with `replace`, and kept first as the
   * file's copy.
   */
  Schema.Struct({
    type: Schema.Literal("restore"),
    id: Schema.Int,
    path: Schema.String,
    filepath: Schema.String,
    replace: Schema.Boolean,
  }),
  // Blender's extension.
  /** `screenshot` is a file name for the render, in the control socket's private folder. */
  Schema.Struct({ type: Schema.Literal("view"), id: Schema.Int, screenshot: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("hits"),
    id: Schema.Int,
    ...HostedBlenderViewProjection.fields,
    scene: HostedBlenderFindHitsInput.fields.scene,
    marks: HostedBlenderFindHitsInput.fields.marks,
  }),
  Schema.Struct({
    type: Schema.Literal("setView"),
    id: Schema.Int,
    ...HostedBlenderSetViewInput.fields.view.fields,
    /** The file the link was made for; the add-on refuses if Blender has another open. */
    filepath: Schema.String,
  }),
]);
export type ControlRequest = typeof ControlRequest.Type;
export type ControlRequestBody = ControlRequest extends infer Request
  ? Request extends ControlRequest
    ? Omit<Request, "id">
    : never
  : never;
export const encodeControlRequest = Schema.encodeSync(Schema.fromJsonString(ControlRequest));
