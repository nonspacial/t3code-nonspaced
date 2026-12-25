import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import { BLENDER_PROFILE_ID, hostedProgramAllowsAgents } from "@t3tools/contracts/hostedProgram";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import { type AgentListenerState, awaitAgentListener } from "./agentListenerWait.ts";
import {
  GRANT_AGENT_LISTENER,
  hookSupports,
  type ProgramHook,
  STOP_AGENT_LISTENER,
} from "./controlHook.ts";
import * as HostedBlenderAgents from "./HostedBlenderAgents.ts";
import { ProgramAgentSettings } from "./ProgramAgentSettings.ts";
import type { AgentAccessEnded, HostedProgram } from "./HostedProgram.ts";
import { isSameAccountPeer } from "./loopbackPeer.ts";
import { forwardLoopbackPort } from "./portForward.ts";
import { type Instance, type KnownMaster, START_TIMEOUT } from "./programInstance.ts";

// Blender loads the file and the official add-on before its listener can come up.
const AGENT_LISTENER_TIMEOUT = Duration.sum(START_TIMEOUT, Duration.seconds(15));

/** A lost connection decides what the agent is told: nothing can save through it. */
const agentAccessEndedFor = (
  controlLost: boolean,
  ended: AgentAccessEnded | null,
): AgentAccessEnded | null => (controlLost ? "connectionLost" : ended);

/** What agent access needs from the service that runs the programs. */
export interface AgentAccessHost {
  readonly instances: ReadonlyMap<string, Instance>;
  readonly threadMasters: ReadonlyMap<string, KnownMaster>;
  readonly hookOf: (profile: Instance["profile"]) => ProgramHook;
  readonly masterOf: (threadId: ThreadId, profileId?: string) => KnownMaster | undefined;
  readonly instanceFor: (
    threadId: string,
    role: Instance["role"] | undefined,
    profileId?: string,
  ) => Instance | undefined;
  readonly quitAsked: (instance: Instance) => boolean;
  /** An agent used the program: a settle's close owed to it no longer runs. */
  readonly cancelOwedClose: (instance: Instance) => void;
  readonly publishNow: () => Effect.Effect<void>;
  /** An ended session's copy-back no longer holds the thread's master program open. */
  readonly agentHoldEnded: (known: KnownMaster) => Effect.Effect<void>;
}

/**
 * Agents' access to the programs a hook opens a listener for: a working program's listener, a
 * master's relays to each agent thread, the grants the MCP proxy checks, and their ending when
 * a setting or a session takes them back.
 */
