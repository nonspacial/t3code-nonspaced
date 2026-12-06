import {
  BLENDER_PROFILE_ID,
  type HostedBlenderError,
  type HostedBlenderRole,
  HostedBlenderToolError,
  type HostedBlenderKeptCopy,
  type HostedBlenderToolStatusResult,
  HostedProgramHookMessage,
  type HostedProgramProfile,
  type HostedProgramToolOpenResult,
  type HostedProgramToolStatusResult,
  hostedProgramMcpServers,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as HeavyRunQueue from "../../../heavyRun/HeavyRunQueue.ts";
import { masterAccessHelp, openAgentMaster } from "../../../hostedBlender/agentMaster.ts";
import {
  startAgentWorkingCopy,
  workingAccessHelp,
} from "../../../hostedBlender/agentWorkingCopy.ts";
import * as HostedBlender from "../../../hostedBlender/HostedBlender.ts";
import * as HostedBlenderAgents from "../../../hostedBlender/HostedBlenderAgents.ts";
import * as HostedBlenderMcpProxy from "../../../hostedBlender/HostedBlenderMcpProxy.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { threadWorkspaceRoot } from "../../../project/threadWorkspaceRoot.ts";
import { isWithinRoot } from "../../../workspace/KnownWorkspaces.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { AgentProfiles } from "../../../hostedBlender/profileRoute.ts";
import { hasBlenderExtension, hookSupports } from "../../../hostedBlender/controlHook.ts";
import { HostedBlenderToolkit, HostedProgramImageToolkit, HostedProgramToolkit } from "./tools.ts";

// The session's capability is fixed when it starts; the switch is read on every call.
const requireHostedBlender = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.requireThreadMcpCapability("hosted-programs").pipe(
    Effect.mapError(
      () =>
        new HostedBlenderToolError({
          reason:
            'Hosted Blender is not available to this agent. T3 adds it to Claude and Codex threads while Hosted Blender and "Allow agents to start hosted Blenders" are on in Settings → Blender; other providers are not supported yet. It applies when the agent session next starts.',
        }),
    ),
  );
  const agents = yield* HostedBlenderAgents.HostedBlenderAgents;
  if (!(yield* agents.agentsAllowed)) {
    return yield* new HostedBlenderToolError({
      reason:
        'The user switched off "Allow agents to start hosted Blenders" in Settings → Blender.',
    });
  }
  return scope.thread.threadId;
});

/** The provider session calling, which an agent's access to a master is tied to. */
const callerSession = McpInvocationContext.requireThreadMcpCapability("hosted-programs").pipe(
  Effect.map((scope) => scope.thread.providerSessionId),
  Effect.mapError(
    () => new HostedBlenderToolError({ reason: "Hosted Blender is not available to this agent." }),
  ),
);

const underConfiguredRoot = Effect.fnUntraced(function* (file: string, root: string | undefined) {
  if (root === undefined) return file;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const realRoot = yield* fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root));
  return isWithinRoot(path, file, realRoot) ? path.join(root, path.relative(realRoot, file)) : file;
});

