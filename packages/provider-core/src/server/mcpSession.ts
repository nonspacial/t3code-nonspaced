import type { ResolvedMcpServer, ThreadToolOverrides } from "@t3tools/contracts/agentTools";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { hostedProgramMcpServers } from "@t3tools/contracts/hostedProgram";
import * as Effect from "effect/Effect";

/**
 * Sent by MCP clients that cannot defer tools themselves. `"deferred"` lists a core set plus
 * `tool_search` (for clients that reload on `notifications/tools/list_changed`); `"deferred-proxy"`
 * keeps a fixed core set plus `tool_search` (with schemas) and `tool_call` (for clients that
 * freeze their toolbox per turn).
 */
export const MCP_TOOL_EXPOSURE_HEADER = "t3-tool-exposure";
/** Sent on Codex's direct-only MCP registration so `tools/list` returns only its direct pair. */
export const MCP_DIRECT_TOOLS_HEADER = "t3-direct-tools";
export const CODEX_DIRECT_ONLY_T3_TOOLS = ["t3_thread_wait", "delegate_task"] as const;
export const CODEX_DIRECT_ONLY_T3_TOOL_SET: ReadonlySet<string> = new Set(
  CODEX_DIRECT_ONLY_T3_TOOLS,
);

export type McpToolExposureMode = "deferred" | "deferred-proxy";

export function parseMcpToolExposureMode(
  value: string | undefined,
): McpToolExposureMode | undefined {
  const trimmed = value?.trim();
  return trimmed === "deferred" || trimmed === "deferred-proxy" ? trimmed : undefined;
}

/**
 * The user's tools for one thread, resolved from settings and the thread's overrides when the
 * session is prepared. Adapters add the servers next to `t3-code` and hide
 * the skills where their provider can.
 */
export interface McpProviderSessionTools {
  /** Enabled servers with secrets materialized, sorted by name. */
  readonly servers: ReadonlyArray<ResolvedMcpServer>;
  /** Skill names hidden from the agent, sorted. */
  readonly disabledSkills: ReadonlyArray<string>;
  /** Servers of the agent's own config the session skips, sorted; absent means none. */
  readonly disabledAgentMcpServers?: ReadonlyArray<string>;
  /**
   * Changes whenever `servers` or `disabledSkills` do, without exposing a
   * secret. Adapters compare it to decide when a live process is stale.
   */
  readonly fingerprint: string;
}

export const EMPTY_MCP_PROVIDER_SESSION_TOOLS: McpProviderSessionTools = {
  servers: [],
  disabledSkills: [],
  fingerprint: "",
};

/** Where an agent runs and what it would pass to a command server it starts itself. T3 adds the thread. */
export interface McpCommandHost {
  readonly agent: string;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
}

export interface McpProviderSessionConfig {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly subagent?: boolean;
  readonly providerSessionId: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly endpoint: string;
  readonly authorizationHeader: string;
  /** Omit preview_* instructions when the user withholds agent browser access. */
  readonly browserToolsAvailable: boolean;
  readonly capabilities?: ReadonlySet<string>;
  readonly agentDeviceEnvironment?: Readonly<Record<string, string>>;
  /** True while a delegated task, or a pull request watch the current goal asked for, will wake this thread. */
  readonly hasPendingWake?: Effect.Effect<boolean>;
  /** The official Blender MCP for this thread's hosted Blenders, when the user allows agents. */
  readonly hostedBlender?: HostedBlenderMcpLaunch;
  /** Hosted programs' registered MCPs this session gets, Blender's among them when it has it. */
  readonly programMcps?: ReadonlyArray<ProgramMcpRegistration>;
  /** Recheck gateway routes before deciding whether a live process can serve this turn. */
  readonly refreshGatewayTools?: (
    thread: OrchestrationV2AppThread,
  ) => Effect.Effect<McpProviderSessionConfig | undefined>;
  /** Set while T3 can start command servers itself; see `withCommandsOnFirstUse`. */
  readonly relayCommands?: (
    session: McpProviderSessionConfig,
    host: McpCommandHost,
  ) => Effect.Effect<McpProviderSessionConfig>;
  /** The user's servers and skill switches; absent means none. */
  readonly tools?: McpProviderSessionTools;
  readonly mcpProject?:
    | {
        readonly id: ProjectId;
        readonly servers: ReadonlySet<string>;
        readonly toolOverrides?: ThreadToolOverrides | undefined;
      }
    | undefined;
  /**
   * MCP gateway: whether T3 must sign this routed server in again before it can serve it.
   * Only then should Settings offer sign-in for a failed startup.
   */
  readonly gatewaySignInRequired?: (server: string) => Effect.Effect<boolean>;
}

