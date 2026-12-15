import * as Schema from "effect/Schema";

import { ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { HostedProgram, HostedProgramLastOutput, HostedProgramProfileId } from "./hostedProgram.ts";
import {
  PreviewAnnotationCameraViewSchema,
  PreviewAnnotationHitSchema,
  PreviewAnnotationVectorSchema,
} from "./ipc.ts";
import { HostedProgramMemoryHolder } from "./hostedProgram.ts";

export const HOSTED_BLENDER_STREAM_PATH = "/api/hosted-blender-stream";
/** The thread has no hosted Blender running, or it stopped while being watched. */
export const HOSTED_BLENDER_STREAM_STOPPED_CLOSE_CODE = 4404;
/** Too many viewers are already watching this hosted Blender. */
export const HOSTED_BLENDER_STREAM_FULL_CLOSE_CODE = 4429;

/**
 * What the server lacks to host Blender. `enabled` is the Hosted Blender switch in Settings;
 * `check` means nobody with permission to run it has checked the server yet.
 */
export const HostedBlenderRequirement = Schema.Literals([
  "enabled",
  "check",
  "helper",
  "blender",
  "labwc",
  "gstreamer",
  "encoder",
  "glupload",
]);
export type HostedBlenderRequirement = typeof HostedBlenderRequirement.Type;

/** What the setup check looks at. `gpu` and `blenderMcp` never stop the pane. */
export const HostedBlenderSetupItem = Schema.Literals([
  "helper",
  "blender",
  "labwc",
  "gstreamer",
  "encoder",
  "glupload",
  "gpu",
  "blenderMcp",
]);
export type HostedBlenderSetupItem = typeof HostedBlenderSetupItem.Type;

export const HostedBlenderSetupCheck = Schema.Struct({
  item: HostedBlenderSetupItem,
  /**
   * `warning` works, but slowly or only partly: no GPU. `unrecognized` is a program by the right
   * name that isn't the expected one, such as PyPI's unrelated `blender-mcp`. `failed` is the
   * expected program, which didn't answer when started.
   */
  status: Schema.Literals(["ok", "missing", "outdated", "warning", "unrecognized", "failed"]),
  /** What was found: a version, a path or an encoder. */
  found: Schema.optionalKey(Schema.String),
  /** Where the program found is, when `found` is its version. */
  path: Schema.optionalKey(Schema.String),
});
export type HostedBlenderSetupCheck = typeof HostedBlenderSetupCheck.Type;

export const HostedBlenderPackageManager = Schema.Literals(["pacman", "apt", "dnf"]);
export type HostedBlenderPackageManager = typeof HostedBlenderPackageManager.Type;

/** The last setup check's outcome. */
export const HostedBlenderSetupResult = Schema.Union([
  /**
   * `platform`: not Linux. `distro`: a release too old for labwc and GStreamer (Ubuntu 22.04,
   * Debian 12). `sandboxedBlender`: the only Blender is a Flatpak or Snap build.
   */
  Schema.Struct({
    status: Schema.Literal("unavailable"),
    reason: Schema.Literals(["platform", "distro", "sandboxedBlender"]),
    distro: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    status: Schema.Literal("checked"),
    /** Everything the pane needs is there. */
    ready: Schema.Boolean,
    checks: Schema.Array(HostedBlenderSetupCheck),
    distro: Schema.NullOr(Schema.String),
    packageManager: Schema.NullOr(HostedBlenderPackageManager),
    /** How the helper captures labwc's windows: labwc 0.9 and later, or the older fallback. */
    capture: Schema.NullOr(Schema.Literals(["ext-image-copy-capture", "wlr-screencopy"])),
    /** Shell commands that install what is missing, for "Show me the commands". */
    commands: Schema.Array(Schema.String),
    checkedAt: Schema.Number,
  }),
]);
export type HostedBlenderSetupResult = typeof HostedBlenderSetupResult.Type;

export const HostedBlenderSetupState = Schema.Struct({
  /** Null until the first check finishes. Kept until "Check again". */
  result: Schema.NullOr(HostedBlenderSetupResult),
  checking: Schema.Boolean,
  /** The "Install with an agent" thread, until its agent finishes and T3 checks again. */
  installThreadId: Schema.NullOr(ThreadId),
});
export type HostedBlenderSetupState = typeof HostedBlenderSetupState.Type;

export const HostedBlenderInstallResult = Schema.Struct({ threadId: ThreadId });
export type HostedBlenderInstallResult = typeof HostedBlenderInstallResult.Type;

export class HostedBlenderSetupError extends Schema.TaggedError<HostedBlenderSetupError>()(
  "HostedBlenderSetupError",
  {
    reason: Schema.Literals([
      "unavailable",
      "nothingToInstall",
      "noProject",
      "noDefaultModel",
      "launchFailed",
    ]),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "unavailable":
        return "Hosted Blender is not available on this host.";
      case "nothingToInstall":
        return "Hosted Blender has everything it needs. Check again if something changed.";
      case "noProject":
        return "This server cannot start threads without a project.";
      case "noDefaultModel":
        return "Choose a default model for new threads first.";
      case "launchFailed":
        return "T3 Code could not start the setup thread.";
    }
  }
}

/** A file a thread keeps a recovery copy of: one in its workspace, one outside it, or untitled. */
export const HostedBlenderKeptFile = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("workspace"), relativePath: TrimmedNonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("outside"), path: TrimmedNonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("untitled") }),
]);
export type HostedBlenderKeptFile = typeof HostedBlenderKeptFile.Type;

/**
 * What holds a hosted Blender back from reloading its file after it changed on disk: the agent's
 * work still running, unsaved image or asset catalog edits no copy can keep, a copy that couldn't
 * be written, or a file Blender couldn't load.
 */
export const HostedBlenderReloadBlocker = Schema.Literals([
  "agentWork",
  "images",
  "catalogs",
  "copyFailed",
  "loadFailed",
]);
export type HostedBlenderReloadBlocker = typeof HostedBlenderReloadBlocker.Type;

