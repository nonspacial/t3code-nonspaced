import {
  BLENDER_PROFILE_ID,
  type HostedBlenderError,
  type HostedBlenderKeptFile,
  type HostedBlenderRole,
  HostedBlenderToolError,
  HostedProgramHookMessage,
  type HostedProgramInputAction,
  type HostedProgramProfile,
  type HostedProgramProfileId,
  type HostedProgramToolMasterOpenResult,
  type HostedProgramToolOpenResult,
  type HostedProgramToolQuitResult,
  type HostedProgramToolScreenshotResult,
  type HostedProgramToolStatusResult,
  hostedProgramMcpServers,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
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
import { AgentProfiles } from "./profileRoute.ts";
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
    /**
     * Runs an agent's open once the machine has room for the program, waiting in the heavy-run
     * queue; a program already open for the thread opens at once. Still waiting after the call's
     * budget, it keeps its place and opens when admitted: `waiting` says who holds the memory.
     */
    /** Cancels the thread's open of a program still waiting for memory: true when there was one. */
    readonly cancelWaiting: (
      threadId: ThreadId,
      profile: HostedProgramProfileId,
    ) => Effect.Effect<boolean>;
    readonly whenRoom: <A>(
      call: {
        readonly threadId: ThreadId;
        readonly profile: HostedProgramProfile;
        readonly role: HostedBlenderRole;
        readonly file?: string | undefined;
      },
      open: Effect.Effect<A, HostedBlenderToolError>,
    ) => Effect.Effect<
      | { readonly _tag: "opened"; readonly value: A }
      | { readonly _tag: "waiting"; readonly waiting: string },
      HostedBlenderToolError
    >;
  }
>()("t3/hostedBlender/ProgramAgents") {}

