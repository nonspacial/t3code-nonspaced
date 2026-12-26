import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  HostedProgramError,
  type HostedBlenderKeptFile,
  type HostedBlenderRole,
  HostedProgramToolError,
  type HostedBlenderToolMasterOpenResult,
  type HostedBlenderToolStartResult,
} from "@t3tools/contracts/hostedBlender";
import {
  BLENDER_PROFILE_ID,
  HostedProgramHookMessage,
  type HostedProgramProfile,
  type HostedProgramProfileDraft,
  type HostedProgramProfileId,
  HostedProgramUnknownProfileError,
  hostedProgramMcpServers,
} from "@t3tools/contracts/hostedProgram";
import {
  type HostedProgramInputAction,
  type HostedProgramToolCopyBackResult,
  type HostedProgramToolMasterCloseResult,
  type HostedProgramToolMasterOpenResult,
  type HostedProgramToolOpenResult,
  type HostedProgramToolProfileDeleteResult,
  type HostedProgramToolProfileSaveResult,
  type HostedProgramToolProfilesResult,
  type HostedProgramToolQuitResult,
  type HostedProgramToolScreenshotResult,
  type HostedProgramToolStatusResult,
} from "@t3tools/contracts/hostedProgramMcp";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import { SPENT_ID } from "../heavyRun/AgentHeavyRuns.ts";
import { processStartTime } from "../heavyRun/HeavyRunHost.ts";
import * as HeavyRunQueue from "../heavyRun/HeavyRunQueue.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { threadWorkspaceRoot } from "../project/threadWorkspaceRoot.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import {
  closeAgentMaster,
  DESKTOP_MCP_SERVER,
  masterAccessHelp,
  openAgentMaster,
} from "./agentMaster.ts";
import { startAgentWorkingCopy, workingAccessHelp } from "./agentWorkingCopy.ts";
import { type BlenderCopyBackReport, runBlenderCopyBack } from "./blenderCopyBack.ts";
import {
  type CopyBackJournal,
  copyBackJournalDir,
  reconcileCopyBackJournals,
  removeCopyBackJournal,
  writeCopyBackJournal,
} from "./copyBackJournal.ts";
import * as ServerConfig from "../config.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import { hookSupports } from "./controlHook.ts";
import { hasHookExtension, hookFactsOf } from "./programHooks.ts";
import * as HostedProgram from "./HostedProgram.ts";
import * as HostedBlenderAgents from "./HostedBlenderAgents.ts";
import * as HostedBlenderSetup from "./HostedBlenderSetup.ts";
import { ProgramAgentSettings } from "./ProgramAgentSettings.ts";
import * as ProgramMcpProxy from "./ProgramMcpProxy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as HostedProgramProfiles from "./HostedProgramProfiles.ts";
import { SetupGates } from "./setupGates.ts";
import * as ProgramBudgets from "./ProgramBudgets.ts";

/** `file` under the workspace as configured, as chat links are matched against it. */
const underConfiguredRoot = Effect.fnUntraced(function* (file: string, root: string | undefined) {
  if (root === undefined) return file;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const realRoot = yield* fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root));
  return isWithinRoot(path, file, realRoot) ? path.join(root, path.relative(realRoot, file)) : file;
});

// Plan mode is read-only: it may look at a program, never start, drive or quit it.
export const refuseInPlanMode = Effect.fnUntraced(function* (
  threadId: ThreadId,
  tool: string,
  what = "this thread's hosted Blender",
  stillWorks = "blender_status still works",
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  // A mode that can't be read counts as Plan: refusing is the safe answer.
  const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
  if (shell === null) {
    return yield* new HostedProgramToolError({
      reason: `${tool} needs this thread's mode, which T3 could not read. Try again.`,
    });
  }
  if (shell.interactionMode === "plan") {
    return yield* new HostedProgramToolError({
      reason: `${tool} changes ${what}, and Plan mode is read-only. ${stillWorks}; ask the user to leave Plan mode first.`,
    });
  }
});

/** A kept copy's file under the thread's workspace; none for an untitled one. */
const keptFilePath = (file: HostedBlenderKeptFile, inWorkspace: (relative: string) => string) =>
  file.kind === "workspace"
    ? inWorkspace(file.relativePath)
    : file.kind === "outside"
      ? file.path
      : undefined;

/** A copy Blender left, as `blender_status` lists it. */
const leftEntry = (
  copy: HostedProgram.KeptProgram,
  inWorkspace: (relativePath: string) => string,
) => {
  const file = copy.file === undefined ? undefined : keptFilePath(copy.file, inWorkspace);
  return {
    role: copy.role,
    status: copy.status,
    ...(file === undefined ? {} : { file }),
    ...(copy.recovery === undefined ? {} : { recovery: copy.recovery }),
  };
};

/** Blender's alone: another profile's program or copy in the same role is never Blender's. */
const isBlender = (profile: HostedProgramProfileId) => profile === BLENDER_PROFILE_ID;

const workingStatus = Effect.fnUntraced(function* (threadId: ThreadId, unavailable: string | null) {
  const hostedPrograms = yield* HostedProgram.HostedProgram;
  const path = yield* Path.Path;
  const left = (yield* hostedPrograms.keptPrograms(threadId)).filter(
    (copy) => copy.role === "working" && isBlender(copy.profile),
  );
  const root = yield* threadWorkspaceRoot(threadId);
  const inWorkspace = (relativePath: string) =>
    root === undefined ? relativePath : path.join(root, relativePath);
  // Each working file's waiting copy, under its own file, whether or not a Blender runs, and
  // the working copies held outside the project since the thread finished.
  // A failed start is shown beside the copies an earlier Blender left, which it doesn't touch.
  const kept = yield* Effect.forEach(left, (copy) =>
    copy.status === "failed"
      ? Effect.succeed({ role: "working" as const, status: "failed" as const })
      : copy.status === "held" && copy.path !== undefined
        ? underConfiguredRoot(copy.path, root).pipe(
            Effect.map((file) => ({ role: "working" as const, status: "held" as const, file })),
          )
        : Effect.succeed(leftEntry(copy, inWorkspace)),
  );
  const running = (yield* hostedPrograms.programs(threadId)).some(
    (program) => program.role === "working" && isBlender(program.profile.id),
  );
  const state = Option.getOrUndefined(yield* Stream.runHead(hostedPrograms.threadState(threadId)));
  if (!running || (state?.status !== "starting" && state?.status !== "running")) return kept;
  const listener = yield* hostedPrograms.agentListener(threadId, { wait: false });
  const reported = listener?.openFile;
  // The file Blender has open now, which may no longer be the one it started with, under
  // the workspace as configured, as chat links are matched against it. None if untitled.
  const file =
    reported === null
      ? undefined
      : reported === undefined
        ? inWorkspace(state.relativePath)
        : yield* underConfiguredRoot(reported, root);
  return [
    {
      role: "working",
      status: state.status,
      ...(file === undefined ? {} : { file }),
      unsavedChanges: state.dirty,
      // Only a listener that came up on the thread's port takes `blender-hosted` calls, and only
      // while setup's read of the official server is current.
      agentAccess: listener?.state === "ready" && unavailable === null,
      ...(listener?.ended == null ? {} : { agentAccessEnded: listener.ended }),
      ...(listener?.state === "untested"
        ? { agentAccessRefused: "untestedBlenderLab" as const }
        : {}),
      ...(listener?.state === "ready" || listener?.state === "starting"
        ? unavailable === null
          ? {}
          : { agentAccessHelp: unavailable }
        : { agentAccessHelp: workingAccessHelp(path.basename(state.relativePath), listener) }),
    },
    ...kept,
  ] as const;
});

const inThreadWorkspace = Effect.fnUntraced(function* (threadId: ThreadId) {
  const root = yield* threadWorkspaceRoot(threadId);
  const path = yield* Path.Path;
  return (relativePath: string) =>
    root === undefined ? relativePath : path.join(root, relativePath);
});

/** What `blender_status` lists: the thread's Blenders, their copies, and its agent's access. */
export const blenderStatuses = Effect.fnUntraced(function* (
  threadId: ThreadId,
  unavailable: string | null,
) {
  const hostedPrograms = yield* HostedProgram.HostedProgram;
  const working = yield* workingStatus(threadId, unavailable);
  const masterLeft = (yield* hostedPrograms.keptPrograms(threadId)).filter(
    (copy) => copy.role === "master" && isBlender(copy.profile),
  );
  if (masterLeft.some((copy) => copy.status === "failed")) {
    return [...working, { role: "master", status: "failed" } as const];
  }
  // The master's one copy, kept for whichever threads use that file.
  if (masterLeft.length > 0) {
    const inWorkspace = yield* inThreadWorkspace(threadId);
    return [...working, ...masterLeft.map((copy) => leftEntry(copy, inWorkspace))];
  }
  const running = (yield* hostedPrograms.programs(threadId)).some(
    (program) => program.role === "master" && isBlender(program.profile.id),
  );
  const master = Option.getOrUndefined(yield* Stream.runHead(hostedPrograms.masterState(threadId)));
  if (!running || (master?.status !== "starting" && master?.status !== "running")) return working;
  const inWorkspace = yield* inThreadWorkspace(threadId);
  const path = yield* Path.Path;
  const listener = yield* hostedPrograms.agentListener(threadId, { wait: false, role: "master" });
  return [
    ...working,
    {
      role: "master" as const,
      status: master.status,
      file: inWorkspace(master.relativePath),
      unsavedChanges: master.dirty,
      // Only this thread's own `blender-master` port reaches the shared master.
      agentAccess: listener?.state === "ready" && unavailable === null,
      ...(listener?.ended == null ? {} : { agentAccessEnded: listener.ended }),
      ...(listener?.state === "untested"
        ? { agentAccessRefused: "untestedBlenderLab" as const }
        : {}),
      ...(listener?.state === "ready" || listener?.state === "starting"
        ? unavailable === null
          ? {}
          : { agentAccessHelp: unavailable }
        : { agentAccessHelp: masterAccessHelp(path.basename(master.relativePath), listener) }),
    },
  ];
});

