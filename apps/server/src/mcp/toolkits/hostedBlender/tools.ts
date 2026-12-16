import {
  HostedBlenderToolError,
  HostedBlenderToolMasterOpenInput,
  HostedBlenderToolMasterOpenResult,
  HostedBlenderToolQuitInput,
  HostedBlenderToolStartInput,
  HostedBlenderToolStartResult,
  HostedBlenderToolStatusResult,
  HostedProgramToolCopyBackInput,
  HostedProgramToolCopyBackResult,
  HostedProgramToolInputInput,
  HostedProgramToolMasterCloseInput,
  HostedProgramToolMasterCloseResult,
  HostedProgramToolMasterOpenInput,
  HostedProgramToolMasterOpenResult,
  HostedProgramToolOpenInput,
  HostedProgramToolOpenResult,
  HostedProgramToolProfileDeleteInput,
  HostedProgramToolProfileDeleteResult,
  HostedProgramToolProfileSaveInput,
  HostedProgramToolProfileSaveResult,
  HostedProgramToolProfilesInput,
  HostedProgramToolProfilesResult,
  HostedProgramToolQuitInput,
  HostedProgramToolQuitResult,
  HostedProgramToolScreenshotInput,
  HostedProgramToolScreenshotResult,
  HostedProgramToolStatusResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as HostedProgram from "../../../hostedProgram/HostedProgram.ts";
import * as HostedBlenderAgents from "../../../hostedProgram/HostedBlenderAgents.ts";
import * as ProgramMcpProxy from "../../../hostedProgram/ProgramMcpProxy.ts";
import * as ProgramAgents from "../../../hostedProgram/ProgramAgents.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  HostedProgram.HostedProgram,
  HostedBlenderAgents.HostedBlenderAgents,
  ThreadManagementService.ThreadManagementService,
  ProjectService.ProjectService,
  FileSystem.FileSystem,
  Path.Path,
];

// Opening or quitting waits for memory, or cancels that wait, through the program tools' service.
const openingDependencies = [...dependencies, ProgramAgents.ProgramAgents];

const HostedBlenderToolFailure = Schema.Union([HostedBlenderToolError, OrchestratorMcpFailure]);

const BlenderStartTool = Tool.make("blender_start", {
  description:
    "Open a working copy of a `.blend` in this thread's hosted Blender, which the user can watch in the Blender pane. `path`: the master, the file the user wants changed, relative to the workspace root or absolute inside it; with only a file name, find it inside the workspace, never across the disk. T3 copies it to `<name>.wip-<id>.blend` beside it, keeping an earlier copy (held outside the project once the thread finishes, and put back here), and starts Blender on it. Edit it with the `blender-hosted` MCP tools. Call again to restart after a crash.",
  parameters: HostedBlenderToolStartInput,
  success: HostedBlenderToolStartResult,
  failure: HostedBlenderToolFailure,
  dependencies: openingDependencies,
})
  .annotate(Tool.Title, "Start hosted Blender")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutHostedBlender);

const BlenderMasterOpenTool = Tool.make("blender_master_open", {
  description:
    "When `program_copy_back` says `masterOpen`, reach the Blender that has the master open, to copy back inside it. Returns its MCP server: `blender` for the user's desktop Blender, else `blender-master`, their Master in the pane. It never opens a master. Once you have saved it, call `program_master_close`.",
  parameters: HostedBlenderToolMasterOpenInput,
  success: HostedBlenderToolMasterOpenResult,
  failure: HostedBlenderToolFailure,
  dependencies: openingDependencies,
})
  .annotate(Tool.Title, "Reach the master in Blender")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutHostedBlender);

const BlenderStatusTool = Tool.make("blender_status", {
  description:
    "List this thread's hosted Blenders (working copy and master): the file, its status, any recovery copy or held working copy, unsaved changes, and whether your MCP entry reaches it. `heavyRuns`: every heavy run on the machine, running or waiting, with who holds how much memory and for how long.",
  // No `parameters`: an explicit empty struct is not a valid MCP input schema.
  success: HostedBlenderToolStatusResult,
  failure: HostedBlenderToolFailure,
  // Whether the session's Blender servers take calls at all, beside each listener's state.
  dependencies: [...openingDependencies, ProgramMcpProxy.ProgramMcpProxy],
})
  .annotate(Tool.Title, "Hosted Blender status")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutHostedBlender);

