import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  BLENDER_PROFILE_ID,
  type HostedProgramProfile,
  type HostedProgramProfileId,
} from "@t3tools/contracts/hostedProgram";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type { HostedBlenderMcpLaunch } from "@t3tools/provider-core/server/mcpSession";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { BLENDER_MCP_READ_ONLY_TOOLS } from "../provider/hostedBlenderMcp.ts";
import { masterAccessHelp } from "./agentMaster.ts";
import { workingAccessHelp } from "./agentWorkingCopy.ts";
import {
  type BlenderMcpAnswer,
  type BlenderMcpBuild,
  type BlenderMcpCapture,
  type BlenderMcpConnection,
  blenderMcpBuild,
  capturedAnswersFor,
  encodeJson,
  initializeParams,
  LIST_METHODS,
  openBlenderMcp,
  roleEnvironment,
  sameBuild,
  START_TIMEOUT,
} from "./blenderMcpStdio.ts";
import * as HostedProgram from "./HostedProgram.ts";
import * as HostedBlenderAgents from "./HostedBlenderAgents.ts";
import { ProgramAgentSettings } from "./ProgramAgentSettings.ts";
import { AgentProfiles, confirmedMcp } from "./profileRoute.ts";
import { type ProgramMcpCaptureError, programMcpSpawn } from "./programMcp.ts";

type JsonRpcId = string | number;
type JsonObject = Readonly<Record<string, unknown>>;

/** The agent's thread and provider session, as the MCP credential it presented says. */
export interface BlenderMcpCaller {
  readonly threadId: ThreadId;
  readonly providerSessionId: string;
}

/** What answers one MCP message: nothing (202), one JSON-RPC message, or a call's messages. */
export type BlenderMcpReply =
  | { readonly _tag: "Accepted" }
  | { readonly _tag: "Message"; readonly message: string }
  | { readonly _tag: "Stream"; readonly messages: Stream.Stream<string> };

/**
 * A thread's `<profile>-hosted` and `<profile>-master` MCPs. `initialize` and the lists come
 * from each server's capture; a tool call goes to one server per session, profile, role and
 * grant, started only while that grant is live and stopped when it, or the session, ends.
 */
export class ProgramMcpProxy extends Context.Service<
  ProgramMcpProxy,
  {
    readonly handle: (input: {
      readonly caller: BlenderMcpCaller;
      /** The profile whose registered MCP is asked; Blender's when absent. */
      readonly profile?: HostedProgramProfileId;
      readonly role: HostedBlenderAgents.HostedBlenderRole;
      /** The `MCP-Protocol-Version` header, sent on every request after `initialize`. */
      readonly protocolVersion: string | undefined;
      readonly message: unknown;
    }) => Effect.Effect<BlenderMcpReply>;
    /**
     * Why the session's Blender servers can't take calls now whatever its Blenders' listeners
     * say: setup has no current read of the official server. Null when they can.
     */
    readonly unavailable: (caller: BlenderMcpCaller) => Effect.Effect<string | null>;
  }
>()("t3/hostedProgram/ProgramMcpProxy") {}

const IDLE_TIMEOUT = Duration.minutes(10);
// Past any client's own tool timeout (Codex 5 minutes, T3's longest tool an hour), so only a
// server that has stopped answering reaches it.
const CALL_TIMEOUT = Duration.minutes(65);
// How long a cancelled call may keep running before T3 stops its server. Servers needn't answer a
// cancelled request, so waiting out CALL_TIMEOUT would hold the person off for an hour.
const CANCEL_GRACE = Duration.seconds(30);
// The protocol a client that sends no version header speaks.
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const READ_ONLY: ReadonlySet<string> = new Set(BLENDER_MCP_READ_ONLY_TOOLS);

const errorMessage = (id: JsonRpcId | null, message: string, code = -32603) =>
  encodeJson({ jsonrpc: "2.0", id, error: { code, message } });

const isJsonRpcId = (value: unknown): value is JsonRpcId =>
  typeof value === "string" || typeof value === "number";

const progressTokenOf = (params: unknown): unknown =>
  Predicate.isReadonlyObject(params) && Predicate.isReadonlyObject(params._meta)
    ? params._meta.progressToken
    : undefined;

// Blender Lab's own wording for a call whose Blender isn't listening, naming its address.
const CANNOT_CONNECT = /^Error executing tool \S+: Cannot connect to Blender at \S+:\d+\./;
const UNREACHABLE =
  "Blender Lab's MCP server could not reach this thread's hosted Blender: it isn't listening for you now. Call blender_status to see why and how to get it back.";

/** A failed call's connection diagnostic, told as what to do; everything else as it came. */
const withAgentDiagnostic = (message: JsonObject): JsonObject => {
  const result = message.result;
  if (!Predicate.isReadonlyObject(result) || result.isError !== true) return message;
  const original: unknown = result.content;
  if (!Array.isArray(original)) return message;
  const content = original.map((item: unknown) =>
    Predicate.isReadonlyObject(item) &&
    item.type === "text" &&
    typeof item.text === "string" &&
    CANNOT_CONNECT.test(item.text)
      ? { ...item, text: UNREACHABLE }
      : item,
  );
  return content.some((item, index) => item !== original[index])
    ? { ...message, result: { ...result, content } }
    : message;
};

/** Why a gate refused a call, and whether that also ends the server it was for. */
interface Refusal {
  readonly reason: string;
  readonly endsChild: boolean;
}

interface Call {
  readonly clientId: JsonRpcId;
  readonly progressToken: unknown;
  readonly queue: Queue.Queue<string, Cause.Done>;
  /** Done once the call has its answer, a failure, or a cancel. */
  readonly done: Deferred.Deferred<void>;
}