// Plan mode is read-only: it may look at Blender, never start or quit it.
const refuseInPlanMode = Effect.fnUntraced(function* (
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

/** A kept copy, under its own file. */
const keptEntry = (
  role: "working" | "master",
  copy: HostedBlenderKeptCopy,
  inWorkspace: (relativePath: string) => string,
) => {
  const file =
    copy.file.kind === "workspace"
      ? inWorkspace(copy.file.relativePath)
      : copy.file.kind === "outside"
        ? copy.file.path
        : undefined;
  return {
    role,
    status: copy.kind,
    ...(file === undefined ? {} : { file }),
    recovery: copy.recovery,
  };
};

const workingStatus = Effect.fnUntraced(function* (threadId: ThreadId, unavailable: string | null) {
  const hostedBlender = yield* HostedBlender.HostedBlender;
  const path = yield* Path.Path;
  const state = Option.getOrUndefined(yield* Stream.runHead(hostedBlender.threadState(threadId)));
  if (state?.status === "failed") return [{ role: "working", status: "failed" }] as const;
  const root = yield* threadWorkspaceRoot(threadId);
  const inWorkspace = (relativePath: string) =>
    root === undefined ? relativePath : path.join(root, relativePath);
  // Each working file's waiting copy, under its own file, whether or not a Blender runs, and
  // the working copies held outside the project since the thread finished.
  const kept = [
    ...(yield* hostedBlender.keptCopies(threadId)).map((copy) =>
      keptEntry("working", copy, inWorkspace),
    ),
    ...(yield* Effect.forEach(yield* hostedBlender.heldWorkingCopies(threadId), (file) =>
      underConfiguredRoot(file, root).pipe(
        Effect.map((shown) => ({ role: "working" as const, status: "held" as const, file: shown })),
      ),
    )),
  ];
  if (state?.status !== "starting" && state?.status !== "running") return kept;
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

const blenderStatuses = Effect.fnUntraced(function* (
  threadId: ThreadId,
  unavailable: string | null,
) {
  const hostedBlender = yield* HostedBlender.HostedBlender;
  const working = yield* workingStatus(threadId, unavailable);
  const master = Option.getOrUndefined(yield* Stream.runHead(hostedBlender.masterState(threadId)));
  if (master?.status === "failed") {
    return [...working, { role: "master", status: "failed" } as const];
  }
  // The master's one copy, kept for whichever threads use that file.
  if (master?.status === "closed" || master?.status === "crashed") {
    const inWorkspace = yield* inThreadWorkspace(threadId);
    return [...working, ...master.copies.map((copy) => keptEntry("master", copy, inWorkspace))];
  }
  if (master?.status !== "starting" && master?.status !== "running") return working;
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
const machineHeavyRuns = Effect.fnUntraced(function* (threadId: ThreadId) {
  const queue = yield* Effect.serviceOption(HeavyRunQueue.HeavyRunQueue);
  if (Option.isNone(queue)) return [];
  const status = yield* queue.value.status.pipe(
    Effect.tapError((error) =>
      Effect.logWarning("blender_status could not read heavy runs", error),
    ),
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

const handlers = {
  blender_start: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const threadId = yield* requireHostedBlender;
      yield* refuseInPlanMode(threadId, "blender_start");
      return yield* startAgentWorkingCopy({ threadId, path: input.path });
    }),
  ),
  blender_master_open: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const threadId = yield* requireHostedBlender;
      yield* refuseInPlanMode(threadId, "blender_master_open");
      return yield* openAgentMaster({
        threadId,
        path: input.path,
        agentSession: yield* callerSession,
      });
    }),
  ),
  blender_status: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const threadId = yield* requireHostedBlender;
      const proxy = yield* HostedBlenderMcpProxy.HostedBlenderMcpProxy;
      const unavailable = yield* proxy.unavailable({
        threadId,
        providerSessionId: yield* callerSession,
      });
      const blenders = yield* blenderStatuses(threadId, unavailable);
      const heavyRuns = yield* machineHeavyRuns(threadId);
      return {
        blenders,
        ...(heavyRuns.length === 0 ? {} : { heavyRuns }),
      } satisfies HostedBlenderToolStatusResult;
    }),
  ),
  blender_quit: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const threadId = yield* requireHostedBlender;
      yield* refuseInPlanMode(threadId, "blender_quit");
      const hostedBlender = yield* HostedBlender.HostedBlender;
      yield* hostedBlender
        .quit({ threadId, save: input.save })
        .pipe(
          Effect.mapError((error) => new HostedBlenderToolError({ reason: quitRefusal(error) })),
        );
      return {};
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof HostedBlenderToolkit.tools>;

// Only the person can discard, so the agent is told what it can do instead.
const quitRefusal = (error: HostedBlenderError) => {
  const again = "then call blender_quit again.";
  switch (error.reason) {
    case "unsavedImages":
      return error.images !== undefined
        ? `${error.message} You can do that yourself: save each image to a file Blender can write (set its filepath_raw, then image.save()) or pack it (image.pack()), ${again}`
        : `Blender has unsaved image edits, which quitting would lose: they live outside the .blend, so its recovery copy can't keep them. Blender stays open. Save each edited image to a file Blender can write (set its filepath_raw, then image.save()) or pack it (image.pack()), or reload one (image.reload()) to drop its edits, ${again} If the edits are the person's, ask them.`;
    case "unsavedCatalogs":
      return `Blender has unsaved asset catalog edits, which quitting would lose: they live outside the .blend, so its recovery copy can't keep them. Blender stays open. Ask the person to save or discard them in Blender's asset browser, or call blender_quit with save: true, which saves them with the .blend.`;
    case "quitUnanswered":
      return "Blender didn't answer in time, most likely because it is busy (a render, a bake, a long load). It stays open, and this quit won't happen later on its own. Call blender_quit again once Blender has finished what it is doing.";
    default:
      return error.message;
  }
};

export const layer = McpToolAccess.toLayer(HostedBlenderToolkit, handlers);

/**
 * The thread calling, and the profile it named, while the session holds hosted programs and the
 * person allows agents for that program. Read on every call: the switch may change any time.
 */
const requireProgram = Effect.fnUntraced(function* (profileId: string) {
  const scope = yield* McpInvocationContext.requireThreadMcpCapability("hosted-programs").pipe(
    Effect.mapError(
      () =>
        new HostedBlenderToolError({
          reason:
            'Hosted programs are not available to this agent. T3 adds them to Claude and Codex threads while hosted programs and a program\'s "Allow agents" are on in Settings › Hosted programs. It applies when the agent session next starts.',
        }),
    ),
  );
  const profiles = yield* AgentProfiles;
  const profile = profiles.find((candidate) => candidate.id === profileId);
  if (profile === undefined) {
    return yield* new HostedBlenderToolError({
      reason: `This host has no hosted program profile "${profileId}". It has: ${profiles.map((known) => `"${known.id}"`).join(", ")}. Ask the user to add a profile for the program in Settings › Hosted programs.`,
    });
  }
  const agents = yield* HostedBlenderAgents.HostedBlenderAgents;
  if (!(yield* agents.programAllowsAgents(profile.id))) {
    return yield* new HostedBlenderToolError({
      reason: `The user switched off "Allow agents" for ${profile.name} in Settings › Hosted programs.`,
    });
  }
  return { threadId: scope.thread.threadId, profile };
});

const refuseProgramInPlanMode = (threadId: ThreadId, tool: string, profile: HostedProgramProfile) =>
  refuseInPlanMode(
    threadId,
    tool,
    `this thread's ${profile.name}`,
    "program_status and program_screenshot still work",
  );

/** A program the thread runs under another profile, or none, refused in the agent's words. */
const notRunning = (profile: HostedProgramProfile) =>
  new HostedBlenderToolError({
    reason: `No ${profile.name} is open in this thread. Call program_open with profile "${profile.id}" first, or program_status to see what is.`,
  });

const programError = (profile: HostedProgramProfile, tool: string) => (error: HostedBlenderError) =>
  new HostedBlenderToolError({
    reason:
      error.reason === "notRunning"
        ? notRunning(profile).reason
        : error.reason === "noScreenshot"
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

/** `program_open` for a profile other than Blender's, whose agent copy has its own tool. */
const openProgram = Effect.fnUntraced(function* (input: {
  readonly threadId: ThreadId;
  readonly profile: HostedProgramProfile;
  readonly path: string | undefined;
  readonly workingCopy: boolean | undefined;
}) {
  const hostedBlender = yield* HostedBlender.HostedBlender;
  const path = yield* Path.Path;
  const root = yield* threadWorkspaceRoot(input.threadId);
  const { profile } = input;
  if (input.path !== undefined && root === undefined) {
    return yield* new HostedBlenderToolError({
      reason: "This thread has no workspace to open files from.",
    });
  }
  const relativePath =
    input.path === undefined || root === undefined
      ? undefined
      : path.relative(root, path.resolve(root, input.path));
  // Only a file project is ever copied; an agent's open follows the profile unless told.
  const workingCopy =
    profile.project.kind === "file" &&
    relativePath !== undefined &&
    (input.workingCopy ?? profile.project.defaultOpen === "workingCopy");
  yield* hostedBlender
    .open(
      {
        threadId: input.threadId,
        ...(relativePath === undefined ? {} : { relativePath }),
        workingCopy,
      },
      { profile },
    )
    .pipe(Effect.mapError(programError(profile, "program_open")));
  const state = Option.getOrUndefined(
    yield* Stream.runHead(hostedBlender.threadState(input.threadId)),
  );
  const opened =
    state?.status === "starting" || state?.status === "running" ? state.relativePath : undefined;
  const inWorkspace = (relative: string) =>
    root === undefined ? relative : path.join(root, relative);
  return {
    profile: profile.id,
    opened: relativePath === undefined ? "empty" : workingCopy ? "workingCopy" : "direct",
    ...(opened === undefined || opened === "" ? {} : { file: inWorkspace(opened) }),
    ...(workingCopy && relativePath !== undefined ? { master: inWorkspace(relativePath) } : {}),
    status: state?.status === "running" ? "running" : "starting",
  } satisfies HostedProgramToolOpenResult;
});

const programHandlers = {
  program_open: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { threadId, profile } = yield* requireProgram(input.profile);
      yield* refuseProgramInPlanMode(threadId, "program_open", profile);
      if (profile.id !== BLENDER_PROFILE_ID) {
        return yield* openProgram({
          threadId,
          profile,
          path: input.path,
          workingCopy: input.workingCopy,
        });
      }
      // Blender's agent works in a working copy its MCP reaches, as `blender_start` opens it.
      if (input.path === undefined || input.workingCopy === false) {
        return yield* new HostedBlenderToolError({
          reason:
            "An agent's Blender opens a working copy of a .blend: pass the master as `path`, without `workingCopy: false`. To change the master itself, copy proven changes back with program_master_open.",
        });
      }
      const started = yield* startAgentWorkingCopy({ threadId, path: input.path });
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
    }),
  ),
  program_master_open: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { threadId, profile } = yield* requireProgram(input.profile);
      yield* refuseProgramInPlanMode(threadId, "program_master_open", profile);
      if (profile.id === BLENDER_PROFILE_ID) {
        const opened = yield* openAgentMaster({
          threadId,
          path: input.path,
          agentSession: yield* callerSession,
        });
        return { profile: profile.id, ...opened };
      }
      const hostedBlender = yield* HostedBlender.HostedBlender;
      const path = yield* Path.Path;
      const root = yield* threadWorkspaceRoot(threadId);
      if (root === undefined) {
        return yield* new HostedBlenderToolError({
          reason: "This thread has no workspace to open files from.",
        });
      }
      const relativePath = path.relative(root, path.resolve(root, input.path));
      const opened = yield* hostedBlender
        .openMaster({ threadId, relativePath }, { profile })
        .pipe(Effect.mapError(programError(profile, "program_master_open")));
      const state = Option.getOrUndefined(
        yield* Stream.runHead(hostedBlender.masterState(threadId)),
      );
      return {
        profile: profile.id,
        master: path.join(root, relativePath),
        status:
          opened._tag === "desktop"
            ? "desktop"
            : state?.status === "running"
              ? "running"
              : "starting",
      } as const;
    }),
  ),
  program_status: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const { threadId } = yield* McpInvocationContext.requireThreadMcpCapability(
        "hosted-programs",
      ).pipe(
        Effect.map((scope) => scope.thread),
        Effect.mapError(
          () =>
            new HostedBlenderToolError({
              reason: "Hosted programs are not available to this agent.",
            }),
        ),
      );
      const hostedBlender = yield* HostedBlender.HostedBlender;
      const agents = yield* HostedBlenderAgents.HostedBlenderAgents;
      const proxy = yield* HostedBlenderMcpProxy.HostedBlenderMcpProxy;
      const unavailable = yield* proxy.unavailable({
        threadId,
        providerSessionId: yield* callerSession,
      });
      // Kept, held and failed copies, and Blender's agent access, as blender_status reads them.
      const entries = yield* blenderStatuses(threadId, unavailable);
      const live = (role: HostedBlenderRole) =>
        entries.find(
          (entry) =>
            entry.role === role && (entry.status === "starting" || entry.status === "running"),
        );
      const root = yield* threadWorkspaceRoot(threadId);
      const running = yield* Effect.forEach(yield* hostedBlender.programs(threadId), (program) =>
        Effect.gen(function* () {
          const blender = hasBlenderExtension(program.profile);
          const base = live(program.role);
          const servers = hostedProgramMcpServers(program.profile.id);
          const allowed = yield* agents.programAllowsAgents(program.profile.id);
          const file =
            blender && base !== undefined
              ? "file" in base
                ? base.file
                : undefined
              : program.file === null
                ? undefined
                : yield* underConfiguredRoot(program.file, root);
          const folder =
            program.folder === null ? undefined : yield* underConfiguredRoot(program.folder, root);
          // Blender's access is its MCP listener's; any other program's is T3's own tools.
          const access =
            blender && base !== undefined
              ? {
                  ...("agentAccess" in base && base.agentAccess !== undefined
                    ? { agentAccess: base.agentAccess }
                    : {}),
                  ...("agentAccessEnded" in base && base.agentAccessEnded !== undefined
                    ? { agentAccessEnded: base.agentAccessEnded }
                    : {}),
                  ...("agentAccessRefused" in base && base.agentAccessRefused !== undefined
                    ? { agentAccessRefused: base.agentAccessRefused }
                    : {}),
                  ...("agentAccessHelp" in base && base.agentAccessHelp !== undefined
                    ? { agentAccessHelp: base.agentAccessHelp }
                    : {}),
                }
              : allowed
                ? { agentAccess: true }
                : {
                    agentAccess: false,
                    agentAccessHelp: `The user switched off "Allow agents" for ${program.profile.name} in Settings › Hosted programs.`,
                  };
          return {
            profile: program.profile.id,
            role: program.role,
            status: program.status,
            ...(file === undefined ? {} : { file }),
            ...(folder === undefined ? {} : { folder }),
            unsaved: program.unsaved,
            ...(program.waitingAtPrompt ? { waitingAtPrompt: true } : {}),
            hook: HostedProgramHookMessage.literals.filter((message) =>
              hookSupports(program.profile, message),
            ),
            // Only Blender's MCP is registered for agents so far.
            ...(blender
              ? { mcpServer: program.role === "master" ? servers.master : servers.hosted }
              : {}),
            ...(program.port === null ? {} : { port: program.port }),
            instanceId: program.instanceId,
            ...access,
          };
        }),
      );
      const runningRoles = new Set(running.map((program) => program.role));
      const kept = entries.filter(
        (entry) =>
          !(
            runningRoles.has(entry.role) &&
            (entry.status === "starting" || entry.status === "running")
          ),
      );
      const heavyRuns = yield* machineHeavyRuns(threadId);
      return {
        programs: [...running, ...kept],
        ...(heavyRuns.length === 0 ? {} : { heavyRuns }),
      } satisfies HostedProgramToolStatusResult;
    }),
  ),
  program_quit: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { threadId, profile } = yield* requireProgram(input.profile);
      yield* refuseProgramInPlanMode(threadId, "program_quit", profile);
      const hostedBlender = yield* HostedBlender.HostedBlender;
      const save = input.save === true;
      if (profile.id === BLENDER_PROFILE_ID) {
        yield* hostedBlender
          .quit({ threadId, save })
          .pipe(
            Effect.mapError((error) => new HostedBlenderToolError({ reason: quitRefusal(error) })),
          );
        return {};
      }
      const running = (yield* hostedBlender.programs(threadId)).find(
        (program) => program.role === "working" && program.profile.id === profile.id,
      );
      if (running === undefined) return yield* notRunning(profile);
      yield* hostedBlender
        .quit({ threadId, save })
        .pipe(Effect.mapError(programError(profile, "program_quit")));
      const after = (yield* hostedBlender.programs(threadId)).find(
        (program) => program.instanceId === running.instanceId,
      );
      return after?.waitingAtPrompt === true ? { waitingAtPrompt: true } : {};
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof HostedProgramToolkit.tools>;

export const layerPrograms = McpToolAccess.toLayer(HostedProgramToolkit, programHandlers);

export const layerProgramImages = McpToolAccess.toLayer(HostedProgramImageToolkit, {
  program_screenshot: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const { threadId, profile } = yield* requireProgram(input.profile);
      const hostedBlender = yield* HostedBlender.HostedBlender;
      const frame = yield* hostedBlender
        .screenshot({ threadId, profile: profile.id, role: input.role })
        .pipe(Effect.mapError(programError(profile, "program_screenshot")));
      return screenshotResult(profile, frame);
    }),
  ),
  program_input: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { threadId, profile } = yield* requireProgram(input.profile);
      yield* refuseProgramInPlanMode(threadId, "program_input", profile);
      const hostedBlender = yield* HostedBlender.HostedBlender;
      const frame = yield* hostedBlender
        .input({ threadId, profile: profile.id, role: input.role, actions: input.actions })
        .pipe(Effect.mapError(programError(profile, "program_input")));
      return screenshotResult(profile, frame);
    }),
  ),
});