/**
 * Every heavy run on the machine, as the queue describes them. A server without a queue, or
 * one that can't read it, adds nothing: status is for planning, not worth failing over.
 */
export const machineHeavyRuns = Effect.fnUntraced(function* (threadId: ThreadId) {
  const queue = yield* Effect.serviceOption(HeavyRunQueue.HeavyRunQueue);
  if (Option.isNone(queue)) return [];
  const status = yield* queue.value.status.pipe(
    Effect.tapError((error) => Effect.logWarning("status could not read heavy runs", error)),
    Effect.option,
  );
  if (Option.isNone(status)) return [];
  const now = yield* Clock.currentTimeMillis;
  // Led by its id, which `heavy_run`'s `cancel` takes.
  const runs = [...status.value.running, ...status.value.waiting].map(
    (run) =>
      `[${run.id}] ${HeavyRunQueue.describeRun(
        HeavyRunQueue.briefly(run.holder === threadId ? { ...run, holder: "this thread" } : run),
        now,
      )}`,
  );
  // Hosted programs hold memory too, and nothing stops them for it: only quitting one frees it.
  const programs = (status.value.programs ?? []).map((program) =>
    HeavyRunQueue.describeProgram(
      {
        ...program,
        holder: program.holder
          .split(", ")
          .map((holder) => (holder === threadId ? "this thread" : holder))
          .join(", "),
      },
      now,
    ),
  );
  return [...runs, ...programs];
});

/** Blender's quit refusals, in the agent's words; only the person can discard. */
export const quitRefusal = (
  error: HostedProgramError,
  tool = "blender_quit",
  program = "Blender",
) => {
  const again = `then call ${tool} again.`;
  switch (error.reason) {
    case "unsavedImages":
      return error.images !== undefined
        ? `${error.message} You can do that yourself: save each image to a file Blender can write (set its filepath_raw, then image.save()) or pack it (image.pack()), ${again}`
        : `Blender has unsaved image edits, which quitting would lose: they live outside the .blend, so its recovery copy can't keep them. Blender stays open. Save each edited image to a file Blender can write (set its filepath_raw, then image.save()) or pack it (image.pack()), or reload one (image.reload()) to drop its edits, ${again} If the edits are the person's, ask them.`;
    case "unsavedCatalogs":
      return `Blender has unsaved asset catalog edits, which quitting would lose: they live outside the .blend, so its recovery copy can't keep them. Blender stays open. Ask the person to save or discard them in Blender's asset browser, or call ${tool} with save: true, which saves them with the .blend.`;
    case "quitUnanswered":
      return `${program} didn't answer in time, most likely because it is busy (a render, a bake, a long load). It stays open, and this quit won't happen later on its own. Call ${tool} again once ${program} has finished what it is doing.`;
    default:
      return error.message;
  }
};

/** An open's result, or, still waiting for memory, who holds it. */
export type Opening<A> =
  | { readonly _tag: "opened"; readonly value: A }
  | { readonly _tag: "waiting"; readonly waiting: string };

/** What an agent's open starts: the program, in which role, for which file. */
interface OpenTarget {
  readonly threadId: ThreadId;
  readonly session: string;
  readonly profile: HostedProgramProfile;
  readonly role: HostedBlenderRole;
  /** As the agent named it, for the queue to show. */
  readonly file?: string | undefined;
  /** Opens a working copy of `file`, so the queue lists it as one. */
  readonly workingCopy?: boolean | undefined;
  /** Under the thread's workspace, to tell whether it joins a program already running. */
  readonly relativePath?: string | undefined;
  /** The tool that asked, for a refusal's words. */
  readonly tool: string;
  /** What the open was allowed to run: a profile that runs anything else since opens nothing. */
  readonly allowed?: {
    readonly revision: HostedProgramProfiles.ResolvedProfile["revision"];
    readonly executable: string | undefined;
  };
}

/** Refused when `now` is not the revision and executable the open was allowed. */
const sameAsAllowed = (
  allowed: OpenTarget["allowed"],
  now: HostedProgramProfiles.ResolvedProfile,
  tool: string,
) =>
  allowed === undefined ||
  (now.revision === allowed.revision && now.executable === allowed.executable)
    ? Effect.void
    : Effect.fail(
        new HostedProgramToolError({
          reason: `"${now.profile.id}" changed while it was opening, so T3 started nothing. Call program_profiles, then ${tool} again.`,
        }),
      );

/**
 * How long an agent's call waits for its open before answering `waiting`, and how often a waiting
 * open checks that its thread, session and permissions still stand; tests shorten them.
 */
export const AgentWaitTimings = Context.Reference<{
  readonly callBudget: Duration.Input;
  readonly recheck: Duration.Input;
}>("t3/hostedProgram/ProgramAgents/AgentWaitTimings", {
  // Returns before common MCP client timeouts, as heavy_run does.
  defaultValue: () => ({ callBudget: Duration.seconds(30), recheck: Duration.seconds(10) }),
});

/** A call from an agent's session: its thread, its provider session, and the profile it named. */
export interface AgentCall {
  readonly threadId: ThreadId;
  readonly session: string;
  readonly profile: HostedProgramProfileId;
}

/**
 * What agents do with hosted programs through T3's `program_*` tools, by profile id: each call
 * checks the profile, the person's "Allow agents" for it and Plan mode, then reaches the hosted
 * program service.
 */
export class ProgramAgents extends Context.Service<
  ProgramAgents,
  {
    readonly open: (
      call: AgentCall & { readonly path?: string; readonly workingCopy?: boolean },
    ) => Effect.Effect<HostedProgramToolOpenResult, HostedProgramToolError>;
    readonly masterOpen: (
      call: AgentCall & { readonly path: string },
    ) => Effect.Effect<HostedProgramToolMasterOpenResult, HostedProgramToolError>;
    /**
     * The agent's changes into the master of its working copy: Blender's named objects, through a
     * headless Blender in the heavy-run queue, or the whole copy on the user's word. A master a
     * Blender has open is left to that Blender. Past the call's budget it answers `running`, and
     * the thread hears how it went.
     */
    readonly copyBack: (
      call: AgentCall & {
        readonly objects?: ReadonlyArray<string> | undefined;
        readonly wholeFile?: boolean | undefined;
        readonly masterRevision?: string | undefined;
      },
    ) => Effect.Effect<HostedProgramToolCopyBackResult, HostedProgramToolError>;
    /** The agent's copy-back is done: the master closes unless the user shows it. */
    readonly masterClose: (
      call: AgentCall,
    ) => Effect.Effect<HostedProgramToolMasterCloseResult, HostedProgramToolError>;
    /** Every program the thread runs or kept, and who holds the machine's memory. */
    readonly status: (call: {
      readonly threadId: ThreadId;
      readonly session: string;
    }) => Effect.Effect<HostedProgramToolStatusResult>;
    readonly quit: (
      call: AgentCall & { readonly save: boolean },
    ) => Effect.Effect<HostedProgramToolQuitResult, HostedProgramToolError>;
    readonly screenshot: (
      call: AgentCall & { readonly role?: HostedBlenderRole | undefined },
    ) => Effect.Effect<HostedProgramToolScreenshotResult, HostedProgramToolError>;
    readonly input: (
      call: AgentCall & {
        readonly role?: HostedBlenderRole | undefined;
        readonly actions: ReadonlyArray<HostedProgramInputAction>;
      },
    ) => Effect.Effect<HostedProgramToolScreenshotResult, HostedProgramToolError>;
    /** Every profile this host has, and the one named in full. */
    readonly profiles: (call: {
      readonly threadId: ThreadId;
      readonly profile?: HostedProgramProfileId;
    }) => Effect.Effect<HostedProgramToolProfilesResult, HostedProgramToolError>;
    /** A profile of the agent's own thread, saved unconfirmed. */
    readonly saveProfile: (call: {
      readonly threadId: ThreadId;
      readonly profile: HostedProgramProfileDraft;
    }) => Effect.Effect<HostedProgramToolProfileSaveResult, HostedProgramToolError>;
    /** Only an unconfirmed profile the agent's own thread made. */
    readonly deleteProfile: (call: {
      readonly threadId: ThreadId;
      readonly profile: HostedProgramProfileId;
    }) => Effect.Effect<HostedProgramToolProfileDeleteResult, HostedProgramToolError>;
    /** The thread's opens still waiting for memory, and who holds what they wait for. */
    readonly waitingOpens: (threadId: ThreadId) => ReadonlyArray<{
      readonly profile: HostedProgramProfileId;
      readonly role: HostedBlenderRole;
      readonly waiting: string;
    }>;
    /** Cancels the thread's open of a program still waiting for memory: true when there was one. */
    readonly cancelWaiting: (
      threadId: ThreadId,
      profile: HostedProgramProfileId,
    ) => Effect.Effect<boolean>;
    /** `blender_start`: the agent's working copy, once the machine has room for Blender. */
    readonly startBlender: (call: {
      readonly threadId: ThreadId;
      readonly session: string;
      readonly path: string;
    }) => Effect.Effect<Opening<HostedBlenderToolStartResult>, HostedProgramToolError>;
    /** `blender_master_open`: the thread's master, while a Blender has it open; it never waits. */
    readonly openBlenderMaster: (call: {
      readonly threadId: ThreadId;
      readonly session: string;
      readonly path: string;
    }) => Effect.Effect<HostedBlenderToolMasterOpenResult, HostedProgramToolError>;
  }