interface Child {
  readonly key: string;
  readonly profile: HostedProgramProfileId;
  readonly backend: Backend;
  readonly threadId: ThreadId;
  readonly session: string;
  readonly role: HostedBlenderAgents.HostedBlenderRole;
  /** The grant it serves: a working Blender's launch, or this session's master relay. */
  readonly grant: string;
  /** The installed build setup had read when it was admitted. */
  readonly build: BlenderMcpBuild;
  /** The build and command its capture read, which a call must still be admitted for. */
  readonly buildKey: string;
  readonly scope: Scope.Closeable;
  readonly ready: Deferred.Deferred<BlenderMcpConnection, string>;
  connection: BlenderMcpConnection | undefined;
  readonly calls: Map<number, Call>;
  /** Calls written to the server, done once it answers them (cancelled ones too) or stops. */
  readonly executing: Map<number, Deferred.Deferred<void>>;
  readonly byClientId: Map<string, number>;
  nextId: number;
  lastActive: number;
  /** Why it stopped, once it has. */
  stopped: string | null;
}

const clientIdKey = (id: JsonRpcId) => `${typeof id}:${id}`;

/** What a session's server for one profile runs. */
interface Spawn {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
}

/** What every gate admitted a call for: the grant, the build and command, and what to run. */
interface Admitted {
  readonly grant: string;
  readonly build: BlenderMcpBuild;
  readonly buildKey: string;
  readonly spawn: Spawn;
}

/** What tells one profile's server apart: its gates, its capture and its words. */
interface Backend {
  readonly profile: HostedProgramProfileId;
  /** Why the caller's session has no such server, or undefined when it has. */
  readonly notAvailable: (caller: BlenderMcpCaller) => Effect.Effect<string | undefined>;
  /** The captured answers to `initialize` and the lists, or why there are none. */
  readonly capture: (
    caller: BlenderMcpCaller,
  ) => Effect.Effect<BlenderMcpCapture, ProgramMcpUnavailableError | ProgramMcpCaptureError>;
  /**
   * The gates that wait on the disk, the database or a capture, read before the lock is taken.
   * Their success is the rest, all held in memory, run under the lock for a role.
   */
  readonly prepare: (
    caller: BlenderMcpCaller,
    tool: unknown,
  ) => Effect.Effect<
    (role: HostedBlenderAgents.HostedBlenderRole) => Effect.Effect<Admitted, Refusal>,
    Refusal
  >;
  readonly diagnose: (message: JsonObject) => JsonObject;
  /**
   * Holds viewers off the program while an admitted call runs, until the server answers it, even
   * after a cancel, or stops; Blender's add-on reports its own and keeps the plain wait.
   */
  readonly holdsUntilExecuted: boolean;
  /** Holds viewers off the program while an admitted call runs; Blender's add-on reports its own. */
  readonly agentLock: <A, E>(
    caller: BlenderMcpCaller,
    role: HostedBlenderAgents.HostedBlenderRole,
    effect: Effect.Effect<A, E>,
  ) => Effect.Effect<A, E>;
  readonly text: {
    readonly accessEnded: string;
    readonly sessionEnded: string;
    readonly agentsOff: string;
    readonly buildChanged: string;
    readonly removed: string;
    /** A cancelled call its server never confirmed stopping. */
    readonly cancelUnconfirmed: string;
    readonly notAnswering: string;
    readonly stopped: (exitCode: number | null) => string;
    readonly couldNotStart: (command: string, reason: string) => string;
  };
}