// Returns before common MCP client timeouts, as heavy_run does.
const CALL_BUDGET = Duration.seconds(30);
// The admitted open keeps its place this long after it starts, by which time the program's own
// hold counts it.
const HANDOVER = Duration.seconds(5);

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
  const profiles = yield* AgentProfiles;
  const path = yield* Path.Path;
  const queue = yield* Effect.serviceOption(HeavyRunQueue.HeavyRunQueue);
  const budgets = yield* Effect.serviceOption(ProgramBudgets.ProgramBudgets);
  const layerScope = yield* Effect.scope;
  /** Opens waiting in the queue, by thread, profile and role. */
  const waits = new Map<
    string,
    {
      readonly id: string;
      readonly threadId: ThreadId;
      readonly profile: HostedProgramProfileId;
      readonly role: HostedBlenderRole;
      readonly fiber: Fiber.Fiber<unknown, unknown>;
      readonly opened: Deferred.Deferred<unknown, HostedBlenderToolError>;
    }
  >();
  let opens = 0;
  const waitKey = (threadId: ThreadId, profile: string, role: HostedBlenderRole) =>
    `${threadId}\u0000${profile}\u0000${role}`;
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

  /** The profile named, while the person allows agents to use it. */
  const allowedProfile = Effect.fnUntraced(function* (id: HostedProgramProfileId) {
    const profile = profiles.find((candidate) => candidate.id === id);
    if (profile === undefined) {
      return yield* new HostedBlenderToolError({
        reason: `This host has no hosted program profile "${id}". It has: ${profiles.map((known) => `"${known.id}"`).join(", ")}. Ask the user to add a profile for the program in Settings › Hosted programs.`,
      });
    }
    if (!(yield* agents.programAllowsAgents(profile.id))) {
      return yield* new HostedBlenderToolError({ reason: agentsOff(profile) });
    }
    return profile;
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
    const grant = yield* hostedBlender.agentGrant({ threadId, role, session });
    const current = yield* agents.currentSession(threadId);
    return grant._tag === "granted" && current === session
      ? null
      : `Your access to this thread's ${profile.name} ended, or you never had it in this session, so T3 sends it no input. Call program_status to see why and how to get it back.`;
  });

  /** A call that changes the program: its profile, refused in Plan mode. */
  const changing = Effect.fnUntraced(function* (call: AgentCall, tool: string) {
    const profile = yield* allowedProfile(call.profile);
    yield* refuseInPlanMode(
      call.threadId,
      tool,
      `this thread's ${profile.name}`,
      "program_status and program_screenshot still work",
    );
    return profile;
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

  const whenRoom: ProgramAgents["Service"]["whenRoom"] = Effect.fnUntraced(function* <A>(
    call: {
      readonly threadId: ThreadId;
      readonly profile: HostedProgramProfile;
      readonly role: HostedBlenderRole;
      readonly file?: string | undefined;
    },
    open: Effect.Effect<A, HostedBlenderToolError>,
  ) {
    if (Option.isNone(budgets)) return { _tag: "opened" as const, value: yield* open };
    const key = waitKey(call.threadId, call.profile.id, call.role);
    const known = waits.get(key);
    if (known !== undefined) {
      return {
        _tag: "waiting" as const,
        waiting: budgets.value.waiting(known.id) ?? "waiting for memory",
      };
    }
    // Already open for the thread: the open joins or reloads it, which takes no more memory.
    const running = (yield* hostedBlender.programs(call.threadId)).some(
      (program) => program.role === call.role && program.profile.id === call.profile.id,
    );
    if (running) return { _tag: "opened" as const, value: yield* open };
    // Unique in the machine's queue: this server's process, and its count of opens.
    const id = `open-${process.pid}-${++opens}`;
    const opened = yield* Deferred.make<A, HostedBlenderToolError>();
    const firstWait = yield* Deferred.make<string>();
    const waiting = Effect.scoped(
      Effect.gen(function* () {
        const admitted = yield* budgets.value.admit(
          {
            id,
            profile: call.profile,
            program: ProgramBudgets.programLabel(call.profile, call.file ?? null),
            holder: call.threadId,
          },
          (text) => Deferred.succeed(firstWait, text).pipe(Effect.asVoid),
        );
        if (admitted === "cancelled") return;
        yield* Deferred.complete(opened, open);
        // Opened: no longer waiting, though its place is kept until its own hold counts it.
        waits.delete(key);
        yield* Effect.sleep(HANDOVER);
      }),
    ).pipe(
      // Cancelled however it ends unopened: by program_quit, the queue, or the server stopping.
      Effect.ensuring(
        Deferred.fail(
          opened,
          new HostedBlenderToolError({
            reason: `The open of ${call.profile.name} waiting for memory was cancelled.`,
          }),
        ).pipe(Effect.andThen(Effect.sync(() => waits.delete(key)))),
      ),
    );
    const fiber = yield* waiting.pipe(Effect.forkIn(layerScope, { startImmediately: true }));
    waits.set(key, {
      id,
      threadId: call.threadId,
      profile: call.profile.id,
      role: call.role,
      fiber,
      opened: opened as Deferred.Deferred<unknown, HostedBlenderToolError>,
    });
    // An open admitted within the call answers as any open does; a wait past it says why.
    const answer = yield* Deferred.await(opened).pipe(Effect.timeoutOption(CALL_BUDGET));
    if (Option.isSome(answer)) return { _tag: "opened" as const, value: answer.value };
    const told = yield* Deferred.poll(firstWait);
    return {
      _tag: "waiting" as const,
      waiting:
        budgets.value.waiting(id) ??
        (Option.isSome(told) ? yield* told.value : "waiting for memory"),
    };
  });

  const cancelWaiting: ProgramAgents["Service"]["cancelWaiting"] = Effect.fnUntraced(
    function* (threadId, profile) {
      const found = (["working", "master"] as const)
        .map((role) => waits.get(waitKey(threadId, profile, role)))
        .filter((wait) => wait !== undefined);
      for (const wait of found) {
        if (Option.isSome(budgets)) yield* budgets.value.cancel(wait.id);
        yield* Fiber.interrupt(wait.fiber);
      }
      return found.length > 0;
    },
  );

  const open: ProgramAgents["Service"]["open"] = Effect.fn("ProgramAgents.open")(function* (call) {
    const profile = yield* changing(call, "program_open");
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
      const room = yield* whenRoom(
        { threadId: call.threadId, profile, role: "working", file: call.path },
        startAgentWorkingCopy({ threadId: call.threadId, path: call.path! }).pipe(
          Effect.provideContext(context),
        ),
      );
      if (room._tag === "waiting") {
        return {
          profile: profile.id,
          opened: "workingCopy",
          status: "waiting",
          waiting: room.waiting,
        } satisfies HostedProgramToolOpenResult;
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
    const room = yield* whenRoom(
      { threadId: call.threadId, profile, role: "working", file: call.path },
      hostedBlender
        .open(
          {
            threadId: call.threadId,
            ...(at === undefined ? {} : { relativePath: at.relativePath }),
            ...(call.workingCopy === undefined ? {} : { workingCopy: call.workingCopy }),
          },
          { profile },
        )
        .pipe(Effect.mapError(programError(profile, "program_open"))),
    );
    if (room._tag === "waiting") {
      return {
        profile: profile.id,
        opened: at === undefined ? "empty" : workingCopy ? "workingCopy" : "direct",
        ...(workingCopy && at !== undefined ? { master: path.join(at.root, at.relativePath) } : {}),
        status: "waiting",
        waiting: room.waiting,
      } satisfies HostedProgramToolOpenResult;
    }
    const state = Option.getOrUndefined(
      yield* Stream.runHead(hostedBlender.threadState(call.threadId)),
    );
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
      const profile = yield* changing(call, "program_master_open");
      const masterRoom = <A>(opening: Effect.Effect<A, HostedBlenderToolError>) =>
        whenRoom({ threadId: call.threadId, profile, role: "master", file: call.path }, opening);
      if (profile.id === BLENDER_PROFILE_ID) {
        const room = yield* masterRoom(
          openAgentMaster({
            threadId: call.threadId,
            path: call.path,
            agentSession: call.session,
          }).pipe(Effect.provideContext(context)),
        );
        if (room._tag === "waiting") {
          return {
            profile: profile.id,
            master: call.path,
            status: "waiting",
            waiting: room.waiting,
          } satisfies HostedProgramToolMasterOpenResult;
        }
        return { profile: profile.id, ...room.value };
      }
      const at = yield* inWorkspace(call.threadId, call.path);
      const room = yield* masterRoom(
        hostedBlender
          .openMaster({ threadId: call.threadId, relativePath: at.relativePath }, { profile })
          .pipe(Effect.mapError(programError(profile, "program_master_open"))),
      );
      if (room._tag === "waiting") {
        return {
          profile: profile.id,
          master: path.join(at.root, at.relativePath),
          status: "waiting",
          waiting: room.waiting,
        } satisfies HostedProgramToolMasterOpenResult;
      }
      const opened = room.value;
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
    const nameOf = (id: HostedProgramProfileId) =>
      profiles.find((profile) => profile.id === id)?.name ?? id;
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
          ...(program.memoryBytes == null ? {} : { memoryBytes: program.memoryBytes }),
          ...(program.gpuMemoryBytes == null ? {} : { gpuMemoryBytes: program.gpuMemoryBytes }),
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
    const waiting = [...waits.values()]
      .filter((wait) => wait.threadId === threadId)
      .map((wait) => ({
        profile: wait.profile,
        role: wait.role,
        status: "waiting" as const,
        waiting: Option.isSome(budgets)
          ? (budgets.value.waiting(wait.id) ?? "waiting for memory")
          : "waiting for memory",
      }));
    const heavyRuns = yield* machineHeavyRuns(threadId);
    return {
      programs: [...waiting, ...running, ...kept],
      ...(heavyRuns.length === 0 ? {} : { heavyRuns }),
    } satisfies HostedProgramToolStatusResult;
  }, Effect.provideContext(context));

  const quit: ProgramAgents["Service"]["quit"] = Effect.fn("ProgramAgents.quit")(function* (call) {
    const profile = yield* changing(call, "program_quit");
    // An open still waiting for memory is the one way out of it: it never starts.
    if (yield* cancelWaiting(call.threadId, profile.id)) return {};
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
      const profile = yield* allowedProfile(call.profile);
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
    const profile = yield* changing(call, "program_input");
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

  return ProgramAgents.of({
    open,
    masterOpen,
    status,
    quit,
    screenshot,
    input,
    whenRoom,
    cancelWaiting,
  });
});

export const layer = Layer.effect(ProgramAgents, make);
