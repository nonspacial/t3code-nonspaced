import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { HostedBlenderRole } from "./hostedBlender.ts";
import {
  HostedProgramHookMessage,
  HostedProgramLastOutput,
  HostedProgramProfile,
  HostedProgramProfileDraft,
  HostedProgramProfileId,
  HostedProgramProfileOrigin,
} from "./hostedProgram.ts";

const Profile = HostedProgramProfileId.annotate({
  description: 'The program\'s profile id, such as "blender".',
});

const Role = HostedBlenderRole.annotate({
  description: "`master`: the master a working copy copies back into. Default `working`.",
});

export const HostedProgramToolOpenInput = Schema.Struct({
  profile: Profile,
  path: Schema.optionalKey(
    TrimmedNonEmptyString.annotate({
      description:
        "The file or folder to open, absolute or relative to the thread's workspace. Required unless the program opens no file.",
    }),
  ),
  workingCopy: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "A working copy beside the file instead of the file itself. Set it when the user asks for a copy; omit it for the profile's default.",
    }),
  ),
});
export type HostedProgramToolOpenInput = typeof HostedProgramToolOpenInput.Type;

export const HostedProgramToolOpenResult = Schema.Struct({
  profile: HostedProgramProfileId,
  /** What the program opened: the file itself, a working copy beside it, or nothing. */
  opened: Schema.Literals(["direct", "workingCopy", "empty"]),
  /** The file or folder open, absolute; the working copy when one opened. */
  file: Schema.optionalKey(Schema.String),
  /** With a working copy: the file it was made from. */
  master: Schema.optionalKey(Schema.String),
  /** With a working copy: false when the thread's earlier copy was kept. */
  created: Schema.optionalKey(Schema.Boolean),
  restoredUnsavedChanges: Schema.optionalKey(Schema.Boolean),
  masterChangedSinceHeld: Schema.optionalKey(Schema.Boolean),
  /** `waiting`: in the machine's heavy-run queue for memory; T3 opens it once there is room. */
  status: Schema.Literals(["waiting", "starting", "running"]),
  /** With `waiting`: who holds the memory it waits for. */
  waiting: Schema.optionalKey(Schema.String),
  /** The MCP server that drives it; without one, use `program_screenshot` and `program_input`. */
  mcpServer: Schema.optionalKey(Schema.String),
});
export type HostedProgramToolOpenResult = typeof HostedProgramToolOpenResult.Type;

export const HostedProgramToolMasterOpenInput = Schema.Struct({
  profile: Profile,
  path: TrimmedNonEmptyString.annotate({
    description:
      "The master, not your working copy: absolute or relative to the thread's workspace.",
  }),
});
export type HostedProgramToolMasterOpenInput = typeof HostedProgramToolMasterOpenInput.Type;

export const HostedProgramToolMasterOpenResult = Schema.Struct({
  profile: HostedProgramProfileId,
  master: Schema.String,
  /** `desktop`: the user's desktop Blender has it open, so copy back goes through `blender`. */
  status: Schema.Literals(["desktop", "waiting", "starting", "running"]),
  /** With `waiting`: who holds the memory it waits for. */
  waiting: Schema.optionalKey(Schema.String),
  /** The MCP server to copy back through; without one, use `program_screenshot` and `program_input`. */
  mcpServer: Schema.optionalKey(Schema.String),
  /** A desktop Blender is running that T3 couldn't ask; it may have the master open too. */
  desktopUnchecked: Schema.optionalKey(Schema.Boolean),
  /** The user shows the master in the Programs pane, so it stays open after your copy-back. */
  shownByUser: Schema.optionalKey(Schema.Boolean),
});
export type HostedProgramToolMasterOpenResult = typeof HostedProgramToolMasterOpenResult.Type;

export const HostedProgramToolMasterCloseInput = Schema.Struct({
  profile: Profile,
});
export type HostedProgramToolMasterCloseInput = typeof HostedProgramToolMasterCloseInput.Type;