export const HostedBlenderRunningState = Schema.Struct({
  status: Schema.Literals(["starting", "running"]),
  /** Relative to the thread's workspace. */
  relativePath: TrimmedNonEmptyString,
  /** The file has changes Blender hasn't saved. */
  dirty: Schema.Boolean,
  /**
   * Nothing tells T3 whether the file has unsaved changes: a program with no hook and no title
   * marker, or a hook that hasn't reported yet (as while Blender starts). `dirty` is then false,
   * which never means saved.
   */
  unsavedUnknown: Schema.optionalKey(Schema.Boolean),
  /**
   * The program was asked to close and stays open at its own prompt (or gave no visible answer),
   * shown as "<program> is waiting for you to save or discard".
   */
  waitingAtPrompt: Schema.optionalKey(Schema.Struct({ program: TrimmedNonEmptyString })),
  /** The agent is acting in this Blender through Blender Lab's MCP, as T3's add-on reports. */
  agentActing: Schema.optionalKey(Schema.Boolean),
  /** A folder project, opened as it is: T3 never copies one, so this is the original. */
  workingOnOriginal: Schema.optionalKey(Schema.Boolean),
  /**
   * The file Blender has open now, once it has said: after File > Open, not `relativePath`.
   * Quitting names this file, and both choices of the save/discard dialog send it back.
   */
  openFile: Schema.optionalKey(HostedBlenderKeptFile),
  /**
   * The file changed on disk, so Blender reloaded it, keeping its unsaved changes as the copy
   * with this key, which Reopen with `restore` puts back. `at` tells one reload from the next.
   */
  reloadKept: Schema.optionalKey(Schema.Struct({ key: Schema.String, at: Schema.Number })),
  /** The file changed on disk and Blender hasn't reloaded it, because of this. */
  reloadBlocked: Schema.optionalKey(HostedBlenderReloadBlocker),
  /** A quit was held by these unsaved edits outside the .blend, which are still unsaved. */
  quitHeld: Schema.optionalKey(Schema.Literals(["images", "catalogs"])),
  /** The hardware encoder refused its stream a session, so it encodes on the CPU. */
  softwareEncode: Schema.optionalKey(Schema.Boolean),
});
export type HostedBlenderRunningState = typeof HostedBlenderRunningState.Type;

/**
 * What a thread's hosted Blender left for one file: `closed` when T3 quit it (its thread settled
 * or was archived, T3 shut down, or Hosted Blender was switched off), `crashed` when it stopped
 * on its own. `recovery` is a copy of that file's session, unsaved changes included.
 */
export const HostedBlenderKeptCopy = Schema.Struct({
  /** Names this copy to Reopen and Discard. */
  key: Schema.String,
  kind: Schema.Literals(["closed", "crashed"]),
  file: HostedBlenderKeptFile,
  recovery: Schema.Boolean,
  /** The last try to restore it failed; the copy is kept. */
  restoreFailed: Schema.optional(Schema.Boolean),
  /** Where the copy is on the server, for one T3 can't reopen: untitled, outside the workspace, or missing. */
  copyPath: Schema.optional(Schema.String),
  /** Kept as Blender reloaded the file after it changed on disk: older than the file there. */
  reloaded: Schema.optional(Schema.Boolean),
  /** The file is gone from the workspace, as the last Reopen found; `copyPath` says where the copy is. */
  missing: Schema.optional(Schema.Boolean),
  /** The program's own recovery of the file is kept, and it offers it when Reopen opens it again. */
  programRecovery: Schema.optional(Schema.Boolean),
  /** Its program has no project: Reopen starts it empty, and the copy stays where it is. */
  startsEmpty: Schema.optionalKey(Schema.Boolean),
  /** When this copy was kept, which a Discard names so it never removes a newer one. */
  keptAt: Schema.optionalKey(Schema.Number),
  /**
   * The working copy itself is held outside the project since the thread finished; Reopen puts
   * it back and opens it.
   */
  held: Schema.optionalKey(Schema.Boolean),
});
export type HostedBlenderKeptCopy = typeof HostedBlenderKeptCopy.Type;

/**
 * A finished thread's working copy, moved out of the project into T3 Code's own state when the
 * thread settled or was archived, until the thread opens it again, it is deleted, or it expires.
 */
export const HostedBlenderHeldCopy = Schema.Struct({
  /** Names it to Delete and Keep. */
  id: Schema.String,
  threadId: ThreadId,
  /** The thread's title when its copy was held. */
  threadTitle: Schema.String,
  /** The master's path on the server. */
  master: Schema.String,
  /** Where the copy sat in the project, beside the master, and goes back to. */
  path: Schema.String,
  bytes: Schema.Number,
  /** Epoch ms. */
  heldAt: Schema.Number,
  /** Epoch ms; absent for a copy left in the project. */
  expiresAt: Schema.optionalKey(Schema.Number),
  /** The master changed on disk since this copy was held. */
  behind: Schema.optionalKey(Schema.Boolean),
  /** Asked once the master changed, the person chose to keep it. */
  kept: Schema.optionalKey(Schema.Boolean),
  /** T3 Code couldn't be sure the file is its own copy, so it left it in the project. */
  leftInProject: Schema.optionalKey(Schema.Boolean),
  /**
   * With `leftInProject`: a newer save came in while T3 Code moved the copy, and another file
   * took its place meanwhile, so T3 Code left that save here, beside it, and moved nothing.
   */
  setAside: Schema.optionalKey(Schema.String),
});
export type HostedBlenderHeldCopy = typeof HostedBlenderHeldCopy.Type;

export const HostedBlenderHeldList = Schema.Array(HostedBlenderHeldCopy);

/** A held copy as the person saw it: one held again since has another `heldAt`, and is left alone. */
export const HostedBlenderHeldRef = Schema.Struct({ id: Schema.String, heldAt: Schema.Number });
export type HostedBlenderHeldRef = typeof HostedBlenderHeldRef.Type;
export type HostedBlenderHeldList = typeof HostedBlenderHeldList.Type;

/**
 * Other threads' held copies of this thread's master that the master has changed since, which
 * the person hasn't kept: the pane asks once whether to delete them.
 */
export const HostedBlenderHeldBehind = Schema.Struct({
  copies: Schema.NonEmptyArray(HostedBlenderHeldRef),
  /** The thread's master, relative to its workspace. */
  master: TrimmedNonEmptyString,
  threadTitles: Schema.Array(Schema.String),
  bytes: Schema.Number,
  /** When the first of them is deleted anyway, epoch ms. */
  expiresAt: Schema.Number,
});
export type HostedBlenderHeldBehind = typeof HostedBlenderHeldBehind.Type;

