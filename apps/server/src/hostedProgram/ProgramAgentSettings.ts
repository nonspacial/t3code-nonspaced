import {
  BLENDER_PROFILE_ID,
  hostedProgramAllowsAgents,
  type HostedProgramProfile,
  type HostedProgramProfileId,
} from "@t3tools/contracts/hostedProgram";
import type { ProgramMcpRegistration } from "@t3tools/provider-core/server/mcpSession";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { programMcpRegistration } from "../provider/hostedBlenderMcp.ts";
import * as ServerSettings from "../serverSettings.ts";
import { AgentProfiles, confirmedMcp } from "./profileRoute.ts";

/**
 * What the person allows agents to do with each program, read from settings and profiles, and
 * which agent session holds a program's MCP under that.
 */
export class ProgramAgentSettings extends Context.Service<
  ProgramAgentSettings,
  {
    /** The profile's own "Allow agents", read now; hosted programs must be on as well. */
    readonly programAllowsAgents: (profile: HostedProgramProfileId) => Effect.Effect<boolean>;
    /**
     * At session start: the registered MCPs of every profile but Blender's (whose MCP comes with
     * its own launch) that agents may use, whose MCP command the person confirmed.
     */
    readonly programMcps: Effect.Effect<ReadonlyArray<ProgramMcpRegistration>>;
    /** The provider session holding the thread's MCP credential now, whatever it registered. */
    readonly threadMcpSession: (threadId: ThreadId) => Effect.Effect<string | null>;
    /**
     * The provider session holding the thread's MCP of a profile other than Blender, while agents
     * may use it and its MCP is still the one a person confirmed; else null.
     */
    readonly programMcpSession: (
      threadId: ThreadId,
      profile: HostedProgramProfileId,
    ) => Effect.Effect<string | null>;
  }
>()("t3/hostedProgram/ProgramAgentSettings") {}

export const layer = Layer.effect(
  ProgramAgentSettings,
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const profileStore = yield* AgentProfiles;
    const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
    // Unreadable settings count as switched off.
    const programAllowsAgents = (profile: HostedProgramProfileId) =>
      settings.getSettings.pipe(
        Effect.map((value) => hostedProgramAllowsAgents(value, profile)),
        Effect.orElseSucceed(() => false),
      );
    /** Profiles other than Blender whose MCP the person confirmed. */
    const registrable = (profiles: ReadonlyArray<HostedProgramProfile>) =>
      profiles.filter(
        (profile) => profile.id !== BLENDER_PROFILE_ID && confirmedMcp(profile) !== undefined,
      );
    return ProgramAgentSettings.of({
      programAllowsAgents,
      programMcps: Effect.gen(function* () {
        const profiles = registrable(yield* profileStore.current);
        const allowed = yield* Effect.filter(profiles, (profile) =>
          programAllowsAgents(profile.id),
        );
        return allowed.map(programMcpRegistration);
      }),
      threadMcpSession: Effect.fn("ProgramAgentSettings.threadMcpSession")(function* (threadId) {
        return (yield* mcpSessions.read(threadId))?.providerSessionId ?? null;
      }),
      programMcpSession: Effect.fn("ProgramAgentSettings.programMcpSession")(
        function* (threadId, profile) {
          const session = yield* mcpSessions.read(threadId);
          if (
            session?.programMcps?.some((registration) => registration.profile === profile) !==
              true ||
            !(yield* programAllowsAgents(profile))
          ) {
            return null;
          }
          // A registration outlives a confirmation the person withdrew; it holds nothing then.
          const confirmed = (yield* profileStore.current).find(
            (candidate) => candidate.id === profile,
          );
          return confirmed !== undefined && confirmedMcp(confirmed) !== undefined
            ? session.providerSessionId
            : null;
        },
      ),
    });
  }),
);