export const HostedProgramToolMasterCloseResult = Schema.Struct({
  profile: HostedProgramProfileId,
  /**
   * `closed`: T3 closed it, or another thread still uses it. `shownByUser`: the user shows it in
   * the Programs pane, so it stays open for them. `unsaved`: it has unsaved changes, so it stays
   * open: save it and call again, or ask the user. `notAnswered`: Blender didn't answer the close.
   * `desktop`: the user's desktop Blender has it, which T3 never closes. `notOpen`: nothing to close.
   */
  status: Schema.Literals([
    "closed",
    "shownByUser",
    "unsaved",
    "notAnswered",
    "desktop",
    "notOpen",
  ]),
});
export type HostedProgramToolMasterCloseResult = typeof HostedProgramToolMasterCloseResult.Type;

export const HostedProgramToolCopyBackInput = Schema.Struct({
  profile: Profile,
  objects: Schema.optionalKey(
    Schema.Array(TrimmedNonEmptyString).annotate({
      description:
        "Blender, always: the objects you changed or added, `[]` if you only deleted or changed settings. Used only when T3 merges, as your copy no longer mirrors the master: each, with everything it uses, then replaces the master's of the same name.",
    }),
  ),
  wholeFile: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Only when the user asks: save the whole working copy over the master even where it changed, keeping the old one as `<name>.backup-<time>`.",
    }),
  ),
  masterRevision: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "Only after `masterChanged` and the user agrees: the `masterRevision` it gave. Your objects and what they use then replace the master's even where it changed them.",
    }),
  ),
});
export type HostedProgramToolCopyBackInput = typeof HostedProgramToolCopyBackInput.Type;

export const HostedProgramToolCopyBackResult = Schema.Struct({
  profile: HostedProgramProfileId,
  /** The master, absolute. */
  master: Schema.optionalKey(Schema.String),
  /**
   * `copied`: done. `masterChanged`: the master changed since your copy was made, so nothing was
   * copied. `masterOpen`: a Blender has the master open, so copy back inside it. `running`: still
   * copying back; T3 tells this thread how it went.
   */
  status: Schema.Literals(["copied", "masterChanged", "masterOpen", "running"]),
  /**
   * With `copied`: `wholeFile`, the working copy as saved replaced the master; `objects`, only the
   * named objects and what they use did, as the copy no longer mirrored the master.
   */
  mode: Schema.optionalKey(Schema.Literals(["wholeFile", "objects"])),
  /** Objects that replaced the master's of the same name. */
  replaced: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Objects the master didn't have, in the collections they are in in your copy. */
  added: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Objects whose collection in your copy the master doesn't have: they went into the scene's. */
  sceneCollection: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Data your objects use (`kind:name`) that replaced the master's of the same name. */
  alsoReplaced: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Where the master's last version is kept. */
  backup: Schema.optionalKey(Schema.String),
  /** With `masterChanged`: the master's version now, for a copy-back the user agreed to. */
  masterRevision: Schema.optionalKey(Schema.String),
  /** What to do next. */
  next: Schema.optionalKey(Schema.String),
});
export type HostedProgramToolCopyBackResult = typeof HostedProgramToolCopyBackResult.Type;

export const HostedProgramToolQuitInput = Schema.Struct({
  profile: Profile,
  save: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Save first, through its hook or else its save shortcut; an error says when T3 couldn't confirm the save.",
    }),
  ),
});
export type HostedProgramToolQuitInput = typeof HostedProgramToolQuitInput.Type;

export const HostedProgramToolQuitResult = Schema.Struct({
  /** The program's own save prompt is up in the pane, waiting for the user to answer. */
  waitingAtPrompt: Schema.optionalKey(Schema.Boolean),
});
export type HostedProgramToolQuitResult = typeof HostedProgramToolQuitResult.Type;