export const HostedBlenderHeldInput = Schema.Struct({
  copies: Schema.NonEmptyArray(HostedBlenderHeldRef),
});
export type HostedBlenderHeldInput = typeof HostedBlenderHeldInput.Type;

/**
 * The working copy the thread opened last in one program, which copy-back takes: its id, which
 * the request names, its master relative to the workspace, which the menu names, and the copy
 * itself, by which a client tells it is the file the program shows.
 */
export const HostedProgramCopyTarget = Schema.Struct({
  copy: Schema.String,
  master: TrimmedNonEmptyString,
  profile: HostedProgramProfileId,
  relativePath: TrimmedNonEmptyString,
});
export type HostedProgramCopyTarget = typeof HostedProgramCopyTarget.Type;

/**
 * One of a thread's programs other than Blender, as Blender's own state would say it: running,
 * what its last run left to reopen, or a start that failed.
 */
export const HostedProgramState = Schema.Union([
  Schema.Struct({ ...HostedBlenderRunningState.fields, program: HostedProgram }),
  Schema.Struct({
    status: Schema.Literal("failed"),
    program: HostedProgram,
    lastOutput: HostedProgramLastOutput,
  }),
  Schema.Struct({
    status: Schema.Literals(["closed", "crashed"]),
    copies: Schema.NonEmptyArray(HostedBlenderKeptCopy),
    program: HostedProgram,
  }),
]);
export type HostedProgramState = typeof HostedProgramState.Type;

const heldBehind = {
  heldBehind: Schema.optionalKey(HostedBlenderHeldBehind),
  /** At most one per program: opening a working copy in one program leaves the others'. */
  copyTargets: Schema.optionalKey(Schema.NonEmptyArray(HostedProgramCopyTarget)),
  /**
   * The thread's other programs, one per profile, each with its own state. The state itself is
   * always Blender's, so a client from before them never shows another program as Blender.
   */
  others: Schema.optionalKey(Schema.NonEmptyArray(HostedProgramState)),
};

/**
 * A thread's hosted Blender. `unavailable` is a host that can never run one (not Linux);
 * `notSetUp` is a Linux host missing `missing`. `heldBehind` and `copyTargets`, in any state: see their types.
 */
export const HostedBlenderThreadState = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("unavailable"),
    reason: Schema.optionalKey(Schema.Literals(["platform", "distro", "sandboxedBlender"])),
  }),
  Schema.Struct({
    status: Schema.Literal("notSetUp"),
    missing: Schema.Array(HostedBlenderRequirement),
    ...heldBehind,
  }),
  Schema.Struct({ status: Schema.Literal("stopped"), ...heldBehind }),
  /** The last start never showed Blender's viewport window. Opening a file again retries. */
  Schema.Struct({ status: Schema.Literal("failed"), ...heldBehind }),
  /** No Blender running, and what earlier ones left for each file, newest first. */
  Schema.Struct({
    /** The newest copy's kind. */
    status: Schema.Literals(["closed", "crashed"]),
    copies: Schema.NonEmptyArray(HostedBlenderKeptCopy),
    ...heldBehind,
  }),
  Schema.Struct({ ...HostedBlenderRunningState.fields, ...heldBehind }),
]);
export type HostedBlenderThreadState = typeof HostedBlenderThreadState.Type;

/**
 * Which of a thread's hosted Blenders: its own working Blender, or the master Blender it shares
 * with the other threads working on the same master file. Absent means `working`.
 */
export const HostedBlenderRole = Schema.Literals(["working", "master"]);
export type HostedBlenderRole = typeof HostedBlenderRole.Type;

/**
 * The program the master opens in. This server always names it; one from before other programs
 * had masters names none, and its master is Blender's.
 */
const MasterProfile = Schema.optionalKey(HostedProgramProfileId);

/**
 * The thread's master file and where it is open. `none`: the thread has named no master yet.
 * `notOpen`: no master Blender has it; `desktop` is what T3 last found in the user's desktop
 * Blender: `open` there (Move into T3 can take it), or `noAddon`, a desktop Blender T3 can't ask.
 */
export const HostedBlenderMasterState = Schema.Union([
  Schema.Struct({ status: Schema.Literal("none") }),
  Schema.Struct({
    status: Schema.Literal("notOpen"),
    relativePath: TrimmedNonEmptyString,
    desktop: Schema.NullOr(Schema.Literals(["open", "noAddon"])),
    /** The desktop Blender has unsaved changes in it, which Move into T3 saves. */
    desktopDirty: Schema.Boolean,
    profile: MasterProfile,
  }),
  Schema.Struct({
    status: Schema.Literal("failed"),
    relativePath: TrimmedNonEmptyString,
    profile: MasterProfile,
    lastOutput: HostedProgramLastOutput,
  }),
  /** No master Blender running, and the one copy the last one left of the master file. */
  Schema.Struct({
    status: Schema.Literals(["closed", "crashed"]),
    relativePath: TrimmedNonEmptyString,
    copies: Schema.NonEmptyArray(HostedBlenderKeptCopy),
    profile: MasterProfile,
  }),
  Schema.Struct({
    ...HostedBlenderRunningState.fields,
    /** A desktop Blender T3 couldn't ask was running when it opened, and may have it open too. */
    desktopUnchecked: Schema.optionalKey(Schema.Boolean),
    profile: MasterProfile,
  }),
]);
export type HostedBlenderMasterState = typeof HostedBlenderMasterState.Type;

export const HostedBlenderSubscribeInput = Schema.Struct({ threadId: ThreadId });
export type HostedBlenderSubscribeInput = typeof HostedBlenderSubscribeInput.Type;

/**
 * The person answered "Open anyway?": a program that would pass the machine's memory or GPU
 * memory budget opens regardless. Without it such an open is refused with `notEnoughMemory`.
 */
const OpenAnyway = Schema.optionalKey(Schema.Boolean);

/** Opens the thread's master; `openAnyway` as for an open. */
export const HostedBlenderOpenMasterInput = Schema.Struct({
  threadId: ThreadId,
  openAnyway: OpenAnyway,
});
export type HostedBlenderOpenMasterInput = typeof HostedBlenderOpenMasterInput.Type;