const BlenderQuitTool = Tool.make("blender_quit", {
  description: "Quit this thread's working Blender.",
  parameters: HostedBlenderToolQuitInput,
  success: Schema.Record(Schema.String, Schema.Never),
  failure: HostedBlenderToolFailure,
  dependencies: openingDependencies,
})
  .annotate(Tool.Title, "Quit hosted Blender")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutHostedBlender);

export const HostedBlenderToolkit = Toolkit.make(
  BlenderStartTool,
  BlenderMasterOpenTool,
  BlenderStatusTool,
  BlenderQuitTool,
);

// Hosted programs: one tool set for every profile. The `blender_*` tools above are Blender's.
const programDependencies = [
  McpInvocationContext.McpInvocationContext,
  ProgramAgents.ProgramAgents,
  ThreadManagementService.ThreadManagementService,
];

const ProgramOpenTool = Tool.make("program_open", {
  description:
    "Open a program in this thread's Programs pane, on a hidden display the user watches and can take control of. `profile` names the program (\"blender\" for Blender). `path` is the file or folder, absolute or relative to the thread's workspace; with only a name, find it inside the workspace, never across the disk. By default Blender opens a working copy beside the file, most others the file itself; Blender refuses `workingCopy: false`. Drive the program through the MCP server this returns; with none, use `program_screenshot` and `program_input`. Call again after a crash.",
  parameters: HostedProgramToolOpenInput,
  success: HostedProgramToolOpenResult,
  failure: HostedBlenderToolFailure,
  dependencies: programDependencies,
})
  .annotate(Tool.Title, "Open hosted program")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutHostedBlender);

const ProgramCopyBackTool = Tool.make("program_copy_back", {
  description:
    'Copy proven or approved changes from your saved working copy into its master. Blender: always pass `objects` (`[]` if you only deleted or changed settings). While your copy mirrors the master (made from it or last saved whole over it, and the master unchanged since), the working copy replaces the master whole with no Blender started (`mode: "wholeFile"`), so remove scratch you added and save first. Otherwise T3 copies only `objects` and what they use in a background Blender queued with the machine\'s heavy runs (`mode: "objects"`; it never deletes objects). `masterChanged`: the master changed, so nothing was copied; tell the user, and pass `masterRevision` only if they agree. Either way the master\'s last version is kept as `<name>.blend1`. `masterOpen`: a Blender has the master open (the user\'s Master in the Programs pane, or their desktop Blender); copy back inside it with `program_master_open`. `running`: T3 tells this thread how it went.',
  parameters: HostedProgramToolCopyBackInput,
  success: HostedProgramToolCopyBackResult,
  failure: HostedBlenderToolFailure,
  dependencies: programDependencies,
})
  .annotate(Tool.Title, "Copy back into the master")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutHostedBlender);

const ProgramMasterOpenTool = Tool.make("program_master_open", {
  description:
    "Blender only: when `program_copy_back` says `masterOpen`, reach the Blender that has the master open, to copy back inside it. Returns its MCP server: `blender` for the user's desktop Blender, else `blender-master`, their Master in the Programs pane. It never opens a master. Once you have saved it, call `program_master_close`.",
  parameters: HostedProgramToolMasterOpenInput,
  success: HostedProgramToolMasterOpenResult,
  failure: HostedBlenderToolFailure,
  dependencies: programDependencies,
})
  .annotate(Tool.Title, "Reach the master in a hosted program")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutHostedBlender);

const ProgramMasterCloseTool = Tool.make("program_master_close", {
  description:
    "Blender only: end a copy-back inside a master reached with `program_master_open`, after saving it or when you stop without copying. Your access ends, and T3 closes it unless the user shows it in the Programs pane or another thread uses it. `unsaved`: it stays open; save it and call again, or ask the user.",
  parameters: HostedProgramToolMasterCloseInput,
  success: HostedProgramToolMasterCloseResult,
  failure: HostedBlenderToolFailure,
  dependencies: programDependencies,
})
  .annotate(Tool.Title, "Close master in hosted program")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutHostedBlender);

