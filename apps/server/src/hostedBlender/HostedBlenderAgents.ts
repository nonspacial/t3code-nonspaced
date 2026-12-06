import {
  BLENDER_PROFILE_ID,
  hostedProgramAllowsAgents,
  type HostedProgramProfile,
  type HostedProgramProfileId,
  type ProviderDriverKind,
  type ThreadId,
} from "@t3tools/contracts";
import type {
  HostedBlenderMcpLaunch,
  ProgramMcpRegistration,
} from "@t3tools/provider-core/server/mcpSession";
import {
  type BlenderMcpBuild,
  type BlenderMcpCapture,
  captureMcp,
  sameBuild,
} from "./blenderMcpStdio.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Duration from "effect/Duration";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as HostedBlenderSetup from "./HostedBlenderSetup.ts";
import { AgentProfiles } from "./profileRoute.ts";
import {
  discoveryValues,
  type ProgramMcpCaptured,
  programMcpSpawn,
  resolveProgramMcp,
} from "./programMcp.ts";
import { stateRootOf } from "./stateDirs.ts";

export class HostedBlenderPortError extends Schema.TaggedError<HostedBlenderPortError>()(
  "HostedBlenderPortError",
  {},
) {}

/**
 * One thread's agent losing its hosted Blenders: the provider session (MCP credential) that
 * ended, so a newer one keeps what it was granted since. No session ends the thread's access.
 */
export interface HostedBlenderRevocation {
  readonly threadId: ThreadId;
  readonly session: string | undefined;
}

/** A hosted Blender's role: the thread's own working one, or the master it copies back into. */
export type HostedBlenderRole = "working" | "master";

/**
 * A thread's agent losing a way to its hosted Blenders: one role's access ended (`role`), or a
 * provider session ended (`session`).
 */
export interface HostedBlenderRouteEnd {
  readonly threadId: ThreadId;
  readonly session?: string;
  readonly role?: HostedBlenderRole;
  /** With `role`: the grant that ended (a working Blender's launch, or a master relay). */
  readonly grant?: string;
}

const captureOf = (readiness: HostedBlenderSetup.HostedBlenderReadiness | null) =>
  readiness?.status === "ok" ? readiness.blenderMcpCapture : null;

/**
 * What `routeEnds` streams: one thread's ending, setup no longer vouching for the build whose
 * tools sessions were shown (`staleBuild`), or agents switched off for every thread (null).
 */
export type HostedBlenderRouteEnded =
  | HostedBlenderRouteEnd
  | { readonly staleBuild: BlenderMcpBuild }
  /** Another profile's program ended, and the grant its launch gave with it. */
  | { readonly grantEnded: string }
  /** Agents were switched off for another profile, or its MCP command changed. */
  | { readonly profileEnded: HostedProgramProfileId; readonly why: "agentsOff" | "mcpChanged" }
  | null;

// A session starting while setup's check runs (the first after a restart) waits this long for it.
const CHECK_WAIT = Duration.seconds(15);

/**
 * What agents get from hosted programs: the per-thread official Blender MCP and every other
 * profile's registered MCP that a session starts with, and whether a hosted Blender that starts
 * now listens for it.
 */