>()("t3/hostedProgram/ProgramAgents") {}

const HIDDEN = "‹hidden›";
const hideValues = (variables: Readonly<Record<string, string>> | undefined) =>
  variables === undefined
    ? undefined
    : Object.fromEntries(Object.keys(variables).map((name) => [name, HIDDEN]));

/** The profile with its variables named and their values hidden. */
const withValuesHidden = (profile: HostedProgramProfile): HostedProgramProfile => {
  const env = hideValues(profile.launch.env);
  const mcpEnv = hideValues(profile.mcp?.env);
  return {
    ...profile,
    launch: { ...profile.launch, ...(env === undefined ? {} : { env }) },
    ...(profile.mcp === undefined
      ? {}
      : { mcp: { ...profile.mcp, ...(mcpEnv === undefined ? {} : { env: mcpEnv }) } }),
  };
};

/** A refusal whose own message says what the agent can do. */
const refusal = (error: { readonly message: string }) =>
  new HostedProgramToolError({ reason: error.message });

const unconfirmed = (profile: HostedProgramProfile) =>
  `No one has confirmed the "${profile.id}" profile (${profile.name}) yet: confirm this profile in Settings first. Ask the user to review and confirm it in Settings › Hosted programs, then call program_open again.`;

const agentsOff = (profile: HostedProgramProfile) =>
  `The user switched off "Allow agents" for ${profile.name} in Settings › Hosted programs.`;

const notRunning = (profile: HostedProgramProfile) =>
  `No ${profile.name} is open in this thread. Call program_open with profile "${profile.id}" first, or program_status to see what is.`;

/** A service refusal in the agent's words. */
const programError = (profile: HostedProgramProfile, tool: string) => (error: HostedProgramError) =>
  new HostedProgramToolError({
    reason:
      error.reason === "notRunning"
        ? notRunning(profile)
        : error.reason === "noScreenshot" || error.reason === "displayNotReady"
          ? `T3 couldn't capture ${profile.name}'s display: its window may not be up yet, or it has none. Call program_status, then try ${tool} again in a moment.`
          : error.reason === "saveNotConfirmed"
            ? `T3 sent ${profile.name}'s save shortcut but could not confirm the save: its title still says unsaved, or the file didn't change. ${profile.name} stays open. Take a program_screenshot to see why (a Save As dialog, an error), or ask the user.`
            : error.reason === "saveUnsupported"
              ? `${profile.name} has no hook or save shortcut T3 can save it with. Save it yourself (its MCP, or program_input), or ask the user, then call program_quit without save.`
              : error.reason === "quitUnanswered"
                ? `${profile.name} didn't answer in time, most likely because it is busy. It stays open. Call program_quit again once it has finished.`
                : error.message,
  });

/** A copy-back refused before anything was copied, in the agent's words. */
const copyBackRefusal = (profile: HostedProgramProfile, error: HostedProgramError) =>
  new HostedProgramToolError({
    reason:
      error.reason === "noWorkingCopy"
        ? `This thread has no working copy of a ${profile.name} file to copy back. Copy-back takes the working copy program_open made last in this thread.`
        : error.reason === "copyUnsaved"
          ? `Your working copy has unsaved changes, and copy-back takes it as saved. Save it (in Blender, bpy.ops.wm.save_mainfile() through blender-hosted), then call program_copy_back again.`
          : error.reason === "copyUnsavedUnknown"
            ? `T3 can't tell yet whether your working copy is saved. Save it, then call program_copy_back again in a moment.`
            : error.reason === "copyChanged"
              ? "Your working copy was saved again while copying back, so nothing was copied. Call program_copy_back again."
              : error.reason === "copyFailed" || error.reason === "masterAccessNotKept"
                ? `${error.message} The master is as it was.`
                : programError(profile, "program_copy_back")(error).reason,
  });

const copyBackText = (done: HostedProgramToolCopyBackResult) => {
  const list = (names: ReadonlyArray<string> | undefined) =>
    names === undefined || names.length === 0 ? "none" : names.join(", ");
  switch (done.status) {
    case "copied":
      return [
        done.mode === "objects"
          ? `program_copy_back copied your objects back into ${done.master ?? "the master"}.`
          : `program_copy_back saved your working copy whole over ${done.master ?? "the master"}.`,
        ...(done.replaced === undefined
          ? []
          : [
              `Replaced: ${list(done.replaced)}. Added: ${list(done.added)}. Data they use that replaced the master's: ${list(done.alsoReplaced)}.`,
            ]),
        ...(done.sceneCollection === undefined
          ? []
          : [
              `In the scene's own collection, since the master has none of the collection they are in in your copy: ${list(done.sceneCollection)}.`,
            ]),
        ...(done.backup === undefined
          ? []
          : [`The master's last version is kept as ${done.backup}.`]),
        ...(done.next === undefined ? [] : [done.next]),
      ].join(" ");
    default:
      return `program_copy_back: ${done.status}. ${done.next ?? ""}${done.masterRevision === undefined ? "" : ` masterRevision: ${done.masterRevision}`}`;
  }
};

/** How a launch refuses an open let through to join a program, once it would start one. */
const NEEDS_ADMISSION = new HostedProgramError({ reason: "needsAdmission" }).message;

/** An open still waiting in the queue: what it will open, and who holds the memory. */
const waitingOpen = (
  profile: HostedProgramProfile,
  opened: HostedProgramToolOpenResult["opened"],
  master: string | undefined,
  waiting: string,
): HostedProgramToolOpenResult => ({
  profile: profile.id,
  opened,
  ...(master === undefined ? {} : { master }),
  status: "waiting",
  waiting,
});

const screenshotResult = (profile: HostedProgramProfile, frame: HostedProgram.ProgramFrame) => ({
  profile: profile.id,
  screenshot: {
    mimeType: "image/png" as const,
    data: Buffer.from(frame.png).toString("base64"),
    width: frame.width,
    height: frame.height,
  },
});

