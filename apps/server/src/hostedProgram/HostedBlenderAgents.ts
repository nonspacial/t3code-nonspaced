import {
  BLENDER_PROFILE_ID,
  hostedProgramAllowsAgents,
  hostedProgramMcpPath,
  type HostedProgramProfile,
  type HostedProgramProfileId,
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
  encodeJson,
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
import * as Option from "effect/Option";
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
import { programMcpRegistration } from "../provider/hostedBlenderMcp.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as HostedBlenderSetup from "./HostedBlenderSetup.ts";
import { AgentProfiles, confirmedMcp } from "./profileRoute.ts";
import {
  captureError,
  discoveryValues,
  type ProgramMcpCaptured,
  type ProgramMcpCaptureError,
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
 * Another profile's program stopped being a thread's or a session's to reach: every server of
 * that profile matching each field given ends. A launch's end names its grant; a thread leaving
 * a shared program names the thread and role; a master opened anew by another session names the
 * session it was opened by.
 */
export interface ProgramAccessEnd {
  readonly profile: HostedProgramProfileId;
  readonly threadId?: ThreadId;
  readonly session?: string;
  readonly role?: HostedBlenderRole;
  readonly grant?: string;
}

/**
 * What `routeEnds` streams: one thread's ending, setup no longer vouching for the build whose
 * tools sessions were shown (`staleBuild`), or agents switched off for every thread (null).
 */
export type HostedBlenderRouteEnded =
  | HostedBlenderRouteEnd
  | { readonly staleBuild: BlenderMcpBuild }
  /** Another profile's program ended, and the grant its launch gave with it. */
  | { readonly programAccessEnded: ProgramAccessEnd }
  /** Agents were switched off for another profile, or its MCP command changed. */
  /** Agents were switched off for another profile, its MCP command changed, or it went away. */
  | {
      readonly profileEnded: HostedProgramProfileId;
      readonly why: "agentsOff" | "mcpChanged" | "removed";
    }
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
    readonly sessionLaunch: (
      threadId: ThreadId,
    ) => Effect.Effect<HostedBlenderMcpLaunch | undefined>;
    /**
     * At session start: the registered MCPs of every profile but Blender's (whose MCP comes with
     * `sessionLaunch`) that agents may use, whose MCP command the person confirmed.
     */
    readonly programMcps: Effect.Effect<ReadonlyArray<ProgramMcpRegistration>>;
    /**
     * Hosted programs are on here, so the session gets T3's `program_*` tools: to find and make
     * profiles before any exists or allows agents, and to be told why one refuses. Each launch and
     * control call checks its profile's own switch, confirmation and the thread's mode.
     */
    readonly hostedProgramsEnabled: Effect.Effect<boolean>;
    /**
     * The answers of a profile's MCP to `initialize` and its lists: the capture taken when it was
     * confirmed or tested, or when its confirmed command changed; taken now if its command, or the
     * program it runs, changed since, or if none was taken. An unconfirmed MCP never runs.
     */
    readonly programMcpCapture: (
      profile: HostedProgramProfile,
    ) => Effect.Effect<ProgramMcpCaptured, ProgramMcpCaptureError>;
    /** Takes the profile's capture again, as confirming it does and testing it will. */
    readonly captureProgramMcp: (
      profile: HostedProgramProfile,
    ) => Effect.Effect<ProgramMcpCaptured, ProgramMcpCaptureError>;
    /** A private `TMPDIR` for the profile's MCP servers. */
    readonly programMcpTmpDir: (
      profile: HostedProgramProfile,
    ) => Effect.Effect<string, ProgramMcpCaptureError>;
    /** The provider session holding the thread's MCP credential now, whatever it registered. */
    readonly threadMcpSession: (threadId: ThreadId) => Effect.Effect<string | null>;
    /**
     * What another profile's MCP runs as confirmed now: its command, variables, read-only tools
     * and the person's path for it; null for a profile gone or unconfirmed.
     */
    readonly programMcpRevision: (profile: HostedProgramProfileId) => Effect.Effect<string | null>;
    /** The provider session holding the thread's MCP of another profile, or null. */
    readonly programMcpSession: (
      threadId: ThreadId,
      profile: HostedProgramProfileId,
    ) => Effect.Effect<string | null>;
    /** Another profile's program ended, so whatever its launch granted ends too. */
    readonly programAccessEnded: (end: ProgramAccessEnd) => Effect.Effect<void>;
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
>()("t3/hostedProgram/HostedBlenderAgents") {}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const net = yield* NetService.NetService;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const profileStore = yield* AgentProfiles;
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

  /** Profiles other than Blender whose MCP the person confirmed. */
  const registrable = (profiles: ReadonlyArray<HostedProgramProfile>) =>
    profiles.filter(
      (profile) => profile.id !== BLENDER_PROFILE_ID && confirmedMcp(profile) !== undefined,
    );

  const programMcps = Effect.gen(function* () {
    const profiles = registrable(yield* profileStore.current);
    const allowed = yield* Effect.filter(profiles, (profile) => programAllowsAgents(profile.id));
    return allowed.map(programMcpRegistration);
  });

  const captures = new Map<HostedProgramProfileId, ProgramMcpCaptured>();
  const captureLock = yield* Semaphore.make(1);
  const processContext = yield* Effect.context<
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
  >();

  const programMcpTmpDir = Effect.fn("HostedBlenderAgents.programMcpTmpDir")(
    function* (profile: HostedProgramProfile) {
      const dir = path.join(stateRootOf(path, config.stateDir, profile.id), "mcp-tmp");
      yield* fileSystem.makeDirectory(dir, { recursive: true });
      yield* fileSystem.chmod(dir, 0o700);
      return dir;
    },
    (effect, profile) =>
      effect.pipe(
        Effect.mapError(() => captureError(profile, "its private temp folder could not be made")),
      ),
  );

  const mcpPathOf = (profile: HostedProgramProfileId) =>
    settings.getSettings.pipe(
      Effect.map((value) => hostedProgramMcpPath(value.hostedPrograms, profile)),
      Effect.orElseSucceed(() => ""),
    );

  const takeCapture = Effect.fn("HostedBlenderAgents.takeCapture")(
    function* (profile: HostedProgramProfile, again: boolean, forAgent: boolean) {
      // An agent's discovery that waited for the lock runs nothing once agents are switched off.
      if (forAgent && !(yield* programAllowsAgents(profile.id))) {
        return yield* captureError(profile, `the user switched off "Allow agents" for it`);
      }
      // A capture that waited its turn reads only the command confirmed now.
      const current = (yield* profileStore.current).find(
        (candidate) => candidate.id === profile.id,
      );
      if (
        current === undefined ||
        encodeJson(current.mcp ?? null) !== encodeJson(profile.mcp ?? null)
      ) {
        return yield* captureError(
          profile,
          current === undefined
            ? "its profile was removed"
            : "its MCP command changed while T3 waited to read it",
        );
      }
      const mcp = confirmedMcp(current);
      if (mcp === undefined) {
        return yield* captureError(
          profile,
          profile.mcp === undefined
            ? "its profile has no MCP command"
            : "the user hasn't confirmed its MCP command",
        );
      }
      const resolved = yield* resolveProgramMcp(profile, mcp, yield* mcpPathOf(profile.id));
      const known = captures.get(profile.id);
      if (!again && known?.key === resolved.key) return known;
      const tmpDir = yield* programMcpTmpDir(profile);
      const spawn = programMcpSpawn(resolved.command, environment, discoveryValues(tmpDir), tmpDir);
      const capture = yield* captureMcp({ ...spawn, build: resolved.build }).pipe(
        Effect.mapError((reason) => captureError(profile, reason)),
      );
      const captured = { ...resolved, capture };
      captures.set(profile.id, captured);
      // A server a session runs must be the command whose tools it was shown.
      if (known !== undefined && known.key !== captured.key) {
        yield* PubSub.publish(routeEnded, { profileEnded: profile.id, why: "mcpChanged" });
      }
      return captured;
    },
    (effect) => captureLock.withPermits(1)(effect),
    Effect.provideContext(processContext),
  );

  // Unreadable settings count as switched off.
  const hostedProgramsEnabled = settings.getSettings.pipe(
    Effect.map((value) => value.hostedPrograms.enabled),
    Effect.orElseSucceed(() => false),
  );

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
    function* (threadId) {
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

  /** A confirmed MCP's revision: everything that, changed, makes it another server. */
  const revisionOf = (mcp: NonNullable<HostedProgramProfile["mcp"]>, mcpPath: string) =>
    encodeJson([mcp.command, mcp.env ?? {}, mcpPath, mcp.readOnlyTools]);

  const programMcpRevision = Effect.fn("HostedBlenderAgents.programMcpRevision")(function* (
    id: HostedProgramProfileId,
  ) {
    const profile = (yield* profileStore.current).find((candidate) => candidate.id === id);
    const mcp = profile === undefined ? undefined : confirmedMcp(profile);
    return mcp === undefined ? null : revisionOf(mcp, yield* mcpPathOf(id));
  });

  /**
   * What each profile other than Blender was when last seen: its confirmed MCP command (with the
   * person's path for it) and whether agents may use it. Null until the first look, which is
   * the baseline: a profile confirmed before the server started is captured on first use.
   */
  let seen: ReadonlyMap<
    HostedProgramProfileId,
    {
      readonly profile: HostedProgramProfile;
      readonly mcp: string | null;
      readonly allowed: boolean;
    }
  > | null = null;
  const look = Effect.fnUntraced(function* () {
    const value = yield* settings.getSettings.pipe(Effect.option);
    const next = new Map(
      (yield* profileStore.current)
        .filter((profile) => profile.id !== BLENDER_PROFILE_ID && profile.mcp !== undefined)
        .map((profile) => {
          const mcp = confirmedMcp(profile);
          const mcpPath = Option.match(value, {
            onNone: () => "",
            onSome: (current) => hostedProgramMcpPath(current.hostedPrograms, profile.id),
          });
          return [
            profile.id,
            {
              profile,
              // The read-only tools too: a provider approves them as the session started.
              mcp: mcp === undefined ? null : revisionOf(mcp, mcpPath),
              allowed: Option.isSome(value) && hostedProgramAllowsAgents(value.value, profile.id),
            },
          ] as const;
        }),
    );
    const before = seen;
    seen = next;
    if (before === null) return;
    for (const [id, was] of before) {
      const now = next.get(id);
      // Gone, or no longer confirmed: its MCP never runs again until it is.
      if (now === undefined || (now.mcp === null && was.mcp !== null)) {
        captures.delete(id);
        yield* PubSub.publish(routeEnded, { profileEnded: id, why: "removed" });
      } else if (was.allowed && !now.allowed) {
        yield* PubSub.publish(routeEnded, { profileEnded: id, why: "agentsOff" });
      }
    }
    for (const [id, now] of next) {
      const was = before.get(id);
      if (now.mcp === null || now.mcp === (was?.mcp ?? null)) continue;
      // Confirmed now, or its confirmed command changed: servers on the old one end, and the
      // new one is captured as confirming it does.
      if (was?.mcp != null) {
        yield* PubSub.publish(routeEnded, { profileEnded: id, why: "mcpChanged" });
      }
      // Keyed by command and build, so one taken for the same command is kept.
      yield* takeCapture(now.profile, false, false).pipe(
        Effect.catch((error) => Effect.logWarning("Could not capture a profile's MCP", error)),
        Effect.forkScoped,
      );
    }
  });
  const settingsSeen = yield* settings.subscribeChanges;
  yield* Stream.merge(profileStore.changes, settingsSeen).pipe(
    Stream.runForEach(() => look()),
    Effect.forkScoped,
  );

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
    hostedProgramsEnabled,
    programMcpCapture: Effect.fn("HostedBlenderAgents.programMcpCapture")((profile) =>
      takeCapture(profile, false, true),
    ),
    captureProgramMcp: Effect.fn("HostedBlenderAgents.captureProgramMcp")((profile) =>
      takeCapture(profile, true, false),
    ),
    programMcpTmpDir,
    programMcpSession: Effect.fn("HostedBlenderAgents.programMcpSession")(
      function* (threadId, profile) {
        const session = yield* mcpSessions.read(threadId);
        return session?.programMcps?.some((registration) => registration.profile === profile) ===
          true &&
          (yield* programAllowsAgents(profile)) &&
          // A registration outlives a confirmation the person withdrew; it holds nothing then.
          (yield* programMcpRevision(profile)) !== null
          ? session.providerSessionId
          : null;
      },
    ),
    threadMcpSession: Effect.fn("HostedBlenderAgents.threadMcpSession")(function* (threadId) {
      return (yield* mcpSessions.read(threadId))?.providerSessionId ?? null;
    }),
    programMcpRevision,
    programAccessEnded: Effect.fn("HostedBlenderAgents.programAccessEnded")(function* (end) {
      yield* PubSub.publish(routeEnded, { programAccessEnded: end });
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