export class HostedBlenderAgents extends Context.Service<
  HostedBlenderAgents,
  {
    /**
     * At session start, on every provider: the official MCP for the thread, while Hosted Blender
     * and "Allow agents" are on and setup found Blender Lab's package. Assigns the thread's ports,
     * which stay its own for the server's life.
     */
    readonly sessionLaunch: (input: {
      readonly threadId: ThreadId;
      readonly driver: ProviderDriverKind;
    }) => Effect.Effect<HostedBlenderMcpLaunch | undefined>;
    /**
     * At session start: the registered MCPs of every profile but Blender's (whose MCP comes with
     * `sessionLaunch`) that agents may use, shipped or confirmed.
     */
    readonly programMcps: Effect.Effect<ReadonlyArray<ProgramMcpRegistration>>;
    /** Some profile's "Allow agents" is on, so the session gets T3's `program_*` tools. */
    readonly anyProgramAllowsAgents: Effect.Effect<boolean>;
    /**
     * The answers of a profile's MCP to `initialize` and its lists: the capture taken when it was
     * tested or confirmed, taken again now if its command (or the program it runs) changed since,
     * or for the first time if none was.
     */
    readonly programMcpCapture: (
      profile: HostedProgramProfile,
    ) => Effect.Effect<ProgramMcpCaptured, string>;
    /** Takes the profile's capture again, as testing or confirming it does. */
    readonly captureProgramMcp: (
      profile: HostedProgramProfile,
    ) => Effect.Effect<ProgramMcpCaptured, string>;
    /** A private `TMPDIR` for the profile's MCP servers. */
    readonly programMcpTmpDir: (profile: HostedProgramProfileId) => Effect.Effect<string>;
    /** The provider session holding the thread's MCP of another profile, or null. */
    readonly programMcpSession: (
      threadId: ThreadId,
      profile: HostedProgramProfileId,
    ) => Effect.Effect<string | null>;
    /** Another profile's program ended, so whatever its launch granted ends too. */
    readonly programGrantEnded: (grant: string) => Effect.Effect<void>;
    /**
     * For the thread's hosted Blender starting now: a private port, its own, that the official
     * add-on listens on for the thread's agents, or null to keep it off. It listens only while the
     * thread's session holds the MCP and agents are allowed. T3's guard on the listener drops any
     * connection from another OS user's process (see `agentGuard.ts`).
     */
    readonly listenerPort: (threadId: ThreadId) => Effect.Effect<number | null>;
    /** The official server's own answers, as setup read them from `command`. */
    readonly blenderMcpCapture: (command: string) => Effect.Effect<BlenderMcpCapture | null>;
    /**
     * A loopback port for a master Blender's own listener, from the same registry as the threads'
     * ports, so no relay's port is ever also a listener's.
     */
    readonly reservePrivatePort: Effect.Effect<
      number,
      HostedBlenderPortError | NetService.NetError
    >;
    /** The provider session holding the thread's Blender MCP while agents are allowed, or null. */
    readonly currentSession: (threadId: ThreadId) => Effect.Effect<string | null>;
    /** The port the thread's `blender-master` entry dials, on the same terms as `listenerPort`. */
    readonly masterListenerPort: (threadId: ThreadId) => Effect.Effect<number | null>;
    /**
     * Threads whose agents lost access to their hosted Blender: the thread's session ended, or
     * null when "Allow agents" was switched off for every thread.
     */
    readonly revocations: Stream.Stream<HostedBlenderRevocation | null>;
    /** The thread's provider session ended and its MCP config is gone. */
    readonly sessionEnded: (threadId: ThreadId, session?: string) => Effect.Effect<void>;
    /** One grant of the thread's Blender in this role ended: a working launch's, or a relay's. */
    readonly agentAccessEnded: (
      threadId: ThreadId,
      role: HostedBlenderRole,
      grant: string,
    ) => Effect.Effect<void>;
    /**
     * Every way a thread's agent loses its hosted Blenders, from the moment of subscribing: each
     * revocation, each role's access ending, and (null) setup's read of the server changing.
     */
    readonly routeEnds: Effect.Effect<Stream.Stream<HostedBlenderRouteEnded>, never, Scope.Scope>;
    /** "Allow agents to start hosted Blenders", read now. */
    readonly agentsAllowed: Effect.Effect<boolean>;
    /** The profile's own "Allow agents", read now; hosted programs must be on as well. */
    readonly programAllowsAgents: (profile: HostedProgramProfileId) => Effect.Effect<boolean>;
    /**
     * Keeps setup's readiness for `sessionLaunch`. Setup sits above provider sessions (its install
     * agent starts a thread), so it is followed here rather than depended on.
     */
    readonly followSetup: (
      progress: Stream.Stream<HostedBlenderSetup.HostedBlenderSetupProgress>,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/hostedBlender/HostedBlenderAgents") {}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const net = yield* NetService.NetService;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const profiles = yield* AgentProfiles;
  const environment = yield* HostProcess.Environment;

  const ports = new Map<ThreadId, number>();
  // Every port handed out, so two threads or roles never share one.
  const assignedPorts = new Set<number>();
  const revoked = yield* PubSub.unbounded<HostedBlenderRevocation | null>();
  const routeEnded = yield* PubSub.unbounded<HostedBlenderRouteEnded>();
  let readiness: HostedBlenderSetup.HostedBlenderReadiness | null = null;
  // Set after `readiness`, so a session that sees a check end reads that check's answer.
  const checking = yield* SubscriptionRef.make(false);
  const portLock = yield* Semaphore.make(1);
  const tmpDir = path.join(stateRootOf(path, config.stateDir, BLENDER_PROFILE_ID), "mcp-tmp");

  // Unreadable settings count as switched off.
  const agentsAllowed = settings.getSettings.pipe(
    Effect.map((value) => hostedProgramAllowsAgents(value, BLENDER_PROFILE_ID)),
    Effect.orElseSucceed(() => false),
  );

  const programAllowsAgents = (profile: HostedProgramProfileId) =>
    settings.getSettings.pipe(
      Effect.map((value) => hostedProgramAllowsAgents(value, profile)),
      Effect.orElseSucceed(() => false),
    );

  const programMcps = Effect.filter(
    profiles.filter(
      (profile) =>
        profile.id !== BLENDER_PROFILE_ID &&
        profile.mcp !== undefined &&
        (profile.origin === "shipped" || profile.confirmed !== undefined),
    ),
    (profile) => programAllowsAgents(profile.id),
  ).pipe(
    Effect.map((allowed) =>
      allowed.map((profile) => ({
        profile: profile.id,
        readOnlyTools: profile.mcp?.readOnlyTools ?? [],
      })),
    ),
  );

  const captures = new Map<HostedProgramProfileId, ProgramMcpCaptured>();
  const captureLock = yield* Semaphore.make(1);
  const processContext = yield* Effect.context<
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
  >();

  const programMcpTmpDir = Effect.fnUntraced(function* (profile: HostedProgramProfileId) {
    const dir = path.join(stateRootOf(path, config.stateDir, profile), "mcp-tmp");
    yield* fileSystem.makeDirectory(dir, { recursive: true });
    yield* fileSystem.chmod(dir, 0o700);
    return dir;
  });

  const takeCapture = (profile: HostedProgramProfile, again: boolean) =>
    captureLock
      .withPermits(1)(
        Effect.gen(function* () {
          const mcp = profile.mcp;
          if (mcp === undefined) return yield* Effect.fail(`${profile.name} has no MCP command`);
          const mcpPath = yield* settings.getSettings.pipe(
            Effect.map((value) => value.hostedPrograms.programs[profile.id]?.mcpPath ?? ""),
            Effect.orElseSucceed(() => ""),
          );
          const resolved = yield* resolveProgramMcp(mcp, mcpPath);
          const known = captures.get(profile.id);
          if (!again && known?.key === resolved.key) return known;
          const tmpDir = yield* programMcpTmpDir(profile.id).pipe(
            Effect.mapError(() => "its private temp folder could not be made"),
          );
          const spawn = programMcpSpawn(
            resolved.command,
            environment,
            discoveryValues(tmpDir),
            tmpDir,
          );
          const capture = yield* captureMcp({ ...spawn, build: resolved.build });
          const captured = { ...resolved, capture };
          captures.set(profile.id, captured);
          // A server a session runs must be the command whose tools it was shown.
          if (known !== undefined && known.key !== captured.key) {
            yield* PubSub.publish(routeEnded, { profileEnded: profile.id, why: "mcpChanged" });
          }
          return captured;
        }),
      )
      .pipe(
        Effect.provideContext(processContext),
        Effect.mapError(
          (reason) =>
            `T3 couldn't read ${profile.name}'s MCP server: ${reason}. Ask the user to check its MCP command in Settings › Hosted programs.`,
        ),
      );

  const anyProgramAllowsAgents = Effect.gen(function* () {
    for (const profile of profiles) if (yield* programAllowsAgents(profile.id)) return true;
    return false;
  });

  const freshPort = net.reserveLoopbackPort().pipe(
    Effect.repeat({ until: (port) => !assignedPorts.has(port), times: 20 }),
    Effect.filterOrFail(
      (port) => !assignedPorts.has(port),
      () => new HostedBlenderPortError(),
    ),
    Effect.tap((port) => Effect.sync(() => assignedPorts.add(port))),
  );

  const portsFor = (threadId: ThreadId) =>
    portLock.withPermits(1)(
      Effect.gen(function* () {
        const known = ports.get(threadId);
        if (known !== undefined) return known;
        const assigned = yield* freshPort;
        ports.set(threadId, assigned);
        return assigned;
      }),
    );

  const sessionLaunch: HostedBlenderAgents["Service"]["sessionLaunch"] = Effect.fn(
    "HostedBlenderAgents.sessionLaunch",
  )(
    function* ({ threadId }) {
      if (!(yield* agentsAllowed)) return undefined;
      // Passive: a session start never runs the setup check, but waits a moment for one under
      // way, or a session started just after a restart would go without Blender for its life.
      if (readiness?.status !== "ok" && (yield* SubscriptionRef.get(checking))) {
        yield* SubscriptionRef.changes(checking).pipe(
          Stream.filter((running) => !running),
          Stream.runHead,
          Effect.timeoutOption(CHECK_WAIT),
        );
      }
      const ready = readiness;
      if (ready?.status !== "ok" || ready.blenderMcp === null) return undefined;
      const masterPort = yield* portsFor(threadId);
      yield* fileSystem.makeDirectory(tmpDir, { recursive: true });
      yield* fileSystem.chmod(tmpDir, 0o700);
      return {
        command: ready.blenderMcp,
        blenderPath: ready.blender,
        masterPort,
        tmpDir,
      } satisfies HostedBlenderMcpLaunch;
    },
    // A thread whose session cannot get Blender still starts, without it.
    Effect.catch((cause) =>
      Effect.logWarning("Could not give the thread the hosted Blender MCP", { cause }).pipe(
        Effect.as(undefined),
      ),
    ),
  );

  const listenerPort: HostedBlenderAgents["Service"]["listenerPort"] = Effect.fn(
    "HostedBlenderAgents.listenerPort",
  )(function* (threadId) {
    const session = yield* mcpSessions.read(threadId);
    if (session?.hostedBlender === undefined || !(yield* agentsAllowed)) return null;
    // Nothing outside T3 learns it: only the session's own Blender Lab server dials it.
    return yield* portLock
      .withPermits(1)(freshPort)
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not reserve a hosted Blender's agent port", { cause }).pipe(
            Effect.as(null),
          ),
        ),
      );
  });

  const masterListenerPort: HostedBlenderAgents["Service"]["masterListenerPort"] = Effect.fn(
    "HostedBlenderAgents.masterListenerPort",
  )(function* (threadId) {
    const session = yield* mcpSessions.read(threadId);
    return session?.hostedBlender !== undefined && (yield* agentsAllowed)
      ? session.hostedBlender.masterPort
      : null;
  });

  // Setup answers its current readiness on subscribe; sessions after this see it.
  const followSetup: HostedBlenderAgents["Service"]["followSetup"] = Effect.fnUntraced(
    function* (stream) {
      const first = yield* Deferred.make<void>();
      yield* stream.pipe(
        Stream.runForEach((progress) =>
          Effect.gen(function* () {
            const next = progress.readiness;
            const before = captureOf(readiness);
            readiness = next;
            yield* SubscriptionRef.set(checking, progress.checking);
            const after = captureOf(next);
            // A server a session runs must be the build whose tools it was shown.
            if (
              before !== null &&
              (after === null ||
                after.command !== before.command ||
                !sameBuild(after.build, before.build))
            ) {
              yield* PubSub.publish(routeEnded, { staleBuild: before.build });
            }
            yield* Deferred.succeed(first, undefined);
          }),
        ),
        Effect.forkScoped,
      );
      yield* Deferred.await(first);
    },
  );

  // Switching another profile's "Allow agents" off ends its MCP servers for every thread.
  for (const profile of profiles) {
    if (profile.id === BLENDER_PROFILE_ID || profile.mcp === undefined) continue;
    yield* (yield* settings.subscribeChanges).pipe(
      Stream.map((value) => hostedProgramAllowsAgents(value, profile.id)),
      Stream.changes,
      Stream.filter((allowed) => !allowed),
      Stream.runForEach(() =>
        PubSub.publish(routeEnded, { profileEnded: profile.id, why: "agentsOff" }),
      ),
      Effect.forkScoped,
    );
  }

  // Switching "Allow agents" off revokes every thread's listener at once.
  const changes = yield* settings.subscribeChanges;
  yield* changes.pipe(
    Stream.map((value) => hostedProgramAllowsAgents(value, BLENDER_PROFILE_ID)),
    Stream.changes,
    Stream.filter((allowed) => !allowed),
    Stream.runForEach(() =>
      PubSub.publish(revoked, null).pipe(Effect.andThen(PubSub.publish(routeEnded, null))),
    ),
    Effect.forkScoped,
  );

  return HostedBlenderAgents.of({
    reservePrivatePort: portLock.withPermits(1)(freshPort),
    currentSession: Effect.fn("HostedBlenderAgents.currentSession")(function* (threadId) {
      const session = yield* mcpSessions.read(threadId);
      return session?.hostedBlender !== undefined && (yield* agentsAllowed)
        ? session.providerSessionId
        : null;
    }),
    sessionLaunch,
    programMcps,
    anyProgramAllowsAgents,
    programMcpCapture: Effect.fn("HostedBlenderAgents.programMcpCapture")((profile) =>
      takeCapture(profile, false),
    ),
    captureProgramMcp: Effect.fn("HostedBlenderAgents.captureProgramMcp")((profile) =>
      takeCapture(profile, true),
    ),
    programMcpTmpDir: Effect.fn("HostedBlenderAgents.programMcpTmpDir")((profile) =>
      programMcpTmpDir(profile).pipe(Effect.orDie),
    ),
    programMcpSession: Effect.fn("HostedBlenderAgents.programMcpSession")(
      function* (threadId, profile) {
        const session = yield* mcpSessions.read(threadId);
        return session?.programMcps?.some((registration) => registration.profile === profile) ===
          true && (yield* programAllowsAgents(profile))
          ? session.providerSessionId
          : null;
      },
    ),
    programGrantEnded: Effect.fn("HostedBlenderAgents.programGrantEnded")(function* (grant) {
      yield* PubSub.publish(routeEnded, { grantEnded: grant });
    }),
    listenerPort,
    masterListenerPort,
    revocations: Stream.fromPubSub(revoked),
    sessionEnded: Effect.fn("HostedBlenderAgents.sessionEnded")(function* (threadId, session) {
      yield* PubSub.publish(revoked, { threadId, session });
      yield* PubSub.publish(routeEnded, {
        threadId,
        ...(session === undefined ? {} : { session }),
      });
    }),
    agentAccessEnded: Effect.fn("HostedBlenderAgents.agentAccessEnded")(
      function* (threadId, role, grant) {
        yield* PubSub.publish(routeEnded, { threadId, role, grant });
      },
    ),
    blenderMcpCapture: Effect.fn("HostedBlenderAgents.blenderMcpCapture")(function* (command) {
      const ready = readiness;
      return ready?.status === "ok" && ready.blenderMcp === command
        ? ready.blenderMcpCapture
        : null;
    }),
    routeEnds: PubSub.subscribe(routeEnded).pipe(Effect.map(Stream.fromSubscription)),
    agentsAllowed,
    programAllowsAgents,
    followSetup,
  });
});

export const layer = Layer.effect(HostedBlenderAgents, make);

/**
 * Feeds setup's readiness to the agents service; built beside the hosted Blender service. With
 * agents allowed, the user has opted in to T3 starting Blender, so a restart checks setup again
 * rather than leaving every session without the MCP until someone opens Settings.
 */
export const layerFollowSetup = Layer.effectDiscard(
  Effect.gen(function* () {
    const agents = yield* HostedBlenderAgents;
    const setup = yield* HostedBlenderSetup.HostedBlenderSetup;
    yield* agents.followSetup(setup.progress);
    if (yield* agents.agentsAllowed) yield* setup.ensureChecked.pipe(Effect.forkScoped);
  }),
);
