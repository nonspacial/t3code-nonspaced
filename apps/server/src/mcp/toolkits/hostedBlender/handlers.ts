import {
  BLENDER_PROFILE_ID,
  HostedBlenderToolError,
  type HostedBlenderToolStatusResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as HostedProgram from "../../../hostedProgram/HostedProgram.ts";
import * as HostedBlenderAgents from "../../../hostedProgram/HostedBlenderAgents.ts";
import * as ProgramMcpProxy from "../../../hostedProgram/ProgramMcpProxy.ts";
import {
  blenderStatuses,
  machineHeavyRuns,
  ProgramAgents,
  quitRefusal,
  refuseInPlanMode,
} from "../../../hostedProgram/ProgramAgents.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { HostedBlenderToolkit, HostedProgramImageToolkit, HostedProgramToolkit } from "./tools.ts";

// The session's capability is fixed when it starts; the switch is read on every call.
const requireHostedBlender = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.requireThreadMcpCapability("hosted-programs").pipe(
    Effect.tapError((cause) =>
      Effect.logDebug("an agent without hosted programs called a hosted Blender tool", { cause }),
    ),
    Effect.mapError(
      () =>
        new HostedBlenderToolError({
          reason:
            'Hosted Blender is not available to this agent. T3 adds it while hosted programs and "Allow agents to start hosted Blenders" are on in Settings › Hosted programs. It applies when the agent session next starts.',
        }),
    ),
  );
  const agents = yield* HostedBlenderAgents.HostedBlenderAgents;
  if (!(yield* agents.agentsAllowed)) {
    return yield* new HostedBlenderToolError({
      reason:
        'The user switched off "Allow agents to start hosted Blenders" in Settings › Hosted programs.',
    });
  }
  return scope.thread.threadId;
});

/** The provider session calling, which an agent's access to a master is tied to. */
const callerSession = McpInvocationContext.requireThreadMcpCapability("hosted-programs").pipe(
  Effect.map((scope) => scope.thread.providerSessionId),
  Effect.tapError((cause) =>
    Effect.logDebug("an agent without hosted programs called a hosted Blender tool", { cause }),
  ),
  Effect.mapError(
    () => new HostedBlenderToolError({ reason: "Hosted Blender is not available to this agent." }),
  ),
);

/** Blender's tools answer only once it opens: a wait past the call keeps its place. */
const stillWaiting = (waiting: string) =>
  new HostedBlenderToolError({
    reason: `Blender is ${waiting}. T3 opens it once there is room; blender_status shows it, and blender_quit cancels the wait.`,
  });

const handlers = {
  blender_start: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const threadId = yield* requireHostedBlender;
      const programs = yield* ProgramAgents;
      const room = yield* programs.startBlender({
        threadId,
        session: yield* callerSession,
        path: input.path,
      });
      return room._tag === "opened" ? room.value : yield* stillWaiting(room.waiting);
    }),
  ),
  blender_master_open: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const threadId = yield* requireHostedBlender;
      const programs = yield* ProgramAgents;
      const room = yield* programs.openBlenderMaster({
        threadId,
        session: yield* callerSession,
        path: input.path,
      });
      return room._tag === "opened" ? room.value : yield* stillWaiting(room.waiting);
    }),
  ),
  blender_status: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const threadId = yield* requireHostedBlender;
      const proxy = yield* ProgramMcpProxy.ProgramMcpProxy;
      const unavailable = yield* proxy.unavailable({
        threadId,
        providerSessionId: yield* callerSession,
      });
      // Its blender_start or blender_master_open still waiting for memory, first.
      const waiting = (yield* ProgramAgents)
        .waitingOpens(threadId)
        .filter((open) => open.profile === BLENDER_PROFILE_ID)
        .map((open) => ({ role: open.role, status: "waiting" as const, waiting: open.waiting }));
      const blenders = yield* blenderStatuses(threadId, unavailable);
      const heavyRuns = yield* machineHeavyRuns(threadId);
      return {
        blenders: [...waiting, ...blenders],
        ...(heavyRuns.length === 0 ? {} : { heavyRuns }),
      } satisfies HostedBlenderToolStatusResult;
    }),
  ),
  blender_quit: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const threadId = yield* requireHostedBlender;
      yield* refuseInPlanMode(threadId, "blender_quit");
      if (yield* (yield* ProgramAgents).cancelWaiting(threadId, BLENDER_PROFILE_ID)) return {};
      const hostedBlender = yield* HostedProgram.HostedProgram;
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
  Effect.tapError((cause) =>
    Effect.logDebug("an agent without hosted programs called a hosted program tool", { cause }),
  ),
  Effect.mapError(
    () =>
      new HostedBlenderToolError({
        reason:
          'Hosted programs are not available to this agent. T3 adds them while hosted programs and a program\'s "Allow agents" are on in Settings › Hosted programs. It applies when the agent session next starts.',
      }),
  ),
);

export const layerPrograms = McpToolAccess.toLayer(HostedProgramToolkit, {
  program_open: McpToolAccess.actsAsCaller((input) =>
    Effect.flatMap(programCaller, (caller) =>
      Effect.flatMap(ProgramAgents, (programs) => programs.open({ ...caller, ...input })),
    ),
  ),
  program_copy_back: McpToolAccess.actsAsCaller((input) =>
    Effect.flatMap(programCaller, (caller) =>
      Effect.flatMap(ProgramAgents, (programs) => programs.copyBack({ ...caller, ...input })),
    ),
  ),
  program_master_open: McpToolAccess.actsAsCaller((input) =>
    Effect.flatMap(programCaller, (caller) =>
      Effect.flatMap(ProgramAgents, (programs) => programs.masterOpen({ ...caller, ...input })),
    ),
  ),
  program_master_close: McpToolAccess.actsAsCaller((input) =>
    Effect.flatMap(programCaller, (caller) =>
      Effect.flatMap(ProgramAgents, (programs) => programs.masterClose({ ...caller, ...input })),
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
  program_profiles: McpToolAccess.readsAsCaller((input) =>
    Effect.flatMap(programCaller, (caller) =>
      Effect.flatMap(ProgramAgents, (programs) =>
        programs.profiles({ threadId: caller.threadId, ...input }),
      ),
    ),
  ),
  program_profile_save: McpToolAccess.actsAsCaller((input) =>
    Effect.flatMap(programCaller, (caller) =>
      Effect.flatMap(ProgramAgents, (programs) =>
        programs.saveProfile({ threadId: caller.threadId, ...input }),
      ),
    ),
  ),
  program_profile_delete: McpToolAccess.actsAsCaller((input) =>
    Effect.flatMap(programCaller, (caller) =>
      Effect.flatMap(ProgramAgents, (programs) =>
        programs.deleteProfile({ threadId: caller.threadId, profile: input.profile }),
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