/**
 * How T3 runs the official `blender-mcp` for a thread's session. The master relay's port is the
 * thread's, assigned before any master exists; a working Blender listens on a port of its own.
 */
export interface HostedBlenderMcpLaunch {
  readonly command: string;
  readonly blenderPath: string;
  /** The relay to the master Blender the thread copies back into. */
  readonly masterPort: number;
  /** A private `TMPDIR` for the MCP server. */
  readonly tmpDir: string;
}

/**
 * A hosted program profile's MCP, which T3 serves to the session as `<profile>-hosted` (the
 * thread's own program) and `<profile>-master` (the master it copies back into).
 */
export interface ProgramMcpRegistration {
  readonly profile: string;
  /** Allowed in plan mode and pre-approved outside full access; every other tool writes. */
  readonly readOnlyTools: ReadonlyArray<string>;
}

export interface ProgramMcpHttpServer {
  readonly name: string;
  readonly url: string;
  readonly authorizationHeader: string;
  readonly profile: string;
  readonly role: "working" | "master";
  readonly readOnlyTools: ReadonlyArray<string>;
}

/** The session's registered program MCPs; its own credential picks the thread and ports. */
export function programMcpHttpServers(
  session: Pick<McpProviderSessionConfig, "endpoint" | "authorizationHeader" | "programMcps">,
): ReadonlyArray<ProgramMcpHttpServer> {
  return (session.programMcps ?? []).flatMap((registration) =>
    (["working", "master"] as const).map((role) => {
      const names = hostedProgramMcpServers(registration.profile);
      const name = role === "working" ? names.hosted : names.master;
      return {
        name,
        url: `${session.endpoint}/${name}`,
        authorizationHeader: session.authorizationHeader,
        profile: registration.profile,
        role,
        readOnlyTools: registration.readOnlyTools,
      };
    }),
  );
}

/**
 * The user's servers, then the registered program MCPs as HTTP servers, for an adapter that
 * hands a provider one list. Claude and Codex add the program MCPs with their own approvals.
 */
export function sessionMcpServers(
  session: Pick<
    McpProviderSessionConfig,
    "endpoint" | "authorizationHeader" | "programMcps" | "tools"
  >,
): ReadonlyArray<ResolvedMcpServer> {
  return [
    ...(session.tools?.servers ?? []),
    ...programMcpHttpServers(session).map((server): ResolvedMcpServer => ({
      name: server.name,
      transport: {
        type: "http",
        url: server.url,
        headers: [{ name: "Authorization", value: server.authorizationHeader, sensitive: true }],
      },
    })),
  ];
}

/** A server T3 itself serves under the session's endpoint, which only its credential reaches. */
export function isT3ServedMcpUrl(
  session: Pick<McpProviderSessionConfig, "endpoint">,
  url: string,
): boolean {
  return url.startsWith(`${session.endpoint}/`);
}

/**
 * A captain only talks and coordinates. Its brief is all it hears from T3 Code, so adapters leave
 * the general instructions out, and the agent's own tools too where the provider can.
 */
export const isCaptainSession = (
  session: Pick<McpProviderSessionConfig, "capabilities"> | undefined,
): boolean => session?.capabilities?.has("captain") === true;

export function withAgentDeviceEnvironment(
  base: NodeJS.ProcessEnv,
  config: Pick<McpProviderSessionConfig, "agentDeviceEnvironment"> | undefined,
): NodeJS.ProcessEnv {
  const extra = config?.agentDeviceEnvironment;
  if (!extra) return base;
  const separator = extra.PATH_SEPARATOR ?? ":";
  const basePath = base.PATH ?? base.Path;
  const { PATH: shimDir, PATH_SEPARATOR: _separator, ...rest } = extra;
  return {
    ...base,
    ...rest,
    ...(shimDir ? { PATH: basePath ? `${shimDir}${separator}${basePath}` : shimDir } : {}),
  };
}

/**
 * The session to give an agent: its command servers become T3 addresses that start the command on
 * the first call. Read other things, such as which servers the user added, from the original.
 */
export const withCommandsOnFirstUse = (
  session: McpProviderSessionConfig | undefined,
  host: McpCommandHost,
): Effect.Effect<McpProviderSessionConfig | undefined> =>
  session?.relayCommands?.(session, host) ?? Effect.succeed(session);