const make = Effect.gen(function* () {
  const hostedPrograms = yield* HostedProgram.HostedProgram;
  const agents = yield* HostedBlenderAgents.HostedBlenderAgents;
  const agentSettings = yield* ProgramAgentSettings;
  const proxy = yield* ProgramMcpProxy.ProgramMcpProxy;
  const profileService = yield* HostedProgramProfiles.HostedProgramProfiles;
  const settings = yield* ServerSettings.ServerSettingsService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const path = yield* Path.Path;
  const unreadable = () =>
    new HostedProgramToolError({
      reason: "T3 couldn't read this host's hosted program profiles. Try again in a moment.",
    });
  const profiles = profileService.list.pipe(Effect.mapError(unreadable));
  const setupGates = yield* SetupGates;
  const blenderSetup = yield* Effect.serviceOption(HostedBlenderSetup.HostedBlenderSetup);
  /** Blender is installed when its setup check found it, as Settings says; unknown until then. */
  const blenderFound = Option.isNone(blenderSetup)
    ? Effect.succeed(false)
    : blenderSetup.value.state.pipe(
        Stream.runHead,
        Effect.map((state) => {
          const result = Option.getOrNull(state)?.result;
          return (
            result?.status === "checked" &&
            result.checks.some((check) => check.item === "blender" && check.status === "ok")
          );
        }),
      );
  const queue = yield* Effect.serviceOption(HeavyRunQueue.HeavyRunQueue);
  const budgets = yield* Effect.serviceOption(ProgramBudgets.ProgramBudgets);
  const timings = yield* AgentWaitTimings;
  const layerScope = yield* Effect.scope;
  /** Opens waiting in the queue, by thread, profile and role. */
  interface Wait {
    readonly id: string;
    readonly threadId: ThreadId;
    readonly profile: HostedProgramProfileId;
    readonly role: HostedBlenderRole;
    fiber: Fiber.Fiber<unknown, unknown> | undefined;
  }
  const waits = new Map<string, Wait>();
  let opens = 0;
  const waitKey = (threadId: ThreadId, profile: string, role: HostedBlenderRole) =>
    `${threadId}\u0000${profile}\u0000${role}`;
  const base = yield* Effect.context<
    | HostedProgram.HostedProgram
    | ThreadManagementService.ThreadManagementService
    | ProjectService.ProjectService
    | FileSystem.FileSystem
    | Path.Path
  >();
  const context = Option.isSome(queue)
    ? base.pipe(Context.add(HeavyRunQueue.HeavyRunQueue, queue.value))
    : base;

  /** The profile named as it stands, while the person allows agents to use it. */
  const allowedProfile = Effect.fnUntraced(function* (id: HostedProgramProfileId) {
    const resolved = yield* profileService.get(id).pipe(Effect.mapError(unreadable));
    if (resolved === undefined) {
      const known = yield* profiles;
      return yield* new HostedProgramToolError({
        reason: `This host has no hosted program profile "${id}". It has: ${known.map(({ profile }) => `"${profile.id}"`).join(", ")}. Call program_profiles to see them, and program_profile_save to add one for the program.`,
      });
    }
    if (!(yield* agentSettings.programAllowsAgents(resolved.profile.id))) {
      return yield* new HostedProgramToolError({ reason: agentsOff(resolved.profile) });
    }
    return resolved;
  });

  /**
   * An unconfirmed profile is a command no person approved, so an agent starts it only where its
   * own commands need no approval, a Full-access thread, and only one its own thread made.
   */
  const mayStart = Effect.fnUntraced(function* (
    threadId: ThreadId,
    resolved: HostedProgramProfiles.ResolvedProfile,
  ) {
    if (resolved.confirmed) return;
    if (resolved.profile.madeBy?.threadId !== threadId) {
      return yield* new HostedProgramToolError({ reason: unconfirmed(resolved.profile) });
    }
    const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
    const fullAccess =
      shell !== null &&
      TaskFolders.projectCommandsForAgent(
        shell.linkOrigin,
        shell,
        settings.managedPolicy?.limits?.maxRuntimeMode,
      ) === "permitted";
    if (!fullAccess) {
      return yield* new HostedProgramToolError({ reason: unconfirmed(resolved.profile) });
    }
  });

  /**
   * The server of `profile`'s registered MCP in `role` that this session was given, or none: its
   * MCP confirmed, Allow agents on and (for Blender) setup done when the session started.
   */
  const sessionMcpServer = Effect.fnUntraced(function* (
    threadId: ThreadId,
    session: string,
    profile: HostedProgramProfile,
    role: HostedBlenderRole,
  ) {
    if (profile.mcp === undefined) return undefined;
    const holder = hookFactsOf(profile).ownsAgentListener
      ? yield* agents.currentSession(threadId)
      : yield* agentSettings.programMcpSession(threadId, profile.id);
    if (holder !== session) return undefined;
    const servers = hostedProgramMcpServers(profile.id);
    return role === "master" ? servers.master : servers.hosted;
  });

  /**
   * Why the agent may not drive `profile`'s program in `role` now, or null when it may. A program
   * with a registered MCP takes the agent's input only while the agent holds the same live grant
   * for its session and role that its MCP needs.
   */
  const grantRefusal = Effect.fnUntraced(function* (
    threadId: ThreadId,
    session: string,
    profile: HostedProgramProfile,
    role: HostedBlenderRole,
  ) {
    if (profile.mcp === undefined) return null;
    const listener = hookFactsOf(profile).ownsAgentListener;
    const grant = listener
      ? yield* hostedPrograms.agentGrant({ threadId, role, session, profile: profile.id })
      : yield* hostedPrograms.programGrant({ threadId, role, profile: profile.id, session });
    const current = listener
      ? yield* agents.currentSession(threadId)
      : yield* agentSettings.programMcpSession(threadId, profile.id);
    return grant._tag === "granted" && current === session
      ? null
      : `Your access to this thread's ${profile.name} ended, or you never had it in this session, so T3 sends it no input. Call program_status to see why and how to get it back.`;
  });

  /** A call that changes the program: its profile, refused in Plan mode. */
  const changing = Effect.fnUntraced(function* (call: AgentCall, tool: string) {
    const resolved = yield* allowedProfile(call.profile);
    yield* refuseInPlanMode(
      call.threadId,
      tool,
      `this thread's ${resolved.profile.name}`,
      "program_status and program_screenshot still work",
    );
    return resolved;
  });

  /**
   * The profile as the agent may start it now: allowed, outside Plan mode, confirmed or in a
   * Full-access thread, and with a program to run. A confirmed profile runs the program its person
   * approved, never what `find` resolves to now; T3's built-in programs are found by their setup.
   */
  const startable = Effect.fnUntraced(function* (call: AgentCall, tool: string) {
    // Refused while a person has yet to confirm the profile or allow agents: a setup thread
    // waits on that person.
    const gated = Effect.gen(function* () {
      const known = (yield* profiles).find((candidate) => candidate.profile.id === call.profile);
      if (known === undefined) return;
      const allowed = yield* agentSettings.programAllowsAgents(call.profile);
      if (!known.confirmed || !allowed) yield* setupGates.hit(call.threadId, call.profile);
    }).pipe(Effect.ignore);
    const resolved = yield* changing(call, tool).pipe(Effect.tapError(() => gated));
    yield* mayStart(call.threadId, resolved).pipe(Effect.tapError(() => gated));
    // An extension's program is the one its own setup found.
    if (!hasHookExtension(resolved.profile) && resolved.executable === undefined) {
      return yield* new HostedProgramToolError({
        reason: !resolved.confirmedWithoutProgram
          ? `"${resolved.profile.id}"'s find names no program on this host. Install ${resolved.profile.name}, or fix the profile's find if your thread made it.`
          : resolved.program === undefined
            ? `The user confirmed "${resolved.profile.id}" while its program wasn't on this host, so T3 runs nothing for it. Ask them to install ${resolved.profile.name} and confirm the profile again in Settings › Hosted programs.`
            : `The user confirmed "${resolved.profile.id}" while its program wasn't on this host, and ${resolved.profile.name} is installed now. T3 runs it only once they confirm it again in Settings › Hosted programs: ask them to.`,
      });
    }
    return resolved;
  });

  /**
   * A call that starts the program, and the same checks again under the launch reservation: an
   * open that waited (a copy, a slow workspace) starts nothing a change meanwhile would refuse,
   * and runs the same revision and executable it was allowed.
   */
  const starting = Effect.fnUntraced(function* (call: AgentCall, tool: string) {
    const allowed = yield* startable(call, tool);
    const pinned = { revision: allowed.revision, executable: allowed.executable };
    let refusedAtLaunch: HostedProgramToolError | undefined;
    const authorize = startable(call, tool).pipe(
      Effect.flatMap((now) => sameAsAllowed(pinned, now, tool)),
      Effect.catchTags({
        HostedBlenderToolError: (refusal) => {
          refusedAtLaunch = refusal;
          return Effect.fail(new HostedProgramError({ reason: "unavailable" }));
        },
      }),
      Effect.provideContext(context),
    );
    return {
      profile: allowed.profile,
      allowed: pinned,
      launch: {
        profile: allowed.profile,
        ...(allowed.executable === undefined ? {} : { program: allowed.executable }),
        authorize,
      },
      /** The open's refusal in the agent's words: the launch-time check's own, if it refused. */
      refusal: (error: HostedProgramError) =>
        refusedAtLaunch ?? programError(allowed.profile, tool)(error),
    };
  });

  /** `requested`, relative to the thread's workspace, which it must have. */
  const inWorkspace = Effect.fnUntraced(function* (threadId: ThreadId, requested: string) {
    const root = yield* threadWorkspaceRoot(threadId);
    if (root === undefined) {
      return yield* new HostedProgramToolError({
        reason: "This thread has no workspace to open files from.",
      });
    }
    return { root, relativePath: path.relative(root, path.resolve(root, requested)) };
  });

  /**
   * Whether the agent may still open the program: its profile, confirmed or in a Full-access
   * thread, "Allow agents", Plan mode, its thread (not archived or deleted) and its session, which
   * a waiting open checks again before it opens anything. Its launch checks the profile once more
   * under the launch reservation (`starting`).
   */
  const stillMay = Effect.fn("ProgramAgents.stillMay")(function* (target: OpenTarget) {
    const now = yield* startable(
      { threadId: target.threadId, session: target.session, profile: target.profile.id },
      target.tool,
    );
    // Changed since: the wait goes, so a retry queues for what the profile runs now.
    yield* sameAsAllowed(target.allowed, now, target.tool);
    const shell = yield* threads
      .getThreadShell(target.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (shell === null || shell.archivedAt != null || shell.deletedAt != null) {
      return yield* new HostedProgramToolError({
        reason: "This thread is archived or deleted, so it opens no programs.",
      });
    }
    // A settled thread's programs were closed; nothing it asked for before starts after.
    const settled =
      shell.settledOverride === "settled" ||
      (shell.settledOverride !== "active" &&
        shell.settledAt != null &&
        (shell.unsettledAt == null ||
          DateTime.toEpochMillis(shell.unsettledAt) < DateTime.toEpochMillis(shell.settledAt)));
    if (settled) {
      return yield* new HostedProgramToolError({
        reason: "This thread has settled, so it opens no programs.",
      });
    }
    // The thread's MCP credential, whatever it registered: a host without Blender has no
    // Blender session, and its agents still open other programs.
    if ((yield* agentSettings.threadMcpSession(target.threadId)) !== target.session) {
      return yield* new HostedProgramToolError({
        reason: `The agent session that asked for ${target.profile.name} has ended, so T3 opens nothing for it.`,
      });
    }
  }, Effect.provideContext(context));

  /**
   * Runs an agent's open once the machine has room for the program, waiting in the heavy-run
   * queue. One that takes no more memory opens at once: the thread's own program again, or one
   * it joins. Still waiting past the call's budget, it keeps its place and opens once admitted,
   * after checking again that the agent still may; one that may not opens nothing.
   */
  const whenRoom = Effect.fn("ProgramAgents.whenRoom")(function* <A>(
    target: OpenTarget,
    open: Effect.Effect<A, HostedProgramToolError>,
  ) {
    if (Option.isNone(budgets)) return { _tag: "opened" as const, value: yield* open };
    const key = waitKey(target.threadId, target.profile.id, target.role);
    const known = waits.get(key);
    if (known !== undefined) {
      return {
        _tag: "waiting" as const,
        waiting: budgets.value.waiting(known.id) ?? "waiting for memory",
      };
    }
    // Likely to start nothing: the thread's own program, or one it joins. Tried as such, the
    // launch itself refuses to start one (`needsAdmission`), which then waits as any open.
    const own = (yield* hostedPrograms.programs(target.threadId)).some(
      (program) => program.role === target.role && program.profile.id === target.profile.id,
    );
    const joins =
      own ||
      (target.relativePath !== undefined &&
        (yield* hostedPrograms.joinsRunning({
          threadId: target.threadId,
          profile: target.profile,
          role: target.role,
          relativePath: target.relativePath,
        })));
    if (joins) {
      const joined = yield* open.pipe(
        Effect.provideService(HostedProgram.MemoryCheck, "join"),
        Effect.map((value) => ({ _tag: "opened" as const, value })),
        Effect.catchIf(
          (error) => error.reason === NEEDS_ADMISSION,
          () => Effect.undefined,
        ),
      );
      if (joined !== undefined) return joined;
    }
    // Unique in the machine's queue: this server's process, and its count of opens.
    const id = `open-${process.pid}-${++opens}`;
    // The thread's endings so far: one after this, as it settles, means nothing starts for it.
    const since = yield* hostedPrograms.endedMark;
    const opened = yield* Deferred.make<A, HostedProgramToolError>();
    const waited = yield* Deferred.make<string>();
    const admitted = Effect.scoped(
      Effect.gen(function* () {
        const answer = yield* budgets.value.admit(
          {
            id,
            profile: target.profile,
            file: target.file
              ? yield* ProgramBudgets.learnedFileOf(
                  target.file,
                  yield* threadWorkspaceRoot(target.threadId),
                )
              : null,
            program: ProgramBudgets.programLabel(target.profile, target.file ?? null, {
              workingCopy: target.workingCopy,
            }),
            holder: target.threadId,
          },
          (text) => Deferred.succeed(waited, text).pipe(Effect.asVoid),
        );
        if (answer === "cancelled") return;
        // Admitted after the call answered: what it was allowed then may have changed since.
        yield* stillMay(target);
        // Still listed, and cancellable, until the launch has registered. The program's own hold
        // takes this place over as it starts; the scope's end lets go of it only if nothing did.
        yield* Deferred.complete(
          opened,
          open.pipe(
            Effect.provideService(HostedProgram.AdmittedHold, id),
            Effect.provideService(HostedProgram.AgentOpenSince, since),
          ),
        );
        waits.delete(key);
      }),
    );
    // Its thread archived or deleted, its session ended, or the person's permission withdrawn
    // while it waits: the wait goes.
    const watched = stillMay(target).pipe(
      Effect.andThen(Effect.sleep(timings.recheck)),
      Effect.forever,
    );
    const waiting = Effect.raceFirst(admitted, watched).pipe(
      Effect.tapError((refusal) => Deferred.fail(opened, refusal)),
      Effect.ignore,
      // However it ends unopened (program_quit, the queue, the server stopping), the call hears.
      Effect.ensuring(
        Deferred.fail(
          opened,
          new HostedProgramToolError({
            reason: `The open of ${target.profile.name} waiting for memory was cancelled.`,
          }),
        ).pipe(Effect.andThen(Effect.sync(() => waits.delete(key)))),
      ),
    );
    // Listed before it starts: a wait refused at once removes itself, and must find itself.
    const wait: Wait = {
      id,
      threadId: target.threadId,
      profile: target.profile.id,
      role: target.role,
      fiber: undefined,
    };
    waits.set(key, wait);
    wait.fiber = yield* waiting.pipe(Effect.forkIn(layerScope, { startImmediately: true }));
    // An open admitted within the call answers as any open does; a wait past it says why.
    const answer = yield* Deferred.await(opened).pipe(Effect.timeoutOption(timings.callBudget));
    if (Option.isSome(answer)) return { _tag: "opened" as const, value: answer.value };
    const told = yield* Deferred.poll(waited);
    return {
      _tag: "waiting" as const,
      waiting:
        budgets.value.waiting(id) ??
        (Option.isSome(told) ? yield* told.value : "waiting for memory"),
    };
  });

  const waitingOpens: ProgramAgents["Service"]["waitingOpens"] = (threadId) =>
    [...waits.values()]
      .filter((wait) => wait.threadId === threadId)
      .map((wait) => ({
        profile: wait.profile,
        role: wait.role,
        waiting: Option.isSome(budgets)
          ? (budgets.value.waiting(wait.id) ?? "waiting for memory")
          : "waiting for memory",
      }));

  const cancelWaits = Effect.fnUntraced(function* (found: ReadonlyArray<Wait>) {
    // Cancelled, it waits no more, whatever its fiber still has to let go of.
    for (const wait of found) waits.delete(waitKey(wait.threadId, wait.profile, wait.role));
    for (const wait of found) {
      if (Option.isSome(budgets)) yield* budgets.value.cancel(wait.id);
      if (wait.fiber !== undefined) yield* Fiber.interrupt(wait.fiber);
    }
  });

  // A thread settled, archived or deleted: its opens waiting for memory go with it.
  yield* hostedPrograms.endedThreads.pipe(
    Stream.runForEach((threadId) =>
      cancelWaits([...waits.values()].filter((wait) => wait.threadId === threadId)),
    ),
    Effect.forkScoped,
  );

  const cancelWaiting: ProgramAgents["Service"]["cancelWaiting"] = Effect.fn(
    "ProgramAgents.cancelWaiting",
  )(function* (threadId, profile) {
    const found = (["working", "master"] as const)
      .map((role) => waits.get(waitKey(threadId, profile, role)))
      .filter((wait) => wait !== undefined);
    yield* cancelWaits(found);
    return found.length > 0;
  });

  /** Blender's profile as agents may use it now, refused as `blender_*` refuse. */
  const blenderTarget = Effect.fnUntraced(function* (
    call: { readonly threadId: ThreadId; readonly session: string; readonly path: string },
    role: HostedBlenderRole,
    tool: string,
  ) {
    const { profile } = yield* changing({ ...call, profile: BLENDER_PROFILE_ID }, tool);
    const at = yield* inWorkspace(call.threadId, call.path).pipe(Effect.option);
    return {
      threadId: call.threadId,
      session: call.session,
      profile,
      role,
      file: call.path,
      // An agent's Blender always works in a working copy; a master is itself.
      workingCopy: role === "working",
      ...(Option.isSome(at) ? { relativePath: at.value.relativePath } : {}),
      tool,
    } satisfies OpenTarget;
  });

  const startBlender: ProgramAgents["Service"]["startBlender"] = Effect.fn(
    "ProgramAgents.startBlender",
  )(function* (call) {
    const target = yield* blenderTarget(call, "working", "blender_start");
    return yield* whenRoom(
      target,
      startAgentWorkingCopy({ threadId: call.threadId, path: call.path }).pipe(
        Effect.provideContext(context),
      ),
    );
  }, Effect.provideContext(context));

  const openBlenderMaster: ProgramAgents["Service"]["openBlenderMaster"] = Effect.fn(
    "ProgramAgents.openBlenderMaster",
  )(function* (call) {
    yield* blenderTarget(call, "master", "blender_master_open");
    // It only joins a Blender that has the master open, so it never waits for memory.
    return yield* openAgentMaster({
      threadId: call.threadId,
      path: call.path,
      agentSession: call.session,
    }).pipe(Effect.provideContext(context));
  }, Effect.provideContext(context));

  const open: ProgramAgents["Service"]["open"] = Effect.fn("ProgramAgents.open")(function* (call) {
    const start = yield* starting(call, "program_open");
    const { profile } = start;
    if (profile.project.kind === "file" && call.path === undefined) {
      return yield* new HostedProgramToolError({
        reason: `${profile.name} opens a file: pass it as \`path\`.`,
      });
    }
    // Blender's agent works in a working copy its MCP reaches, as `blender_start` opens it.
    if (profile.id === BLENDER_PROFILE_ID) {
      if (call.workingCopy === false) {
        return yield* new HostedProgramToolError({
          reason:
            "An agent's Blender always opens a working copy of the .blend. To change the master itself, copy proven changes back with program_copy_back.",
        });
      }
      const room = yield* startBlender({
        threadId: call.threadId,
        session: call.session,
        path: call.path!,
      });
      if (room._tag === "waiting") {
        return waitingOpen(profile, "workingCopy", undefined, room.waiting);
      }
      const started = room.value;
      return {
        profile: profile.id,
        opened: "workingCopy",
        file: started.workingCopy,
        master: started.master,
        created: started.created,
        ...(started.restoredUnsavedChanges === undefined
          ? {}
          : { restoredUnsavedChanges: started.restoredUnsavedChanges }),
        ...(started.masterChangedSinceHeld === undefined
          ? {}
          : { masterChangedSinceHeld: started.masterChangedSinceHeld }),
        status: started.status,
        ...((yield* sessionMcpServer(call.threadId, call.session, profile, "working")) === undefined
          ? {}
          : { mcpServer: started.mcpServer }),
      } satisfies HostedProgramToolOpenResult;
    }
    const at = call.path === undefined ? undefined : yield* inWorkspace(call.threadId, call.path);
    // The agent's choice goes through as asked, so a copy that can't be made is refused; without
    // one the profile decides, and only a file project is ever copied.
    const workingCopy =
      profile.project.kind === "file" &&
      at !== undefined &&
      (call.workingCopy ?? profile.project.defaultOpen === "workingCopy");
    const room = yield* whenRoom(
      {
        threadId: call.threadId,
        session: call.session,
        profile,
        role: "working",
        file: call.path,
        workingCopy,
        // Only an open of the file itself can join another thread's program.
        ...(at === undefined || workingCopy ? {} : { relativePath: at.relativePath }),
        tool: "program_open",
        allowed: start.allowed,
      },
      hostedPrograms
        .open(
          {
            threadId: call.threadId,
            ...(at === undefined ? {} : { relativePath: at.relativePath }),
            ...(call.workingCopy === undefined ? {} : { workingCopy: call.workingCopy }),
          },
          start.launch,
        )
        .pipe(Effect.mapError(start.refusal)),
    );
    if (room._tag === "waiting") {
      return waitingOpen(
        profile,
        at === undefined ? "empty" : workingCopy ? "workingCopy" : "direct",
        workingCopy && at !== undefined ? path.join(at.root, at.relativePath) : undefined,
        room.waiting,
      );
    }
    const thread = Option.getOrUndefined(
      yield* Stream.runHead(hostedPrograms.threadState(call.threadId)),
    );
    // The program it opened: Blender's is the thread's own state, any other is among its others.
    const state =
      thread === undefined || thread.status === "unavailable"
        ? undefined
        : profile.id === BLENDER_PROFILE_ID
          ? thread
          : thread.others?.find((other) => other.program.id === profile.id);
    const opened =
      state?.status === "starting" || state?.status === "running" ? state.relativePath : undefined;
    return {
      profile: profile.id,
      opened: at === undefined ? "empty" : workingCopy ? "workingCopy" : "direct",
      ...(opened === undefined || opened === "" || at === undefined
        ? {}
        : { file: path.join(at.root, opened) }),
      ...(workingCopy && at !== undefined ? { master: path.join(at.root, at.relativePath) } : {}),
      status: state?.status === "running" ? "running" : "starting",
      ...Option.match(
        Option.fromUndefinedOr(
          yield* sessionMcpServer(call.threadId, call.session, profile, "working"),
        ),
        { onNone: () => ({}), onSome: (mcpServer) => ({ mcpServer }) },
      ),
    } satisfies HostedProgramToolOpenResult;
  }, Effect.provideContext(context));

  const masterOpen: ProgramAgents["Service"]["masterOpen"] = Effect.fn("ProgramAgents.masterOpen")(
    function* (call) {
      // No client shows another program's master or quits it, and Copy back waits while one
      // runs: only Blender's object-by-object copy-back needs one.
      if (call.profile !== BLENDER_PROFILE_ID) {
        return yield* new HostedProgramToolError({
          reason:
            "Only Blender opens a master. For any other program, quit it with its working copy saved, and ask the user to use Copy back in the Programs pane.",
        });
      }
      const start = yield* starting(call, "program_master_open");
      const { profile } = start;
      const opened = yield* openBlenderMaster(call);
      // The desktop server is the person's own; `blender-master` only if this session has it.
      const held = yield* sessionMcpServer(call.threadId, call.session, profile, "master");
      const { mcpServer, ...rest } = opened;
      return {
        profile: profile.id,
        ...rest,
        ...(mcpServer === undefined || (mcpServer !== DESKTOP_MCP_SERVER && held === undefined)
          ? {}
          : { mcpServer }),
      };
    },
    Effect.provideContext(context),
  );

  // Only ever frees a master: no setting or Plan mode refuses it.
  const masterClose: ProgramAgents["Service"]["masterClose"] = Effect.fn(
    "ProgramAgents.masterClose",
  )(function* (call) {
    if (call.profile !== BLENDER_PROFILE_ID) {
      return yield* new HostedProgramToolError({
        reason: "Only Blender opens a master, so there is no master to close for this program.",
      });
    }
    const status = yield* closeAgentMaster({
      threadId: call.threadId,
      agentSession: call.session,
    }).pipe(Effect.provideContext(context));
    return { profile: call.profile, status };
  });

  /** Copy-backs still running, by thread and profile: a second call hears about the first. */
  const copyBacks = new Map<string, { readonly master: string | undefined }>();
  let copyBackCount = 0;
  // Without a state folder (as in tests) a copy-back keeps no journal.
  const journals = Option.map(yield* Effect.serviceOption(ServerConfig.ServerConfig), (config) =>
    copyBackJournalDir(path, config.stateDir),
  );
  /** Keeps the journal in step; a write that fails only means a restart can't tell the thread. */
  const journal = (id: string, entry: CopyBackJournal) =>
    Option.match(journals, {
      onNone: () => Effect.void,
      onSome: (dir) =>
        writeCopyBackJournal(dir, id, entry).pipe(
          Effect.provideContext(context),
          Effect.catch((cause) =>
            Effect.logWarning("couldn't keep a copy-back's journal", { cause }),
          ),
        ),
    });
  const forget = (id: string) =>
    Option.match(journals, {
      onNone: () => Effect.void,
      onSome: (dir) =>
        removeCopyBackJournal(dir, id).pipe(Effect.provideContext(context), Effect.ignore),
    });

  const copyBack: ProgramAgents["Service"]["copyBack"] = Effect.fn("ProgramAgents.copyBack")(
    function* (call) {
      const { profile } = yield* changing(call, "program_copy_back");
      const objects = [...new Set(call.objects ?? [])];
      const wholeFile = call.wholeFile === true;
      // `objects: []` is work with nothing to merge by name: deletions, or scene settings.
      if (wholeFile === (call.objects !== undefined)) {
        return yield* new HostedProgramToolError({
          reason:
            "Pass `objects`, the names of the objects you changed (`[]` if you only deleted or changed settings), or `wholeFile: true` when the user asked to save the working copy over the master; one of them.",
        });
      }
      if (!wholeFile && profile.id !== BLENDER_PROFILE_ID) {
        return yield* new HostedProgramToolError({
          reason: `Only Blender copies back objects. For ${profile.name}, pass \`wholeFile: true\` once the user asks to save the working copy over the master, or ask them to use Copy back in the Programs pane.`,
        });
      }
      const root = yield* threadWorkspaceRoot(call.threadId);
      const known = Option.getOrUndefined(
        yield* Stream.runHead(hostedPrograms.masterState(call.threadId, profile.id)),
      );
      const master =
        root === undefined || known === undefined || known.status === "none"
          ? undefined
          : path.join(root, known.relativePath);
      const key = `${call.threadId}\u0000${profile.id}`;
      if (copyBacks.has(key)) {
        return {
          profile: profile.id,
          ...(copyBacks.get(key)!.master === undefined
            ? {}
            : { master: copyBacks.get(key)!.master! }),
          status: "running" as const,
          next: "Your earlier copy-back is still running. T3 tells this thread how it went when it ends.",
        } satisfies HostedProgramToolCopyBackResult;
      }
      const result = (fields: Omit<HostedProgramToolCopyBackResult, "profile" | "master">) =>
        ({
          profile: profile.id,
          ...(master === undefined ? {} : { master }),
          ...fields,
        }) satisfies HostedProgramToolCopyBackResult;
      const copiedResult = (
        merged: BlenderCopyBackReport | undefined,
        backup: string | undefined,
      ) =>
        result({
          status: "copied",
          ...(merged === undefined
            ? {
                mode: "wholeFile",
                next: [
                  "The master is now your working copy as saved, and you keep working in this copy.",
                  ...(profile.id === BLENDER_PROFILE_ID
                    ? ["Reload the master's library in any open Blender linking it."]
                    : []),
                  "Tell the user the whole file was copied back.",
                ].join(" "),
              }
            : {
                mode: "objects",
                replaced: merged.replaced,
                added: merged.added,
                alsoReplaced: merged.alsoReplaced,
                ...(merged.sceneCollection.length === 0
                  ? {}
                  : { sceneCollection: merged.sceneCollection }),
                next: "Only the objects in replaced and added, with what they use, reached the master; deletions and scene or world changes did not. Reload the master's library in any open Blender linking it. Tell the user which objects were copied back, and that the rest stayed in your copy.",
              }),
          ...(backup === undefined ? {} : { backup }),
        });
      const merge = Option.match(queue, {
        onNone: () => undefined,
        onSome:
          (found) => (input: { master: string; copy: string; out: string; program: string }) =>
            runBlenderCopyBack({ queue: found, holder: call.threadId, objects, ...input }).pipe(
              Effect.provideContext(context),
            ),
      });
      if (!wholeFile && merge === undefined) {
        return yield* new HostedProgramToolError({
          reason:
            "This T3 server has no heavy-run queue (its state folder could not be opened), so it can't copy back without opening Blender. Ask the user to open the master in the Programs pane, then call program_master_open.",
        });
      }
      // Unique to this server's process, and never reused across restarts.
      const id = `${process.pid}-${yield* Clock.currentTimeMillis}-${++copyBackCount}`;
      let entry: CopyBackJournal = {
        threadId: call.threadId,
        ...(master === undefined ? {} : { master }),
        ...(wholeFile || objects.length === 0 ? {} : { objects }),
        phase: "started",
      };
      yield* journal(id, entry);
      const onPhase = (phase: HostedProgram.CopyBackPhase) => {
        // An install no merge came before puts the whole working copy over the master.
        const { objects: _objects, ...whole } = entry;
        entry = {
          ...(phase.phase === "installing" && entry.phase !== "merging" ? whole : entry),
          ...phase,
        };
        return journal(id, entry);
      };
      const work = hostedPrograms
        .copyBack<BlenderCopyBackReport | undefined, HostedProgramToolError>(
          {
            threadId: call.threadId,
            profile: profile.id,
            ...(call.masterRevision === undefined ? {} : { masterRevision: call.masterRevision }),
          },
          wholeFile
            ? { backup: "timestamped", onPhase }
            : {
                backup: "previous",
                onPhase,
                merge: (input) =>
                  objects.length === 0
                    ? Effect.fail(
                        new HostedProgramToolError({
                          reason:
                            "Nothing was copied: `objects` is empty, so there is nothing to merge by name, and T3 has to merge because the master may hold work your copy lacks. Deletions and scene settings reach it only with `wholeFile: true`, which saves your whole copy over the master and keeps a timestamped backup. Tell the user, and call that only if they agree.",
                        }),
                      )
                    : merge!(input).pipe(
                        Effect.mapError(
                          (stopped) =>
                            new HostedProgramToolError({
                              reason:
                                stopped.output === undefined
                                  ? stopped.message
                                  : `${stopped.message} The end of Blender's output:\n${stopped.output}`,
                            }),
                        ),
                      ),
              },
        )
        .pipe(
          Effect.map((done) =>
            done.status === "masterChanged"
              ? result({
                  status: "masterChanged",
                  masterRevision: done.masterRevision,
                  next:
                    wholeFile || objects.length === 0
                      ? "The master changed since your working copy was made, so nothing was copied. Tell the user, and only if they agree, call program_copy_back again with wholeFile and this masterRevision: your working copy then replaces the master whole, and the master as it is now is kept as a timestamped backup."
                      : "The master changed since your working copy was made, so nothing was copied: T3 can't tell what changed in it. Tell the user, and only if they agree, call program_copy_back again with this masterRevision: your objects and the data they use then replace the master's, even where the master changed them, in a background Blender.",
                })
              : copiedResult(done.merged, done.backup),
          ),
          Effect.catchTags({
            HostedBlenderError: (error) =>
              error.reason === "masterOpen"
                ? Effect.succeed(
                    result({
                      status: "masterOpen",
                      next: wholeFile
                        ? "A Blender has the master open (the user's Master in the Programs pane, or their desktop Blender), and T3 never saves over it there. Ask the user to close it first, or copy your objects back inside it with program_master_open."
                        : "A Blender has the master open (the user's Master in the Programs pane, or their desktop Blender), so copy back inside it: call program_master_open and follow Blender's copy-back steps.",
                    }),
                  )
                : Effect.fail(copyBackRefusal(profile, error)),
          }),
        );
      const finished = yield* Deferred.make<
        HostedProgramToolCopyBackResult,
        HostedProgramToolError
      >();
      copyBacks.set(key, { master });
      yield* work.pipe(
        Effect.exit,
        Effect.flatMap((exit) => Deferred.done(finished, exit)),
        Effect.ensuring(Effect.sync(() => copyBacks.delete(key))),
        Effect.forkIn(layerScope, { startImmediately: true }),
      );
      // Answered within the call, success or refusal, the agent has heard: nothing to keep.
      const answered = yield* Deferred.await(finished).pipe(
        Effect.exit,
        Effect.timeoutOption(timings.callBudget),
      );
      if (Option.isSome(answered)) {
        yield* forget(id);
        return yield* answered.value;
      }
      // Past the call's budget: the thread hears how it went, as a heavy run's result reaches it,
      // and the journal keeps what it is told until it has been.
      yield* Deferred.await(finished).pipe(
        Effect.match({
          onSuccess: (done) => copyBackText(done),
          onFailure: (refused) => `program_copy_back stopped: ${refused.reason}`,
        }),
        Effect.tap((text) => journal(id, { ...entry, phase: "done", text })),
        Effect.flatMap((text) => tellThread({ id, threadId: call.threadId, text })),
        Effect.flatMap((told) => (told ? forget(id) : Effect.void)),
        Effect.forkIn(layerScope, { startImmediately: true }),
      );
      return result({
        status: "running",
        next: "Still copying back (a large master, or waiting for memory). T3 tells this thread how it went when it ends; carry on meanwhile.",
      });
    },
    Effect.provideContext(context),
  );

  /**
   * A copy-back's end, told to its thread after the call that asked returned. Its ids come from
   * the copy-back's, so a send repeated after a restart replays instead of telling twice. True
   * once told, or once there is no thread left to tell.
   */
  const tellThread = Effect.fn("ProgramAgents.tellCopyBack")(function* (input: {
    readonly id: string;
    readonly threadId: string;
    readonly text: string;
  }) {
    const threadId = ThreadId.make(input.threadId);
    const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
    if (shell === null || shell.deletedAt != null || shell.archivedAt != null) return true;
    const { id, text } = input;
    // A send T3 rejected holds its ids as rejected, so the next try takes fresh ones; any other
    // failure tries the same ids again, which replays a send that landed.
    let attempt = 0;
    const send = Effect.suspend(() => {
      const key = attempt === 0 ? id : `${id}:${attempt}`;
      return threads
        .sendToThread({
          projectId: shell.projectId,
          commandId: CommandId.make(`program-copy-back:${key}`),
          threadId,
          messageId: MessageId.make(`program-copy-back-message:${key}`),
          text,
          attachments: [],
          // Steers a running turn and starts an idle one, as a heavy run's result does.
          mode: "auto",
          createdBy: "system",
          creationSource: "server",
        })
        .pipe(
          Effect.tapError((error) =>
            Effect.sync(() => {
              if (SPENT_ID.has(error._tag)) attempt += 1;
            }),
          ),
        );
    });
    return yield* send.pipe(
      Effect.retry({ times: 4, schedule: Schedule.exponential("1 second") }),
      Effect.as(true),
      Effect.catch((cause) =>
        Effect.logWarning("couldn't tell a thread how its copy-back went", { cause }).pipe(
          Effect.as(false),
        ),
      ),
    );
  });

  // A server that stopped during a copy-back left its journal: its thread hears how it went once
  // T3 takes commands, as heavy runs' results do after a restart.
  if (Option.isSome(journals)) {
    const startup = yield* Effect.serviceOption(ServerRuntimeStartup.ServerRuntimeStartup);
    yield* Option.match(startup, {
      onNone: () => Effect.void,
      onSome: (found) => found.awaitCommandReady.pipe(Effect.ignore),
    }).pipe(
      Effect.andThen(
        Effect.gen(function* () {
          const self = {
            pid: process.pid,
            // Unknown off Linux: such a claim is taken again by any later start.
            startTime: (yield* processStartTime(process.pid)) ?? "unknown",
          };
          yield* reconcileCopyBackJournals(journals.value, tellThread, self);
        }),
      ),
      Effect.provideContext(context),
      Effect.catchCause((cause) =>
        Effect.logWarning("couldn't tell threads about copy-backs a restart stopped", { cause }),
      ),
      Effect.forkIn(layerScope, { startImmediately: true }),
    );
  }

  const status: ProgramAgents["Service"]["status"] = Effect.fn("ProgramAgents.status")(function* (
    call,
  ) {
    const { threadId } = call;
    const unavailable = yield* proxy.unavailable({
      threadId,
      providerSessionId: call.session,
    });
    const root = yield* threadWorkspaceRoot(threadId);
    const allowed = new Map<string, boolean>();
    const allows = Effect.fnUntraced(function* (profile: HostedProgramProfileId) {
      const known = allowed.get(profile);
      if (known !== undefined) return known;
      const now = yield* agentSettings.programAllowsAgents(profile);
      allowed.set(profile, now);
      return now;
    });
    const known = yield* profileService.list.pipe(Effect.orElseSucceed(() => []));
    const nameOf = (id: HostedProgramProfileId) =>
      known.find(({ profile }) => profile.id === id)?.profile.name ?? id;
    // With agents switched off for it, a program is only named: nothing an agent could use.
    const cutOff = (
      profile: HostedProgramProfileId,
      role: HostedBlenderRole,
      state: HostedProgramToolStatusResult["programs"][number]["status"],
    ) => ({
      profile,
      role,
      status: state,
      agentAccess: false,
      agentAccessHelp: `The user switched off "Allow agents" for ${nameOf(profile)} in Settings › Hosted programs.`,
    });
    // Blender's MCP access, as blender_status reads it from its listener.
    const blenderAccess = (yield* blenderStatuses(threadId, unavailable)).filter(
      (entry) => entry.status === "starting" || entry.status === "running",
    );
    const running = yield* Effect.forEach(yield* hostedPrograms.programs(threadId), (program) =>
      Effect.gen(function* () {
        // An unconfirmed profile's MCP is never registered: its program is driven as one without.
        const profile = HostedProgramProfiles.agentProfileOf({
          profile: program.profile,
          confirmed:
            known.find((entry) => entry.profile.id === program.profile.id)?.confirmed ?? true,
        });
        if (!(yield* allows(profile.id))) return cutOff(profile.id, program.role, program.status);
        // A hook's own agent listener reports the file it serves.
        const listener = hookFactsOf(profile).ownsAgentListener;
        const base = blenderAccess.find((entry) => entry.role === program.role);
        const file =
          listener && base !== undefined && "file" in base
            ? base.file
            : program.file === null
              ? undefined
              : yield* underConfiguredRoot(program.file, root);
        const folder =
          program.folder === null ? undefined : yield* underConfiguredRoot(program.folder, root);
        const mcpServer = yield* sessionMcpServer(threadId, call.session, profile, program.role);
        // The same check the input gate makes, so status never promises what input refuses.
        const refused = yield* grantRefusal(threadId, call.session, profile, program.role);
        return {
          profile: profile.id,
          role: program.role,
          status: program.status,
          ...(file === undefined ? {} : { file }),
          ...(folder === undefined ? {} : { folder }),
          unsaved: program.unsaved,
          ...(program.waitingAtPrompt ? { waitingAtPrompt: true } : {}),
          ...(program.softwareEncode ? { softwareEncode: true } : {}),
          hook: HostedProgramHookMessage.literals.filter((message) =>
            hookSupports(profile, message),
          ),
          // The profile's registered MCP, only when this session was given it.
          ...(mcpServer === undefined ? {} : { mcpServer }),
          // Blender's listener port is private, behind the session's own proxy; a port is named
          // only for a profile that opens one for agents.
          ...(program.port === null || listener ? {} : { port: program.port }),
          instanceId: program.instanceId,
          ...(program.memoryBytes == null ? {} : { memoryBytes: program.memoryBytes }),
          ...(program.gpuMemoryBytes == null ? {} : { gpuMemoryBytes: program.gpuMemoryBytes }),
          // Blender's access is its MCP listener's; any other program's is T3's own tools.
          ...(listener && base !== undefined
            ? {
                ...("agentAccess" in base
                  ? { agentAccess: base.agentAccess && refused === null }
                  : {}),
                ...("agentAccessEnded" in base && base.agentAccessEnded !== undefined
                  ? { agentAccessEnded: base.agentAccessEnded }
                  : {}),
                ...("agentAccessRefused" in base && base.agentAccessRefused !== undefined
                  ? { agentAccessRefused: base.agentAccessRefused }
                  : {}),
                ...("agentAccessHelp" in base && base.agentAccessHelp !== undefined
                  ? { agentAccessHelp: base.agentAccessHelp }
                  : refused === null
                    ? {}
                    : { agentAccessHelp: refused }),
              }
            : refused === null
              ? { agentAccess: true }
              : { agentAccess: false, agentAccessHelp: refused }),
        };
      }),
    );
    const kept = yield* Effect.forEach(yield* hostedPrograms.keptPrograms(threadId), (copy) =>
      Effect.gen(function* () {
        if (!(yield* allows(copy.profile))) return cutOff(copy.profile, copy.role, copy.status);
        const file =
          copy.path !== undefined
            ? yield* underConfiguredRoot(copy.path, root)
            : copy.file === undefined
              ? undefined
              : keptFilePath(copy.file, (relative) =>
                  root === undefined ? relative : path.join(root, relative),
                );
        return {
          profile: copy.profile,
          role: copy.role,
          status: copy.status,
          ...(file === undefined ? {} : { file }),
          ...(copy.recovery === undefined ? {} : { recovery: copy.recovery }),
          lastOutput: copy.lastOutput,
        };
      }),
    );
    const waiting = waitingOpens(threadId).map((wait) => ({
      ...wait,
      status: "waiting" as const,
    }));
    const heavyRuns = yield* machineHeavyRuns(threadId);
    return {
      programs: [...waiting, ...running, ...kept],
      ...(heavyRuns.length === 0 ? {} : { heavyRuns }),
    } satisfies HostedProgramToolStatusResult;
  }, Effect.provideContext(context));

  const quit: ProgramAgents["Service"]["quit"] = Effect.fn("ProgramAgents.quit")(function* (call) {
    const { profile } = yield* changing(call, "program_quit");
    // An open still waiting for memory is the one way out of it: it never starts.
    if (yield* cancelWaiting(call.threadId, profile.id)) return {};
    yield* hostedPrograms
      .quit({ threadId: call.threadId, save: call.save }, { profile: profile.id, agent: true })
      .pipe(
        Effect.mapError((error) =>
          hasHookExtension(profile) && error.reason !== "notRunning"
            ? new HostedProgramToolError({
                reason: quitRefusal(error, "program_quit", profile.name),
              })
            : programError(profile, "program_quit")(error),
        ),
      );
    // Without a hook, its own save prompt may be up in the pane, waiting for the person.
    const after = (yield* hostedPrograms.programs(call.threadId)).find(
      (program) => program.role === "working" && program.profile.id === profile.id,
    );
    return after?.waitingAtPrompt === true ? { waitingAtPrompt: true } : {};
  }, Effect.provideContext(context));

  const screenshot: ProgramAgents["Service"]["screenshot"] = Effect.fn("ProgramAgents.screenshot")(
    function* (call) {
      const { profile } = yield* allowedProfile(call.profile);
      const frame = yield* hostedPrograms
        .screenshot({ threadId: call.threadId, profile: profile.id, role: call.role })
        .pipe(Effect.mapError(programError(profile, "program_screenshot")));
      return screenshotResult(profile, frame);
    },
    Effect.provideContext(context),
  );

  /**
   * Whether the agent may send input now: its profile, "Allow agents" and Plan mode, and for a
   * program with a registered MCP the same live grant for its session and role its MCP needs.
   */
  const mayDrive = Effect.fnUntraced(function* (
    call: AgentCall & { readonly role?: HostedBlenderRole | undefined },
  ) {
    const profile = HostedProgramProfiles.agentProfileOf(yield* changing(call, "program_input"));
    const refused = yield* grantRefusal(
      call.threadId,
      call.session,
      profile,
      call.role ?? "working",
    );
    if (refused !== null) return yield* new HostedProgramToolError({ reason: refused });
    return profile;
  });

  const input: ProgramAgents["Service"]["input"] = Effect.fn("ProgramAgents.input")(function* (
    call,
  ) {
    const profile = yield* mayDrive(call);
    const frame = yield* hostedPrograms
      .input({
        threadId: call.threadId,
        profile: profile.id,
        role: call.role,
        actions: call.actions,
        // A call waits its turn; what let it through may have changed meanwhile.
        guard: mayDrive(call).pipe(Effect.asVoid, Effect.provideContext(context)),
      })
      .pipe(
        Effect.mapError((error) =>
          error._tag === "HostedBlenderError"
            ? programError(profile, "program_input")(error)
            : error,
        ),
      );
    return screenshotResult(profile, frame);
  }, Effect.provideContext(context));

  const listProfiles: ProgramAgents["Service"]["profiles"] = Effect.fn("ProgramAgents.profiles")(
    function* (call) {
      const known = yield* profiles;
      const named =
        call.profile === undefined
          ? undefined
          : known.find(({ profile }) => profile.id === call.profile);
      if (call.profile !== undefined && named === undefined) {
        return yield* refusal(new HostedProgramUnknownProfileError({ profile: call.profile }));
      }
      const listed = yield* Effect.forEach(known, ({ profile, confirmed, program }) =>
        Effect.gen(function* () {
          return {
            id: profile.id,
            name: profile.name,
            origin: profile.origin,
            confirmed,
            ...(profile.madeBy?.threadId === call.threadId ? { madeByYou: true } : {}),
            agentsAllowed: yield* agentSettings.programAllowsAgents(profile.id),
            installed: hasHookExtension(profile) ? yield* blenderFound : program !== undefined,
            ...(program === undefined ? {} : { program }),
            opens: profile.project.kind,
            extensions: profile.project.extensions,
            ...(profile.mcp === undefined
              ? {}
              : { mcp: hostedProgramMcpServers(profile.id).hosted }),
          };
        }),
      );
      // In full only while the user lets agents use it, and its variables' values only for the
      // thread that wrote them: another's may hold what that thread or the user put there.
      const shown =
        named === undefined || !(yield* agentSettings.programAllowsAgents(named.profile.id))
          ? undefined
          : named.profile.origin === "agent" &&
              named.profile.madeBy?.threadId === call.threadId &&
              named.profile.confirmed === undefined
            ? named.profile
            : withValuesHidden(named.profile);
      return {
        profiles: listed,
        ...(shown === undefined ? {} : { profile: shown }),
      } satisfies HostedProgramToolProfilesResult;
    },
  );

  const changingProfiles = (threadId: ThreadId, tool: string) =>
    refuseInPlanMode(
      threadId,
      tool,
      "this host's hosted program profiles",
      "program_profiles still works",
    ).pipe(Effect.provideContext(context));

  const saveProfile: ProgramAgents["Service"]["saveProfile"] = Effect.fn(
    "ProgramAgents.saveProfile",
  )(function* (call) {
    yield* changingProfiles(call.threadId, "program_profile_save");
    const saved = yield* profileService
      .agentSave(call.profile, call.threadId)
      .pipe(Effect.mapError(refusal));
    const allowed = yield* agentSettings.programAllowsAgents(saved.profile.id);
    return {
      profile: saved.profile.id,
      confirmed: false,
      help: `Saved unconfirmed. The user reviews and confirms it in Settings › Hosted programs${allowed ? "" : `, and switches on "Allow agents" for ${saved.profile.name} there`}; until they confirm it, program_open starts it only in a Full-access thread. Tell the user what you saved and what it runs.`,
    } satisfies HostedProgramToolProfileSaveResult;
  });

  const deleteProfile: ProgramAgents["Service"]["deleteProfile"] = Effect.fn(
    "ProgramAgents.deleteProfile",
  )(function* (call) {
    yield* changingProfiles(call.threadId, "program_profile_delete");
    yield* profileService.agentDelete(call.profile, call.threadId).pipe(Effect.mapError(refusal));
    return { profile: call.profile } satisfies HostedProgramToolProfileDeleteResult;
  });

  return ProgramAgents.of({
    open,
    copyBack,
    masterOpen,
    masterClose,
    status,
    quit,
    screenshot,
    input,
    profiles: listProfiles,
    saveProfile,
    deleteProfile,
    waitingOpens,
    cancelWaiting,
    startBlender,
    openBlenderMaster,
  });
});

export const layer = Layer.effect(ProgramAgents, make);