export const HostedBlenderOpenInput = Schema.Struct({
  threadId: ThreadId,
  /** A `.blend` relative to the thread's workspace or worktree. */
  relativePath: TrimmedNonEmptyString,
});
export type HostedBlenderOpenInput = typeof HostedBlenderOpenInput.Type;

/**
 * Open in hosted Blender. `desktop` is the person's answer once the desktop Blender was found with
 * the file open: `openHere` opens the saved file anyway, `move` runs Move into T3 for it. Without
 * one, that open is refused with `desktopOpen` or `desktopUnsaved` so the person can choose.
 */
export const HostedBlenderOpenFileInput = Schema.Struct({
  threadId: ThreadId,
  /** Relative to the thread's workspace or worktree; a profile with no project takes none. */
  relativePath: Schema.optionalKey(TrimmedNonEmptyString),
  desktop: Schema.optionalKey(Schema.Literals(["openHere", "move"])),
  /**
   * Opens a working copy beside the file, whatever the profile's default. Without it the person's
   * open opens the file itself, and an agent's follows the profile's default. A folder project or
   * one with none is never copied.
   */
  workingCopy: Schema.optionalKey(Schema.Boolean),
  openAnyway: OpenAnyway,
});
export type HostedBlenderOpenFileInput = typeof HostedBlenderOpenFileInput.Type;

export const HostedBlenderQuitInput = Schema.Struct({
  threadId: ThreadId,
  /** Save the file before quitting. */
  save: Schema.Boolean,
  /**
   * The person chose Quit without saving in the save/discard dialog: only this discards what
   * Blender has unsaved. Any other quit without saving keeps it, as a settle does.
   */
  discard: Schema.optionalKey(Schema.Boolean),
  /**
   * With `discard` or `save`: the file the dialog named. Refused with `openFileChanged` when
   * Blender has another file open by then, so neither choice reaches another file.
   */
  openFile: Schema.optionalKey(HostedBlenderKeptFile),
  /**
   * The thread's master Blender: the thread stops holding it, and it quits once no other thread or
   * agent copy-back holds it. By `master` key it quits for every thread.
   */
  role: Schema.optionalKey(HostedBlenderRole),
  /** A master Blender by its key from the Running Blenders list, which may have no thread. */
  master: Schema.optionalKey(Schema.String),
});
export type HostedBlenderQuitInput = typeof HostedBlenderQuitInput.Type;

export const HostedBlenderDismissInput = Schema.Struct({
  threadId: ThreadId,
  /** The master's copy, shared by every thread whose master is that file. */
  role: Schema.optionalKey(HostedBlenderRole),
  /** Discards this copy; without one, clears a failed start. */
  key: Schema.optional(Schema.String),
  /** The copy's `keptAt` as the person saw it: a copy kept since is left alone. */
  keptAt: Schema.optionalKey(Schema.Number),
});
export type HostedBlenderDismissInput = typeof HostedBlenderDismissInput.Type;

export const HostedBlenderReopenInput = Schema.Struct({
  threadId: ThreadId,
  /** The master's copy, restored in the master Blender, which the thread joins. */
  role: Schema.optionalKey(HostedBlenderRole),
  /** The kept copy whose file to reopen. */
  key: Schema.String,
  /** Restore that recovery copy or autosave instead of the file as saved. */
  restore: Schema.Boolean,
  /**
   * In a running Blender, restore over its unsaved changes, which become the file's copy in turn.
   * Without it, such a restore fails with `restoreReplacesUnsaved`.
   */
  replaceUnsaved: Schema.optionalKey(Schema.Boolean),
});
export type HostedBlenderReopenInput = typeof HostedBlenderReopenInput.Type;

/** One hosted Blender on this server, for the Running Blenders list. */
export const HostedBlenderRunningBlender = Schema.Struct({
  threadId: ThreadId,
  status: Schema.Literals(["starting", "running"]),
  relativePath: TrimmedNonEmptyString,
  dirty: Schema.Boolean,
  /** The file Blender has open now, once it has said. */
  openFile: Schema.optionalKey(HostedBlenderKeptFile),
  memoryBytes: Schema.NullOr(Schema.Number),
  /** GPU memory it uses, where the GPU can be read. */
  gpuMemoryBytes: Schema.optionalKey(Schema.Number),
  /** A quit was held by these unsaved edits outside the .blend, which are still unsaved. */
  quitHeld: Schema.optionalKey(Schema.Literals(["images", "catalogs"])),
  /** A master Blender's own key, which Quit takes: it may have no thread left. */
  master: Schema.optionalKey(Schema.String),
  /** The program, when it isn't Blender, which Quit names by its profile. */
  program: Schema.optionalKey(HostedProgram),
  /** The hardware encoder refused its stream a session, so it encodes on the CPU. */
  softwareEncode: Schema.optionalKey(Schema.Boolean),
});
export type HostedBlenderRunningBlender = typeof HostedBlenderRunningBlender.Type;

export const HostedBlenderRunningList = Schema.Array(HostedBlenderRunningBlender);
export type HostedBlenderRunningList = typeof HostedBlenderRunningList.Type;
export const HostedBlenderThreadInput = Schema.Struct({
  threadId: ThreadId,
  role: Schema.optionalKey(HostedBlenderRole),
});
export type HostedBlenderThreadInput = typeof HostedBlenderThreadInput.Type;

const Fraction = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));

/**
 * How the viewport window showed the scene when a frame was frozen, so a mark drawn on that
 * frame can be cast into the scene later: the 3D view's `perspective_matrix` (row-major), and
 * where its drawing region sits in the window, as fractions from the top-left corner.
 */
export const HostedBlenderViewProjection = Schema.Struct({
  matrix: Schema.Array(Schema.Finite).check(Schema.isMinLength(16), Schema.isMaxLength(16)),
  region: Schema.Struct({ x: Fraction, y: Fraction, width: Fraction, height: Fraction }),
});
export type HostedBlenderViewProjection = typeof HostedBlenderViewProjection.Type;