const ProgramStatusTool = Tool.make("program_status", {
  description:
    "List this thread's hosted programs (working copy or file, and master): profile, file, folder, unsaved changes (`unknown`: T3 can't tell, never treat it as saved), whether it waits at its own save prompt, what its hook supports, its MCP server, port and instance id (also the program's `T3_PROGRAM_INSTANCE_ID`), your access, and recovery copies. `heavyRuns` lists who holds the machine's memory.",
  success: HostedProgramToolStatusResult,
  failure: HostedBlenderToolFailure,
  dependencies: programDependencies,
})
  .annotate(Tool.Title, "Hosted programs status")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutHostedBlender);

const ProgramQuitTool = Tool.make("program_quit", {
  description:
    "Quit this thread's program. Without a hook it closes as its window's ✕ does, so the program may show its own save prompt in the pane for the user to answer (`waitingAtPrompt`).",
  parameters: HostedProgramToolQuitInput,
  success: HostedProgramToolQuitResult,
  failure: HostedBlenderToolFailure,
  dependencies: programDependencies,
})
  .annotate(Tool.Title, "Quit hosted program")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutHostedBlender);

export const ProgramScreenshotTool = Tool.make("program_screenshot", {
  description:
    "A PNG of the program's whole display, captured now (never a cached frame), whether or not the user watches. Its pixels are the coordinates `program_input` takes.",
  parameters: HostedProgramToolScreenshotInput,
  success: HostedProgramToolScreenshotResult,
  failure: HostedBlenderToolFailure,
  dependencies: programDependencies,
})
  .annotate(Tool.Title, "Screenshot hosted program")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutHostedBlender);

export const ProgramInputTool = Tool.make("program_input", {
  description:
    "Drive a program that has no MCP as a person would: clicks, double-clicks, drags, scrolls, typed text and key combos, in the pixels of your latest `program_screenshot`. Returns a new screenshot. The user's input in the pane waits while it runs. Prefer the program's MCP server when it has one.",
  parameters: HostedProgramToolInputInput,
  success: HostedProgramToolScreenshotResult,
  failure: HostedBlenderToolFailure,
  dependencies: programDependencies,
})
  .annotate(Tool.Title, "Send input to hosted program")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutHostedBlender);

const ProgramProfilesTool = Tool.make("program_profiles", {
  description:
    "List the programs this host can open: each profile's id for `program_open`, whether its program is installed here, whether the user confirmed it and allows agents to use it, what it opens, and its MCP server. Pass `profile` to get one in full, as a model for one you write.",
  parameters: HostedProgramToolProfilesInput,
  success: HostedProgramToolProfilesResult,
  failure: HostedBlenderToolFailure,
  dependencies: programDependencies,
})
  .annotate(Tool.Title, "Hosted program profiles")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutHostedBlender);

const ProgramProfileSaveTool = Tool.make("program_profile_save", {
  description:
    "Write a profile for a program this host has none for, when the user asks to use it: how to find it, its launch argv, its window and what it opens. Model it on one from `program_profiles`. It saves unconfirmed: the user must confirm it in Settings › Hosted programs before `program_open` starts it outside a Full-access thread, and any later change needs confirming again. You may change only an unconfirmed profile this thread made.",
  parameters: HostedProgramToolProfileSaveInput,
  success: HostedProgramToolProfileSaveResult,
  failure: HostedBlenderToolFailure,
  dependencies: programDependencies,
})
  .annotate(Tool.Title, "Save hosted program profile")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutHostedBlender);

const ProgramProfileDeleteTool = Tool.make("program_profile_delete", {
  description:
    "Delete a profile this thread saved with `program_profile_save` that the user hasn't confirmed, such as one that turned out wrong. Any other profile is the user's to delete in Settings › Hosted programs.",
  parameters: HostedProgramToolProfileDeleteInput,
  success: HostedProgramToolProfileDeleteResult,
  failure: HostedBlenderToolFailure,
  dependencies: programDependencies,
})
  .annotate(Tool.Title, "Delete hosted program profile")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutHostedBlender);

export const HostedProgramToolkit = Toolkit.make(
  ProgramOpenTool,
  ProgramCopyBackTool,
  ProgramMasterOpenTool,
  ProgramMasterCloseTool,
  ProgramStatusTool,
  ProgramQuitTool,
  ProgramProfilesTool,
  ProgramProfileSaveTool,
  ProgramProfileDeleteTool,
);

/** Answered with image content, so they are registered apart from the JSON tools. */
export const HostedProgramImageToolkit = Toolkit.make(ProgramScreenshotTool, ProgramInputTool);
