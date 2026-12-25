import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { HostedProgramProfileId } from "@t3tools/contracts/hostedProgram";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/**
 * Where a thread's agent was refused a program because a person hasn't confirmed its profile or
 * switched on its Allow agents: what a Create with agent thread waits on before it tests. The
 * agent tools record it; setup reads it as the thread's turn ends and as settings change.
 */
export interface SetupGates {
  readonly hit: (threadId: ThreadId, profile: HostedProgramProfileId) => Effect.Effect<void>;
  readonly has: (threadId: ThreadId, profile: HostedProgramProfileId) => Effect.Effect<boolean>;
  readonly clear: (threadId: ThreadId, profile: HostedProgramProfileId) => Effect.Effect<void>;
}

export const makeSetupGates = (): SetupGates => {
  const hits = new Set<string>();
  const key = (threadId: ThreadId, profile: HostedProgramProfileId) =>
    `${threadId}\u0000${profile}`;
  return {
    hit: (threadId, profile) => Effect.sync(() => void hits.add(key(threadId, profile))),
    has: (threadId, profile) => Effect.sync(() => hits.has(key(threadId, profile))),
    clear: (threadId, profile) => Effect.sync(() => void hits.delete(key(threadId, profile))),
  };
};

// One per server process: the agent tools and setup live in different layers and share it.
const serverGates = makeSetupGates();

export const SetupGates = Context.Reference<SetupGates>("t3/hostedProgram/SetupGates", {
  defaultValue: () => serverGates,
});