export const HostedProgramToolStatusResult = Schema.Struct({
  programs: Schema.Array(
    Schema.Struct({
      profile: HostedProgramProfileId,
      role: HostedBlenderRole,
      /** `waiting`: an open waiting in the heavy-run queue for memory. */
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
      /** Memory it uses now; a program several threads share counts once. */
      memoryBytes: Schema.optionalKey(NonNegativeInt),
      /** GPU memory it uses now, where the GPU can be read. */
      gpuMemoryBytes: Schema.optionalKey(NonNegativeInt),
      /** Absolute; absent for an empty start or a start that failed. */
      file: Schema.optionalKey(Schema.String),
      /** The project's folder, or the folder of its file. */
      folder: Schema.optionalKey(Schema.String),
      /** `unknown`: nothing tells T3, so never treat it as saved. */
      unsaved: Schema.optionalKey(Schema.Literals(["yes", "no", "unknown"])),
      /** The program's own save prompt is up in the pane. */
      waitingAtPrompt: Schema.optionalKey(Schema.Boolean),
      /** The GPU's encoder refused its stream, so the CPU encodes what the pane shows. */
      softwareEncode: Schema.optionalKey(Schema.Boolean),
      /** What its control hook tells T3 and does for it; empty without one. */
      hook: Schema.optionalKey(Schema.Array(HostedProgramHookMessage)),
      /** The MCP server T3 gives this thread for it. */
      mcpServer: Schema.optionalKey(Schema.String),
      /** The port its MCP listens on, as `{port}` fills a profile's command. */
      port: Schema.optionalKey(Schema.Int),
      /** This run's id, also in the program's `T3_PROGRAM_INSTANCE_ID`. */
      instanceId: Schema.optionalKey(Schema.String),
      /** Whether you can drive it now; `agentAccessHelp` says why not and what gets it back. */
      agentAccess: Schema.optionalKey(Schema.Boolean),
      agentAccessEnded: Schema.optionalKey(
        Schema.Literals(["revoked", "connectionLost", "otherFile"]),
      ),
      agentAccessRefused: Schema.optionalKey(Schema.Literal("untestedBlenderLab")),
      agentAccessHelp: Schema.optionalKey(Schema.String),
      /** Closed or crashed: a recovery copy the pane can restore. */
      recovery: Schema.optionalKey(Schema.Boolean),
      /** A failed start: the program's last lines of output, which usually say why. */
      lastOutput: HostedProgramLastOutput,
    }),
  ),
  /**
   * Every heavy run and hosted program on the machine, running or waiting: who holds how much
   * memory. Hosted programs are never stopped for memory.
   */
  heavyRuns: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type HostedProgramToolStatusResult = typeof HostedProgramToolStatusResult.Type;

export const HostedProgramToolScreenshotInput = Schema.Struct({
  profile: Profile,
  role: Schema.optionalKey(Role),
});
export type HostedProgramToolScreenshotInput = typeof HostedProgramToolScreenshotInput.Type;

const Coordinate = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const Button = Schema.Literals(["left", "right", "middle"]).annotate({
  description: "Default `left`.",
});

/** One step of `program_input`, in the latest screenshot's pixels. */
export const HostedProgramInputAction = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("click"),
    x: Coordinate,
    y: Coordinate,
    button: Schema.optionalKey(Button),
  }),
  Schema.Struct({
    type: Schema.Literal("doubleClick"),
    x: Coordinate,
    y: Coordinate,
    button: Schema.optionalKey(Button),
  }),
  Schema.Struct({
    type: Schema.Literal("drag"),
    from: Schema.Struct({ x: Coordinate, y: Coordinate }),
    to: Schema.Struct({ x: Coordinate, y: Coordinate }),
    button: Schema.optionalKey(Button),
  }),
  Schema.Struct({
    type: Schema.Literal("scroll"),
    x: Coordinate,
    y: Coordinate,
    /** Wheel steps; positive scrolls down. */
    dy: Schema.optionalKey(Schema.Int.annotate({ description: "Wheel steps; positive is down." })),
    dx: Schema.optionalKey(Schema.Int.annotate({ description: "Wheel steps; positive is right." })),
  }),
  Schema.Struct({
    type: Schema.Literal("type"),
    text: Schema.String.annotate({ description: "Printable ASCII, newlines and tabs." }),
  }),
  Schema.Struct({
    type: Schema.Literal("key"),
    keys: TrimmedNonEmptyString.annotate({
      description:
        "A key or combo: `Enter`, `Escape`, `Ctrl+S`, `Shift+Tab`, `Alt+F4`, `Ctrl+Shift+Z`.",
    }),
  }),
]);
export type HostedProgramInputAction = typeof HostedProgramInputAction.Type;