/** Why a session's program MCP can't answer from a capture now. */
export class ProgramMcpUnavailableError extends Schema.TaggedError<ProgramMcpUnavailableError>()(
  "ProgramMcpUnavailableError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

/** One string per build, as `sameBuild` compares them. */
const buildKeyOf = (build: BlenderMcpBuild) =>
  JSON.stringify([
    build.realPath,
    build.size,
    build.modifiedMs,
    build.version,
    build.versionModifiedMs,
  ]);

/** A tool call the client hasn't cancelled, from its arrival until its answer. */
interface Request {
  readonly key: string;
  cancelled: boolean;
}

const ACCESS_ENDED =
  "Your access to this thread's hosted Blender ended, so T3 stopped its Blender Lab MCP server. Call blender_status to see why and how to get it back.";
const SESSION_ENDED = "This agent session ended, so T3 stopped its Blender Lab MCP server.";
const AGENTS_OFF =
  'The user switched off "Allow agents to start hosted Blenders" in Settings › Hosted programs, so T3 stopped its Blender Lab MCP server.';
const CAPTURE_MISSING =
  "T3 Code has not read Blender Lab's MCP server's tools. Ask the user to press Check again in Settings › Hosted programs.";
const CAPTURE_STALE =
  "Blender Lab's MCP server changed since T3 Code checked it. Ask the user to press Check again in Settings › Hosted programs.";
const BUILD_CHANGED =
  "Blender Lab's MCP server was reinstalled, so T3 stopped the one this session used. Call the tool again to use the new one.";
const NOT_ANSWERING =
  "Blender Lab's MCP server for this thread stopped answering, so T3 stopped it. Call the tool again to start it again.";

const make = Effect.gen(function* () {
  const agents = yield* HostedBlenderAgents.HostedBlenderAgents;
  const agentSettings = yield* ProgramAgentSettings;
  const hostedBlender = yield* HostedProgram.HostedProgram;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const environment = yield* HostProcess.Environment;
  const path = yield* Path.Path;
  const profileStore = yield* AgentProfiles;
  const processContext = yield* Effect.context<
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
  >();
  const serviceScope = yield* Effect.scope;
  // Every child's scope is in here; the finalizer below runs first, then this closes them all.
  const childScopes = yield* Scope.fork(serviceScope);
  // Children are registered and stopped one at a time, so an ending never misses one.
  const lock = yield* Semaphore.make(1);
  const children = new Map<string, Child>();
  // Each tool call from its arrival, so a cancel during its first admission still withdraws it.
  const requests = new Map<string, Request>();
  const childKey = (caller: BlenderMcpCaller, profile: string, role: string) =>
    `${caller.providerSessionId}\0${profile}\0${role}`;
  const requestKey = (caller: BlenderMcpCaller, profile: string, role: string, id: JsonRpcId) =>
    `${childKey(caller, profile, role)}\0${clientIdKey(id)}`;
  const forget = (request: Request) => {
    if (requests.get(request.key) === request) requests.delete(request.key);
  };

  const respond = (call: Call, message: string) => {
    Queue.offerUnsafe(call.queue, message);
    Queue.endUnsafe(call.queue);
  };

  const finish = (child: Child, id: number) => {
    const call = child.calls.get(id);
    if (call === undefined) return undefined;
    child.calls.delete(id);
    child.byClientId.delete(clientIdKey(call.clientId));
    Deferred.doneUnsafe(call.done, Effect.void);
    return call;
  };

  /** Ends a child: its calls fail with `reason`; its scope, the service's, stops the process. */
  const stop = (child: Child, reason: string) =>
    Effect.suspend(() => {
      if (child.stopped !== null) return Effect.void;
      child.stopped = reason;
      for (const executing of child.executing.values()) Deferred.doneUnsafe(executing, Effect.void);
      child.executing.clear();
      if (children.get(child.key) === child) children.delete(child.key);
      for (const id of child.calls.keys()) {
        const call = finish(child, id);
        if (call !== undefined) respond(call, errorMessage(call.clientId, reason));
      }
      return Deferred.fail(child.ready, reason).pipe(
        Effect.andThen(Scope.close(child.scope, Exit.void).pipe(Effect.forkIn(serviceScope))),
        Effect.asVoid,
      );
    });

  const refuse = (reason: string, endsChild = true) => Effect.fail<Refusal>({ reason, endsChild });

  const allowedByMode = Effect.fnUntraced(function* (
    threadId: ThreadId,
    tool: unknown,
    readOnly: ReadonlySet<string>,
  ) {
    if (typeof tool === "string" && readOnly.has(tool)) return true;
    // A mode that can't be read counts as Plan: refusing is the safe answer.
    const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
    return shell !== null && shell.interactionMode !== "plan";
  });

  /** Blender's servers: the official `blender-mcp` setup found, behind its add-on's listener. */
  const blenderBackend: Backend = (() => {
    /** The session's credential is still the thread's current one, with Blender servers. */
    const currentLaunch = Effect.fnUntraced(function* (caller: BlenderMcpCaller) {
      const session = yield* mcpSessions.read(caller.threadId);
      return session?.providerSessionId === caller.providerSessionId
        ? session.hostedBlender
        : undefined;
    });

    /** The build `launch` runs now, read from the disk; none when it can't be read. */
    const installedBuild = (launch: HostedBlenderMcpLaunch) =>
      blenderMcpBuild(launch.command).pipe(Effect.provideContext(processContext), Effect.option);

    /** Setup's capture, held in memory, if it describes `build`, the one installed now. */
    const captureFor = Effect.fnUntraced(function* (
      launch: HostedBlenderMcpLaunch,
      build: Option.Option<BlenderMcpBuild>,
    ) {
      const capture = yield* agents.blenderMcpCapture(launch.command);
      if (capture === null) return yield* Effect.fail(CAPTURE_MISSING);
      if (Option.isNone(build) || !sameBuild(build.value, capture.build)) {
        return yield* Effect.fail(CAPTURE_STALE);
      }
      return capture;
    });

    /** Why the session can't reach the role's Blender now, and what gets it there. */
    const noGrantReason = (
      role: HostedBlenderAgents.HostedBlenderRole,
      none: Extract<HostedProgram.AgentGrant, { _tag: "none" }>,
    ) => {
      const name = none.relativePath === null ? null : path.basename(none.relativePath);
      if (role === "master") {
        return name === null
          ? "This thread has no master Blender open for you. Copy back with program_copy_back, which needs no master open; only when it answers masterOpen, call program_master_open with the master's path, then call this tool again."
          : masterAccessHelp(name, none.listener);
      }
      if (name === null) {
        return "No hosted Blender is open for you in this thread. Call blender_start with the .blend file's path, then call this tool again.";
      }
      return none.listener?.state === "starting"
        ? `${name} is still starting. Call blender_start with the master's path, which waits until it's ready, then call this tool again.`
        : workingAccessHelp(name, none.listener);
    };

    /**
     * Every other gate, all held in memory: setup's capture of that build, the switch, the
     * grant, and last the credential. Run under the lock immediately before a call is written
     * or a server registered, so nothing admitted earlier is trusted.
     */
    const admit = Effect.fnUntraced(function* (
      caller: BlenderMcpCaller,
      role: HostedBlenderAgents.HostedBlenderRole,
      prepared: {
        readonly launch: HostedBlenderMcpLaunch;
        readonly build: Option.Option<BlenderMcpBuild>;
      },
    ) {
      const capture = yield* captureFor(prepared.launch, prepared.build).pipe(
        Effect.mapError((reason): Refusal => ({ reason, endsChild: true })),
      );
      if (!(yield* agents.agentsAllowed)) {
        return yield* refuse(
          'The user switched off "Allow agents to start hosted Blenders" in Settings › Hosted programs.',
        );
      }
      const grant = yield* hostedBlender.agentGrant({
        threadId: caller.threadId,
        role,
        session: caller.providerSessionId,
        profile: BLENDER_PROFILE_ID,
      });
      if (grant._tag === "none") return yield* refuse(noGrantReason(role, grant));
      const launch = yield* currentLaunch(caller);
      if (launch === undefined) {
        return yield* refuse("Hosted Blender is not available to this agent session.");
      }
      return {
        grant: grant.grant,
        build: capture.build,
        buildKey: buildKeyOf(capture.build),
        spawn: {
          command: launch.command,
          args: [],
          env: roleEnvironment(environment, {
            port: grant.port,
            blenderPath: launch.blenderPath,
            tmpDir: launch.tmpDir,
          }),
        },
      } satisfies Admitted;
    });

    return {
      profile: BLENDER_PROFILE_ID,
      notAvailable: (caller) =>
        currentLaunch(caller).pipe(
          Effect.map((launch) =>
            launch === undefined
              ? "Hosted Blender is not available to this agent session."
              : undefined,
          ),
        ),
      capture: Effect.fnUntraced(function* (caller) {
        const launch = yield* currentLaunch(caller);
        if (launch === undefined) {
          return yield* new ProgramMcpUnavailableError({
            reason: "Hosted Blender is not available to this agent session.",
          });
        }
        return yield* installedBuild(launch).pipe(
          Effect.flatMap((build) => captureFor(launch, build)),
          Effect.mapError((reason) => new ProgramMcpUnavailableError({ reason })),
        );
      }),
      prepare: Effect.fnUntraced(function* (caller, tool) {
        const launch = yield* currentLaunch(caller);
        if (launch === undefined) {
          return yield* refuse("Hosted Blender is not available to this agent session.");
        }
        const build = yield* installedBuild(launch);
        if (!(yield* allowedByMode(caller.threadId, tool, READ_ONLY))) {
          return yield* refuse(
            `${String(tool)} can change the file, and Plan mode is read-only. Scene summaries, screenshots and doc search still work; ask the user to leave Plan mode first.`,
            false,
          );
        }
        return (role: HostedBlenderAgents.HostedBlenderRole) =>
          admit(caller, role, { launch, build });
      }),
      diagnose: withAgentDiagnostic,
      holdsUntilExecuted: false,
      agentLock: (_caller, _role, effect) => effect,
      text: {
        accessEnded: ACCESS_ENDED,
        sessionEnded: SESSION_ENDED,
        agentsOff: AGENTS_OFF,
        buildChanged: BUILD_CHANGED,
        removed: AGENTS_OFF,
        cancelUnconfirmed: NOT_ANSWERING,
        notAnswering: NOT_ANSWERING,
        stopped: (exitCode) =>
          `Blender Lab's MCP server for this thread stopped unexpectedly${exitCode === null ? "" : ` (exit code ${exitCode})`}. Call the tool again to start it again.`,
        couldNotStart: (command, reason) =>
          `T3 could not start Blender Lab's MCP server (${command}): ${reason}.`,
      },
    };
  })();

  /**
   * Another profile's servers: its MCP command, filled for the instance its grant names. With
   * no hook to open the program's own listener only for agents, the grant is the program
   * running for the thread.
   */
  const programBackend = (profile: HostedProgramProfile): Backend => {
    const { name } = profile;
    // What the profile's MCP was when this request read it: its command, variables and
    // read-only tools, so a call admitted later runs only what is confirmed now.
    const revision = encodeJson(profile.mcp ?? null);
    const stillCurrent = Effect.gen(function* () {
      const current = (yield* profileStore.current).find(
        (candidate) => candidate.id === profile.id,
      );
      return (
        current !== undefined &&
        confirmedMcp(current) !== undefined &&
        encodeJson(current.mcp ?? null) === revision
      );
    });
    const agentsOff = `The user switched off "Allow agents" for ${name} in Settings › Hosted programs.`;
    const changedSince = `${name}'s profile or MCP command changed, or is no longer confirmed, since this call arrived. Call the tool again.`;
    const readOnlyTools = profile.mcp?.readOnlyTools ?? [];
    const readOnly: ReadonlySet<string> = new Set(readOnlyTools);
    const notAvailableText = `${name}'s MCP is not available to this agent session.`;
    const notAvailable = Effect.fnUntraced(function* (caller: BlenderMcpCaller) {
      const session = yield* mcpSessions.read(caller.threadId);
      return session?.providerSessionId === caller.providerSessionId &&
        session.programMcps?.some((registration) => registration.profile === profile.id) === true
        ? undefined
        : notAvailableText;
    });
    const noGrant = (role: HostedBlenderAgents.HostedBlenderRole) =>
      role === "master"
        ? `This thread has no master ${name} open for you. Copy back with program_copy_back, which needs no master open; only when it answers masterOpen, call program_master_open with profile "${profile.id}" and the master's path, then call this tool again.`
        : `No ${name} is open for you in this thread. Call program_open with profile "${profile.id}", then call this tool again.`;
    const planRefusal = (tool: unknown) =>
      readOnlyTools.length === 0
        ? `${String(tool)} may change ${name}, and Plan mode is read-only; ${name}'s profile lists none of its MCP tools as read-only. program_status and program_screenshot still work; ask the user to leave Plan mode first.`
        : `${String(tool)} may change ${name}, and Plan mode is read-only. ${readOnlyTools.join(", ")} ${readOnlyTools.length === 1 ? "still works" : "still work"}; ask the user to leave Plan mode first.`;
    return {
      profile: profile.id,
      notAvailable,
      capture: Effect.fnUntraced(function* (caller) {
        const unavailable = yield* notAvailable(caller);
        if (unavailable !== undefined) {
          return yield* new ProgramMcpUnavailableError({ reason: unavailable });
        }
        // Switched off, a registered session learns nothing, and no discovery starts for it.
        if (!(yield* agentSettings.programAllowsAgents(profile.id))) {
          return yield* new ProgramMcpUnavailableError({ reason: agentsOff });
        }
        return (yield* agents.programMcpCapture(profile)).capture;
      }),
      prepare: Effect.fnUntraced(function* (caller, tool) {
        const unavailable = yield* notAvailable(caller);
        if (unavailable !== undefined) return yield* refuse(unavailable);
        // What runs, as confirmed when the call arrived: command, variables, read-only tools and
        // the person's path for it. A call is admitted only while it is still this.
        const arrival = yield* agents.programMcpRevision(profile.id);
        if (arrival === null || !(yield* stillCurrent)) return yield* refuse(changedSince);
        // Switched off, a call starts no discovery and reaches nothing.
        if (!(yield* agentSettings.programAllowsAgents(profile.id)))
          return yield* refuse(agentsOff);
        if (!(yield* allowedByMode(caller.threadId, tool, readOnly))) {
          return yield* refuse(planRefusal(tool), false);
        }
        // A tool moved on or off the read-only list since the session started is approved, or
        // asked about, by its provider's config as it was; that reloads only with a new session.
        const registered = (yield* mcpSessions.read(caller.threadId))?.programMcps?.find(
          (registration) => registration.profile === profile.id,
        );
        if (
          typeof tool === "string" &&
          registered !== undefined &&
          registered.readOnlyTools.includes(tool) !== readOnly.has(tool)
        ) {
          return yield* refuse(
            readOnly.has(tool)
              ? `${tool} became one of ${name}'s read-only tools after this session started, and its approvals still treat it as writing, so T3 refuses it until the session restarts. Tell the user.`
              : `${tool} is no longer one of ${name}'s read-only tools, and this session's approvals still treat it as one, so T3 refuses it until the session restarts. Tell the user.`,
            false,
          );
        }
        // A changed command is read again here, so it is never taken under the lock.
        const ends = (error: ProgramMcpCaptureError): Refusal => ({
          reason: error.message,
          endsChild: true,
        });
        const captured = yield* agents.programMcpCapture(profile).pipe(Effect.mapError(ends));
        const tmpDir = yield* agents.programMcpTmpDir(profile).pipe(Effect.mapError(ends));
        return Effect.fnUntraced(function* (role: HostedBlenderAgents.HostedBlenderRole) {
          if (!(yield* agentSettings.programAllowsAgents(profile.id)))
            return yield* refuse(agentsOff);
          const grant = yield* hostedBlender.programGrant({
            threadId: caller.threadId,
            role,
            profile: profile.id,
            session: caller.providerSessionId,
          });
          if (grant._tag === "none") return yield* refuse(noGrant(role));
          const stillAvailable = yield* notAvailable(caller);
          if (stillAvailable !== undefined) return yield* refuse(stillAvailable);
          // Last, right before a spawn or a write: the profile is still the one this call read.
          if (
            !(yield* stillCurrent) ||
            (yield* agents.programMcpRevision(profile.id)) !== arrival
          ) {
            return yield* refuse(changedSince);
          }
          const spawn = programMcpSpawn(captured.command, environment, grant.values, tmpDir);
          return {
            grant: grant.grant,
            build: captured.build,
            // The file or folder it was given is part of what it serves.
            buildKey: `${captured.key}\0${encodeJson(spawn.args)}\0${encodeJson(spawn.env)}`,
            spawn,
          } satisfies Admitted;
        });
      }),
      diagnose: (message) => message,
      holdsUntilExecuted: true,
      agentLock: (caller, role, effect) =>
        hostedBlender.withProgramAgentLock(
          { threadId: caller.threadId, profile: profile.id, role },
          effect,
        ),
      text: {
        accessEnded: `Your access to this thread's ${name} ended, so T3 stopped its MCP server. Call program_status to see why and how to get it back.`,
        sessionEnded: `This agent session ended, so T3 stopped ${name}'s MCP server.`,
        agentsOff: `The user switched off "Allow agents" for ${name} in Settings › Hosted programs, so T3 stopped its MCP server.`,
        buildChanged: `${name}'s MCP command, or what it was given to open, changed, so T3 stopped the server this session used. Call the tool again to use the new one.`,
        removed: `${name}'s profile was removed, or its MCP command is no longer confirmed, so T3 stopped its MCP server.`,
        cancelUnconfirmed: `${name}'s MCP server kept running a cancelled call, so T3 stopped it. Call the tool again to start it again.`,
        notAnswering: `${name}'s MCP server for this thread stopped answering, so T3 stopped it. Call the tool again to start it again.`,
        stopped: (exitCode) =>
          `${name}'s MCP server for this thread stopped unexpectedly${exitCode === null ? "" : ` (exit code ${exitCode})`}. Call the tool again to start it again.`,
        couldNotStart: (command, reason) =>
          `T3 could not start ${name}'s MCP server (${command}): ${reason}.`,
      },
    };
  };

  /** The profile's backend as its profile is now; none for a profile gone or unconfirmed. */
  const backendFor = Effect.fnUntraced(function* (id: string) {
    if (id === BLENDER_PROFILE_ID) return blenderBackend;
    const profile = (yield* profileStore.current).find((candidate) => candidate.id === id);
    return profile === undefined || confirmedMcp(profile) === undefined
      ? undefined
      : programBackend(profile);
  });

  const onChildMessage = (child: Child) =>
    Effect.fnUntraced(function* (message: JsonObject) {
      const isResponse = "result" in message || "error" in message;
      if (isResponse && typeof message.id === "number") {
        const executing = child.executing.get(message.id);
        if (executing !== undefined) {
          child.executing.delete(message.id);
          Deferred.doneUnsafe(executing, Effect.void);
        }
        const call = finish(child, message.id);
        if (call === undefined) return;
        child.lastActive = yield* Clock.currentTimeMillis;
        respond(call, encodeJson({ ...child.backend.diagnose(message), id: call.clientId }));
        return;
      }
      if (typeof message.method !== "string") return;
      // T3 answers no requests for the agent's client, so none are passed on.
      if (isJsonRpcId(message.id)) {
        if (child.connection === undefined) return;
        yield* child.connection
          .send({
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32601, message: "Method not found" },
          })
          .pipe(Effect.catch(() => stop(child, child.backend.text.notAnswering)));
        return;
      }
      if (message.method !== "notifications/progress") return;
      const token = Predicate.isReadonlyObject(message.params)
        ? message.params.progressToken
        : undefined;
      for (const call of child.calls.values()) {
        if (call.progressToken !== undefined && call.progressToken === token) {
          Queue.offerUnsafe(call.queue, encodeJson(message));
        }
      }
    });

  /** Starts a session's server for a grant; its scope belongs to the service until it closes. */
  const startChild = Effect.fnUntraced(function* (input: {
    readonly caller: BlenderMcpCaller;
    readonly backend: Backend;
    readonly role: HostedBlenderAgents.HostedBlenderRole;
    readonly admitted: Admitted;
    readonly protocolVersion: string;
  }) {
    const { backend, admitted } = input;
    const child: Child = {
      key: childKey(input.caller, backend.profile, input.role),
      profile: backend.profile,
      backend,
      threadId: input.caller.threadId,
      session: input.caller.providerSessionId,
      role: input.role,
      grant: admitted.grant,
      build: admitted.build,
      buildKey: admitted.buildKey,
      scope: Scope.forkUnsafe(childScopes),
      ready: Deferred.makeUnsafe<BlenderMcpConnection, string>(),
      connection: undefined,
      calls: new Map(),
      executing: new Map(),
      byClientId: new Map(),
      nextId: 1,
      lastActive: yield* Clock.currentTimeMillis,
      stopped: null,
    };
    children.set(child.key, child);
    const start = Effect.gen(function* () {
      const initialized = yield* Deferred.make<BlenderMcpAnswer>();
      const open = yield* openBlenderMcp({
        command: admitted.spawn.command,
        args: admitted.spawn.args,
        env: admitted.spawn.env,
        scope: child.scope,
        onMessage: (message) =>
          message.id === 0 && ("result" in message || "error" in message)
            ? Deferred.succeed(initialized, { result: message.result, error: message.error })
            : onChildMessage(child)(message),
        onExit: (exitCode) => stop(child, backend.text.stopped(exitCode)),
      }).pipe(Effect.provideContext(processContext));
      yield* open.send({
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: initializeParams(input.protocolVersion),
      });
      const answer = yield* Deferred.await(initialized).pipe(
        Effect.timeoutOrElse({
          duration: START_TIMEOUT,
          orElse: () => Effect.fail("it did not answer in time"),
        }),
      );
      if (answer.error !== undefined) return yield* Effect.fail("it refused to initialize");
      yield* open.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      child.connection = open;
      return open;
    });
    yield* start.pipe(
      Effect.matchEffect({
        onFailure: (reason) =>
          stop(
            child,
            backend.text.couldNotStart(
              admitted.spawn.command,
              typeof reason === "string" ? reason : "it stopped answering",
            ),
          ),
        onSuccess: (open) => Deferred.succeed(child.ready, open),
      }),
      Effect.forkIn(child.scope),
    );
    // Stops a child nobody has called for a while; a call in flight keeps it.
    yield* Effect.gen(function* () {
      while (true) {
        const now = yield* Clock.currentTimeMillis;
        const due = child.lastActive + Duration.toMillis(IDLE_TIMEOUT) - now;
        if (child.calls.size === 0 && due <= 0) return yield* stop(child, "idle");
        yield* Effect.sleep(Duration.millis(due > 0 ? due : Duration.toMillis(IDLE_TIMEOUT)));
      }
    }).pipe(Effect.forkIn(child.scope));
    return child;
  });

  /** The child serves the grant and build the gates admitted now. */
  const serves = (child: Child, admitted: Admitted) =>
    child.grant === admitted.grant && child.buildKey === admitted.buildKey;

  /**
   * The child for the caller's grant, started now if needed. A refusal that ends access, or a
   * new grant or build, stops the one the session had.
   */
  const childFor = Effect.fnUntraced(function* (input: {
    readonly caller: BlenderMcpCaller;
    readonly backend: Backend;
    readonly role: HostedBlenderAgents.HostedBlenderRole;
    readonly tool: unknown;
    readonly protocolVersion: string;
    readonly request: Request;
  }) {
    const key = childKey(input.caller, input.backend.profile, input.role);
    // Only the server this call saw before its slow reads: one started since is another's.
    const observed = children.get(key);
    const endsKnown = (refusal: Refusal) =>
      refusal.endsChild && observed !== undefined ? stop(observed, refusal.reason) : Effect.void;
    const admit = yield* input.backend
      .prepare(input.caller, input.tool)
      .pipe(Effect.tapError(endsKnown));
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const admitted = yield* admit(input.role).pipe(Effect.tapError(endsKnown));
        const known = children.get(key);
        if (known !== undefined && serves(known, admitted)) return known;
        // Cancelled while it was admitted: no server is started for it.
        if (input.request.cancelled) return yield* refuse("cancelled", false);
        if (known !== undefined) {
          yield* stop(
            known,
            known.grant === admitted.grant
              ? known.backend.text.buildChanged
              : known.backend.text.accessEnded,
          );
        }
        return yield* startChild({ ...input, admitted });
      }),
    );
  });

  const cancel = (child: Child, childId: number, params?: JsonObject) =>
    child.connection === undefined
      ? Effect.void
      : child.connection
          .send({
            jsonrpc: "2.0",
            method: "notifications/cancelled",
            params: { ...params, requestId: childId },
          })
          .pipe(Effect.catch(() => stop(child, child.backend.text.notAnswering)));

  /**
   * The call's messages. It is written only once the client reads them, and only if the grant
   * is still the session's then; a client that stops reading has given up, so the server is
   * told to cancel.
   */
  const forward = (
    child: Child,
    caller: BlenderMcpCaller,
    message: JsonObject,
    id: JsonRpcId,
    tool: unknown,
    request: Request,
  ) =>
    Stream.unwrap(
      Effect.gen(function* () {
        if (request.cancelled) return Stream.empty;
        if (child.stopped !== null) return Stream.make(errorMessage(id, child.stopped));
        const childId = child.nextId++;
        const queue = yield* Queue.unbounded<string, Cause.Done>();
        const call: Call = {
          clientId: id,
          progressToken: progressTokenOf(message.params),
          queue,
          done: Deferred.makeUnsafe<void>(),
        };
        child.calls.set(childId, call);
        child.byClientId.set(clientIdKey(id), childId);
        child.lastActive = yield* Clock.currentTimeMillis;
        yield* Effect.addFinalizer(() =>
          finish(child, childId) === undefined ? Effect.void : cancel(child, childId),
        );
        const write = Effect.gen(function* () {
          const connection = yield* Deferred.await(child.ready);
          const pending = () =>
            !request.cancelled && child.stopped === null && child.calls.get(childId) === call;
          const refused = (reason: string) =>
            Effect.sync(() => {
              if (finish(child, childId) !== undefined) respond(call, errorMessage(id, reason));
            });
          const prepared = yield* child.backend.prepare(caller, tool).pipe(Effect.result);
          // From admission to its answer, cancel or revocation, the call holds the agent lock.
          const admitAndAnswer = Effect.gen(function* () {
            const executed = Deferred.makeUnsafe<void>();
            let sent = false;
            yield* lock.withPermits(1)(
              Effect.gen(function* () {
                if (!pending()) return;
                const admitted = yield* (
                  prepared._tag === "Failure"
                    ? Effect.fail(prepared.failure)
                    : prepared.success(child.role)
                ).pipe(Effect.result);
                if (admitted._tag === "Failure") {
                  yield* refused(admitted.failure.reason);
                  if (admitted.failure.endsChild) yield* stop(child, admitted.failure.reason);
                  return;
                }
                if (!serves(child, admitted.success)) {
                  const reason =
                    child.grant === admitted.success.grant
                      ? child.backend.text.buildChanged
                      : child.backend.text.accessEnded;
                  yield* refused(reason);
                  return yield* stop(child, reason);
                }
                // A cancel or disconnect while the gates were read has withdrawn the call.
                if (!pending()) return;
                child.executing.set(childId, executed);
                sent = true;
                yield* connection
                  .send({ ...message, id: childId })
                  .pipe(Effect.catch(() => stop(child, child.backend.text.notAnswering)));
              }),
            );
            if (!child.backend.holdsUntilExecuted || !sent) {
              const answered = yield* Deferred.await(call.done).pipe(
                Effect.timeoutOption(CALL_TIMEOUT),
              );
              if (answered._tag === "None") yield* stop(child, child.backend.text.notAnswering);
              return;
            }
            // The client's answer and the server's work end apart: a cancel or a disconnect ends
            // the first, while the program may still be running the tool.
            const ended = yield* Effect.raceFirst(
              Deferred.await(executed).pipe(Effect.as("executed" as const)),
              Deferred.await(call.done).pipe(Effect.as("withdrawn" as const)),
            ).pipe(Effect.timeoutOption(CALL_TIMEOUT));
            if (Option.isNone(ended)) return yield* stop(child, child.backend.text.notAnswering);
            if (ended.value === "executed") return;
            const confirmed = yield* Deferred.await(executed).pipe(
              Effect.timeoutOption(CANCEL_GRACE),
            );
            if (Option.isNone(confirmed)) {
              yield* stop(child, child.backend.text.cancelUnconfirmed);
            }
          });
          yield* child.backend.agentLock(caller, child.role, admitAndAnswer);
        });
        yield* write.pipe(
          Effect.catch((reason) =>
            Effect.sync(() => {
              if (finish(child, childId) !== undefined) respond(call, errorMessage(id, reason));
            }),
          ),
          Effect.forkIn(child.scope),
        );
        return Stream.fromQueue(queue);
      }),
    );

  const answerFromCapture = Effect.fnUntraced(function* (
    backend: Backend,
    caller: BlenderMcpCaller,
    method: string,
    version: string,
    id: JsonRpcId,
  ) {
    const capture = yield* backend.capture(caller).pipe(Effect.result);
    if (capture._tag === "Failure") return errorMessage(id, capture.failure.message);
    const answer = capturedAnswersFor(capture.success, version)?.[method];
    // Not advertised: the server answers it as unknown.
    return answer === undefined
      ? errorMessage(id, "Method not found", -32601)
      : encodeJson({ jsonrpc: "2.0", id, ...answer });
  });

  const handle: ProgramMcpProxy["Service"]["handle"] = Effect.fn("ProgramMcpProxy.handle")(
    function* ({ caller, profile = BLENDER_PROFILE_ID, role, protocolVersion, message }) {
      if (!Predicate.isReadonlyObject(message) || Array.isArray(message)) {
        return { _tag: "Message", message: errorMessage(null, "Invalid Request", -32600) } as const;
      }
      const id = isJsonRpcId(message.id) ? message.id : undefined;
      const method = typeof message.method === "string" ? message.method : undefined;
      // Answers to requests T3 never sent, and notifications other than a cancel, need nothing.
      if (method === undefined) return { _tag: "Accepted" } as const;
      if (id === undefined) {
        if (method === "notifications/cancelled" && Predicate.isReadonlyObject(message.params)) {
          const child = children.get(childKey(caller, profile, role));
          const requestId = message.params.requestId;
          const request = isJsonRpcId(requestId)
            ? requests.get(requestKey(caller, profile, role, requestId))
            : undefined;
          if (request !== undefined) request.cancelled = true;
          const childId =
            child === undefined || !isJsonRpcId(requestId)
              ? undefined
              : child.byClientId.get(clientIdKey(requestId));
          if (child !== undefined && childId !== undefined) {
            const call = finish(child, childId);
            if (call !== undefined) Queue.endUnsafe(call.queue);
            yield* cancel(child, childId, message.params);
          }
        }
        return { _tag: "Accepted" } as const;
      }
      const backend = yield* backendFor(profile);
      if (backend === undefined) {
        return {
          _tag: "Message",
          message: errorMessage(
            id,
            `This host has no hosted program profile "${profile}" with an MCP.`,
          ),
        } as const;
      }
      // The credential picks the session; the program it reaches comes only from T3's records.
      const unavailable = yield* backend.notAvailable(caller);
      if (unavailable !== undefined) {
        return { _tag: "Message", message: errorMessage(id, unavailable) } as const;
      }
      if (method === "ping") {
        return {
          _tag: "Message",
          message: encodeJson({ jsonrpc: "2.0", id, result: {} }),
        } as const;
      }
      const version =
        method === "initialize" &&
        Predicate.isReadonlyObject(message.params) &&
        typeof message.params.protocolVersion === "string"
          ? message.params.protocolVersion
          : (protocolVersion ?? DEFAULT_PROTOCOL_VERSION);
      if (method === "initialize" || LIST_METHODS.some(([listed]) => listed === method)) {
        return {
          _tag: "Message",
          message: yield* answerFromCapture(backend, caller, method, version, id),
        } as const;
      }
      // Only tool calls reach the program; its prompts and resources are not served.
      if (method !== "tools/call") {
        return { _tag: "Message", message: errorMessage(id, "Method not found", -32601) } as const;
      }
      const tool = Predicate.isReadonlyObject(message.params) ? message.params.name : undefined;
      // Registered on arrival and removed with the response, however it ends, disconnects included.
      const messages = Stream.unwrap(
        Effect.gen(function* () {
          const request: Request = {
            key: requestKey(caller, profile, role, id),
            cancelled: false,
          };
          requests.set(request.key, request);
          yield* Effect.addFinalizer(() => Effect.sync(() => forget(request)));
          const child = yield* childFor({
            caller,
            backend,
            role,
            tool,
            protocolVersion: version,
            request,
          }).pipe(Effect.result);
          if (request.cancelled) return Stream.empty;
          if (child._tag === "Failure") return Stream.make(errorMessage(id, child.failure.reason));
          return forward(child.success, caller, message, id, tool, request);
        }),
      );
      return { _tag: "Stream", messages } as const;
    },
  );

  /** Why `ended` stops `child`, or null when it doesn't. */
  const endReason = (child: Child, ended: HostedBlenderAgents.HostedBlenderRouteEnded) => {
    const blender = child.profile === BLENDER_PROFILE_ID;
    if (ended === null) return blender ? AGENTS_OFF : null;
    // Only the servers on the build setup took back, not one already on its successor.
    if ("staleBuild" in ended) {
      return blender && sameBuild(child.build, ended.staleBuild) ? BUILD_CHANGED : null;
    }
    if ("programAccessEnded" in ended) {
      const end = ended.programAccessEnded;
      return child.profile === end.profile &&
        (end.threadId === undefined || end.threadId === child.threadId) &&
        (end.session === undefined || end.session === child.session) &&
        (end.role === undefined || end.role === child.role) &&
        (end.grant === undefined || end.grant === child.grant)
        ? child.backend.text.accessEnded
        : null;
    }
    if ("profileEnded" in ended) {
      if (child.profile !== ended.profileEnded) return null;
      return ended.why === "agentsOff"
        ? child.backend.text.agentsOff
        : ended.why === "removed"
          ? child.backend.text.removed
          : child.backend.text.buildChanged;
    }
    const matches =
      child.threadId === ended.threadId &&
      (ended.session === undefined || ended.session === child.session) &&
      (ended.role === undefined || ended.role === child.role) &&
      (ended.grant === undefined || ended.grant === child.grant);
    if (!matches) return null;
    return ended.role === undefined
      ? child.backend.text.sessionEnded
      : child.backend.text.accessEnded;
  };

  const routeEnds = yield* agents.routeEnds;
  yield* routeEnds.pipe(
    Stream.runForEach((ended) =>
      // Read under the lock, so a child registered while this waited is among them.
      lock.withPermits(1)(
        Effect.suspend(() =>
          Effect.forEach(
            [...children.values()].flatMap((child) => {
              const reason = endReason(child, ended);
              return reason === null ? [] : [{ child, reason }];
            }),
            ({ child, reason }) => stop(child, reason),
            { discard: true },
          ),
        ),
      ),
    ),
    Effect.forkScoped,
  );
  // Tells callers why before `childScopes` closes and stops every process.
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const child of children.values()) {
        child.stopped = "T3 is stopping.";
        for (const id of child.calls.keys()) {
          const call = finish(child, id);
          if (call !== undefined) respond(call, errorMessage(call.clientId, "T3 is stopping."));
        }
      }
      children.clear();
    }),
  );

  const unavailable: ProgramMcpProxy["Service"]["unavailable"] = Effect.fn(
    "ProgramMcpProxy.unavailable",
  )(function* (caller) {
    return yield* blenderBackend.capture(caller).pipe(
      Effect.as(null),
      Effect.catch((error) => Effect.succeed(error.message)),
    );
  });

  return ProgramMcpProxy.of({ handle, unavailable });
});

export const layer = Layer.effect(ProgramMcpProxy, make);