export const makeAgentAccess = Effect.fn("ProgramAgentAccess.make")(function* (
  host: AgentAccessHost,
) {
  const {
    instances,
    threadMasters,
    hookOf,
    masterOf,
    instanceFor,
    quitAsked,
    cancelOwedClose,
    publishNow,
    agentHoldEnded,
  } = host;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settings = yield* ServerSettings.ServerSettingsService;
  const agents = yield* Effect.serviceOption(HostedBlenderAgents.HostedBlenderAgents);
  const agentSettings = yield* Effect.serviceOption(ProgramAgentSettings);
  const serviceScope = yield* Effect.scope;
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  // Each master relay gets an identity of its own, which ends with it.
  let relays = 0;

  const setAgentListener = Effect.fnUntraced(function* (
    instance: Instance,
    state: AgentListenerState,
  ) {
    instance.agentListener = state;
    // A master's agents are told it's ready only once their ports reach it.
    if (instance.role === "master") yield* syncForwards(instance);
    // A master's agents lose it with their relays; a working copy's with its listener.
    else if (state !== "ready" && state !== "starting" && Option.isSome(agents)) {
      yield* agents.value.agentAccessEnded(instance.threadId, "working", instance.launchId);
    }
    if (state !== "starting") yield* Deferred.succeed(instance.agentListenerSettled, undefined);
  });

  /**
   * A master's listener is reached only through the ports of the agent threads using it, each
   * open while that thread may copy back and the listener is ready.
   */
  const syncForwards = Effect.fn("HostedProgram.syncForwards")((instance: Instance) =>
    instance.forwardLock.withPermits(1)(
      Effect.gen(function* () {
        // Only the agent session that asked, while it is still the thread's, keeps its relay.
        for (const threadId of instance.agentThreads) {
          if (!(yield* sessionCurrent(threadId, instance.profile.id))) {
            instance.agentThreads.delete(threadId);
          }
        }
        const ready = instance.agentListener === "ready" && !instance.agentListenerRevoked;
        // A relay serves the session it was opened for; a newer one gets a fresh relay.
        for (const [threadId, relay] of instance.forwards) {
          const session = masterOf(threadId, instance.profile.id)?.agentSession ?? null;
          if (ready && instance.agentThreads.has(threadId) && relay.session === session) continue;
          instance.forwards.delete(threadId);
          yield* Scope.close(relay.scope, Exit.void);
        }
        if (!ready || Option.isNone(agents) || instance.mcpPort === null) return;
        for (const threadId of instance.agentThreads) {
          if (instance.forwards.has(threadId)) continue;
          const listenPort = yield* agents.value.masterListenerPort(threadId);
          if (listenPort === null) continue;
          const scope = yield* Scope.make();
          const id = `${instance.launchId}:relay-${++relays}`;
          yield* Scope.addFinalizer(scope, agents.value.agentAccessEnded(threadId, "master", id));
          const opened = yield* forwardLoopbackPort({
            listenPort,
            targetPort: instance.mcpPort,
            // As Blender's add-on checks its own clients: only this OS account's connections.
            accept: (socket) =>
              runPromise(
                isSameAccountPeer(socket).pipe(
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                ),
              ),
          }).pipe(Scope.provide(scope), Effect.isSuccess);
          const session = masterOf(threadId, instance.profile.id)?.agentSession ?? null;
          if (opened) instance.forwards.set(threadId, { scope, session, id, listenPort });
          else yield* Scope.close(scope, Exit.void);
        }
      }),
    ),
  );

  /**
   * Some agent session may reach another program's instance now: "Allow agents" is on for its
   * profile, and a thread holding it (its owner or a sharer, or a thread whose session opened the
   * master) has a session holding the profile's MCP.
   */
  const programAccessWanted = Effect.fnUntraced(function* (instance: Instance) {
    if (Option.isNone(agentSettings)) return false;
    const allowed = yield* settings.getSettings.pipe(
      Effect.map((value) => hostedProgramAllowsAgents(value, instance.profile.id)),
      Effect.orElseSucceed(() => false),
    );
    if (!allowed) return false;
    const holder = (threadId: ThreadId) =>
      agentSettings.value.programMcpSession(threadId, instance.profile.id);
    if (instance.role === "working") {
      for (const threadId of [instance.threadId, ...instance.sharers.keys()]) {
        if ((yield* holder(threadId)) !== null) return true;
      }
      return false;
    }
    for (const threadId of instance.masterThreads) {
      const session = masterOf(threadId, instance.profile.id)?.agentSession ?? null;
      if (session !== null && (yield* holder(threadId)) === session) return true;
    }
    return false;
  });

  /**
   * Another program's hook opens its own agent listener only while a live grant may reach it:
   * told on connecting, and again whenever the switch, a session or the threads holding it change.
   */
  const syncProgramAgentAccess = Effect.fnUntraced(function* (instance: Instance) {
    const control = instance.control;
    if (
      control === null ||
      instance.hook.ownsAgentListener ||
      !hookSupports(instance.profile, "agentAccess")
    ) {
      return;
    }
    const wanted = yield* programAccessWanted(instance);
    if (instance.programAgentAccess === wanted) return;
    instance.programAgentAccess = wanted;
    yield* control.write(wanted ? GRANT_AGENT_LISTENER : STOP_AGENT_LISTENER);
  });

  /** A thread or session stopped holding another program: the MCP servers it ran for it end. */
  const endProgramAccess = (
    instance: Instance,
    end: Omit<HostedBlenderAgents.ProgramAccessEnd, "profile">,
  ) =>
    instance.hook.ownsAgentListener || instance.mcpPort === null || Option.isNone(agents)
      ? Effect.void
      : agents.value.programAccessEnded({ profile: instance.profile.id, ...end });

  /** The agent session that asked for the thread's master in the program is still the thread's. */
  const sessionCurrent = Effect.fnUntraced(function* (threadId: ThreadId, profileId: string) {
    const session = masterOf(threadId, profileId)?.agentSession ?? null;
    if (session === null || Option.isNone(agents)) return false;
    return (yield* agents.value.currentSession(threadId)) === session;
  });

  /** Granted once Blender has shown it has the launch file open, and a master an agent too. */
  // Runs for every control line; it shares the instance's run span.
  const maybeGrant = Effect.fnUntraced(function* (instance: Instance) {
    if (
      instance.agentListenerGranted &&
      hookSupports(instance.profile, "agentAccess") &&
      !instance.agentListenerGrantSent &&
      !instance.agentListenerRevoked &&
      instance.openFile === instance.filePath &&
      (instance.role === "working" || instance.agentThreads.size > 0) &&
      instance.control
    ) {
      // A master listens only for an agent session still current; a stale one never starts it.
      if (instance.role === "master") {
        let current = false;
        for (const threadId of instance.agentThreads) {
          current ||= yield* sessionCurrent(threadId, instance.profile.id);
        }
        if (!current) return;
      }
      instance.agentListenerGrantSent = true;
      cancelOwedClose(instance);
      yield* instance.control.write(GRANT_AGENT_LISTENER);
    }
  });

  // Switching agents off, or the thread's session ending, closes the listener and every
  // connection to it. The pane keeps working.
  const revokeAgentListener = Effect.fnUntraced(function* (
    instance: Instance,
    reason: AgentAccessEnded = "revoked",
  ) {
    if (instance.agentListener === "off" || instance.agentListenerRevoked) return;
    instance.agentListenerRevoked = true;
    instance.agentAccessEnded = reason;
    yield* setAgentListener(instance, "off");
    if (instance.control && hookSupports(instance.profile, "agentAccess")) {
      yield* instance.control.write(STOP_AGENT_LISTENER);
    }
    if (instance.agentActing) {
      instance.agentActing = false;
      yield* publishNow();
    }
  });

  const agentListener: HostedProgram["Service"]["agentListener"] = Effect.fn(
    "HostedProgram.agentListener",
  )(function* (threadId, options) {
    const instance = instanceFor(threadId, options?.role, options?.profile ?? BLENDER_PROFILE_ID);
    if (instance === undefined) return null;
    const listener =
      options?.wait === false
        ? instance.agentListener
        : yield* awaitAgentListener({
            settled: Deferred.await(instance.agentListenerSettled).pipe(
              Effect.raceFirst(Deferred.await(instance.ended)),
            ),
            current: () => instance.agentListener,
            timeout: AGENT_LISTENER_TIMEOUT,
            revoke: revokeAgentListener(instance),
          });
    // A master's listener reaches this thread only through its own port.
    const state =
      instance.role === "working" || listener !== "ready"
        ? listener
        : !instance.agentThreads.has(threadId)
          ? "off"
          : instance.forwards.has(threadId)
            ? "ready"
            : "failed";
    return {
      state,
      ended: agentAccessEndedFor(
        instance.controlLost,
        instance.agentAccessEnded ??
          (instance.role === "master" && state === "off" ? "revoked" : null),
      ),
      openFile: instance.openFile,
      mcpVersion: instance.mcpVersion,
    };
  });

  const programGrant: HostedProgram["Service"]["programGrant"] = Effect.fn(
    "HostedProgram.programGrant",
  )(function* ({ threadId, role, profile, session }) {
    yield* Effect.annotateCurrentSpan({ threadId, role, profile });
    const held = () => {
      const instance = instanceFor(threadId, role, profile);
      return instance === undefined ||
        instance.profile.id !== profile ||
        instance.hook.ownsAgentListener ||
        instance.mcpPort === null ||
        quitAsked(instance) ||
        // A working program's agents are those of the threads holding it: its owner and sharers.
        (role === "working" && instance.threadId !== threadId && !instance.sharers.has(threadId)) ||
        // A shared master's, as Blender's relays: only the session that opened it for this thread.
        (role === "master" && masterOf(threadId, profile)?.agentSession !== session)
        ? undefined
        : instance;
    };
    const before = held();
    if (before === undefined) return { _tag: "none" } as const;
    // A session that started since the last sync may hold the MCP now.
    yield* syncProgramAgentAccess(before);
    // A leave, release or quit while that ran takes the grant with it.
    const instance = held();
    const port = instance?.mcpPort ?? null;
    if (instance === undefined || instance !== before || port === null) {
      return { _tag: "none" } as const;
    }
    const open = instance.openFile ?? (instance.filePath === "" ? null : instance.filePath);
    const folderProject = instance.profile.project.kind === "folder";
    const file = folderProject ? "" : (open ?? "");
    return {
      _tag: "granted",
      grant: instance.launchId,
      port,
      values: {
        port,
        instanceId: instance.instanceId,
        file,
        folder: folderProject ? instance.filePath : file === "" ? "" : path.dirname(file),
      },
    } as const;
  });

  const agentGrant: HostedProgram["Service"]["agentGrant"] = Effect.fn("HostedProgram.agentGrant")(
    function* ({ threadId, role, session, profile }) {
      const instance = instanceFor(threadId, role, profile);
      const live =
        instance !== undefined &&
        instance.agentListener === "ready" &&
        !instance.agentListenerRevoked &&
        instance.mcpPort !== null;
      // Only the thread whose launch listens; another sharing the program has no grant.
      if (live && instance.role === "working" && instance.threadId === threadId) {
        cancelOwedClose(instance);
        return { _tag: "granted", grant: instance.launchId, port: instance.mcpPort! } as const;
      }
      // A master is reached only through the relay opened for this very session.
      const relay = live ? instance.forwards.get(threadId) : undefined;
      if (relay !== undefined && relay.session === session) {
        if (instance !== undefined) cancelOwedClose(instance);
        return { _tag: "granted", grant: relay.id, port: relay.listenPort } as const;
      }
      return {
        _tag: "none",
        relativePath: instance?.relativePath ?? null,
        listener: yield* agentListener(threadId, {
          wait: false,
          role,
          ...(profile === undefined ? {} : { profile }),
        }),
      } as const;
    },
  );

  if (Option.isSome(agents)) {
    yield* agents.value.revocations.pipe(
      Stream.runForEach((revocation) =>
        Effect.gen(function* () {
          // Only what the ended session was granted: a newer session keeps its own.
          const ended = (session: string | null | undefined) =>
            revocation === null ||
            revocation.session === undefined ||
            session === undefined ||
            session === revocation.session;
          const forThread = (threadId: ThreadId) =>
            revocation === null || threadId === revocation.threadId;
          // An ended session's request is forgotten wherever it waits: desktop, stopped or joined.
          // Blender's switch (null) is for its own listeners; another program's grants end on
          // its own.
          const released: Array<KnownMaster> = [];
          for (const known of threadMasters.values()) {
            if (revocation === null && !hookOf(known.profile).ownsAgentListener) continue;
            if (forThread(known.threadId) && ended(known.agentSession)) {
              if (known.agentSession !== null) released.push(known);
              known.agentSession = null;
            }
          }
          yield* Effect.forEach(
            [...instances.values()],
            (instance) => {
              if (revocation === null) return revokeAgentListener(instance);
              // A working copy's grant lasts for its launch, as a master's does: the ended
              // session loses its own Blender Lab server, and the thread's next session reaches
              // the same Blender through a new one.
              if (instance.role === "working") return Effect.void;
              // One thread's access to a shared master ends, its relay at once; others keep theirs.
              // A relay opened for the ended session closes even when a newer grant is recorded;
              // the sync then opens a fresh one for that grant.
              const known = masterOf(revocation.threadId, instance.profile.id);
              const relay = instance.forwards.get(revocation.threadId);
              const stale = relay !== undefined && ended(relay.session);
              if (known?.agentSession == null) instance.agentThreads.delete(revocation.threadId);
              if (stale) instance.forwards.delete(revocation.threadId);
              return (stale ? Scope.close(relay.scope, Exit.void) : Effect.void).pipe(
                Effect.andThen(syncForwards(instance)),
              );
            },
            { discard: true },
          );
          // Another program's own listener closes once no session may reach it.
          yield* Effect.forEach([...instances.values()], syncProgramAgentAccess, {
            discard: true,
          });
          // A copy-back the agent never closed ends with its session; a master quitting waits
          // in its own queue, never holding up the next revocation.
          yield* Effect.forEach(
            released,
            (known) => agentHoldEnded(known).pipe(Effect.forkIn(serviceScope)),
            { discard: true },
          );
        }),
      ),
      Effect.forkIn(serviceScope),
    );
  }

  return {
    setAgentListener,
    syncForwards,
    syncProgramAgentAccess,
    endProgramAccess,
    sessionCurrent,
    maybeGrant,
    revokeAgentListener,
    agentListener,
    programGrant,
    agentGrant,
  };
});