/** The person's viewport window's camera, in Blender's scene coordinates. */
export const HostedBlenderViewCapture = Schema.Struct({
  /** Blender's own render of the viewport's 3D region, drawn with this camera, as a PNG. */
  screenshot: Schema.Struct({
    dataUrl: Schema.String,
    width: Schema.Int,
    height: Schema.Int,
  }),
  cameraView: PreviewAnnotationCameraViewSchema,
  projection: HostedBlenderViewProjection,
  /** The file Blender had open as it rendered: after File > Open, not the launch file. */
  openFile: Schema.optionalKey(HostedBlenderKeptFile),
  /** The scene as Blender rendered it, which its hits are cast in; opaque to clients. */
  scene: Schema.String,
});
export type HostedBlenderViewCapture = typeof HostedBlenderViewCapture.Type;

/** A point on the streamed window, as fractions of its width and height from the top-left. */
const WindowSample = Schema.Struct({ x: Fraction, y: Fraction });

export const HostedBlenderFindHitsInput = Schema.Struct({
  threadId: ThreadId,
  role: Schema.optionalKey(HostedBlenderRole),
  projection: HostedBlenderViewProjection,
  /** The capture's scene: Blender answers no hits once the scene has changed since. */
  scene: Schema.String,
  /** Each mark's samples, tried in order until one meets a surface. */
  marks: Schema.Array(Schema.Array(WindowSample).check(Schema.isMaxLength(256))).check(
    Schema.isMaxLength(64),
  ),
});
export type HostedBlenderFindHitsInput = typeof HostedBlenderFindHitsInput.Type;

/** What each mark covers, in the order of the marks; null where it meets nothing. */
export const HostedBlenderHits = Schema.Array(Schema.NullOr(PreviewAnnotationHitSchema));
export type HostedBlenderHits = typeof HostedBlenderHits.Type;

/** Shows or hides the Timeline strip in every hosted Blender's viewport window. */
export const HostedBlenderSetTimelineInput = Schema.Struct({ shown: Schema.Boolean });
export type HostedBlenderSetTimelineInput = typeof HostedBlenderSetTimelineInput.Type;

export const HostedBlenderSetViewInput = Schema.Struct({
  threadId: ThreadId,
  role: Schema.optionalKey(HostedBlenderRole),
  /** The file the link points at; refused when the thread's Blender has another file open. */
  relativePath: TrimmedNonEmptyString,
  /** A `#view=` link's camera position and target, in Blender's scene coordinates. */
  view: Schema.Struct({
    position: PreviewAnnotationVectorSchema,
    target: PreviewAnnotationVectorSchema,
  }),
});
export type HostedBlenderSetViewInput = typeof HostedBlenderSetViewInput.Type;

/**
 * A file the program doesn't open. Its wire value is from when only Blender opened files, and
 * older clients match it.
 */
export const NOT_PROGRAM_FILE = "notBlendFile";

