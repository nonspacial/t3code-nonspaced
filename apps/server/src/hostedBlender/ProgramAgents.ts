import {
  BLENDER_PROFILE_ID,
  HostedBlenderError,
  type HostedBlenderKeptFile,
  type HostedBlenderRole,
  HostedBlenderToolError,
  HostedProgramHookMessage,
  type HostedProgramInputAction,
  type HostedProgramProfile,
  type HostedProgramProfileDraft,
  type HostedProgramProfileId,
  type HostedProgramToolMasterOpenResult,
  type HostedProgramToolOpenResult,
  type HostedProgramToolProfileDeleteResult,
  type HostedProgramToolProfileSaveResult,
  HostedProgramUnknownProfileError,
  type HostedProgramToolProfilesResult,
  type HostedProgramToolQuitResult,
  type HostedProgramToolScreenshotResult,
  type HostedProgramToolStatusResult,
  hostedProgramMcpServers,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as HeavyRunQueue from "../heavyRun/HeavyRunQueue.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { threadWorkspaceRoot } from "../project/threadWorkspaceRoot.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import { masterAccessHelp, openAgentMaster } from "./agentMaster.ts";
import { startAgentWorkingCopy, workingAccessHelp } from "./agentWorkingCopy.ts";
import { hasBlenderExtension, hookSupports } from "./controlHook.ts";
import * as HostedBlender from "./HostedBlender.ts";
import * as HostedBlenderAgents from "./HostedBlenderAgents.ts";
import * as HostedBlenderMcpProxy from "./HostedBlenderMcpProxy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as HostedProgramProfiles from "./HostedProgramProfiles.ts";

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
    return yield* new HostedBlenderToolError({
      reason: `${tool} needs this thread's mode, which T3 could not read. Try again.`,
    });
  }
  if (shell.interactionMode === "plan") {
    return yield* new HostedBlenderToolError({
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
  copy: HostedBlender.KeptProgram,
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
  const hostedBlender = yield* HostedBlender.HostedBlender;
  const path = yield* Path.Path;
  const left = (yield* hostedBlender.keptPrograms(threadId)).filter(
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
  const running = (yield* hostedBlender.programs(threadId)).some(
    (program) => program.role === "working" && isBlender(program.profile.id),
  );
  const state = Option.getOrUndefined(yield* Stream.runHead(hostedBlender.threadState(threadId)));
  if (!running || (state?.status !== "starting" && state?.status !== "running")) return kept;
  const listener = yield* hostedBlender.agentListener(threadId, { wait: false });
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
  const hostedBlender = yield* HostedBlender.HostedBlender;
  const working = yield* workingStatus(threadId, unavailable);
  const masterLeft = (yield* hostedBlender.keptPrograms(threadId)).filter(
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
  const running = (yield* hostedBlender.programs(threadId)).some(
    (program) => program.role === "master" && isBlender(program.profile.id),
  );
  const master = Option.getOrUndefined(yield* Stream.runHead(hostedBlender.masterState(threadId)));
  if (!running || (master?.status !== "starting" && master?.status !== "running")) return working;
  const inWorkspace = yield* inThreadWorkspace(threadId);
  const path = yield* Path.Path;
  const listener = yield* hostedBlender.agentListener(threadId, { wait: false, role: "master" });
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
  return [...status.value.running, ...status.value.waiting].map(
    (run) =>
      `[${run.id}] ${HeavyRunQueue.describeRun(
        HeavyRunQueue.briefly(run.holder === threadId ? { ...run, holder: "this thread" } : run),
        now,
      )}`,
  );
});

/** Blender's quit refusals, in the agent's words; only the person can discard. */
export const quitRefusal = (error: HostedBlenderError, tool = "blender_quit") => {
  const again = `then call ${tool} again.`;
  switch (error.reason) {
    case "unsavedImages":
      return error.images !== undefined
        ? `${error.message} You can do that yourself: save each image to a file Blender can write (set its filepath_raw, then image.save()) or pack it (image.pack()), ${again}`
        : `Blender has unsaved image edits, which quitting would lose: they live outside the .blend, so its recovery copy can't keep them. Blender stays open. Save each edited image to a file Blender can write (set its filepath_raw, then image.save()) or pack it (image.pack()), or reload one (image.reload()) to drop its edits, ${again} If the edits are the person's, ask them.`;
    case "unsavedCatalogs":
      return `Blender has unsaved asset catalog edits, which quitting would lose: they live outside the .blend, so its recovery copy can't keep them. Blender stays open. Ask the person to save or discard them in Blender's asset browser, or call ${tool} with save: true, which saves them with the .blend.`;
    case "quitUnanswered":
      return `Blender didn't answer in time, most likely because it is busy (a render, a bake, a long load). It stays open, and this quit won't happen later on its own. Call ${tool} again once Blender has finished what it is doing.`;
    default:
      return error.message;
  }
};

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
    ) => Effect.Effect<HostedProgramToolOpenResult, HostedBlenderToolError>;
    readonly masterOpen: (
      call: AgentCall & { readonly path: string },
    ) => Effect.Effect<HostedProgramToolMasterOpenResult, HostedBlenderToolError>;
    /** Every program the thread runs or kept, and who holds the machine's memory. */
    readonly status: (call: {
      readonly threadId: ThreadId;
      readonly session: string;
    }) => Effect.Effect<HostedProgramToolStatusResult>;
    readonly quit: (
      call: AgentCall & { readonly save: boolean },
    ) => Effect.Effect<HostedProgramToolQuitResult, HostedBlenderToolError>;
    readonly screenshot: (
      call: AgentCall & { readonly role?: HostedBlenderRole | undefined },
    ) => Effect.Effect<HostedProgramToolScreenshotResult, HostedBlenderToolError>;
    readonly input: (
      call: AgentCall & {
        readonly role?: HostedBlenderRole | undefined;
        readonly actions: ReadonlyArray<HostedProgramInputAction>;
      },
    ) => Effect.Effect<HostedProgramToolScreenshotResult, HostedBlenderToolError>;
    /** Every profile this host has, and the one named in full. */
    readonly profiles: (call: {
      readonly threadId: ThreadId;
      readonly profile?: HostedProgramProfileId;
    }) => Effect.Effect<HostedProgramToolProfilesResult, HostedBlenderToolError>;
    /** A profile of the agent's own thread, saved unconfirmed. */
    readonly saveProfile: (call: {
      readonly threadId: ThreadId;
      readonly profile: HostedProgramProfileDraft;
    }) => Effect.Effect<HostedProgramToolProfileSaveResult, HostedBlenderToolError>;
    /** Only an unconfirmed profile the agent's own thread made. */
    readonly deleteProfile: (call: {
      readonly threadId: ThreadId;
      readonly profile: HostedProgramProfileId;
    }) => Effect.Effect<HostedProgramToolProfileDeleteResult, HostedBlenderToolError>;
  }
>()("t3/hostedBlender/ProgramAgents") {}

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
  new HostedBlenderToolError({ reason: error.message });

const unconfirmed = (profile: HostedProgramProfile) =>
  `No one has confirmed the "${profile.id}" profile (${profile.name}) yet: confirm this profile in Settings first. Ask the user to review and confirm it in Settings › Hosted programs, then call program_open again.`;

const agentsOff = (profile: HostedProgramProfile) =>
  `The user switched off "Allow agents" for ${profile.name} in Settings › Hosted programs.`;

const notRunning = (profile: HostedProgramProfile) =>
  `No ${profile.name} is open in this thread. Call program_open with profile "${profile.id}" first, or program_status to see what is.`;

/** A service refusal in the agent's words. */
const programError = (profile: HostedProgramProfile, tool: string) => (error: HostedBlenderError) =>
  new HostedBlenderToolError({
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

const screenshotResult = (profile: HostedProgramProfile, frame: HostedBlender.ProgramFrame) => ({
  profile: profile.id,
  screenshot: {
    mimeType: "image/png" as const,
    data: Buffer.from(frame.png).toString("base64"),
    width: frame.width,
    height: frame.height,
  },
});

const make = Effect.gen(function* () {
  const hostedBlender = yield* HostedBlender.HostedBlender;
  const agents = yield* HostedBlenderAgents.HostedBlenderAgents;
  const proxy = yield* HostedBlenderMcpProxy.HostedBlenderMcpProxy;
  const profileService = yield* HostedProgramProfiles.HostedProgramProfiles;
  const settings = yield* ServerSettings.ServerSettingsService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const path = yield* Path.Path;
  const unreadable = () =>
    new HostedBlenderToolError({
      reason: "T3 couldn't read this host's hosted program profiles. Try again in a moment.",
    });
  const profiles = profileService.list.pipe(Effect.mapError(unreadable));
  const queue = yield* Effect.serviceOption(HeavyRunQueue.HeavyRunQueue);
  const base = yield* Effect.context<
    | HostedBlender.HostedBlender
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
    const known = yield* profiles;
    const resolved = known.find((candidate) => candidate.profile.id === id);
    if (resolved === undefined) {
      return yield* new HostedBlenderToolError({
        reason: `This host has no hosted program profile "${id}". It has: ${known.map(({ profile }) => `"${profile.id}"`).join(", ")}. Call program_profiles to see them, and program_profile_save to add one for the program.`,
      });
    }
    if (!(yield* agents.programAllowsAgents(resolved.profile.id))) {
      return yield* new HostedBlenderToolError({ reason: agentsOff(resolved.profile) });
    }
    return resolved;
  });

  /**
   * An unconfirmed profile is a command no person approved, so an agent starts it only where its
   * own commands need no approval: a Full-access thread, as the project's own commands.
   */
  const mayStart = Effect.fnUntraced(function* (
    threadId: ThreadId,
    resolved: HostedProgramProfiles.ResolvedProfile,
  ) {
    if (resolved.confirmed) return;
    const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
    const fullAccess =
      shell !== null &&
      TaskFolders.projectCommandsForAgent(
        shell.linkOrigin,
        shell,
        settings.managedPolicy?.limits?.maxRuntimeMode,
      ) === "permitted";
    if (!fullAccess) {
      return yield* new HostedBlenderToolError({ reason: unconfirmed(resolved.profile) });
    }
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
    const grant = yield* hostedBlender.agentGrant({ threadId, role, session, profile: profile.id });
    const current = yield* agents.currentSession(threadId);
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
    const resolved = yield* changing(call, tool);
    yield* mayStart(call.threadId, resolved);
    if (!hasBlenderExtension(resolved.profile) && resolved.executable === undefined) {
      return yield* new HostedBlenderToolError({
        reason: resolved.confirmed
          ? `The user confirmed "${resolved.profile.id}" while its program wasn't on this host, so T3 runs nothing for it. Ask them to install ${resolved.profile.name} and confirm the profile again in Settings › Hosted programs.`
          : `"${resolved.profile.id}"'s find names no program on this host. Install ${resolved.profile.name}, or fix the profile's find if your thread made it.`,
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
    let refusedAtLaunch: HostedBlenderToolError | undefined;
    const authorize = startable(call, tool).pipe(
      Effect.flatMap((now) =>
        now.revision === allowed.revision && now.executable === allowed.executable
          ? Effect.void
          : Effect.fail(
              new HostedBlenderToolError({
                reason: `"${allowed.profile.id}" changed while it was opening, so T3 started nothing. Call program_profiles, then ${tool} again.`,
              }),
            ),
      ),
      Effect.catchTags({
        HostedBlenderToolError: (refusal) => {
          refusedAtLaunch = refusal;
          return Effect.fail(new HostedBlenderError({ reason: "unavailable" }));
        },
      }),
      Effect.provideContext(context),
    );
    return {
      profile: allowed.profile,
      launch: {
        profile: allowed.profile,
        ...(allowed.executable === undefined ? {} : { program: allowed.executable }),
        authorize,
      },
      /** The open's refusal in the agent's words: the launch-time check's own, if it refused. */
      refusal: (error: HostedBlenderError) =>
        refusedAtLaunch ?? programError(allowed.profile, tool)(error),
    };
  });

  /** `requested`, relative to the thread's workspace, which it must have. */
  const inWorkspace = Effect.fnUntraced(function* (threadId: ThreadId, requested: string) {
    const root = yield* threadWorkspaceRoot(threadId);
    if (root === undefined) {
      return yield* new HostedBlenderToolError({
        reason: "This thread has no workspace to open files from.",
      });
    }
    return { root, relativePath: path.relative(root, path.resolve(root, requested)) };
  });

  const open: ProgramAgents["Service"]["open"] = Effect.fn("ProgramAgents.open")(function* (call) {
    const start = yield* starting(call, "program_open");
    const { profile } = start;
    if (profile.project.kind === "file" && call.path === undefined) {
      return yield* new HostedBlenderToolError({
        reason: `${profile.name} opens a file: pass it as \`path\`.`,
      });
    }
    // Blender's agent works in a working copy its MCP reaches, as `blender_start` opens it.
    if (profile.id === BLENDER_PROFILE_ID) {
      if (call.workingCopy === false) {
        return yield* new HostedBlenderToolError({
          reason:
            "An agent's Blender always opens a working copy of the .blend. To change the master itself, copy proven changes back with program_master_open.",
        });
      }
      const started = yield* startAgentWorkingCopy({
        threadId: call.threadId,
        path: call.path!,
      });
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
        mcpServer: started.mcpServer,
      } satisfies HostedProgramToolOpenResult;
    }
    const at = call.path === undefined ? undefined : yield* inWorkspace(call.threadId, call.path);
    // The agent's choice goes through as asked, so a copy that can't be made is refused; without
    // one the profile decides, and only a file project is ever copied.
    const workingCopy =
      profile.project.kind === "file" &&
      at !== undefined &&
      (call.workingCopy ?? profile.project.defaultOpen === "workingCopy");
    yield* hostedBlender
      .open(
        {
          threadId: call.threadId,
          ...(at === undefined ? {} : { relativePath: at.relativePath }),
          ...(call.workingCopy === undefined ? {} : { workingCopy: call.workingCopy }),
        },
        start.launch,
      )
      .pipe(Effect.mapError(start.refusal));
    const thread = Option.getOrUndefined(
      yield* Stream.runHead(hostedBlender.threadState(call.threadId)),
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
    } satisfies HostedProgramToolOpenResult;
  }, Effect.provideContext(context));

  const masterOpen: ProgramAgents["Service"]["masterOpen"] = Effect.fn("ProgramAgents.masterOpen")(
    function* (call) {
      const start = yield* starting(call, "program_master_open");
      const { profile } = start;
      if (profile.id === BLENDER_PROFILE_ID) {
        const opened = yield* openAgentMaster({
          threadId: call.threadId,
          path: call.path,
          agentSession: call.session,
        });
        return { profile: profile.id, ...opened };
      }
      const at = yield* inWorkspace(call.threadId, call.path);
      const opened = yield* hostedBlender
        .openMaster({ threadId: call.threadId, relativePath: at.relativePath }, start.launch)
        .pipe(Effect.mapError(start.refusal));
      const state = Option.getOrUndefined(
        yield* Stream.runHead(hostedBlender.masterState(call.threadId)),
      );
      return {
        profile: profile.id,
        master: path.join(at.root, at.relativePath),
        status:
          opened._tag === "desktop"
            ? "desktop"
            : state?.status === "running"
              ? "running"
              : "starting",
      } satisfies HostedProgramToolMasterOpenResult;
    },
    Effect.provideContext(context),
  );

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
      const now = yield* agents.programAllowsAgents(profile);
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
    const running = yield* Effect.forEach(yield* hostedBlender.programs(threadId), (program) =>
      Effect.gen(function* () {
        const { profile } = program;
        if (!(yield* allows(profile.id))) return cutOff(profile.id, program.role, program.status);
        const blender = hasBlenderExtension(profile);
        const base = blenderAccess.find((entry) => entry.role === program.role);
        const file =
          blender && base !== undefined && "file" in base
            ? base.file
            : program.file === null
              ? undefined
              : yield* underConfiguredRoot(program.file, root);
        const folder =
          program.folder === null ? undefined : yield* underConfiguredRoot(program.folder, root);
        const servers = hostedProgramMcpServers(profile.id);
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
          // Only Blender's MCP is registered for agents so far.
          ...(blender
            ? { mcpServer: program.role === "master" ? servers.master : servers.hosted }
            : {}),
          // Blender's listener port is private, behind the session's own proxy; a port is named
          // only for a profile that opens one for agents.
          ...(program.port === null || blender ? {} : { port: program.port }),
          instanceId: program.instanceId,
          // Blender's access is its MCP listener's; any other program's is T3's own tools.
          ...(blender && base !== undefined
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
    const kept = yield* Effect.forEach(yield* hostedBlender.keptPrograms(threadId), (copy) =>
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
        };
      }),
    );
    const heavyRuns = yield* machineHeavyRuns(threadId);
    return {
      programs: [...running, ...kept],
      ...(heavyRuns.length === 0 ? {} : { heavyRuns }),
    } satisfies HostedProgramToolStatusResult;
  }, Effect.provideContext(context));

  const quit: ProgramAgents["Service"]["quit"] = Effect.fn("ProgramAgents.quit")(function* (call) {
    const { profile } = yield* changing(call, "program_quit");
    yield* hostedBlender
      .quit({ threadId: call.threadId, save: call.save }, { profile: profile.id, agent: true })
      .pipe(
        Effect.mapError((error) =>
          hasBlenderExtension(profile) && error.reason !== "notRunning"
            ? new HostedBlenderToolError({ reason: quitRefusal(error, "program_quit") })
            : programError(profile, "program_quit")(error),
        ),
      );
    // Without a hook, its own save prompt may be up in the pane, waiting for the person.
    const after = (yield* hostedBlender.programs(call.threadId)).find(
      (program) => program.role === "working" && program.profile.id === profile.id,
    );
    return after?.waitingAtPrompt === true ? { waitingAtPrompt: true } : {};
  }, Effect.provideContext(context));

  const screenshot: ProgramAgents["Service"]["screenshot"] = Effect.fn("ProgramAgents.screenshot")(
    function* (call) {
      const { profile } = yield* allowedProfile(call.profile);
      const frame = yield* hostedBlender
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
    const { profile } = yield* changing(call, "program_input");
    const refused = yield* grantRefusal(
      call.threadId,
      call.session,
      profile,
      call.role ?? "working",
    );
    if (refused !== null) return yield* new HostedBlenderToolError({ reason: refused });
    return profile;
  });

  const input: ProgramAgents["Service"]["input"] = Effect.fn("ProgramAgents.input")(function* (
    call,
  ) {
    const profile = yield* mayDrive(call);
    const frame = yield* hostedBlender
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
            agentsAllowed: yield* agents.programAllowsAgents(profile.id),
            installed: program !== undefined || hasBlenderExtension(profile),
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
        named === undefined || !(yield* agents.programAllowsAgents(named.profile.id))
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
    const allowed = yield* agents.programAllowsAgents(saved.profile.id);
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
    masterOpen,
    status,
    quit,
    screenshot,
    input,
    profiles: listProfiles,
    saveProfile,
    deleteProfile,
  });
});

export const layer = Layer.effect(ProgramAgents, make);
