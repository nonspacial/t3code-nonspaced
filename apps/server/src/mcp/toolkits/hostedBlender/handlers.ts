import {
  BLENDER_PROFILE_ID,
  HostedBlenderToolError,
  type HostedBlenderToolStatusResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { openAgentMaster } from "../../../hostedBlender/agentMaster.ts";
import { startAgentWorkingCopy } from "../../../hostedBlender/agentWorkingCopy.ts";
import { BLENDER_PROFILE } from "../../../hostedBlender/blenderProfile.ts";
import * as HostedBlender from "../../../hostedBlender/HostedBlender.ts";
import * as HostedBlenderAgents from "../../../hostedBlender/HostedBlenderAgents.ts";
import * as HostedBlenderMcpProxy from "../../../hostedBlender/HostedBlenderMcpProxy.ts";
import {
  blenderStatuses,
  machineHeavyRuns,
  ProgramAgents,
  quitRefusal,
  refuseInPlanMode,
} from "../../../hostedBlender/ProgramAgents.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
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

const handlers = {
  blender_start: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const threadId = yield* requireHostedBlender;
      yield* refuseInPlanMode(threadId, "blender_start");
      const programs = yield* ProgramAgents;
      // The open may run later, once admitted, outside this call.
      const context = yield* Effect.context<
        | HostedBlender.HostedBlender
        | ThreadManagementService.ThreadManagementService
        | ProjectService.ProjectService
        | FileSystem.FileSystem
        | Path.Path
      >();
      const room = yield* programs.whenRoom(
        { threadId, profile: BLENDER_PROFILE, role: "working", file: input.path },
        startAgentWorkingCopy({ threadId, path: input.path }).pipe(Effect.provideContext(context)),
      );
      if (room._tag === "opened") return room.value;
      // Its place in the queue is kept: Blender opens once there is room.
      return yield* new HostedBlenderToolError({
        reason: `Blender is ${room.waiting}. T3 opens it once there is room; blender_status shows it, and blender_quit cancels the wait.`,
      });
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
      if (yield* (yield* ProgramAgents).cancelWaiting(threadId, BLENDER_PROFILE_ID)) return {};
      const hostedBlender = yield* HostedBlender.HostedBlender;
      // Blender's alone: with no Blender in the thread there is nothing to quit, as before.
      yield* hostedBlender
        .quit({ threadId, save: input.save }, { profile: BLENDER_PROFILE_ID })
        .pipe(
          Effect.catchIf(
            (error) => error.reason === "notRunning",
            () => Effect.void,
          ),
          Effect.mapError((error) => new HostedBlenderToolError({ reason: quitRefusal(error) })),
        );
      return {};
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof HostedBlenderToolkit.tools>;

export const layer = McpToolAccess.toLayer(HostedBlenderToolkit, handlers);

/** The thread and session calling, while the session holds hosted programs. */
const programCaller = McpInvocationContext.requireThreadMcpCapability("hosted-programs").pipe(
  Effect.map((scope) => ({
    threadId: scope.thread.threadId,
    session: scope.thread.providerSessionId,
  })),
  Effect.mapError(
    () =>
      new HostedBlenderToolError({
        reason:
          'Hosted programs are not available to this agent. T3 adds them to Claude and Codex threads while hosted programs and a program\'s "Allow agents" are on in Settings › Hosted programs. It applies when the agent session next starts.',
      }),
  ),
);

export const layerPrograms = McpToolAccess.toLayer(HostedProgramToolkit, {
  program_open: McpToolAccess.actsAsCaller((input) =>
    Effect.flatMap(programCaller, (caller) =>
      Effect.flatMap(ProgramAgents, (programs) => programs.open({ ...caller, ...input })),
    ),
  ),
  program_master_open: McpToolAccess.actsAsCaller((input) =>
    Effect.flatMap(programCaller, (caller) =>
      Effect.flatMap(ProgramAgents, (programs) => programs.masterOpen({ ...caller, ...input })),
    ),
  ),
  program_status: McpToolAccess.readsAsCaller(() =>
    Effect.flatMap(programCaller, (caller) =>
      Effect.flatMap(ProgramAgents, (programs) => programs.status(caller)),
    ),
  ),
  program_quit: McpToolAccess.actsAsCaller((input) =>
    Effect.flatMap(programCaller, (caller) =>
      Effect.flatMap(ProgramAgents, (programs) =>
        programs.quit({ ...caller, profile: input.profile, save: input.save === true }),
      ),
    ),
  ),
});

export const layerProgramImages = McpToolAccess.toLayer(HostedProgramImageToolkit, {
  program_screenshot: McpToolAccess.readsAsCaller((input) =>
    Effect.flatMap(programCaller, (caller) =>
      Effect.flatMap(ProgramAgents, (programs) => programs.screenshot({ ...caller, ...input })),
    ),
  ),
  program_input: McpToolAccess.actsAsCaller((input) =>
    Effect.flatMap(programCaller, (caller) =>
      Effect.flatMap(ProgramAgents, (programs) => programs.input({ ...caller, ...input })),
    ),
  ),
});