export class HostedBlenderError extends Schema.TaggedError<HostedBlenderError>()(
  "HostedBlenderError",
  {
    reason: Schema.Literals([
      "unavailable",
      "notSetUp",
      "threadNotFound",
      "notInWorkspace",
      NOT_PROGRAM_FILE,
      "fileNotFound",
      "otherFileOpen",
      "openInAnotherThread",
      "saveFailed",
      "nothingToReopen",
      "recoveryPending",
      "notRunning",
      "noReply",
      "noViewport",
      "noScreenshot",
      "noMaster",
      "desktopUnreachable",
      "desktopOtherFile",
      "desktopDidNotQuit",
      "masterUnsaved",
      "masterChanged",
      "desktopAlias",
      "desktopOpen",
      "desktopUnsaved",
      "masterBusy",
      "openFileChanged",
      "changedOnDisk",
      "restoreFailed",
      "restoreReplacesUnsaved",
      "unkeepableEdits",
      "unsavedImages",
      "unsavedCatalogs",
      "discardUnconfirmed",
      "quitUnanswered",
      "sceneChanged",
      "stillSaving",
      "heldCopyInTheWay",
      "heldCopyNotDeleted",
      "heldCopyNotKept",
      "saveUnsupported",
      "saveNotConfirmed",
      "noWindowToClose",
      "workingCopyUnsupported",
      "copyNotSeparate",
      "copyFailed",
      "noWorkingCopy",
      "copyUnsaved",
      "copyUnsavedUnknown",
      "programOpen",
      "masterOpen",
      "restoreUnavailable",
      "copyNotCurrent",
      "copyChanged",
      "masterAccessNotKept",
      "inputUnsupported",
      "displayNotReady",
      "masterInOtherProgram",
      "hookPluginUnwritten",
      "quitInProgress",
      "profileDeleted",
      "notEnoughMemory",
      "needsAdmission",
      "threadEnded",
      "programNotFound",
      "profileUnconfirmed",
    ]),
    /** With `unsavedImages` from a save: the edited images Blender couldn't save. */
    images: Schema.optionalKey(Schema.Array(Schema.String)),
    /** With `restoreUnavailable`: where the kept copy is on the server. */
    copyPath: Schema.optionalKey(Schema.String),
    /** With `programOpen`: the program to quit first, by its name. */
    program: Schema.optionalKey(Schema.String),
    /** With `inputUnsupported`: the key or character T3 can't send. */
    key: Schema.optionalKey(Schema.String),
    /** With `notEnoughMemory`: who holds the memory, each with how much. */
    memoryHolders: Schema.optionalKey(Schema.Array(HostedProgramMemoryHolder)),
    /** With `notEnoughMemory`: whether system memory or the GPU's is short. */
    memoryShort: Schema.optionalKey(Schema.Literals(["memory", "gpuMemory"])),
    /** The underlying failure, where one was wrapped. */
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "profileDeleted":
        return "This program's profile was deleted, so T3 Code can't reopen it. Its copy stays where it is.";
      case "unavailable":
        return "Hosted Blender is not available on this host.";
      case "notSetUp":
        return "Hosted Blender is not set up on this host.";
      case "threadNotFound":
        return "The thread was not found.";
      case "notInWorkspace":
        return "Only files in the thread's workspace can be opened in a hosted Blender.";
      case NOT_PROGRAM_FILE:
        return "The program can't open this kind of file.";
      case "fileNotFound":
        return "The file was not found.";
      case "otherFileOpen":
        return "This thread's hosted Blender already has another file open. Quit it first.";
      case "openInAnotherThread":
        return "This file is already open in another thread's hosted Blender.";
      case "saveFailed":
        return "Blender could not save the file.";
      case "nothingToReopen":
        return "This thread has no closed hosted Blender to reopen.";
      case "recoveryPending":
        return "This thread's hosted Blender kept unsaved changes to this file. Reopen or discard them first.";
      case "notRunning":
        return "This thread has no hosted Blender running.";
      case "noReply":
        return "The hosted Blender didn't answer.";
      case "noViewport":
        return "The hosted Blender has no viewport window open.";
      case "noScreenshot":
        return "The hosted Blender couldn't take a picture of its viewport.";
      case "noMaster":
        return "This thread hasn't named a master file yet.";
      case "desktopUnreachable":
        return "T3 Code can't reach the desktop Blender's MCP add-on, so it can't move the file. Save and close it there, then open the master here.";
      case "desktopOtherFile":
        return "The desktop Blender no longer has this master open.";
      case "desktopDidNotQuit":
        return "The desktop Blender didn't save and quit. Check it for an error, then try again.";
      case "desktopOpen":
        return "The desktop Blender has this file open too. Move it into T3 Code, or open it here as well.";
      case "desktopUnsaved":
        return "The desktop Blender has this file open with unsaved changes. Move it into T3 Code to keep them, or open the saved file here without them.";
      case "masterUnsaved":
        return "This thread's master Blender has unsaved changes. Save or quit it in the Blender pane's Master view first.";
      case "masterChanged":
        return "This thread's master changed. Check the Blender pane and try again.";
      case "masterBusy":
        return "The master Blender is busy finishing an earlier request to quit. Try again in a moment.";
      case "openFileChanged":
        return "The hosted Blender has another file open now. Check which file you're quitting and try again.";
      case "desktopAlias":
        return "The desktop Blender has this master open under another name, so its save wouldn't reach the master. Open the master itself there, or quit it and open the master here.";
      case "changedOnDisk":
        return "The file changed on disk after this Blender loaded it, so Blender didn't save over it. Show the Blender pane to load the file as it is now; its unsaved changes are kept as a recovery copy.";
      case "restoreFailed":
        return "Blender couldn't restore the kept changes. The copy is still kept.";
      case "restoreReplacesUnsaved":
        return "This Blender has unsaved changes the restore would replace.";
      case "unkeepableEdits":
        return "This Blender has unsaved image or asset catalog edits a recovery copy can't keep. Save or discard them first.";
      case "unsavedImages":
        if (this.images !== undefined && this.images.length > 0) {
          const names = this.images.slice(0, 3).join(", ");
          const more = this.images.length > 3 ? ` and ${this.images.length - 3} more` : "";
          return `Blender saved the images it could, but couldn't save ${names}${more}, so it didn't save the file or quit. Save them somewhere Blender can write, or pack them into the .blend, then Save and quit again.`;
        }
        return "Blender has unsaved image edits, which quitting would lose: they live outside the .blend, so its recovery copy can't keep them. Save them in Blender's Image Editor (Image > Save All Images) first, or quit without saving to discard them.";
      case "unsavedCatalogs":
        return "Blender has unsaved asset catalog edits, which quitting would lose: they live outside the .blend, so its recovery copy can't keep them. Save them in Blender's asset browser first, or quit without saving to discard them.";
      case "discardUnconfirmed":
        return "Blender didn't answer, so it stays open with its changes. If it still doesn't answer, choosing Quit without saving again stops it and keeps what Blender last autosaved.";
      case "sceneChanged":
        return "The scene changed since the picture was taken, so its marks can't name objects.";
      case "quitUnanswered":
        return "The program didn't answer, so it stays open, and the quit won't run later on its own. Try again once it has finished what it's doing.";
      case "stillSaving":
        return "Blender is still saving its last copy of this file from before T3 Code restarted. Try again in a moment.";
      case "heldCopyNotDeleted":
        return "T3 Code couldn't delete the held working copy, so it is still held. Try again.";
      case "heldCopyNotKept":
        return "T3 Code couldn't save your answer to keep the held working copy, so it may ask again. Try again.";
      case "saveUnsupported":
        return "T3 Code has no way to save this program's file. Save it in the program's pane.";
      case "saveNotConfirmed":
        return "T3 Code asked the program to save but couldn't confirm the file was saved, so the program stays open. Check it in the pane.";
      case "hookPluginUnwritten":
        return "This program's hook names {plugin}, a file T3 Code writes only for the programs it ships. Name your plugin's own path in the hook's arguments.";
      case "profileUnconfirmed":
        return "Confirm this profile in Settings › Hosted programs before opening it.";
      case "programNotFound":
        return "The program this profile runs isn't installed on this host, or isn't where its profile looks.";
      case "quitInProgress":
        return "The program said it is quitting but hasn't finished, so T3 Code leaves it running. Check it in the pane.";
      case "threadEnded":
        return "This thread settled while its program waited to open, so it didn't open.";
      case "needsAdmission":
        return "Opening this would start a new program, which has to wait for memory first.";
      case "notEnoughMemory":
        return this.memoryShort === "gpuMemory"
          ? "Not enough GPU memory to open this program."
          : "Not enough memory to open this program.";
      case "noWindowToClose":
        return "The program has no main window T3 Code can ask to close. Quit it in its pane.";
      case "workingCopyUnsupported":
        return "This program opens its folder or starts empty, so T3 Code makes no working copy of it.";
      case "copyNotSeparate":
        return "Another file already has the working copy's name and isn't a separate copy. Move it aside, then try again.";
      case "copyFailed":
        return "T3 Code couldn't copy the file.";
      case "noWorkingCopy":
        return "This thread has no working copy T3 Code made to copy back.";
      case "copyUnsaved":
        return "The working copy has unsaved changes. Save it first, then copy it back.";
      case "copyUnsavedUnknown":
        return "T3 Code can't tell whether the working copy has unsaved changes. Save it in its pane, or quit it, then copy it back.";
      case "programOpen":
        return `Quit ${this.program ?? "the program"} first: T3 Code can't tell what it has open.`;
      case "copyNotCurrent":
        return "This thread's working copy changed since you chose to copy it back. Check its copies menu and try again.";
      case "copyChanged":
        return "The working copy was saved while it was being copied back, so the master was left as it was. Try again.";
      case "masterAccessNotKept":
        return "T3 Code couldn't give the copy the master's group and access list, so the master was left as it was.";
      case "masterInOtherProgram":
        return "This master is open in another program in T3 Code, and T3 Code never opens one file in two programs. Ask the user to quit it there first.";
      case "displayNotReady":
        return "The program's window doesn't fill its hidden display yet, so there is nothing to capture. Try again in a moment.";
      case "inputUnsupported":
        return `T3 can't send ${this.key === undefined ? "that input" : JSON.stringify(this.key)} to a hosted program: it types printable ASCII, newlines and tabs, and keys by name such as Enter, Escape, Ctrl+S or F5.`;
      case "restoreUnavailable":
        return this.copyPath === undefined
          ? "This program can't restore kept changes in T3 Code. Reopen the file as saved."
          : `This program can't restore kept changes in T3 Code. The kept copy is at ${this.copyPath}: open it in the program yourself, or reopen the file as saved.`;
      case "masterOpen":
        return "The master is open in a hosted program, whose next save would undo the copy-back. Save and quit it first.";
      case "heldCopyInTheWay":
        return "T3 Code is holding this thread's working copy, but another file now has its name in the project, so T3 Code didn't put the copy back. Move that file aside, then try again.";
    }
  }
}