export const HostedProgramToolInputInput = Schema.Struct({
  profile: Profile,
  role: Schema.optionalKey(Role),
  actions: Schema.NonEmptyArray(HostedProgramInputAction).annotate({
    description: "Done in order.",
  }),
});
export type HostedProgramToolInputInput = typeof HostedProgramToolInputInput.Type;

/** A new frame of the program's display, as its pixels are now. */
export const HostedProgramToolScreenshotResult = Schema.Struct({
  profile: HostedProgramProfileId,
  screenshot: Schema.Struct({
    mimeType: Schema.Literal("image/png"),
    data: Schema.String,
    width: NonNegativeInt,
    height: NonNegativeInt,
  }),
});
export type HostedProgramToolScreenshotResult = typeof HostedProgramToolScreenshotResult.Type;

export const HostedProgramToolProfilesInput = Schema.Struct({
  profile: Schema.optionalKey(
    HostedProgramProfileId.annotate({
      description: "A profile to return in full, as a model for one you write.",
    }),
  ),
});
export type HostedProgramToolProfilesInput = typeof HostedProgramToolProfilesInput.Type;

export const HostedProgramToolProfilesResult = Schema.Struct({
  profiles: Schema.Array(
    Schema.Struct({
      id: HostedProgramProfileId,
      name: Schema.String,
      /** `shipped` with T3, or made by the `user` or an `agent`. */
      origin: HostedProgramProfileOrigin,
      /** A person approved what it runs; below Full access you can open only confirmed ones. */
      confirmed: Schema.Boolean,
      /** This thread's agent made it: while unconfirmed, you may change or delete it. */
      madeByYou: Schema.optionalKey(Schema.Boolean),
      /** The user's "Allow agents" for it. */
      agentsAllowed: Schema.Boolean,
      /** Its `find` names a program on this machine. */
      installed: Schema.Boolean,
      program: Schema.optionalKey(Schema.String),
      /** What `path` opens: a file, a folder, or nothing. */
      opens: Schema.Literals(["file", "folder", "none"]),
      extensions: Schema.Array(Schema.String),
      /** The MCP server T3 registers for it, if any. */
      mcp: Schema.optionalKey(Schema.String),
    }),
  ),
  /**
   * The profile named in the input, while the user lets agents use it. Its variables' values
   * show only for an unconfirmed profile your thread made.
   */
  profile: Schema.optionalKey(HostedProgramProfile),
});
export type HostedProgramToolProfilesResult = typeof HostedProgramToolProfilesResult.Type;

export const HostedProgramToolProfileSaveInput = Schema.Struct({
  profile: HostedProgramProfileDraft.annotate({
    description:
      "The whole profile, new or one this thread made before (same `id`). `launch.command` is an argv, never a shell line; its first element is replaced by the program `find` locates. `{file}`, `{folder}` and `{instanceId}` are filled per element.",
  }),
});
export type HostedProgramToolProfileSaveInput = typeof HostedProgramToolProfileSaveInput.Type;

export const HostedProgramToolProfileSaveResult = Schema.Struct({
  profile: HostedProgramProfileId,
  /** Always false: only the user confirms a profile. */
  confirmed: Schema.Boolean,
  /** What the user must do before you can open it. */
  help: Schema.String,
});
export type HostedProgramToolProfileSaveResult = typeof HostedProgramToolProfileSaveResult.Type;

export const HostedProgramToolProfileDeleteInput = Schema.Struct({
  profile: HostedProgramProfileId.annotate({
    description: "An unconfirmed profile this thread's agent made.",
  }),
});
export type HostedProgramToolProfileDeleteInput = typeof HostedProgramToolProfileDeleteInput.Type;

export const HostedProgramToolProfileDeleteResult = Schema.Struct({
  profile: HostedProgramProfileId,
});
export type HostedProgramToolProfileDeleteResult = typeof HostedProgramToolProfileDeleteResult.Type;