/**
 * Any hosted program's error, Blender's included. Its wire tag stays `HostedBlenderError`, which
 * older clients match.
 */
export const HostedProgramError = HostedBlenderError;
export type HostedProgramError = HostedBlenderError;

export const HostedBlenderController = Schema.Literals(["unclaimed", "you", "another-viewer"]);
export type HostedBlenderController = typeof HostedBlenderController.Type;

/** Linux evdev pointer buttons: left, right, middle, back, forward. */
export const HostedBlenderPointerButton = Schema.Literals([272, 273, 274, 275, 276]);
export type HostedBlenderPointerButton = typeof HostedBlenderPointerButton.Type;

const StreamCoordinate = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 7680 }));
const MotionDelta = Schema.Number.check(Schema.isBetween({ minimum: -10_000, maximum: 10_000 }));
const XkbName = (maxLength: number) =>
  Schema.String.check(Schema.isPattern(new RegExp(`^[a-z0-9_]{0,${maxLength}}$`)));

/** An xkb layout and variant, such as `de` or `us` with `dvorak`. */
export const HostedBlenderKeymap = Schema.Struct({
  layout: XkbName(16).check(Schema.isMinLength(1)),
  variant: XkbName(32),
});
export type HostedBlenderKeymap = typeof HostedBlenderKeymap.Type;

/** Input from the viewer in control; the server drops it from anyone else. */
export const HostedBlenderInputMessage = Schema.Union([
  /** Where the local cursor is, in stream pixels. */
  Schema.Struct({ type: Schema.Literal("pointer"), x: StreamCoordinate, y: StreamCoordinate }),
  /** Relative motion in stream pixels, sent while Blender holds the mouse. */
  Schema.Struct({ type: Schema.Literal("pointerMotion"), dx: MotionDelta, dy: MotionDelta }),
  Schema.Struct({
    type: Schema.Literal("button"),
    button: HostedBlenderPointerButton,
    pressed: Schema.Boolean,
  }),
  /** `wheel` scrolls in notches (`steps`); `finger` is a trackpad's continuous scroll. */
  Schema.Struct({
    type: Schema.Literal("scroll"),
    axis: Schema.Literals(["vertical", "horizontal"]),
    source: Schema.Literals(["wheel", "finger"]),
    value: MotionDelta,
    steps: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: -100, maximum: 100 }))),
  }),
  /** A physical key as a Linux evdev code. */
  Schema.Struct({
    type: Schema.Literal("key"),
    code: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 767 })),
    pressed: Schema.Boolean,
  }),
  Schema.Struct({ type: Schema.Literal("keymap"), ...HostedBlenderKeymap.fields }),
]);
export type HostedBlenderInputMessage = typeof HostedBlenderInputMessage.Type;

/** Server → viewer text messages on the stream route. Frames are binary SEMU packets. */
export const HostedBlenderStreamServerMessage = Schema.Union([
  /** The size of the frames that follow, in stream pixels. */
  Schema.Struct({
    type: Schema.Literal("viewport"),
    width: Schema.Int,
    height: Schema.Int,
  }),
  /**
   * Who controls the viewport window's mouse and keyboard. `canOperate` is whether this viewer
   * may take control at all. A viewer that goes from `you` to `another-viewer` was taken over.
   */
  Schema.Struct({
    type: Schema.Literal("control"),
    canOperate: Schema.Boolean,
    controller: HostedBlenderController,
  }),
  /** Blender captured the mouse (a grab or an orbit) and hid its cursor, or let it go. */
  Schema.Struct({ type: Schema.Literal("cursor"), captured: Schema.Boolean }),
  Schema.Struct({
    type: Schema.Literal("stats"),
    encoder: Schema.String,
    /**
     * `output` when the compositor can't follow the viewport window, so the stream is the whole
     * display, Blender's main window included.
     */
    target: Schema.Literals(["window", "output"]),
    memoryBytes: Schema.NullOr(Schema.Number),
    gpuMemoryBytes: Schema.optionalKey(Schema.Number),
    /** The hardware encoder refused a session, so this stream encodes on the CPU. */
    softwareEncode: Schema.optionalKey(Schema.Boolean),
  }),
  /** The answer to a viewer's `ping`: the link is alive, even with no frame to send. */
  Schema.Struct({ type: Schema.Literal("pong") }),
]);
export type HostedBlenderStreamServerMessage = typeof HostedBlenderStreamServerMessage.Type;

/** Viewer → server messages on the stream route. */
export const HostedBlenderStreamClientMessage = Schema.Union([
  /** The last frame arrived; the next one may be sent. */
  Schema.Struct({ type: Schema.Literal("ack") }),
  /**
   * Is the link alive? Answered at once with `pong`, which an idle viewport (no frames, no
   * stats) never otherwise sends. Servers from before it ignore it.
   */
  Schema.Struct({ type: Schema.Literal("ping") }),
  /**
   * The pane's size in device pixels. The display follows the viewer in control, or else the
   * one that most recently opened or showed its pane.
   */
  Schema.Struct({
    type: Schema.Literal("resize"),
    width: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 7680 })),
    height: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4320 })),
  }),
  /**
   * Whether the pane is on screen; a viewer starts visible. With no viewer on screen, capture and
   * encoding stop, and a pane shown again starts on a keyframe. Control is kept while hidden.
   */
  Schema.Struct({ type: Schema.Literal("visibility"), visible: Schema.Boolean }),
  /**
   * Needs `terminal:operate`. With `takeOver`, control moves here from whoever has it;
   * otherwise it is taken only when nobody has it.
   */
  Schema.Struct({ type: Schema.Literal("takeControl"), takeOver: Schema.Boolean }),
  Schema.Struct({ type: Schema.Literal("releaseControl") }),
  ...HostedBlenderInputMessage.members,
]);
export type HostedBlenderStreamClientMessage = typeof HostedBlenderStreamClientMessage.Type;

/** What a viewer sends besides acks, its size and visibility: taking control, and input. */
export type HostedBlenderViewerMessage = Exclude<
  HostedBlenderStreamClientMessage,
  { readonly type: "ack" | "resize" | "visibility" }
>;

/** `blender_start`: the master file an agent wants changed, from the thread's workspace. */
export const HostedBlenderToolStartInput = Schema.Struct({
  path: TrimmedNonEmptyString.annotate({
    description:
      "The master `.blend`: the file the user wants changed, absolute or relative to the thread's workspace. T3 opens a working copy of it.",
  }),
});
export type HostedBlenderToolStartInput = typeof HostedBlenderToolStartInput.Type;

export const HostedBlenderToolStartResult = Schema.Struct({
  /** The working copy's absolute path, beside the master. */
  workingCopy: Schema.String,
  master: Schema.String,
  /** False when the thread's earlier working copy was kept. */
  created: Schema.Boolean,
  /**
   * The thread's last Blender on the working copy ended with unsaved changes, which T3 kept and
   * restored: the copy opened with them, unsaved.
   */
  restoredUnsavedChanges: Schema.optionalKey(Schema.Boolean),
  /**
   * T3 had held the working copy outside the project since the thread finished, and put it back;
   * the master changed since then, so what the copy was made from is no longer the master.
   */
  masterChangedSinceHeld: Schema.optionalKey(Schema.Boolean),
  status: Schema.Literals(["starting", "running"]),
  /** The MCP server whose tools edit the working copy. */
  mcpServer: Schema.String,
});
export type HostedBlenderToolStartResult = typeof HostedBlenderToolStartResult.Type;

export const HostedBlenderToolStatusResult = Schema.Struct({
  blenders: Schema.Array(
    Schema.Struct({
      role: HostedBlenderRole,
      /**
       * `held`: the working copy is held outside the project; `blender_start` puts it back.
       * `waiting`: a `blender_start` waiting for memory.
       */
      status: Schema.Literals([
        "waiting",
        "starting",
        "running",
        "failed",
        "closed",
        "crashed",
        "held",
      ]),
      /** With `waiting`: who holds the memory it waits for. */
      waiting: Schema.optionalKey(Schema.String),
      /** The file's absolute path; absent for a start that failed or an untitled scene. */
      file: Schema.optionalKey(Schema.String),
      /** Closed or crashed: a recovery copy of its session that Reopen in the pane can restore. */
      recovery: Schema.optionalKey(Schema.Boolean),
      unsavedChanges: Schema.optionalKey(Schema.Boolean),
      /** Whether its Blender MCP takes this thread's `blender-hosted` calls. */
      agentAccess: Schema.optionalKey(Schema.Boolean),
      /**
       * Why that access ended: switched off (or, for a master, this thread's session ended), T3
       * lost its connection to Blender, or Blender has another file open.
       */
      agentAccessEnded: Schema.optionalKey(
        Schema.Literals(["revoked", "connectionLost", "otherFile"]),
      ),
      /** T3 never gave access: the Blender's Blender Lab version is one T3 hasn't tested. */
      agentAccessRefused: Schema.optionalKey(Schema.Literal("untestedBlenderLab")),
      /** Without access: what gets it back, as `blender_start` or `blender_master_open` says. */
      agentAccessHelp: Schema.optionalKey(Schema.String),
    }),
  ),
  /** The machine's running and waiting heavy runs, from every thread and T3 home; absent when none. */
  heavyRuns: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type HostedBlenderToolStatusResult = typeof HostedBlenderToolStatusResult.Type;

export const HostedBlenderToolMasterOpenInput = Schema.Struct({
  path: TrimmedNonEmptyString.annotate({
    description:
      "The master `.blend`, not your working copy: absolute or relative to the thread's workspace.",
  }),
});
export type HostedBlenderToolMasterOpenInput = typeof HostedBlenderToolMasterOpenInput.Type;

export const HostedBlenderToolMasterOpenResult = Schema.Struct({
  master: Schema.String,
  /** `desktop`: the user's desktop Blender has it open, so copy back goes through `blender`. */
  status: Schema.Literals(["desktop", "starting", "running"]),
  /** The MCP server to copy back through. */
  mcpServer: Schema.String,
  /** A desktop Blender is running that T3 couldn't ask; it may have the master open too. */
  desktopUnchecked: Schema.optionalKey(Schema.Boolean),
  /** The user shows the master in the Programs pane, so it stays open after your copy-back. */
  shownByUser: Schema.optionalKey(Schema.Boolean),
});
export type HostedBlenderToolMasterOpenResult = typeof HostedBlenderToolMasterOpenResult.Type;

export const HostedBlenderToolQuitInput = Schema.Struct({
  save: Schema.Boolean.annotate({
    description: "Save the working copy first. Quitting without saving loses unsaved edits.",
  }),
});
export type HostedBlenderToolQuitInput = typeof HostedBlenderToolQuitInput.Type;

/** Why a hosted Blender tool could not act; the reason is written for the agent. */
export class HostedBlenderToolError extends Schema.TaggedError<HostedBlenderToolError>()(
  "HostedBlenderToolError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

/** Why any hosted program's tool could not act. Its wire tag stays `HostedBlenderToolError`. */
export const HostedProgramToolError = HostedBlenderToolError;
export type HostedProgramToolError = HostedBlenderToolError;
