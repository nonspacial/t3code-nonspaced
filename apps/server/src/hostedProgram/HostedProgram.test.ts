// oxlint-disable effecttsgo/node-builtin-import -- the real-Blender fixture probes the host and reads Blender's /proc entries.
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import { EnvironmentId, EventId, ThreadId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  HostedBlenderError,
  HostedBlenderSetupError,
  type HostedBlenderHeldList,
  type HostedBlenderRunningList,
  type HostedBlenderThreadState,
  type HostedBlenderHeldBehind,
} from "@t3tools/contracts/hostedBlender";
import {
  type HostedProgramProfile,
  type HostedProgramProfileId,
} from "@t3tools/contracts/hostedProgram";
import { type HostedProgramInputAction } from "@t3tools/contracts/hostedProgramMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as References from "effect/References";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as PersistenceFixtures from "../../testkit/PersistenceFixtures.ts";
import * as BlendFileWatcher from "../blend/BlendFileWatcher.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { HOSTED_STARTUP_GATE_SOURCE } from "./agentGuard.ts";
import { startAgentWorkingCopy } from "./agentWorkingCopy.ts";
import { runningOf } from "./profileRoute.ts";
import { BLENDER_PROFILE } from "./blenderProfile.ts";
import { FREECAD_PROFILE } from "./freecadProfile.ts";
import {
  aclLoader,
  createWorkingCopy,
  threadTag,
  WorkingCopyRecord,
  workingCopyName,
} from "./workingCopies.ts";
import { CONTROL_ADDON_SOURCE } from "./controlAddon.ts";
import * as DesktopBlender from "./DesktopBlender.ts";
import { readFileRevision } from "../assets/MediaFile.ts";
import { AfterBackupCopy } from "./ProgramWorkingCopies.ts";
import { FAKECAD_WITH_MCP } from "./fixtures/fakeProgramMcp.ts";
import * as BlenderHook from "./blenderHook.ts";
import * as HostedProgram from "./HostedProgram.ts";
import * as HostedBlenderAgents from "./HostedBlenderAgents.ts";
import * as ProgramAgentSettings from "./ProgramAgentSettings.ts";
import * as ProgramMcpProxy from "./ProgramMcpProxy.ts";
import { AgentProfiles, fixedProfiles, ShippedProfiles } from "./profileRoute.ts";
import * as HostedProgramProfiles from "./HostedProgramProfiles.ts";
import * as ProgramTestMarks from "./ProgramTestMarks.ts";
import { TOUCHDESIGNER_PROFILE } from "./touchDesignerProfile.ts";
import * as ProgramAgents from "./ProgramAgents.ts";
import * as ProgramBudgets from "./ProgramBudgets.ts";
import { blenderStatuses } from "./ProgramAgents.ts";
import { openAgentMaster } from "./agentMaster.ts";
import type { HelperCommand } from "./HelperProtocol.ts";
import { AgentPresses } from "./programInput.ts";
import * as HiddenDisplayBinary from "./HiddenDisplayBinary.ts";
import * as HostedBlenderSetup from "./HostedBlenderSetup.ts";
import * as LoopbackPeer from "./loopbackPeer.ts";

const threadId = ThreadId.make("thread-hosted-blender");
const otherThreadId = ThreadId.make("thread-same-workspace");

interface AccessEnd {
  readonly threadId: ThreadId;
  readonly role: HostedBlenderAgents.HostedBlenderRole;
  readonly grant: string;
}

interface Host {
  readonly helper?: string | null;
  /** What setup reports; by default ready with `helper` and the first Blender on PATH. */
  readonly readiness?: HostedBlenderSetup.HostedBlenderReadiness;
  readonly env: NodeJS.ProcessEnv;
  readonly workspaceRoot: string;
  /** The other thread's worktree, when it isn't `workspaceRoot`. */
  readonly otherWorkspaceRoot?: string;
  readonly baseDir: string;
  /** Runs before each thread lookup, so a test can hold `open` mid-validation. */
  readonly beforeThreadLookup?: () => Effect.Effect<void>;
  readonly runtimeMode?: RuntimeMode;
  readonly interactionMode?: "default" | "plan";
  /** What setup reports after its first readiness, as Settings changes it. */
  readonly readinessChanges?: Stream.Stream<HostedBlenderSetup.HostedBlenderReadiness>;
  /**
   * Agent sessions ending, as the provider's session manager ends them (`session` names the one
   * that ended), or null for "Allow agents" switched off in Settings.
   */
  readonly revocations?: Stream.Stream<HostedBlenderAgents.HostedBlenderRevocation | null>;
  /** Each revocation, once the service has handled it and asks for the next. */
  readonly revocationsHandled?: Queue.Queue<HostedBlenderAgents.HostedBlenderRevocation | null>;
  /** Each role's agent access ending, as the agents service streams it. */
  readonly accessEnded?: Queue.Queue<AccessEnd>;
  /** Each thread's `blender-master` port, held by its agent session. */
  readonly masterPorts?: ReadonlyMap<ThreadId, number>;
  /** Runs before a master's relay looks up a thread's port, to make that bookkeeping slow. */
  readonly beforeMasterPort?: () => Effect.Effect<void>;
  /** Told each private port the agents service reserves for a master's own listener. */
  readonly privatePorts?: Array<number>;
  /** "Allow agents to start hosted Blenders"; on by default. */
  readonly agentsAllowed?: boolean;
  /** Threads whose agent session has ended since it asked. */
  readonly endedSessions?: ReadonlySet<ThreadId>;
  /** Each thread's current agent session; "session-1" when unnamed. */
  readonly sessions?: ReadonlyMap<ThreadId, string>;
  /** The thread's session started without the hosted Blender MCP; it has it by default. */
  readonly noBlenderMcp?: boolean;
  /** The user's desktop Blender, as T3 reaches it; none by default. */
  readonly desktop?: DesktopBlender.DesktopBlender["Service"];
  /** The TCP tables a master's relay reads its clients' accounts from; the kernel's by default. */
  readonly tcpTables?: ReadonlyArray<string>;
  /** Runs after each settings read; a test holds one there. */
  readonly afterSettingsRead?: Effect.Effect<void>;
  /** Holds back T3's words to the add-on. */
  readonly heldWords?: (word: "connected" | "viewportShown") => Effect.Effect<void>;
  /** The thread is active rather than settled; threads are settled unless a test says. */
  readonly threadSettled?: boolean;
  /** The other profiles whose MCP each thread's session was given at its start. */
  readonly programMcps?: ReadonlyArray<HostedProgramProfileId>;
  /** Runs before each lookup of the session holding another profile's MCP. */
  readonly beforeProgramMcpSession?: () => Effect.Effect<void>;
  /** Told each profile whose "Allow agents" is read, as it is read. */
  readonly allowChecks?: Queue.Queue<string>;
  /** Each time another program stops being a thread's or a session's to reach. */
  readonly programAccessEnds?: Array<HostedBlenderAgents.ProgramAccessEnd>;
  readonly threadArchived?: boolean;
  /** Holds a working copy's hold between copying it out and removing it from the project. */
  readonly holdGate?: (copyPath: string) => Effect.Effect<void>;
  /** The files the service sees, such as T3's state on another drive: `otherDrive`. */
  readonly fileSystem?: (base: FileSystem.FileSystem) => FileSystem.FileSystem;
  /** How long a program without a hook gets to answer a close, and the rest; shortened. */
  readonly hooklessTimings?: HostedProgram.HooklessTimings;
  /** Where passed tests go, as the server's tested marks take them. */
  readonly programTested?: (test: HostedProgram.ProgramTest) => Effect.Effect<void>;
  /** Holds a launch before it writes the helper's pid into its launch record. */
  readonly launchRecordGate?: () => Effect.Effect<void>;
  /**
   * Memory and GPU budgets: by default ones that always fit and report a fixed use, as the
   * server's own always sample; `null` for none at all.
   */
  readonly budgets?: ProgramBudgets.ProgramBudgets["Service"] | null;
  /** Settings the server starts with, beside hosted programs switched on. */
  readonly settings?: Parameters<typeof ServerSettings.ServerSettingsService.layerTest>[0];
}

const systemError = (method: string, path: string, code: string) =>
  PlatformError.systemError({
    _tag: "Unknown",
    module: "FileSystem",
    method,
    pathOrDescriptor: path,
    syscall: method,
    cause: Object.assign(new Error(code), { code }),
  });

/**
 * T3's state on another drive than the project, as on most machines: a rename between them fails
 * as the kernel's does, and `afterCopy` runs as each copy into the state finishes.
 */
const otherDrive =
  (afterCopy: (from: string) => Effect.Effect<void, PlatformError.PlatformError>) =>
  (base: FileSystem.FileSystem): FileSystem.FileSystem => ({
    ...base,
    rename: (from, to) =>
      /\/(held-)?working-copies\//.test(to) && !/\/(held-)?working-copies\//.test(from)
        ? Effect.fail(systemError("rename", from, "EXDEV"))
        : base.rename(from, to),
    copyFile: (from, to) =>
      base
        .copyFile(from, to)
        .pipe(Effect.andThen(to.includes("/working-copies/") ? afterCopy(from) : Effect.void)),
  });

const blenderOnPath = (env: NodeJS.ProcessEnv) =>
  (env.PATH ?? "")
    .split(NodePath.delimiter)
    .filter(Boolean)
    .map((dir) => NodePath.join(dir, "blender"))
    .find((candidate) => NodeFS.existsSync(candidate));

const readinessFor = (host: Host): HostedBlenderSetup.HostedBlenderReadiness => {
  if (host.readiness) return host.readiness;
  const blender = blenderOnPath(host.env);
  return host.helper == null || blender === undefined
    ? { status: "notSetUp", missing: ["helper"] }
    : { status: "ok", helper: host.helper, blender, blenderMcp: null, blenderMcpCapture: null };
};

/** Test settings whose writes reach `subscribeChanges`, which `layerTest` never streams. */
const changingSettings = (
  afterRead: Effect.Effect<void> = Effect.void,
  initial?: Parameters<typeof ServerSettings.ServerSettingsService.layerTest>[0],
) =>
  Layer.effect(
    ServerSettings.ServerSettingsService,
    Effect.gen(function* () {
      const base = yield* ServerSettings.ServerSettingsService;
      const changes = yield* PubSub.unbounded<Effect.Success<typeof base.getSettings>>();
      return {
        ...base,
        // A read can be held after it has read, so what it read goes stale meanwhile.
        getSettings: base.getSettings.pipe(Effect.tap(() => afterRead)),
        updateSettings: (patch) =>
          base.updateSettings(patch).pipe(Effect.tap((next) => PubSub.publish(changes, next))),
        subscribeChanges: Effect.map(PubSub.subscribe(changes), Stream.fromSubscription),
      };
    }),
  ).pipe(Layer.provide(ServerSettings.ServerSettingsService.layerTest(initial)));

/** Hosted programs switched on, with Blender's "Allow agents" as the host says. */
const settingsFor = (host: Host) => {
  const given = host.settings?.hostedPrograms;
  return {
    ...host.settings,
    hostedPrograms: {
      enabled: true,
      ...given,
      programs: {
        [BLENDER_PROFILE.id]: { allowAgents: host.agentsAllowed ?? true },
        ...given?.programs,
      },
    },
  } as Parameters<typeof ServerSettings.ServerSettingsService.layerTest>[0];
};

/**
 * A fixed-answer double of the budgets: a machine with room for every program, each using 64 MB
 * from its start, as the real budgets sample from /proc and the GPU. Tests of the budgets
 * themselves give `fakeBudgets` instead.
 */
const roomyBudgets = ProgramBudgets.ProgramBudgets.of({
  budgetOf: () => Effect.succeed({ memoryBytes: 1024 ** 3, gpuMemoryBytes: 0, measured: false }),
  reserve: () => Effect.undefined,
  unreserve: () => Effect.void,
  admit: () => Effect.succeed("admitted" as const),
  waiting: () => undefined,
  cancel: () => Effect.succeed(false),
  track: (program) => program.onSample({ memoryBytes: 64 * 1024 ** 2 }),
  report: (profiles) =>
    Effect.succeed({
      budgets: false,
      gpus: [],
      profiles: profiles.map((profile) => ({
        profile: profile.id,
        memoryBytes: 1024 ** 3,
        gpuMemoryBytes: 0,
        measured: false,
      })),
    }),
  uses: Effect.succeed([]),
});

const EPOCH = DateTime.makeUnsafe(0);

/** One of the tests' two threads, as the orchestrator's projections hold it. */
const threadRow = (host: Host, id: ThreadId) =>
  PersistenceFixtures.makeThread(id, EPOCH, {
    projectId: ProjectId.make("project"),
    title: id === threadId ? "Hero pass" : "Other pass",
    worktreePath:
      id === otherThreadId ? (host.otherWorkspaceRoot ?? host.workspaceRoot) : host.workspaceRoot,
    runtimeMode: host.runtimeMode ?? "approval-required",
    interactionMode: host.interactionMode ?? "default",
    settledOverride:
      host.threadSettled === false || host.threadArchived === true ? "active" : "settled",
    archivedAt: host.threadArchived === true ? EPOCH : null,
  });

/** Settles, reactivates or archives a thread, as the orchestrator records it. */
const updateThread = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  id: ThreadId,
  change: { readonly settled?: boolean; readonly archived?: boolean },
) =>
  Effect.gen(function* () {
    const thread = yield* projections.getThread(id);
    const archived = change.archived ?? thread.archivedAt !== null;
    const settled = change.settled ?? thread.settledOverride === "settled";
    yield* projections.apply({
      id: EventId.make(`test-thread-${NodeCrypto.randomUUID()}`),
      type:
        change.archived !== undefined
          ? archived
            ? "thread.archived"
            : "thread.unarchived"
          : settled
            ? "thread.settled"
            : "thread.unsettled",
      threadId: id,
      occurredAt: EPOCH,
      payload: {
        ...thread,
        archivedAt: archived ? EPOCH : null,
        settledOverride: settled && !archived ? "settled" : "active",
      },
    });
  }).pipe(Effect.orDie);

/**
 * T3's own threads and projects, as a shared layer: the orchestration graph over in-memory SQLite,
 * built once for each top-level block. Its migration logs are left out.
 */
const support = McpToolkitSupport.makeMcpTestBaseLayer({ name: "hosted-program" }).pipe(
  Layer.provide(Layer.succeed(References.MinimumLogLevel, "Warn")),
);

/**
 * A block of tests sharing one `support`, on live services: inside it `it.effect` runs on the
 * wall clock, since most tests run real processes under their own timeouts. A test on the test
 * clock says so with `onTestClock`.
 */
const liveShared = it.layer(support, { excludeTestServices: true });

/** Puts a test in a `liveShared` block on the test clock, as `it.effect` is elsewhere. */
const onTestClock = Effect.provide(TestClock.layer());

/**
 * The tests' two threads, written afresh into the shared threads for each server a test starts;
 * a lookup runs `beforeThreadLookup` first.
 */
const layerThreads = (host: Host) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      for (const id of [threadId, otherThreadId]) {
        yield* projections.apply(
          PersistenceFixtures.threadCreatedEvent(
            `test-thread-${NodeCrypto.randomUUID()}`,
            threadRow(host, id),
          ),
        );
      }
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const before = host.beforeThreadLookup;
      return Context.make(
        ThreadManagementService.ThreadManagementService,
        before === undefined
          ? threads
          : ThreadManagementService.ThreadManagementService.of({
              ...threads,
              getThreadShell: (id) =>
                Effect.suspend(before).pipe(Effect.andThen(threads.getThreadShell(id))),
            }),
      ).pipe(
        Context.add(ProjectService.ProjectService, yield* ProjectService.ProjectService),
        Context.add(ProjectionStore.ProjectionStoreV2, projections),
      );
    }).pipe(Effect.orDie),
  );

/** A thread's agent session as its provider registers it at the start: Blender's MCP and others. */
const sessionConfig = (
  host: Pick<Host, "noBlenderMcp" | "programMcps">,
  id: ThreadId,
  masterPort: number,
  providerSessionId: string,
): McpProviderSessionConfig => ({
  environmentId: EnvironmentId.make("env-local"),
  threadId: id,
  providerSessionId,
  providerInstanceId: ProviderInstanceId.make("codex"),
  endpoint: "http://127.0.0.1/mcp",
  authorizationHeader: "Bearer test",
  browserToolsAvailable: false,
  ...(host.noBlenderMcp === true
    ? {}
    : {
        hostedBlender: { command: "blender-mcp", blenderPath: "blender", masterPort, tmpDir: "" },
      }),
  ...(host.programMcps === undefined
    ? {}
    : { programMcps: host.programMcps.map((profile) => ({ profile, readOnlyTools: [] })) }),
});

/**
 * What agents reach programs through: the sessions providers register, "Allow agents" and the
 * MCP each session holds, as the server's own services keep them. Each revocation ends a session
 * as the provider's session manager does, or switches "Allow agents" off.
 */
const layerAgentSessions = (host: Host) => {
  const before = host.beforeMasterPort;
  const reserved = host.privatePorts;
  const handled = host.revocationsHandled;
  const agents =
    before === undefined && reserved === undefined && handled === undefined
      ? HostedBlenderAgents.layer
      : Layer.effect(
          HostedBlenderAgents.HostedBlenderAgents,
          Effect.map(HostedBlenderAgents.HostedBlenderAgents, (real) =>
            HostedBlenderAgents.HostedBlenderAgents.of({
              ...real,
              revocations:
                handled === undefined
                  ? real.revocations
                  : real.revocations.pipe(
                      Stream.flatMap((revocation) =>
                        Stream.make(revocation).pipe(
                          Stream.concat(
                            Stream.fromEffect(Queue.offer(handled, revocation)).pipe(Stream.drain),
                          ),
                        ),
                      ),
                    ),
              masterListenerPort: (id) =>
                (before === undefined ? Effect.void : Effect.suspend(before)).pipe(
                  Effect.andThen(real.masterListenerPort(id)),
                ),
              reservePrivatePort: real.reservePrivatePort.pipe(
                Effect.tap((port) => Effect.sync(() => reserved?.push(port))),
              ),
            }),
          ),
        ).pipe(Layer.provide(HostedBlenderAgents.layer));
  const lookup = host.beforeProgramMcpSession;
  const checks = host.allowChecks;
  const agentSettings =
    lookup === undefined && checks === undefined
      ? ProgramAgentSettings.layer
      : Layer.effect(
          ProgramAgentSettings.ProgramAgentSettings,
          Effect.map(ProgramAgentSettings.ProgramAgentSettings, (real) =>
            ProgramAgentSettings.ProgramAgentSettings.of({
              ...real,
              programAllowsAgents: (profile) =>
                (checks === undefined ? Effect.void : Queue.offer(checks, profile)).pipe(
                  Effect.andThen(real.programAllowsAgents(profile)),
                ),
              programMcpSession: (id, profile) =>
                (lookup === undefined ? Effect.void : Effect.suspend(lookup)).pipe(
                  Effect.andThen(real.programMcpSession(id, profile)),
                ),
            }),
          ),
        ).pipe(Layer.provide(ProgramAgentSettings.layer));
  const follow = Layer.effectDiscard(
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const agentsService = yield* HostedBlenderAgents.HostedBlenderAgents;
      const settings = yield* ServerSettings.ServerSettingsService;
      const net = yield* NetService.NetService;
      for (const id of [threadId, otherThreadId]) {
        if (host.endedSessions?.has(id) === true) continue;
        const masterPort = host.masterPorts?.get(id) ?? (yield* net.reserveLoopbackPort());
        yield* sessions.set(
          sessionConfig(host, id, masterPort, host.sessions?.get(id) ?? "session-1"),
        );
      }
      const ends = yield* agentsService.routeEnds;
      yield* ends.pipe(
        Stream.runForEach((end) =>
          Effect.sync(() => {
            if (end === null) return;
            if ("programAccessEnded" in end) host.programAccessEnds?.push(end.programAccessEnded);
          }).pipe(
            Effect.andThen(
              end !== null &&
                "role" in end &&
                end.role !== undefined &&
                end.grant !== undefined &&
                host.accessEnded !== undefined
                ? Queue.offer(host.accessEnded, {
                    threadId: end.threadId,
                    role: end.role,
                    grant: end.grant,
                  })
                : Effect.void,
            ),
          ),
        ),
        Effect.forkScoped,
      );
      yield* (host.revocations ?? Stream.empty).pipe(
        Stream.runForEach((revocation) =>
          revocation === null
            ? settings
                .updateSettings({
                  hostedPrograms: { programs: { [BLENDER_PROFILE.id]: { allowAgents: false } } },
                })
                .pipe(Effect.orDie)
            : Effect.gen(function* () {
                const current = yield* sessions.read(revocation.threadId);
                if (
                  revocation.session === undefined ||
                  current?.providerSessionId === revocation.session
                ) {
                  yield* sessions.clear(revocation.threadId);
                }
                yield* agentsService.sessionEnded(revocation.threadId, revocation.session);
              }),
        ),
        Effect.forkScoped,
      );
    }),
  );
  return follow.pipe(
    Layer.provideMerge(agents.pipe(Layer.provideMerge(agentSettings))),
    Layer.provideMerge(McpProviderSessions.layer),
    Layer.provide(NetService.layer),
  );
};

const layerFor = (host: Host) =>
  HostedProgram.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        // A fixed-answer double of setup: its readiness is what this machine has, which each test
        // scripts (`readiness`, then `readinessChanges` as Settings would change it). The real
        // setup reads it by running the helper, Blender and labwc's checks.
        Layer.succeed(
          HostedBlenderSetup.HostedBlenderSetup,
          HostedBlenderSetup.HostedBlenderSetup.of({
            state: Stream.never,
            check: Effect.void,
            ensureChecked: Effect.void,
            ensureCheckedForOpen: Effect.void,
            installWithAgent: Effect.fail(
              new HostedBlenderSetupError({ reason: "nothingToInstall" }),
            ),
            readiness: Stream.concat(
              Stream.succeed(readinessFor(host)),
              host.readinessChanges ?? Stream.never,
            ),
            progress: Stream.never,
          }),
        ),
        host.desktop === undefined
          ? Layer.empty
          : Layer.succeed(DesktopBlender.DesktopBlender, host.desktop),
        WorkspacePaths.layer,
        BlendFileWatcher.layer,
      ),
    ),
    // Kept in the built context, so a test can end a session or switch settings as T3 would.
    Layer.provideMerge(layerAgentSessions(host)),
    Layer.provideMerge(changingSettings(host.afterSettingsRead, settingsFor(host))),
    Layer.provideMerge(
      host.budgets === null
        ? Layer.empty
        : Layer.succeed(ProgramBudgets.ProgramBudgets, host.budgets ?? roomyBudgets),
    ),
    Layer.provideMerge(layerThreads(host)),
    Layer.provide(
      Layer.mergeAll(NetService.layer, ServerConfig.layerTest(host.workspaceRoot, host.baseDir)),
    ),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(HostProcess.Platform, "linux"),
        host.tcpTables === undefined
          ? Layer.empty
          : Layer.succeed(LoopbackPeer.LoopbackTcpTables, host.tcpTables),
        host.heldWords === undefined
          ? Layer.empty
          : Layer.succeed(BlenderHook.HeldWords, host.heldWords),
        host.holdGate === undefined
          ? Layer.empty
          : Layer.succeed(HostedProgram.HoldGate, host.holdGate),
        host.hooklessTimings === undefined
          ? Layer.empty
          : Layer.succeed(HostedProgram.HooklessTimings, host.hooklessTimings),
        host.programTested === undefined
          ? Layer.empty
          : Layer.succeed(HostedProgram.ProgramTested, host.programTested),
        host.launchRecordGate === undefined
          ? Layer.empty
          : Layer.succeed(HostedProgram.LaunchRecordGate, host.launchRecordGate),
        // A fixed-answer double of where the helper is on disk: the stand-in's path, or the real
        // service's own "not found" when a test has none. The real one looks in the build's and
        // the checkout's own folders, which may hold a real helper.
        Layer.succeed(
          HiddenDisplayBinary.HiddenDisplayBinary,
          HiddenDisplayBinary.HiddenDisplayBinary.of({
            resolve:
              host.helper == null
                ? Effect.fail(
                    new HiddenDisplayBinary.HiddenDisplayBinaryNotFound({ candidates: [] }),
                  )
                : Effect.succeed(host.helper),
          }),
        ),
        Layer.succeed(HostProcess.Environment, host.env),
        Layer.succeed(HostProcess.HomeDirectory, host.baseDir),
      ),
    ),
    Layer.provide(
      ((wrap) =>
        wrap === undefined
          ? Layer.empty
          : Layer.effect(
              FileSystem.FileSystem,
              Effect.gen(function* () {
                return wrap(yield* FileSystem.FileSystem);
              }),
            ))(host.fileSystem),
    ),
    Layer.provideMerge(NodeServices.layer),
  );

/** The layer lives as long as the test's scope, as it does for the server's lifetime. */
const serviceFor = (layer: ReturnType<typeof layerFor>) =>
  Layer.build(layer).pipe(
    Effect.map((context) => Context.get(context, HostedProgram.HostedProgram)),
  );

/** The service, and the threads and agent sessions it reads, which a test changes as T3 does. */
const servicesFor = (layer: ReturnType<typeof layerFor>) =>
  Layer.build(layer).pipe(
    Effect.map((context) => ({
      service: Context.get(context, HostedProgram.HostedProgram),
      /** Settles, reactivates or archives a thread, as the orchestrator records it. */
      thread: (id: ThreadId, change: Parameters<typeof updateThread>[2]) =>
        updateThread(Context.get(context, ProjectionStore.ProjectionStoreV2), id, change),
      sessions: Context.get(context, McpProviderSessions.McpProviderSessions),
      agents: Context.get(context, HostedBlenderAgents.HostedBlenderAgents),
      /**
       * The thread's next agent session starting, as its provider registers it with the MCP its
       * last one held (Blender's, relayed to `masterPort`, when it had none), or null for none.
       */
      session: (id: ThreadId, providerSessionId: string | null, masterPort = 0) => {
        const sessions = Context.get(context, McpProviderSessions.McpProviderSessions);
        return providerSessionId === null
          ? sessions.clear(id)
          : sessions
              .read(id)
              .pipe(
                Effect.flatMap((current) =>
                  sessions.set(
                    current === undefined
                      ? sessionConfig({}, id, masterPort, providerSessionId)
                      : { ...current, providerSessionId },
                  ),
                ),
              );
      },
      /** Everything the server built, for an agent's tool run beside the service. */
      context,
    })),
  );

/** The copies each service has made for `madeCopy`, by path. */
const madeCopies = new WeakMap<object, Set<string>>();

/**
 * Records the file a test put at a working copy's place as T3's copy: the service makes its copy
 * from the master, then the test's own file (by inode, as a link or a symlink) takes its place,
 * as the program's saves or the person would. Asked again, it only waits on the copy's lock.
 */
const madeCopy = (
  service: HostedProgram.HostedProgram["Service"],
  input: {
    readonly threadId: ThreadId;
    readonly master: string;
    readonly path: string;
    readonly relativePath: string;
  },
) =>
  Effect.gen(function* () {
    const made = madeCopies.get(service) ?? new Set<string>();
    madeCopies.set(service, made);
    if (made.has(input.path)) {
      yield* service.makeWorkingCopy({ ...input, profile: BLENDER_PROFILE });
      return;
    }
    made.add(input.path);
    const aside = `${input.path}.test-aside`;
    const placed = NodeFS.existsSync(input.path) || isSymlink(input.path);
    if (placed) NodeFS.renameSync(input.path, aside);
    yield* service.makeWorkingCopy({ ...input, profile: BLENDER_PROFILE });
    if (placed) NodeFS.renameSync(aside, input.path);
  }).pipe(Effect.orDie);

const isSymlink = (file: string) => {
  try {
    return NodeFS.lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
};

const tempDir = (prefix: string) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), `t3-hosted-blender-${prefix}-`)),
    ),
    (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
  );

const firstState = (service: HostedProgram.HostedProgram["Service"]) =>
  service
    .threadState(threadId)
    .pipe(
      Stream.runHead,
      Effect.map(Option.getOrThrow),
      Effect.map(shownProgram),
      Effect.map(card),
    );

/**
 * The one program a thread shows, for tests of a single program: Blender's state, or the only
 * other program's entry while Blender has nothing to show.
 */
const shownProgram = (state: HostedBlenderThreadState): HostedBlenderThreadState => {
  const [only] =
    state.status === "stopped" || state.status === "notSetUp" ? (state.others ?? []) : [];
  return only === undefined ? state : programEntry(state, only.program.id);
};

/** A PATH holding stand-ins for Blender, labwc and the helper, which never start Blender. */
const fakeTools = (dir: string, helper = "exit 1") => {
  const bin = NodePath.join(dir, "bin");
  NodeFS.mkdirSync(bin, { recursive: true });
  for (const [name, body] of [
    ["blender", "exit 1"],
    ["labwc", "exit 1"],
    ["helper", helper],
  ]) {
    NodeFS.writeFileSync(NodePath.join(bin, name!), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  return bin;
};
// Stays "starting" until the server asks it to quit, as a helper waiting on Blender does.
const WAITING_HELPER = 'while read line; do case "$line" in *quit*) exit 0;; esac; done';

/**
 * Stands in for the helper and its Blender, answering the control socket as the add-on would
 * (per STANDIN_SCENARIO). Like Blender, a quit without saving leaves quit.blend in its TMPDIR,
 * and SIGUSR1 crashes it leaving an autosave. It answers keyframe requests and resizes, and
 * STANDIN_* files record what it was asked to do.
 */
const STANDIN_HELPER = String.raw`
import json, os, signal, socket, struct, sys, threading, time
own = sys.argv[1:][:sys.argv[1:].index("--")]
rest = sys.argv[1:][sys.argv[1:].index("--") + 1:]
t3 = rest[rest.index("--") + 1:]
scenario = os.environ.get("STANDIN_SCENARIO", "")
tmp = os.path.join(own[own.index("--state-dir") + 1], "tmp")
os.makedirs(tmp, exist_ok=True)
if os.environ.get("STANDIN_LAUNCHES"):
    with open(os.environ["STANDIN_LAUNCHES"], "a") as log:
        log.write(json.dumps(rest) + "\n")
if os.environ.get("STANDIN_PID"):
    open(os.environ["STANDIN_PID"], "w").write(str(os.getpid()))
lock = threading.Lock()
def event(value):
    data = json.dumps(value).encode()
    with lock:
        try:
            sys.stdout.buffer.write(struct.pack(">IB", len(data) + 1, 1) + data)
            sys.stdout.buffer.flush()
        except OSError:
            pass  # T3 is gone: a detached helper outlives it.
state = {"connection": None, "stem": "cube"}
matrix = json.load(open(os.environ["STANDIN_MATRIX"])) if scenario == "matrix" else {}
def lose_connection(*_args):
    # Blender dies: its autosave of the file it has open stays (named as Blender names it), and
    # the add-on's connection really drops (shutdown, as close leaves it open while the reader
    # holds it), though the helper is still running.
    if matrix.get("autosave", True):
        name = "%s_4242_autosave.blend" % state["stem"] if state["stem"] else "4242_autosave.blend"
        open(os.path.join(tmp, name), "w").write("autosave")
    if state["connection"] is not None:
        try:
            state["connection"].shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
def crash(*_args):
    lose_connection()
    event({"type": "exited", "process": "blender", "code": None, "signal": 11})
# Handled on a thread of their own: a handler runs on the main thread, which may be holding
# the stdout lock mid-packet when the signal lands.
signal.signal(signal.SIGUSR2, lambda *_args: threading.Thread(target=lose_connection).start())
signal.signal(signal.SIGUSR1, lambda *_args: threading.Thread(target=crash).start())
state["finishing"] = threading.Event()
state["finishing"].set()
# Set once T3 lets the helper go, as it does to a Blender still writing at shutdown.
detached = threading.Event()
def video(key):
    # A SEMU header (magic, version, flags, pts) and one byte of "access unit".
    data = struct.pack(">IBBHQ", 0x53454D55, 1, 1 if key else 0, 0, 0) + b"\x00"
    with lock:
        sys.stdout.buffer.write(struct.pack(">IB", len(data) + 1, 2) + data)
        sys.stdout.buffer.flush()
server = socket.socket(socket.AF_UNIX)
def listen():
    # "late-control": the add-on's socket appears only once the test creates STANDIN_BIND.
    if scenario == "late-control":
        while not os.path.exists(os.environ["STANDIN_BIND"]):
            time.sleep(0.05)
    server.bind(t3[t3.index("--t3-control") + 1])
    server.listen(1)
event({"type": "ready", "capture": "extImageCopyCapture", "target": "window",
       "encoder": "x264enc", "width": 1280, "height": 720, "cursorTracking": True})
if scenario != "never-shows":
    event({"type": "windowCaptured", "title": "3D Viewport"})
# The quit being answered: as the add-on does, every answer about a quit names its request.
asking = [None]
QUIT_ANSWERS = ("quitAccepted", "quitting", "saving", "saved", "quitFailed", "discardRefused",
                "quitExpired")
def send(connection, value):
    if value.get("type") in QUIT_ANSWERS and value.get("quit") is not False and "id" not in value:
        value = dict(value, id=asking[0])
    if value.get("type") == "state":
        state["open"] = value["filepath"]
        state["dirty"] = value["dirty"]
        if "loadedAt" in value:
            state["loadedAt"] = value["loadedAt"]
        # As the add-on: every report names the last load, and once a restore has run, how it
        # went.
        if scenario == "reloads" and "loadedAt" in state:
            value = dict(value, loadedAt=state["loadedAt"])
        if scenario == "reloads" and "--t3-recover" in t3:
            value = dict(value, restore="ok")
        # Granted at launch, its agent listener stays up through a reload of the same file.
        if scenario == "reloads" and "--t3-mcp-listen" in t3:
            value = dict(value, agentListener="ready")
    if value.get("type") == "saved" and "loadedAt" in state:
        value = dict(value, loadedAt=state["loadedAt"])
    connection.sendall((json.dumps(value) + "\n").encode())
# A 1x1 PNG, as the add-on renders the viewport into the control socket's private folder.
PIXEL = bytes.fromhex(
    "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de"
    "0000000c4944415408d763f8cfc0000003010100c9fe92ef0000000049454e44ae426082")
shots = os.path.dirname(t3[t3.index("--t3-control") + 1])
def screenshot(name):
    path = os.path.join(shots, name)
    if scenario == "linked-shot":
        # A real PNG, but outside the private folder: only a plain file there is read.
        outside = os.path.join(os.path.dirname(os.environ["STANDIN_SAVES"]), "outside.png")
        open(outside, "wb").write(PIXEL)
        os.symlink(outside, path)
    elif scenario == "big-shot":
        # A real PNG signature, but too large to send over the shared connection.
        open(path, "wb").write(PIXEL + b"\0" * (8 * 1024 * 1024))
    else:
        open(path + ".part", "wb").write(PIXEL)
        os.replace(path + ".part", path)
def view_reply(command):
    with open(os.environ["STANDIN_SAVES"] + ".views", "a") as log:
        log.write("view\n")
    if scenario == "no-render":
        return None
    screenshot(command["screenshot"])
    return {"width": 1, "height": 1}
def control():
    listen()
    connection, _ = server.accept()
    state["connection"] = connection
    send(connection, {"type": "hello", "pid": os.getpid()})
    # Blender reports the file it has open by its full path, as it was given.
    opened = next(arg for arg in rest if arg.endswith(".blend"))
    first = {"type": "state", "filepath": opened,
             "dirty": scenario not in ("switches", "matrix", "quit-dirty")}
    if "--t3-recover" in t3:
        first["restore"] = matrix.get("restore", "ok")
    send(connection, first)
    if scenario == "matrix":
        # Ends on the file asked for, clean or dirty; a dirty state first tells the test T3 has
        # read everything before it.
        end = {"same": opened, "other": os.path.join(os.path.dirname(opened), "other.blend"),
               "outside": "/elsewhere/outside.blend", "untitled": ""}[matrix["end"]]
        state["stem"] = os.path.basename(end)[:-len(".blend")] if end else ""
        last = {"type": "state", "filepath": end, "dirty": True}
        send(connection, last)
        if not matrix["dirty"]:
            send(connection, dict(last, dirty=False))
    if scenario == "opens-outside":
        # The person opens a file from outside the workspace and edits it.
        send(connection, dict(first, filepath="/elsewhere/outside.blend"))
    if scenario == "switches":
        # Opens another file and edits it: once T3 sees it dirty, it has seen the switch.
        other = os.path.join(os.path.dirname(opened), "other.blend")
        send(connection, dict(first, filepath=other, dirty=True))
    view = {"position": [7, -7, 5], "target": [0, 0, 1]}
    # "reloads": as the add-on tells Blender's own file from a change on disk, by its revision.
    def revision():
        info = os.stat(opened)
        return (info.st_ino, info.st_size, info.st_mtime_ns)
    disk = [revision()]
    def reload_now():
        # Unsaved changes go to an autosave in TMPDIR first, then Blender reads the file.
        reloads = os.environ["STANDIN_SAVES"] + ".reloads"
        count = (len(open(reloads).read().splitlines()) if os.path.exists(reloads) else 0) + 1
        open(reloads, "a").write("reload\n")
        kept = state.get("dirty", True)
        disk[0] = revision()
        if kept:
            open(os.path.join(tmp, "t3-reload-%d.blend" % count), "w").write("unsaved %d" % count)
            open(os.path.join(tmp, "t3-reload-%d.json" % count), "w").write(json.dumps({"filepath": opened}))
            send(connection, {"type": "reloading", "copy": "t3-reload-%d.blend" % count,
                              "filepath": opened})
        send(connection, {"type": "state", "filepath": opened, "dirty": False,
                          "loadedAt": time.time() * 1000})
        send(connection, {"type": "reloaded", "kept": kept})
    if scenario == "reloads":
        def agent_call():
            # The agent's next call, made while no pane shows Blender, reloads first.
            while not os.path.exists(os.environ["STANDIN_BIND"]):
                time.sleep(0.05)
            if revision() != disk[0]:
                reload_now()
        threading.Thread(target=agent_call, daemon=True).start()
        folder = os.path.dirname(os.environ["STANDIN_SAVES"])
        def triggered(name):
            path = os.path.join(folder, name)
            if not os.path.exists(path):
                return False
            os.remove(path)
            return True
        def ctrl_s():
            while True:
                time.sleep(0.05)
                if triggered("ctrl-s"):
                    # The person edits, then saves with Ctrl+S in the pane.
                    send(connection, {"type": "state", "filepath": opened, "dirty": True})
                    disk[0] = revision()
                    send(connection, {"type": "saved", "filepath": opened, "dirty": False, "quit": False})
                    send(connection, {"type": "state", "filepath": opened, "dirty": False})
        threading.Thread(target=ctrl_s, daemon=True).start()
    if scenario == "agent-acts":
        # The add-on says when the agent's call starts and ends, once the test asks.
        folder = os.path.dirname(os.environ["STANDIN_SAVES"])
        def agent_calls():
            while True:
                time.sleep(0.05)
                for name, acting in (("agent-on", True), ("agent-off", False)):
                    path = os.path.join(folder, name)
                    if os.path.exists(path):
                        os.remove(path)
                        send(connection, {"type": "state", "filepath": opened, "dirty": False,
                                          "agentActing": acting})
        threading.Thread(target=agent_calls, daemon=True).start()
    lines = connection.makefile()
    for line in lines:
        with open(os.environ["STANDIN_SAVES"] + ".control", "a") as log:
            log.write(line)
        command = json.loads(line)
        if command.get("type") == "quit":
            asking[0] = command.get("id")
        if command.get("type") == "quit" and not command.get("save") and os.environ.get("STANDIN_LINGER"):
            # Read, then still reading a moment before answering: anything T3 sends after its
            # quit lands here.
            open(os.environ["STANDIN_SAVES"] + ".quitRead", "w").close()
            connection.settimeout(0.5)
            try:
                for late in lines:
                    with open(os.environ["STANDIN_SAVES"] + ".control", "a") as log:
                        log.write(late)
            except (socket.timeout, OSError):
                pass
            connection.settimeout(None)
        if command.get("type") == "panesHidden" and scenario == "reloads":
            with open(os.environ["STANDIN_SAVES"] + ".disk", "a") as log:
                log.write(line)
            continue
        if command.get("type") == "diskChanged" and scenario == "reloads":
            with open(os.environ["STANDIN_SAVES"] + ".disk", "a") as log:
                log.write(line)
            if revision() != disk[0] and command["reload"]:
                reload_now()
            elif revision() != disk[0]:
                send(connection, {"type": "state", "filepath": opened,
                                  "dirty": state.get("dirty", True), "stale": True})
            continue
        if command.get("type") == "restore":
            # Puts the copy back, unsaved, as recover_auto_save does: a load, taking its time.
            time.sleep(0.3)
            loaded = time.time() * 1000
            result = {"outcome": "restored" if os.path.exists(command["path"]) else "failed",
                      "loadedAt": loaded}
            if command.get("replace") and state.get("dirty"):
                # What it replaces is staged to keep, as the add-on does.
                open(os.path.join(tmp, "t3-reload-9.blend"), "w").write("displaced by the restore")
                open(os.path.join(tmp, "t3-reload-9.json"), "w").write(json.dumps({"filepath": opened}))
                result.update(copy="t3-reload-9.blend", filepath=opened)
            connection.sendall((json.dumps({"type": "reply", "id": command["id"], "result": result}) + "\n").encode())
            state["loadedAt"] = loaded
            send(connection, {"type": "state", "filepath": opened, "dirty": True, "loadedAt": loaded})
            continue
        if command.get("type") == "quit" and command.get("hold") and scenario == "unsaved-images":
            # Unsaved image edits, which no copy keeps, hold a quit that asks, as the add-on does;
            # a save first saves what it can, and names what it couldn't.
            if command.get("save"):
                send(connection, {"type": "saving", "filepath": opened})
                send(connection, {"type": "quitFailed", "reason": "images", "images": ["paint"]})
            else:
                gate = os.path.join(os.path.dirname(os.environ["STANDIN_SAVES"]), "held-gate")
                if os.path.exists(gate):
                    # Busy for a moment: it answers once the test opens the gate.
                    os.remove(gate)
                    open(gate + ".asked", "w").close()
                    while not os.path.exists(gate + ".open"):
                        time.sleep(0.05)
                send(connection, {"type": "quitFailed", "reason": "images"})
            open(os.environ["STANDIN_SAVES"] + ".held", "a").write("held\n")
            continue
        if command.get("type") == "quit" and command.get("save") and scenario == "reloads" and revision() != disk[0]:
            send(connection, {"type": "quitFailed", "reason": "changedOnDisk"})
            continue
        if command.get("type") == "quit" and command.get("save") and scenario == "reloads":
            send(connection, {"type": "saving"})
            send(connection, {"type": "saved", "filepath": opened, "dirty": False})
            event({"type": "exited", "process": "blender", "code": 0, "signal": None})
            connection.close()
            return
        if command.get("type") == "quit" and not command.get("save"):
            if scenario == "ignores-quit":
                continue
            # As the add-on does: the file and its unsaved bit as they are as it begins to quit.
            # "quit-dirty" was edited since it last said.
            quitting = {"type": "quitting", "filepath": state.get("open", opened),
                        "dirty": state.get("dirty", True)}
            if scenario == "quit-dirty":
                quitting["dirty"] = True
            send(connection, quitting)
            # Its quit pushes an undo step, so its next report is unsaved.
            send(connection, {"type": "state", "filepath": state.get("open", opened), "dirty": True})
            state["finishing"].clear()
            slow = os.path.join(os.path.dirname(os.environ["STANDIN_SAVES"]), "slow-quit")
            if os.path.exists(slow):
                # Still writing its quit copy past T3's shutdown deadline, until T3 lets it go.
                detached.wait()
            open(os.path.join(tmp, "quit.blend"), "w").write("quit copy %d" % os.getpid())
            open(os.environ["STANDIN_SAVES"] + ".quitInode", "w").write(str(os.stat(os.path.join(tmp, "quit.blend")).st_ino))
            event({"type": "exited", "process": "blender", "code": 0, "signal": None})
            connection.close()
            state["finishing"].set()
            return
        kind = command.get("type")
        if kind == "view" and scenario == "drop-on-view":
            connection.close()
            return
        if kind == "view":
            result = None if scenario == "no-viewport" else {
                "screenshot": view_reply(command),
                # The file it has open, by its path as given, and the scene it drew.
                "filepath": opened, "scene": "launch:7",
                "cameraView": {**view, "upAxis": "z"},
                "projection": {"matrix": [2] + [0] * 15,
                               "region": {"x": 0.1, "y": 0.05, "width": 0.8, "height": 0.9}}}
            connection.sendall((json.dumps({"type": "reply", "id": command["id"], "result": result}) + "\n").encode())
            continue
        if kind != "quit" or not command.get("save"):
            continue
        with open(os.environ["STANDIN_SAVES"], "a") as log:
            log.write("save\n")
        send(connection, {"type": "saving", "filepath": opened})
        if scenario == "exit-while-saving":
            os._exit(0)
threading.Thread(target=control, daemon=True).start()
def stopped(how):
    marker = os.environ.get("STANDIN_MARKER")
    if marker:
        # Whole once it appears: a test waits for the file, then reads it.
        with open(marker + ".partial", "w") as out:
            out.write(how)
        os.replace(marker + ".partial", marker)
    os._exit(0)
# As the helper does once detached: T3's quit and its going away are ignored, and it exits once
# Blender has finished its quit copy.
def finish_detached():
    state["finishing"].wait()
    stopped("finished")
for line in sys.stdin:
    command = json.loads(line)
    if command.get("type") == "detach":
        detached.set()
        threading.Thread(target=finish_detached, daemon=True).start()
        continue
    if command.get("type") != "quit":
        with open(os.environ["STANDIN_COMMANDS"], "a") as log:
            log.write(line)
    if command.get("type") not in ("quit", "keyframe", "pause", "resume", "bitrate"):
        with open(os.environ["STANDIN_INPUT"], "a") as log:
            log.write(line)
    if command.get("type") == "keyframe":
        video(True)
    if command.get("type") == "resize":
        event({"type": "frameSize", "width": command["width"], "height": command["height"]})
    # F1: a burst of deltas, then Blender "captures" the cursor to mark the end of it.
    if command.get("type") == "key" and command.get("code") == 59:
        if command["pressed"]:
            # More than a viewer's frames in flight and waiting together.
            for _ in range(24):
                video(False)
        event({"type": "cursorLeave"} if command["pressed"] else {"type": "cursorEnter", "x": 1, "y": 2})
    # A middle-drag orbit: Blender hides its cursor while the button is down.
    if command.get("type") == "pointerButton" and command.get("button") == 274:
        event({"type": "cursorLeave"} if command["pressed"] else {"type": "cursorEnter", "x": 1, "y": 2})
    if '"quit"' in line and detached.is_set():
        continue
    if '"quit"' in line:
        stopped("quit" if state["finishing"].is_set() else "killed")
if detached.is_set():
    finish_detached()
stopped("quit" if state["finishing"].is_set() else "killed")
`;
const python = NodeChildProcess.execFileSync("sh", ["-c", "command -v python3"], {
  encoding: "utf8",
}).trim();

/** A workspace with cube.blend, served by the stand-in helper in `scenario`. */
const standIn = Effect.fn(function* (
  prefix: string,
  scenario: string,
  beforeThreadLookup?: () => Effect.Effect<void>,
  host: Pick<Host, "readinessChanges" | "heldWords" | "threadSettled" | "holdGate"> = {},
  extraEnv: Readonly<Record<string, string>> = {},
) {
  const dir = yield* tempDir(prefix);
  const bin = fakeTools(dir);
  NodeFS.writeFileSync(NodePath.join(bin, "helper"), `#!${python}\n${STANDIN_HELPER}`, {
    mode: 0o755,
  });
  const runtime = NodePath.join(dir, "run");
  NodeFS.mkdirSync(runtime);
  NodeFS.writeFileSync(NodePath.join(dir, "cube.blend"), "");
  const marker = NodePath.join(dir, "helper-quit");
  const savesLog = NodePath.join(dir, "saves.log");
  const inputLog = NodePath.join(dir, "input.log");
  const commandLog = NodePath.join(dir, "commands.log");
  const launchesLog = NodePath.join(dir, "launches.log");
  const pidFile = NodePath.join(dir, "helper.pid");
  const layer = layerFor({
    env: {
      PATH: bin,
      XDG_RUNTIME_DIR: runtime,
      STANDIN_SCENARIO: scenario,
      STANDIN_MARKER: marker,
      STANDIN_SAVES: savesLog,
      STANDIN_INPUT: inputLog,
      STANDIN_COMMANDS: commandLog,
      STANDIN_LAUNCHES: launchesLog,
      STANDIN_PID: pidFile,
      STANDIN_BIND: NodePath.join(dir, "bind"),
      STANDIN_MATRIX: NodePath.join(dir, "matrix.json"),
      ...extraEnv,
    },
    helper: NodePath.join(bin, "helper"),
    workspaceRoot: dir,
    baseDir: dir,
    ...(beforeThreadLookup === undefined ? {} : { beforeThreadLookup }),
    ...host,
  });
  const service = yield* serviceFor(layer);
  const states = yield* Queue.unbounded<HostedBlenderThreadState>();
  yield* service.threadState(threadId).pipe(
    Stream.runForEach((state) => Queue.offer(states, state)),
    Effect.forkScoped,
  );
  const awaitStatus = (status: HostedBlenderThreadState["status"]) =>
    Queue.take(states).pipe(
      Effect.repeat({ until: (state) => state.status === status }),
      Effect.map(card),
    );
  const awaitDirty = (dirty: boolean) =>
    Queue.take(states).pipe(
      Effect.repeat({ until: (state) => state.status === "running" && state.dirty === dirty }),
    );
  /** Opened, running, and with the control connection up, so a save really reaches it. */
  const openReady = service
    .open({ threadId, relativePath: "cube.blend", workingCopy: false })
    .pipe(Effect.andThen(awaitDirty(true)));
  /** How many screenshots the add-on was asked to render. */
  const viewRequests = () =>
    NodeFS.existsSync(`${savesLog}.views`)
      ? NodeFS.readFileSync(`${savesLog}.views`, "utf8").split("\n").length - 1
      : 0;
  const saveCommands = () =>
    NodeFS.existsSync(savesLog) ? NodeFS.readFileSync(savesLog, "utf8").split("\n").length - 1 : 0;
  /** The input commands the helper got, in order. */
  const readLog = (
    log: string,
  ): Array<{ readonly type: string; readonly [key: string]: unknown }> =>
    NodeFS.existsSync(log)
      ? NodeFS.readFileSync(log, "utf8")
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line))
      : [];
  /** Every launch's Blender arguments, oldest first. */
  const launches = (): ReadonlyArray<ReadonlyArray<string>> =>
    NodeFS.existsSync(launchesLog)
      ? NodeFS.readFileSync(launchesLog, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];
  const hostedDir = NodePath.join(dir, "userdata", "hosted-programs", "blender");
  const helperInput = (): unknown[] => readLog(inputLog);
  /** Every command the helper got but quit, in order. */
  const helperCommands = () => readLog(commandLog);
  return {
    dir,
    layer,
    service,
    awaitStatus,
    awaitDirty,
    openReady,
    saveCommands,
    viewRequests,
    helperInput,
    helperCommands,
    marker,
    runtime,
    launches,
    hostedDir,
    /** Lets a "late-control" stand-in's add-on socket appear. */
    bind: () => NodeFS.writeFileSync(NodePath.join(dir, "bind"), ""),
    /** Crashes the stand-in Blender, by the pid it wrote itself at spawn. */
    crash: () => process.kill(Number(NodeFS.readFileSync(pidFile, "utf8")), "SIGUSR1"),
    /** Drops the stand-in Blender's connection, leaving it to report its exit on `crash`. */
    loseConnection: () => process.kill(Number(NodeFS.readFileSync(pidFile, "utf8")), "SIGUSR2"),
  };
});

const CUBE = "workspace:cube.blend";
const OTHER = "workspace:other.blend";

/** The kept copy of one file (cube.blend by default) of the thread, and what it holds. */
const recoveryOf = (hostedDir: string, key = CUBE, thread: string = threadId) => {
  const root = NodePath.join(hostedDir, "recovery", Buffer.from(thread).toString("base64url"));
  for (const folder of NodeFS.existsSync(root) ? NodeFS.readdirSync(root) : []) {
    const recordPath = NodePath.join(root, folder, "record.json");
    if (!NodeFS.existsSync(recordPath)) continue;
    const record = JSON.parse(NodeFS.readFileSync(recordPath, "utf8"));
    const file = record.file;
    const fileKey =
      file.kind === "workspace"
        ? `workspace:${file.relativePath}`
        : file.kind === "outside"
          ? `outside:${file.path}`
          : "untitled";
    // Another program's copy names its profile too.
    const profile = record.profile ?? "blender";
    const recordKey = profile === "blender" ? fileKey : `${profile}|${fileKey}`;
    if (recordKey !== key) continue;
    // Another program's copy keeps its snapshot's own name.
    const session = NodePath.join(
      root,
      folder,
      record.inCopyFolder === true ? "copy" : "",
      record.copyName ?? "session.blend",
    );
    return {
      record,
      session,
      contents: NodeFS.existsSync(session) ? NodeFS.readFileSync(session, "utf8") : null,
    };
  }
  return null;
};

/** A thread state, with a closed or crashed one shown as its newest copy, as the card is. */
const card = (state: HostedBlenderThreadState) => {
  if (!("copies" in state)) return state;
  const [newest, ...rest] = state.copies;
  return {
    status: state.status,
    ...(newest.file.kind === "workspace"
      ? { relativePath: newest.file.relativePath }
      : newest.file.kind === "outside"
        ? { outside: newest.file.path }
        : { untitled: true }),
    recovery: newest.recovery,
    ...(newest.restoreFailed ? { restoreFailed: true } : {}),
    ...(rest.length > 0 ? { alsoKept: rest.map((copy) => copy.key) } : {}),
  };
};

liveShared("Save and quit", (it) => {
  it.effect("fails when Blender exits before confirming the save", () =>
    Effect.gen(function* () {
      const { service, openReady, saveCommands } = yield* standIn(
        "exit-saving",
        "exit-while-saving",
      );
      yield* openReady;
      const failed = yield* service.quit({ threadId, save: true }).pipe(Effect.flip);
      expect(failed.reason).toBe("saveFailed");
      expect(saveCommands()).toBe(1);
    }).pipe(Effect.scoped),
  );
});

/** A launch folder a stopped server left behind, and the copy already waiting for the thread. */
/** A copy of cube.blend left waiting by an earlier run, in today's layout. */
const waitingCopy = (hostedDir: string, contents: string, relativePath = "cube.blend") => {
  const key = `workspace:${relativePath}`;
  const folder = NodePath.join(
    hostedDir,
    "recovery",
    Buffer.from(threadId).toString("base64url"),
    NodeCrypto.createHash("sha256").update(key).digest("hex"),
  );
  NodeFS.mkdirSync(folder, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(folder, "session.blend"), contents);
  NodeFS.writeFileSync(
    NodePath.join(folder, "record.json"),
    JSON.stringify({
      threadId,
      file: { kind: "workspace", relativePath },
      kind: "closed",
      recovery: true,
      keptAt: 1,
    }),
  );
};

const leftover = (
  dir: string,
  input: {
    readonly facts?: {
      readonly restore: string;
      readonly saved: boolean;
      readonly changed: boolean;
      /** The copy the run's last save retires, by when it was kept. */
      readonly retires?: number | null;
      readonly relativePath?: string;
      /** A master's file, by its real path, as a master's run names it. */
      readonly path?: string;
    };
    readonly waiting?: string;
    readonly helperPid?: number;
    readonly name?: string;
    /** Whose launch it was: a thread's, or every master's one owner. */
    readonly owner?: string;
  },
) => {
  const hostedDir = NodePath.join(dir, "userdata", "hosted-programs", "blender");
  const launchDir = NodePath.join(hostedDir, "launches", input.name ?? "left");
  NodeFS.mkdirSync(NodePath.join(launchDir, "tmp"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(launchDir, "launch.json"),
    JSON.stringify({
      threadId: input.owner ?? threadId,
      relativePath: "cube.blend",
      helperPid: input.helperPid,
    }),
  );
  NodeFS.writeFileSync(NodePath.join(launchDir, "outcome"), "closing");
  if (input.facts) {
    const { restore, saved, changed, relativePath = "cube.blend", path } = input.facts;
    NodeFS.writeFileSync(
      NodePath.join(launchDir, "run.json"),
      JSON.stringify({
        restore,
        endFile:
          path === undefined
            ? {
                file: { kind: "workspace", relativePath },
                path: NodePath.join(dir, relativePath),
                since: 0,
              }
            : { file: { kind: "outside", path }, path, since: 0 },
        saved,
        ...(input.facts.retires === undefined ? {} : { retires: input.facts.retires }),
        clean: !changed,
      }),
    );
  }
  // Written as Blender quit, after any save of the file.
  const quitCopy = NodePath.join(launchDir, "tmp", "quit.blend");
  NodeFS.writeFileSync(quitCopy, "left behind");
  const later = NodeFS.statSync(quitCopy).mtimeMs / 1000 + 60;
  NodeFS.utimesSync(quitCopy, later, later);
  if (input.waiting !== undefined) waitingCopy(hostedDir, input.waiting);
  return { hostedDir, launchDir };
};

/** Once `file` exists in `dir`, checked as the watch starts, so one already there counts. */
const fileAppears = (dir: string, file: string, ready = () => NodeFS.existsSync(file)) =>
  Effect.promise(
    () =>
      new Promise<void>((resolve) => {
        const check = () => {
          if (!ready()) return;
          watcher.close();
          resolve();
        };
        const watcher = NodeFS.watch(dir, check);
        check();
      }),
  );

/** A service on `dir` whose Blenders never start: only startup and records are under test. */
const idleService = (dir: string) => {
  const bin = fakeTools(dir);
  NodeFS.writeFileSync(NodePath.join(dir, "cube.blend"), "");
  NodeFS.writeFileSync(NodePath.join(dir, "other.blend"), "");
  return serviceFor(
    layerFor({
      env: { PATH: bin },
      helper: NodePath.join(bin, "helper"),
      workspaceRoot: dir,
      baseDir: dir,
    }),
  );
};

interface Cell {
  readonly waiting: boolean;
  readonly restore: "none" | "ok" | "failed";
  readonly dirty: boolean;
  readonly end: "same" | "other" | "outside" | "untitled";
  readonly ending: "settle" | "crash";
  readonly autosave?: boolean;
}

const END_KEYS = {
  same: CUBE,
  other: OTHER,
  outside: "outside:/elsewhere/outside.blend",
  untitled: "untitled",
} as const;

/**
 * One run of a thread with or without a copy of cube.blend waiting: restored or not (or failing
 * to), changed or not, ending on cube.blend or another file, by a settle or a crash. Returns
 * the thread's copies after, by key, and its state.
 */
const runCell = Effect.fn(function* (cell: Cell) {
  const name = `m-${cell.waiting ? "w" : "n"}-${cell.restore}-${cell.dirty ? "d" : "c"}-${cell.end}-${cell.ending}`;
  const { dir, layer, hostedDir, crash, launches } = yield* standIn(name, "matrix");
  NodeFS.writeFileSync(NodePath.join(dir, "other.blend"), "");
  NodeFS.writeFileSync(
    NodePath.join(dir, "matrix.json"),
    JSON.stringify({
      restore: cell.restore,
      dirty: cell.dirty,
      end: cell.end,
      autosave: cell.autosave ?? true,
    }),
  );
  if (cell.waiting) waitingCopy(hostedDir, "waiting copy");
  const before = recoveryOf(hostedDir);
  const service = yield* serviceFor(layer);
  const states = yield* Queue.unbounded<HostedBlenderThreadState>();
  yield* service.threadState(threadId).pipe(
    Stream.runForEach((state) => Queue.offer(states, state)),
    Effect.forkScoped,
  );
  const until = (matches: (state: HostedBlenderThreadState) => boolean) =>
    Queue.take(states).pipe(Effect.repeat({ until: matches }));
  if (cell.restore !== "none") {
    yield* service.reopen({ threadId, key: CUBE, restore: true });
  } else if (cell.waiting) {
    // Open as last saved: the waiting copy isn't restored.
    yield* service.reopen({ threadId, key: CUBE, restore: false });
  } else {
    yield* service.open({ threadId, relativePath: "cube.blend", workingCopy: false });
  }
  if (cell.restore === "failed") {
    // A copy waiting shows its card first; this run's end is the card after it starts.
    yield* until((state) => state.status === "starting");
    yield* until((state) => state.status === "closed" || state.status === "crashed");
  } else {
    // T3 has read every state the add-on sent once it has seen one dirty, then its last.
    let sawDirty = false;
    yield* until((state) => {
      if ("dirty" in state && state.dirty) sawDirty = true;
      return sawDirty && state.status === "running" && state.dirty === cell.dirty;
    });
    if (cell.ending === "settle") {
      yield* service.closeOnSettle({ threadId });
    } else {
      crash();
    }
    // Gone: a card, or none when nothing was kept.
    yield* until((state) => state.status !== "running" && state.status !== "starting");
  }
  const copies = yield* service.keptCopies(threadId);
  const threadDir = NodePath.join(
    hostedDir,
    "recovery",
    Buffer.from(threadId).toString("base64url"),
  );
  const folders = NodeFS.existsSync(threadDir) ? NodeFS.readdirSync(threadDir) : [];
  const misfiled = folders.filter((folder) => {
    const record = JSON.parse(
      NodeFS.readFileSync(NodePath.join(threadDir, folder, "record.json"), "utf8"),
    );
    const key =
      record.file.kind === "workspace"
        ? `workspace:${record.file.relativePath}`
        : record.file.kind === "outside"
          ? `outside:${record.file.path}`
          : "untitled";
    return folder !== NodeCrypto.createHash("sha256").update(key).digest("hex");
  });
  return {
    service,
    launches,
    dir,
    before,
    misfiled,
    copies: new Map(copies.map((copy) => [copy.key, copy])),
    cube: recoveryOf(hostedDir),
    end: recoveryOf(hostedDir, END_KEYS[cell.end]),
  };
});

const GRID: ReadonlyArray<Cell> = [false, true].flatMap((waiting) =>
  (waiting ? (["none", "ok", "failed"] as const) : (["none"] as const)).flatMap((restore) =>
    [false, true].flatMap((dirty) =>
      (["same", "other", "untitled"] as const).flatMap((end) =>
        (["settle", "crash"] as const).map((ending) => ({
          waiting,
          restore,
          dirty,
          end,
          ending,
        })),
      ),
    ),
  ),
);

const CELLS: ReadonlyArray<Cell> = [
  ...GRID,
  // M9: a crash on a file outside the workspace before Blender's first autosave.
  {
    waiting: true,
    restore: "none",
    dirty: true,
    end: "outside",
    ending: "crash",
    autosave: false,
  },
];

const cellIs = (cell: Cell, like: Cell) => JSON.stringify(cell) === JSON.stringify(like);

liveShared("One recovery copy per file", (it) => {
  it.effect(
    "no run loses a copy, overwrites one with another file's, or names it after another file",
    () =>
      Effect.forEach(
        CELLS,
        (cell) =>
          Effect.gen(function* () {
            const label = JSON.stringify(cell);
            const { before, copies, cube, end, misfiled, service, launches, dir } =
              yield* runCell(cell);
            const snapshot = cell.ending === "settle" ? /^quit copy / : /^autosave$/;
            // Every record is in its own file's folder, labelled with that file.
            expect(misfiled, label).toEqual([]);
            if (cell.waiting && cell.restore === "none") {
              // Open as last saved never restores the waiting copy.
              expect(launches().at(-1), label).not.toContain("--t3-recover");
            }
            if (cell.autosave === false) {
              // The crash is told under the file it happened in, with nothing of it to restore.
              expect(cube, label).toEqual(before);
              expect(cube?.contents, label).toBe("waiting copy");
              expect(end?.record, label).toMatchObject({
                file: { kind: "outside", path: "/elsewhere/outside.blend" },
                kind: "crashed",
                recovery: false,
              });
              expect([...copies.keys()], label).toEqual([END_KEYS.outside, CUBE]);
              return;
            }
            const fresh = {
              waiting: false,
              restore: "none",
              dirty: true,
              ending: "settle",
            } as const;
            if (cellIs(cell, { ...fresh, dirty: false, end: "same" })) {
              // A clean look keeps nothing, and the file opens normally after.
              expect((yield* firstState(service)).status, label).toBe("stopped");
              yield* service.open({ threadId, relativePath: "cube.blend", workingCopy: false });
            }
            if (cellIs(cell, { ...fresh, end: "same" })) {
              // Discarded, the copy leaves nothing to reopen.
              yield* service.dismiss({ threadId, key: CUBE });
              const missing = yield* service
                .reopen({ threadId, key: CUBE, restore: true })
                .pipe(Effect.flip);
              expect(missing.reason, label).toBe("nothingToReopen");
            }
            if (cellIs(cell, { ...fresh, end: "other" })) {
              // Reopen of the file Blender ended on launches that file.
              yield* service.reopen({ threadId, key: OTHER, restore: false });
              yield* service.threadState(threadId).pipe(
                Stream.filter((state) => state.status === "running"),
                Stream.runHead,
              );
              expect(launches().at(-1), label).toContain(
                NodeFS.realpathSync(NodePath.join(dir, "other.blend")),
              );
            }
            if (cell.restore === "failed") {
              // The saved file was open, never the copy's work: everything stays as it was.
              expect(cube, label).toEqual(before);
              expect(copies.get(CUBE)?.restoreFailed, label).toBe(true);
              expect(copies.size, label).toBe(1);
              return;
            }
            if (cell.ending === "settle" && !cell.dirty) {
              // Blender's last word was clean: nothing new is kept, and no copy is touched.
              expect(cube, label).toEqual(before);
              expect(copies.size, label).toBe(cell.waiting ? 1 : 0);
              return;
            }
            if (cell.end === "same") {
              // A newer copy of the same file replaces its older one.
              expect(cube?.contents, label).toMatch(snapshot);
              expect(cube?.record.kind, label).toBe(
                cell.ending === "settle" ? "closed" : "crashed",
              );
              expect(copies.size, label).toBe(1);
              return;
            }
            // Ending on another file never reads, relabels, replaces or deletes cube.blend's.
            expect(cube, label).toEqual(before);
            expect(end?.contents, label).toMatch(snapshot);
            expect(copies.get(END_KEYS[cell.end])?.kind, label).toBe(
              cell.ending === "settle" ? "closed" : "crashed",
            );
            expect(copies.size, label).toBe(cell.waiting ? 2 : 1);
          }),
        { discard: true },
      ).pipe(Effect.scoped),
  );
});

/** A leftover launch's record as today's T3 writes it, for a thread's working Blender. */
const workingLaunch = (dir: string, hostedDir: string) =>
  NodeFS.writeFileSync(
    NodePath.join(hostedDir, "launches", "left", "launch.json"),
    JSON.stringify({
      threadId,
      relativePath: "cube.blend",
      role: "working",
      workspaceRoot: NodeFS.realpathSync(dir),
    }),
  );

/** Work the add-on staged before a reload of `relativePath`, as it names it. */
const staged = (dir: string, hostedDir: string, relativePath = "cube.blend") => {
  const tmp = NodePath.join(hostedDir, "launches", "left", "tmp");
  NodeFS.writeFileSync(NodePath.join(tmp, "t3-reload-1.blend"), "staged work");
  NodeFS.writeFileSync(
    NodePath.join(tmp, "t3-reload-1.json"),
    JSON.stringify({ filepath: NodePath.join(NodeFS.realpathSync(dir), relativePath) }),
  );
};

/** A record T3 wrote for `key` before it moved the copy in, as after a reload. */
const reloadRecord = (hostedDir: string, key: string, relativePath: string) => {
  const copyDir = NodePath.join(
    hostedDir,
    "recovery",
    Buffer.from(threadId).toString("base64url"),
    NodeCrypto.createHash("sha256").update(key).digest("hex"),
  );
  NodeFS.mkdirSync(copyDir, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(copyDir, "record.json"),
    JSON.stringify({
      threadId,
      file: { kind: "workspace", relativePath },
      kind: "closed",
      recovery: true,
      keptAt: 1,
      reloaded: true,
    }),
  );
};

/** The quit copy of a leftover run, its mtime moved by `shift` seconds. */
const shiftQuitCopy = (launchDir: string, shift: number) => {
  const quitCopy = NodePath.join(launchDir, "tmp", "quit.blend");
  const at = NodeFS.statSync(quitCopy).mtimeMs / 1000 + shift;
  NodeFS.utimesSync(quitCopy, at, at);
};

/** The record of a leftover run's copy, written as of its quit copy; T3 stopped before the move. */
const recordFirst = (hostedDir: string, launchDir: string, older: boolean) => {
  const recordPath = recoveryOf(hostedDir)!.session.replace(/session\.blend$/, "record.json");
  const captured = Math.floor(
    NodeFS.statSync(NodePath.join(launchDir, "tmp", "quit.blend")).mtimeMs,
  );
  NodeFS.writeFileSync(
    recordPath,
    JSON.stringify({ ...JSON.parse(NodeFS.readFileSync(recordPath, "utf8")), keptAt: captured }),
  );
  if (!older) NodeFS.rmSync(recordPath.replace(/record\.json$/, "session.blend"));
};

const status = (service: HostedProgram.HostedProgram["Service"]) =>
  firstState(service).pipe(Effect.map((state) => state.status));

const CHANGED = { restore: "none", saved: false, changed: true } as const;
const CLEAN = { restore: "none", saved: false, changed: false } as const;

/**
 * What a stopped server left, and what the next start makes of it: the same one-copy-per-file
 * rules a live ending applies, read from T3's own launch records.
 */
const SALVAGE_ROWS: ReadonlyArray<{
  readonly name: string;
  readonly left: (dir: string, hostedDir: string) => void;
  readonly check: (
    service: HostedProgram.HostedProgram["Service"],
    dir: string,
    hostedDir: string,
  ) => Effect.Effect<void>;
}> = [
  {
    name: "a changed run's copy replaces the waiting one",
    left: (dir) => void leftover(dir, { facts: CHANGED, waiting: "waiting copy" }),
    check: (service, _dir, hostedDir) =>
      Effect.gen(function* () {
        expect(yield* status(service)).toBe("closed");
        expect(recoveryOf(hostedDir)?.contents).toBe("left behind");
      }),
  },
  {
    name: "a run that ended with its file clean keeps nothing",
    left: (dir) => void leftover(dir, { facts: CLEAN }),
    check: (service, _dir, hostedDir) =>
      Effect.gen(function* () {
        expect(yield* status(service)).toBe("stopped");
        expect(recoveryOf(hostedDir)).toBeNull();
      }),
  },
  ...[0, -120].map((shift) => ({
    name: `a clean run keeps the waiting copy it didn't restore, its snapshot shifted ${shift} s`,
    left: (dir: string) =>
      shiftQuitCopy(leftover(dir, { facts: CLEAN, waiting: "waiting copy" }).launchDir, shift),
    check: (service: HostedProgram.HostedProgram["Service"], _dir: string, hostedDir: string) =>
      Effect.gen(function* () {
        expect(yield* status(service)).toBe("closed");
        expect(recoveryOf(hostedDir)?.contents).toBe("waiting copy");
      }),
  })),
  {
    name: "a run that ended on another file is kept under that file, this one's untouched",
    left: (dir) =>
      void leftover(dir, {
        facts: { ...CHANGED, relativePath: "other.blend" },
        waiting: "waiting copy",
      }),
    check: (service, _dir, hostedDir) =>
      Effect.gen(function* () {
        expect(yield* firstState(service)).toEqual({
          status: "closed",
          relativePath: "other.blend",
          recovery: true,
          alsoKept: [CUBE],
        });
        expect(recoveryOf(hostedDir)?.contents).toBe("waiting copy");
        expect(recoveryOf(hostedDir, OTHER)?.contents).toBe("left behind");
      }),
  },
  ...["failed", "pending"].map((restore) => ({
    name: `a restore that ${restore === "failed" ? "failed" : "never finished"} keeps the waiting copy`,
    left: (dir: string) =>
      void leftover(dir, { facts: { ...CHANGED, restore }, waiting: "waiting copy" }),
    check: (service: HostedProgram.HostedProgram["Service"], _dir: string, hostedDir: string) =>
      Effect.gen(function* () {
        expect(yield* status(service)).toBe("closed");
        expect(recoveryOf(hostedDir)?.contents).toBe("waiting copy");
      }),
  })),
  {
    name: "a confirmed save as the run's last word clears an older copy",
    left: (dir) =>
      void leftover(dir, { facts: { ...CHANGED, saved: true }, waiting: "waiting copy" }),
    check: (service, _dir, hostedDir) =>
      Effect.gen(function* () {
        expect(yield* status(service)).toBe("stopped");
        expect(recoveryOf(hostedDir)).toBeNull();
      }),
  },
  ...[true, false].map((older) => ({
    name: `a copy whose record was written before T3 stopped is finished, ${older ? "with" : "without"} an older copy there`,
    left: (dir: string, hostedDir: string) =>
      recordFirst(
        hostedDir,
        leftover(dir, { facts: CHANGED, waiting: "older copy" }).launchDir,
        older,
      ),
    check: (service: HostedProgram.HostedProgram["Service"], _dir: string, hostedDir: string) =>
      Effect.gen(function* () {
        expect(yield* status(service)).toBe("closed");
        expect(recoveryOf(hostedDir)?.contents).toBe("left behind");
        expect(NodeFS.existsSync(NodePath.join(hostedDir, "launches", "left"))).toBe(false);
      }),
  })),
  {
    name: "a dead server's crashed Blender offers its autosave",
    left: (_dir, hostedDir) => {
      const dead = NodePath.join(hostedDir, "launches", "dead");
      NodeFS.mkdirSync(NodePath.join(dead, "tmp"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(dead, "launch.json"),
        JSON.stringify({ threadId, relativePath: "models/hero.blend" }),
      );
      NodeFS.writeFileSync(NodePath.join(dead, "tmp", "hero_77_autosave.blend"), "autosave");
      NodeFS.writeFileSync(NodePath.join(dead, "tmp", "hero.crash.txt"), "");
    },
    check: (service, _dir, hostedDir) =>
      Effect.gen(function* () {
        expect(yield* firstState(service)).toEqual({
          status: "crashed",
          relativePath: "models/hero.blend",
          recovery: true,
        });
        expect(recoveryOf(hostedDir, "workspace:models/hero.blend")?.contents).toBe("autosave");
        expect(NodeFS.readdirSync(NodePath.join(hostedDir, "launches"))).toEqual([]);
      }),
  },
  {
    name: "a master's launch is the master's one copy, no thread's",
    left: (dir) =>
      void leftover(dir, {
        owner: "t3:master",
        facts: { ...CHANGED, path: NodePath.join(NodeFS.realpathSync(dir), "cube.blend") },
      }),
    check: (service, dir, hostedDir) =>
      Effect.gen(function* () {
        yield* firstState(service);
        const blendPath = NodePath.join(NodeFS.realpathSync(dir), "cube.blend");
        expect(recoveryOf(hostedDir, `outside:${blendPath}`, "t3:master")?.contents).toBe(
          "left behind",
        );
        expect(recoveryOf(hostedDir)).toBeNull();
      }),
  },
  {
    name: "S14: work staged after the run's last save, which that save never held, is kept",
    left: (dir, hostedDir) => {
      leftover(dir, { facts: { ...CLEAN, saved: true, retires: null } });
      workingLaunch(dir, hostedDir);
      staged(dir, hostedDir);
    },
    check: (service, _dir, hostedDir) =>
      Effect.gen(function* () {
        yield* firstState(service);
        expect(recoveryOf(hostedDir)?.contents).toBe("staged work");
      }),
  },
  {
    name: "another program's launch keeps only what its own hook staged, as that program's",
    left: (dir, hostedDir) => {
      leftover(dir, { facts: CLEAN });
      NodeFS.writeFileSync(
        NodePath.join(hostedDir, "launches", "left", "launch.json"),
        JSON.stringify({
          threadId,
          relativePath: "drawing.fcad",
          role: "working",
          workspaceRoot: NodeFS.realpathSync(dir),
          profile: "fakecad",
          stagedExtensions: [".fcad"],
          reloads: true,
        }),
      );
      // Blender's staging, which no other program's hook makes.
      staged(dir, hostedDir);
      const tmp = NodePath.join(hostedDir, "launches", "left", "tmp");
      NodeFS.writeFileSync(NodePath.join(tmp, "t3-reload-2.fcad"), "its own work");
      NodeFS.writeFileSync(
        NodePath.join(tmp, "t3-reload-2.t3-note.json"),
        JSON.stringify({
          filepath: NodePath.join(NodeFS.realpathSync(dir), "drawing.fcad"),
          op: "reload",
        }),
      );
    },
    check: (service, _dir, hostedDir) =>
      Effect.gen(function* () {
        yield* firstState(service);
        expect(recoveryOf(hostedDir)).toBeNull();
        expect(recoveryOf(hostedDir, "fakecad|workspace:drawing.fcad")).toMatchObject({
          record: { profile: "fakecad", recovery: true, reloaded: true },
          contents: "its own work",
        });
      }),
  },
  {
    name: "a restore-only hook's staging is kept only for a restore T3 let replace unsaved work",
    left: (dir, hostedDir) => {
      leftover(dir, { facts: CLEAN });
      const launchDir = NodePath.join(hostedDir, "launches", "left");
      NodeFS.writeFileSync(
        NodePath.join(launchDir, "launch.json"),
        JSON.stringify({
          threadId,
          relativePath: "drawing.fcad",
          role: "working",
          workspaceRoot: NodeFS.realpathSync(dir),
          profile: "fakecad",
          stagedExtensions: [".fcad"],
        }),
      );
      NodeFS.writeFileSync(NodePath.join(launchDir, "authorized-restores"), "7\n");
      const tmp = NodePath.join(launchDir, "tmp");
      const note = (id: number, filepath: string) =>
        JSON.stringify({
          filepath: NodePath.join(NodeFS.realpathSync(dir), filepath),
          op: "restore",
          id,
        });
      // Asked to replace: kept. Never asked: not, though a T3 that read Blender's notes would.
      NodeFS.writeFileSync(NodePath.join(tmp, "t3-reload-3.fcad"), "displaced, as asked");
      for (const name of ["t3-reload-3.t3-note.json", "t3-reload-3.json"]) {
        NodeFS.writeFileSync(NodePath.join(tmp, name), note(7, "drawing.fcad"));
      }
      NodeFS.writeFileSync(NodePath.join(tmp, "t3-reload-4.fcad"), "displaced, never asked");
      for (const name of ["t3-reload-4.t3-note.json", "t3-reload-4.json"]) {
        NodeFS.writeFileSync(NodePath.join(tmp, name), note(8, "other.fcad"));
      }
    },
    check: (service, _dir, hostedDir) =>
      Effect.gen(function* () {
        yield* firstState(service);
        expect(recoveryOf(hostedDir, "fakecad|workspace:drawing.fcad")).toMatchObject({
          record: { profile: "fakecad" },
          contents: "displaced, as asked",
        });
        expect(recoveryOf(hostedDir, "fakecad|workspace:other.fcad")).toBeNull();
      }),
  },
  {
    name: "S2: a record whose copy never arrived isn't offered",
    left: (_dir, hostedDir) => reloadRecord(hostedDir, CUBE, "cube.blend"),
    check: (service) =>
      Effect.gen(function* () {
        expect(yield* firstState(service)).toEqual({ status: "stopped" });
        expect(yield* service.keptCopies(threadId)).toEqual([]);
      }),
  },
  {
    name: "S2: work a reload staged and T3 never kept is its file's copy, before the run's own",
    left: (dir, hostedDir) => {
      leftover(dir, { facts: CLEAN });
      workingLaunch(dir, hostedDir);
      staged(dir, hostedDir, "other.blend");
      reloadRecord(hostedDir, OTHER, "other.blend");
    },
    check: (service, _dir, hostedDir) =>
      Effect.gen(function* () {
        yield* firstState(service);
        expect(recoveryOf(hostedDir, OTHER)).toMatchObject({
          record: { recovery: true, reloaded: true },
          contents: "staged work",
        });
        expect(NodeFS.existsSync(NodePath.join(hostedDir, "launches", "left"))).toBe(false);
      }),
  },
];

liveShared("Salvaging what a stopped server left", (it) => {
  it.effect("stops a live leftover helper and finishes before taking any request", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir("salvage-live");
      const { hostedDir, launchDir } = leftover(dir, {});
      // Stands in for a helper still running there: in the folder, naming it in its arguments.
      const helper = NodeChildProcess.spawn(
        python,
        ["-c", "import time; time.sleep(600)", "--state-dir", launchDir],
        { cwd: launchDir, stdio: "ignore" },
      );
      const exit = new Promise<NodeJS.Signals | null>((resolve) =>
        helper.once("exit", (_code, signal) => resolve(signal)),
      );
      const exited = Effect.promise(() => exit);
      leftover(dir, { helperPid: helper.pid! });
      const service = yield* idleService(dir);
      expect(yield* exited).toBe("SIGTERM");
      // Already salvaged when the service is ready: open sees the copy waiting.
      expect(yield* firstState(service)).toEqual({
        status: "closed",
        relativePath: "cube.blend",
        recovery: true,
      });
      expect(recoveryOf(hostedDir)?.contents).toBe("left behind");
      const refused = yield* service
        .open({ threadId, relativePath: "cube.blend", workingCopy: false })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("recoveryPending");
      expect(NodeFS.existsSync(launchDir)).toBe(false);

      // A leftover leading its own group, whose Blender ignores SIGTERM and outlives it: the
      // service is ready at once, an open waits for the salvage, and the files are collected
      // only once nothing of that launch is still running.
      const groupDir = yield* tempDir("salvage-group");
      const group = leftover(groupDir, {});
      const childPidFile = NodePath.join(groupDir, "child.pid");
      const leader = NodeChildProcess.spawn(
        python,
        [
          "-c",
          [
            "import subprocess, sys, time",
            "subprocess.Popen([sys.executable, '-c', 'import os, signal, sys, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); open(sys.argv[1], \"w\").write(str(os.getpid())); time.sleep(600)', sys.argv[1], '--state-dir', sys.argv[2]])",
            "time.sleep(600)",
          ].join("\n"),
          childPidFile,
          group.launchDir,
        ],
        { cwd: group.launchDir, stdio: "ignore", detached: true },
      );
      yield* fileAppears(
        groupDir,
        childPidFile,
        () => NodeFS.existsSync(childPidFile) && NodeFS.readFileSync(childPidFile, "utf8") !== "",
      );
      const childPid = Number(NodeFS.readFileSync(childPidFile, "utf8"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const pid of [childPid, leader.pid!]) {
            try {
              process.kill(pid, "SIGKILL");
            } catch {}
          }
        }),
      );
      const running = () => {
        const stat = NodeFS.existsSync(`/proc/${childPid}/stat`)
          ? NodeFS.readFileSync(`/proc/${childPid}/stat`, "utf8")
          : "";
        return stat !== "" && !stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
      };
      leftover(groupDir, { helperPid: leader.pid! });
      const beside = yield* idleService(groupDir);
      expect(running(), "ready while the stubborn leftover still runs").toBe(true);
      const waited = yield* beside
        .open({ threadId, relativePath: "cube.blend", workingCopy: false })
        .pipe(Effect.flip);
      expect(waited.reason, "an open waits for the salvage").toBe("recoveryPending");
      expect(running(), "collected only once the whole group is gone").toBe(false);
      expect(recoveryOf(group.hostedDir)?.contents).toBe("left behind");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "leaves a Blender released at shutdown to finish its copy, refusing an open of its file in any thread meanwhile",
    () =>
      Effect.gen(function* () {
        const dir = yield* tempDir("salvage-released");
        const { hostedDir, launchDir } = leftover(dir, {});
        const done = NodePath.join(dir, "done");
        const signalled = NodePath.join(dir, "signalled");
        const readyFile = NodePath.join(dir, "ready");
        // Still writing its quit copy: it notes any signal, and exits once the test says.
        const helper = NodeChildProcess.spawn(
          python,
          [
            "-c",
            "import os, signal, sys, time\nsignal.signal(signal.SIGTERM, lambda *_: open(sys.argv[2], 'w').close())\nopen(sys.argv[3], 'w').close()\nwhile not os.path.exists(sys.argv[1]): time.sleep(0.05)",
            done,
            signalled,
            readyFile,
            "--state-dir",
            launchDir,
          ],
          { cwd: launchDir, stdio: "ignore", detached: true },
        );
        yield* Effect.addFinalizer(() => Effect.sync(() => helper.kill("SIGKILL")));
        yield* fileAppears(dir, readyFile);
        leftover(dir, {
          helperPid: helper.pid!,
          facts: { restore: "none", saved: false, changed: true },
        });
        NodeFS.writeFileSync(NodePath.join(launchDir, "outcome"), "released");
        const service = yield* idleService(dir);
        // Ready while it still runs: nothing waits for it.
        expect((yield* firstState(service)).status).toBe("stopped");
        // Its file is its own until it exits: an open of it, from any thread, says so at once.
        for (const id of [threadId, otherThreadId]) {
          const refused = yield* service
            .open({ threadId: id, relativePath: "cube.blend", workingCopy: false })
            .pipe(Effect.flip);
          expect(refused.reason).toBe("stillSaving");
        }
        // Nor is the copy it writes discarded, which would only come back once it exits.
        const discard = yield* service.dismiss({ threadId, key: CUBE }).pipe(Effect.flip);
        expect(discard.reason).toBe("stillSaving");
        NodeFS.writeFileSync(done, "");
        // Kept once it exits, and then an open finds the copy waiting.
        yield* service.threadState(threadId).pipe(
          Stream.filter((state) => state.status === "closed"),
          Stream.runHead,
        );
        const opening = yield* service
          .open({ threadId, relativePath: "cube.blend", workingCopy: false })
          .pipe(Effect.flip, Effect.forkChild);
        expect((yield* Fiber.join(opening)).reason).toBe("recoveryPending");
        expect(recoveryOf(hostedDir)?.contents).toBe("left behind");
        expect(NodeFS.existsSync(signalled)).toBe(false);
        expect(NodeFS.existsSync(launchDir)).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect("never stops a process that merely reuses a leftover helper's pid", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir("salvage-pid");
      // A process elsewhere, as one that took over the pid would be.
      const stranger = NodeChildProcess.spawn(python, ["-c", "import time; time.sleep(600)"], {
        cwd: dir,
        stdio: "ignore",
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => stranger.kill("SIGKILL")));
      leftover(dir, { helperPid: stranger.pid! });
      yield* firstState(yield* idleService(dir));
      expect(stranger.exitCode).toBeNull();
      expect(stranger.signalCode).toBeNull();
    }).pipe(Effect.scoped, onTestClock),
  );

  it.effect.each(SALVAGE_ROWS)("salvage at start: $name", (row) =>
    Effect.gen(function* () {
      const dir = yield* tempDir("salvage");
      const hostedDir = NodePath.join(dir, "userdata", "hosted-programs", "blender");
      row.left(dir, hostedDir);
      yield* row.check(yield* idleService(dir), dir, hostedDir);
    }).pipe(Effect.scoped, onTestClock),
  );

  it.effect(
    "another program's crashed launch comes back as its own card, kept by its own rules",
    () =>
      Effect.gen(function* () {
        const dir = yield* tempDir("salvage-other");
        const real = NodeFS.realpathSync(dir);
        // Blender's launch, closing as the server stopped.
        const { hostedDir } = leftover(dir, { facts: CHANGED });
        // FakeCAD's, under its own profile's folder, which crashed with the server: no outcome.
        const launchDir = NodePath.join(NodePath.dirname(hostedDir), "fakecad", "launches", "left");
        NodeFS.mkdirSync(NodePath.join(launchDir, "tmp"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(dir, "drawing.fcad"), "drawing\n");
        NodeFS.writeFileSync(
          NodePath.join(launchDir, "launch.json"),
          JSON.stringify({
            threadId,
            relativePath: "drawing.fcad",
            role: "working",
            workspaceRoot: real,
            profile: "fakecad",
          }),
        );
        NodeFS.writeFileSync(
          NodePath.join(launchDir, "run.json"),
          JSON.stringify({
            restore: "none",
            endFile: {
              file: { kind: "workspace", relativePath: "drawing.fcad" },
              path: NodePath.join(real, "drawing.fcad"),
              since: 0,
            },
            saved: false,
            clean: false,
          }),
        );
        // Its own autosave, and a file only Blender's rules would take.
        NodeFS.writeFileSync(
          NodePath.join(launchDir, "tmp", "drawing_1_autosave.fcad"),
          "autosaved work",
        );
        NodeFS.writeFileSync(NodePath.join(launchDir, "tmp", "quit.blend"), "not FakeCAD's");
        const autosaving: HostedProgramProfile = {
          ...FAKECAD,
          recovery: { files: [{ name: "{stem}_#_autosave.fcad" }], note: "FakeCAD autosaves." },
        };
        const bin = fakeTools(dir);
        const service = yield* serviceFor(
          layerFor({
            env: { PATH: bin },
            helper: NodePath.join(bin, "helper"),
            workspaceRoot: dir,
            baseDir: dir,
          }).pipe(
            Layer.provide(
              Layer.succeed(AgentProfiles, fixedProfiles([BLENDER_PROFILE, autosaving])),
            ),
          ),
        );
        const state = yield* service
          .threadState(threadId)
          .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
        // Blender's card is its own launch's, of cube.blend.
        expect(card(state)).toMatchObject({ status: "closed", relativePath: "cube.blend" });
        const [fakecad, ...rest] = othersOf(state);
        expect(rest).toEqual([]);
        assert.strictEqual(fakecad?.status, "crashed");
        if (fakecad?.status !== "crashed") return;
        expect(fakecad.program.id).toBe("fakecad");
        expect(fakecad.copies.map((copy) => [copy.file, copy.recovery])).toEqual([
          [{ kind: "workspace", relativePath: "drawing.fcad" }, true],
        ]);
        expect(recoveryOf(hostedDir, "fakecad|workspace:drawing.fcad")?.contents).toBe(
          "autosaved work",
        );
      }).pipe(Effect.scoped, onTestClock),
  );

  it.effect(
    "a launch's autosave is kept by the rules it launched with, though its profile changed since",
    () =>
      Effect.gen(function* () {
        const autosaving: HostedProgramProfile = {
          ...FAKECAD,
          recovery: { files: [{ name: "{stem}_#_autosave.fcad" }], note: "FakeCAD autosaves." },
        };
        const { dir, layer } = yield* fakecad("salvage-edited-profile", {}, autosaving);
        const programDir = NodePath.join(dir, "userdata", "hosted-programs", "fakecad");
        const launches = NodePath.join(programDir, "launches");
        const left = NodePath.join(dir, "left-launch");
        let launchName = "";
        yield* Effect.gen(function* () {
          const first = yield* serviceFor(layer);
          yield* first.open({ threadId, relativePath: "drawing.fcad" }, { profile: autosaving });
          yield* first.threadState(threadId).pipe(
            Stream.filter((state) => programEntry(state, "fakecad").status === "running"),
            Stream.runHead,
          );
          // It autosaves, and T3 dies: its launch folder is what it leaves.
          launchName = NodeFS.readdirSync(launches)[0]!;
          const tmp = NodePath.join(launches, launchName, "tmp");
          NodeFS.mkdirSync(tmp, { recursive: true });
          NodeFS.writeFileSync(NodePath.join(tmp, "drawing_1_autosave.fcad"), "autosaved work");
          NodeFS.cpSync(NodePath.join(launches, launchName), left, { recursive: true });
        }).pipe(Effect.scoped);
        for (const program of NodeFS.readdirSync(NodePath.dirname(programDir))) {
          NodeFS.rmSync(NodePath.join(NodePath.dirname(programDir), program, "recovery"), {
            recursive: true,
            force: true,
          });
        }
        NodeFS.cpSync(left, NodePath.join(launches, launchName), { recursive: true });
        // The person edited the profile while it ran: its autosaves now have another name.
        const edited: HostedProgramProfile = {
          ...FAKECAD,
          recovery: { files: [{ name: "{stem}.recover" }], note: "FakeCAD recovers." },
        };
        const service = yield* serviceFor(
          layer.pipe(
            Layer.provide(Layer.succeed(AgentProfiles, fixedProfiles([BLENDER_PROFILE, edited]))),
          ),
        );
        const state = yield* service
          .threadState(threadId)
          .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
        const [kept] = othersOf(state);
        assert(kept?.status === "crashed");
        expect(kept.copies.map((copy) => copy.recovery)).toEqual([true]);
        const blenderDir = NodePath.join(NodePath.dirname(programDir), "blender");
        expect(recoveryOf(blenderDir, "fakecad|workspace:drawing.fcad")?.contents).toBe(
          "autosaved work",
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "a leftover's autosave is kept by its own rules byte for byte, even named record.json, and one from before rules is kept whole",
    () =>
      Effect.gen(function* () {
        const dir = yield* tempDir("salvage-own-rules");
        const real = NodeFS.realpathSync(dir);
        const launches = NodePath.join(dir, "userdata", "hosted-programs", "fakecad", "launches");
        const rules = { files: [{ name: "record.json" }], extensions: [".fcad"] };
        // Two launches a stopped server left: one with the rules it ran by, one from before them.
        const leave = (
          name: string,
          file: string,
          launch: object,
          tmp: string,
          contents: Buffer,
        ) => {
          NodeFS.mkdirSync(NodePath.join(launches, name, "tmp"), { recursive: true });
          NodeFS.writeFileSync(NodePath.join(dir, file), "drawing\n");
          NodeFS.writeFileSync(
            NodePath.join(launches, name, "launch.json"),
            JSON.stringify({
              threadId,
              relativePath: file,
              role: "working",
              workspaceRoot: real,
              profile: "fakecad",
              ...launch,
            }),
          );
          NodeFS.writeFileSync(NodePath.join(launches, name, "tmp", tmp), contents);
        };
        const autosave = NodeCrypto.randomBytes(4096);
        leave("ruled", "drawing.fcad", { recovery: rules }, "record.json", autosave);
        // An autosave under a name today's rules don't take.
        leave("older", "other.fcad", {}, "other.old-autosave", Buffer.from("work"));
        // Two whose record can't be read or decoded: kept whole, to try again.
        leave("unreadable", "third.fcad", {}, "third.autosave", Buffer.from("unread work"));
        NodeFS.chmodSync(NodePath.join(launches, "unreadable", "launch.json"), 0o000);
        leave("invalid", "fourth.fcad", {}, "fourth.autosave", Buffer.from("undecoded work"));
        NodeFS.writeFileSync(NodePath.join(launches, "invalid", "launch.json"), "{ not json");
        const named: HostedProgramProfile = {
          ...FAKECAD,
          recovery: { files: rules.files, note: "FakeCAD autosaves as record.json." },
        };
        const bin = fakeTools(dir);
        const layer = layerFor({
          env: { PATH: bin },
          helper: NodePath.join(bin, "helper"),
          workspaceRoot: dir,
          baseDir: dir,
        }).pipe(
          Layer.provide(Layer.succeed(AgentProfiles, fixedProfiles([BLENDER_PROFILE, named]))),
        );
        for (const start of [1, 2]) {
          const copies = yield* Effect.scoped(
            Effect.gen(function* () {
              const service = yield* serviceFor(layer);
              yield* service.threadState(threadId).pipe(Stream.runHead);
              return yield* service.keptCopies(threadId);
            }),
          );
          const copy = copies.find(
            (kept) =>
              kept.recovery &&
              kept.file.kind === "workspace" &&
              kept.file.relativePath === "drawing.fcad",
          );
          assert(copy?.copyPath !== undefined, `start ${start}`);
          expect(NodeFS.readFileSync(copy.copyPath).equals(autosave), `start ${start}`).toBe(true);
          expect(
            NodeFS.readFileSync(
              NodePath.join(launches, "older", "tmp", "other.old-autosave"),
              "utf8",
            ),
            `start ${start}`,
          ).toBe("work");
          expect(filesUnder(NodePath.join(launches, "invalid", "tmp")), `start ${start}`).toEqual({
            "fourth.autosave": "undecoded work",
          });
          expect(
            filesUnder(NodePath.join(launches, "unreadable", "tmp")),
            `start ${start}`,
          ).toEqual({ "third.autosave": "unread work" });
        }
      }).pipe(Effect.scoped, onTestClock),
  );

  it.effect.each([
    { crashFile: "written after it launched", stale: false },
    { crashFile: "left from before it launched", stale: true },
  ])("a leftover's crash file beside the project $crashFile is kept only if new", ({ stale }) =>
    Effect.gen(function* () {
      const dir = yield* tempDir("salvage-crash-beside");
      const real = NodeFS.realpathSync(dir);
      const launchDir = NodePath.join(
        dir,
        "userdata",
        "hosted-programs",
        "fakecad",
        "launches",
        "left",
      );
      NodeFS.mkdirSync(NodePath.join(launchDir, "tmp"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(dir, "drawing.fcad"), "drawing\n");
      const launchedAt = (EARLIER_RUN_SECONDS + 1000) * 1000;
      NodeFS.writeFileSync(
        NodePath.join(launchDir, "launch.json"),
        JSON.stringify({
          threadId,
          relativePath: "drawing.fcad",
          role: "working",
          workspaceRoot: real,
          profile: "fakecad",
        }),
      );
      NodeFS.writeFileSync(
        NodePath.join(launchDir, "run.json"),
        JSON.stringify({
          restore: "none",
          endFile: {
            file: { kind: "workspace", relativePath: "drawing.fcad" },
            path: NodePath.join(real, "drawing.fcad"),
            since: launchedAt,
          },
          saved: false,
          clean: false,
        }),
      );
      const crashFile = NodePath.join(dir, "Crash.drawing.fcad");
      NodeFS.writeFileSync(crashFile, "crash work");
      const at = stale ? EARLIER_RUN_SECONDS : EARLIER_RUN_SECONDS + 2000;
      NodeFS.utimesSync(crashFile, at, at);
      const bin = fakeTools(dir);
      const service = yield* serviceFor(
        layerFor({
          env: { PATH: bin },
          helper: NodePath.join(bin, "helper"),
          workspaceRoot: dir,
          baseDir: dir,
        }).pipe(
          Layer.provide(
            Layer.succeed(AgentProfiles, fixedProfiles([BLENDER_PROFILE, CRASH_BESIDE])),
          ),
        ),
      );
      const state = yield* service
        .threadState(threadId)
        .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
      const [fakecad] = othersOf(state);
      assert.strictEqual(fakecad?.status, "crashed");
      if (fakecad?.status !== "crashed") return;
      expect(fakecad.copies.map((copy) => copy.recovery)).toEqual([!stale]);
      expect(NodeFS.readFileSync(crashFile, "utf8")).toBe("crash work");
    }).pipe(Effect.scoped, onTestClock),
  );
});

/** A working copy's record as builds before hosted programs read it: with no profile. */
const oldBuildReadsWorkingCopy = Schema.decodeUnknownOption(
  Schema.fromJsonString(WorkingCopyRecord.mapFields(Struct.omit(["profile"]))),
);

/** Every file under `root`, by its path there, with what it holds. */
const filesUnder = (root: string): Record<string, string> =>
  NodeFS.existsSync(root)
    ? Object.fromEntries(
        (NodeFS.readdirSync(root, { recursive: true }) as Array<string>)
          .filter((name) => NodeFS.statSync(NodePath.join(root, name)).isFile())
          .map((name) => [name, NodeFS.readFileSync(NodePath.join(root, name), "utf8")]),
      )
    : {};

liveShared("An upgrade from hosted Blender", (it) => {
  it.effect(
    "opens the recovery and held copies the old build kept, where it kept them, and writes new state under hosted-programs",
    () =>
      Effect.gen(function* () {
        const { dir: madeDir, layer, launches } = yield* standIn("upgrade", "");
        const dir = NodeFS.realpathSync(madeDir);
        const oldState = NodePath.join(dir, "userdata", "hosted-blender");
        const newState = NodePath.join(dir, "userdata", "hosted-programs", "blender");
        const at = (name: string) => NodePath.join(dir, name);
        const idOf = (path: string) =>
          NodeCrypto.createHash("sha256").update(`${threadId}\n${path}`).digest("hex");
        const recordIn = (state: string, id: string) =>
          JSON.parse(
            NodeFS.readFileSync(NodePath.join(state, "working-copies", id, "record.json"), "utf8"),
          );

        // As the old build left them: records with no profile, all under `hosted-blender/`.
        const now = yield* Clock.currentTimeMillis;
        waitingCopy(oldState, "recovery copy");
        const held = (name: string, master: string, inWorkspace: boolean, contents: string) => {
          NodeFS.writeFileSync(at(master), "master");
          const id = idOf(at(name));
          const recordDir = NodePath.join(oldState, "working-copies", id);
          const heldFile = inWorkspace
            ? at(NodePath.join(".t3", "held-working-copies", id, "copy.blend"))
            : NodePath.join(recordDir, "copy.blend");
          NodeFS.mkdirSync(recordDir, { recursive: true });
          NodeFS.mkdirSync(NodePath.dirname(heldFile), { recursive: true });
          NodeFS.writeFileSync(heldFile, contents);
          NodeFS.writeFileSync(
            NodePath.join(recordDir, "record.json"),
            JSON.stringify({
              threadId,
              master: at(master),
              path: at(name),
              relativePath: name,
              state: "held",
              heldAt: now,
              bytes: contents.length,
              threadTitle: "Hero pass",
              ...(inWorkspace ? { heldFile } : {}),
            }),
          );
          return id;
        };
        const workspaceCopy = workingCopyName("other.blend", threadId);
        const stateCopy = workingCopyName("third.blend", threadId);
        const workspaceHeld = held(workspaceCopy, "other.blend", true, "held in the workspace");
        const stateHeld = held(stateCopy, "third.blend", false, "held in T3's state");
        // T3's copy of the person's Blender settings, made on the old build's first launch.
        NodeFS.mkdirSync(NodePath.join(oldState, "user-resources", "config"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(oldState, "user-resources", "config", "userpref.blend"),
          "the person's preferences",
        );
        const before = filesUnder(oldState);

        const service = yield* serviceFor(layer);
        const states = yield* Queue.unbounded<HostedBlenderThreadState>();
        yield* service.threadState(threadId).pipe(
          Stream.runForEach((state) => Queue.offer(states, state)),
          Effect.forkScoped,
        );
        const next = (until: (state: HostedBlenderThreadState) => boolean) =>
          Queue.take(states).pipe(Effect.repeat({ until }));

        // Each is offered as it was, and nothing is moved or copied to the new place.
        const list = yield* service.heldCopies.pipe(
          Stream.filter((copies) => copies.length === 2),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(list.map((copy) => copy.path).toSorted()).toEqual(
          [at(workspaceCopy), at(stateCopy)].toSorted(),
        );
        const closed = yield* next((state) => "copies" in state);
        expect("copies" in closed && closed.copies.map((copy) => copy.key).toSorted()).toEqual(
          [CUBE, `workspace:${stateCopy}`, `workspace:${workspaceCopy}`].toSorted(),
        );
        expect(filesUnder(oldState)).toEqual(before);
        expect(filesUnder(newState)).toEqual({});

        // The recovery copy restores from where the old build kept it, with its settings copy.
        const session = recoveryOf(oldState)!.session;
        yield* service.reopen({ threadId, key: CUBE, restore: true });
        yield* next((state) => state.status === "running" && state.dirty);
        const reopened = launches().at(-1)!;
        expect(reopened[reopened.indexOf("--t3-recover") + 1]).toBe(session);
        expect(
          NodeFS.existsSync(
            NodePath.join(oldState, "user-resources", "scripts", "startup", "t3_hosted_gate.py"),
          ),
          "the old settings copy is the one used",
        ).toBe(true);
        expect(NodeFS.existsSync(NodePath.join(newState, "user-resources"))).toBe(false);
        // Discarded, it goes from there.
        yield* service.quit({ threadId, save: false, discard: true });
        yield* next((state) => state.status === "stopped" || state.status === "closed");
        expect(recoveryOf(oldState)).toBeNull();

        // Both held copies go back into the project, and their records, still where the old
        // build wrote them, are now written as Blender's.
        yield* service.putBackHeld({ threadId, path: at(workspaceCopy) });
        yield* service.putBackHeld({ threadId, path: at(stateCopy) });
        expect(NodeFS.readFileSync(at(workspaceCopy), "utf8")).toBe("held in the workspace");
        expect(NodeFS.readFileSync(at(stateCopy), "utf8")).toBe("held in T3's state");
        expect(recordIn(oldState, workspaceHeld)).toMatchObject({
          profile: "blender",
          state: "live",
        });
        expect(recordIn(oldState, stateHeld)).toMatchObject({ profile: "blender", state: "live" });

        // A copy made on the new build is recorded where an older build reads it too: both hold
        // a copy at the same place in the workspace, so one that couldn't see the other's would
        // hold over it after a downgrade.
        const newCopy = workingCopyName("cube.blend", threadId);
        NodeFS.writeFileSync(at(newCopy), "new copy");
        yield* madeCopy(service, {
          threadId,
          master: at("cube.blend"),
          path: at(newCopy),
          relativePath: newCopy,
        });
        const written = NodeFS.readFileSync(
          NodePath.join(oldState, "working-copies", idOf(at(newCopy)), "record.json"),
          "utf8",
        );
        expect(Option.getOrNull(oldBuildReadsWorkingCopy(written))).toMatchObject({
          path: at(newCopy),
          state: "live",
        });
        expect(JSON.parse(written)).toMatchObject({ profile: "blender" });
        expect(NodeFS.existsSync(NodePath.join(newState, "working-copies"))).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "offers the newer of two copies of a file kept in both state folders, and leaves the other on disk",
    () =>
      Effect.gen(function* () {
        const { dir, layer } = yield* standIn("upgrade-both", "");
        const oldState = NodePath.join(dir, "userdata", "hosted-blender");
        const newState = NodePath.join(dir, "userdata", "hosted-programs", "blender");
        // A copy of cube.blend as a build keeps it: its record, and its file when it has one.
        const kept = (state: string, keptAt: number, contents: string | null) => {
          const folder = NodePath.join(
            state,
            "recovery",
            Buffer.from(threadId).toString("base64url"),
            NodeCrypto.createHash("sha256").update(CUBE).digest("hex"),
          );
          NodeFS.rmSync(folder, { recursive: true, force: true });
          NodeFS.mkdirSync(folder, { recursive: true });
          if (contents !== null)
            NodeFS.writeFileSync(NodePath.join(folder, "session.blend"), contents);
          NodeFS.writeFileSync(
            NodePath.join(folder, "record.json"),
            JSON.stringify({
              threadId,
              file: { kind: "workspace", relativePath: "cube.blend" },
              kind: "closed",
              recovery: contents !== null,
              keptAt,
            }),
          );
          return folder;
        };
        const offered = Effect.gen(function* () {
          const service = yield* serviceFor(layer);
          return (yield* service.keptCopies(threadId)).map((copy) => ({
            keptAt: copy.keptAt,
            recovery: copy.recovery,
          }));
        });

        // Upgraded, downgraded, then upgraded again: the older build kept the newer work, and
        // this build's own record of the file, with nothing to restore, never hides it.
        const thisBuild = kept(newState, 1, null);
        const olderBuild = kept(oldState, 2, "work the older build kept");
        expect(yield* offered).toEqual([{ keptAt: 2, recovery: true }]);
        expect(NodeFS.existsSync(thisBuild)).toBe(true);

        // The other way round, this build's newer copy is offered, the older one left as it is.
        kept(newState, 3, "work this build kept");
        expect(yield* offered).toEqual([{ keptAt: 3, recovery: true }]);
        expect(NodeFS.readFileSync(NodePath.join(olderBuild, "session.blend"), "utf8")).toBe(
          "work the older build kept",
        );

        // A newer record with nothing to restore, as a downgraded server's crash before its
        // autosave leaves, never hides a copy that has one.
        kept(oldState, 4, null);
        expect(yield* offered).toEqual([{ keptAt: 3, recovery: true }]);

        // Discarding the file's copy discards both, so the older one isn't offered again.
        const service = yield* serviceFor(layer);
        yield* service.dismiss({ threadId, key: CUBE });
        expect(NodeFS.existsSync(thisBuild)).toBe(false);
        expect(NodeFS.existsSync(olderBuild)).toBe(false);
        expect(yield* offered).toEqual([]);
      }).pipe(Effect.scoped),
  );
});

liveShared("B19: a finished thread's working copy is held", (it) => {
  const COPY = workingCopyName("cube.blend", threadId);
  const OTHER_COPY = workingCopyName("other.blend", threadId);
  /** A workspace with cube.blend and the copy of it T3 made for the thread, and no Blender. */
  const heldHost = Effect.fn(function* (
    prefix: string,
    host: Pick<
      Host,
      | "threadSettled"
      | "threadArchived"
      | "holdGate"
      | "fileSystem"
      | "beforeThreadLookup"
      | "readiness"
    > = {},
    // The workspace's folder under the test's, which is T3's base folder too.
    project = ".",
  ) {
    const dir = NodeFS.realpathSync(yield* tempDir(prefix));
    const workspace = NodePath.join(dir, project);
    NodeFS.mkdirSync(workspace, { recursive: true });
    // A Blender that stays starting until it is quit, never launching anything.
    const bin = fakeTools(dir, WAITING_HELPER);
    NodeFS.writeFileSync(NodePath.join(workspace, "cube.blend"), "master");
    NodeFS.writeFileSync(NodePath.join(workspace, COPY), "working copy");
    const hostOf = (patch: Pick<Host, "threadSettled"> = {}): Host => ({
      env: { PATH: bin },
      helper: NodePath.join(bin, "helper"),
      workspaceRoot: workspace,
      baseDir: dir,
      ...host,
      ...patch,
    });
    const layer = layerFor(hostOf());
    const at = (name: string) => NodePath.join(workspace, name);
    const record = (
      service: HostedProgram.HostedProgram["Service"],
      name = COPY,
      master = "cube.blend",
      thread: ThreadId = threadId,
    ) =>
      madeCopy(service, {
        threadId: thread,
        master: at(master),
        path: at(name),
        relativePath: name,
      });
    const heldWhen = (
      service: HostedProgram.HostedProgram["Service"],
      done: (list: HostedBlenderHeldList) => boolean,
    ) =>
      service.heldCopies.pipe(Stream.filter(done), Stream.runHead, Effect.map(Option.getOrThrow));
    // Held in the workspace, on the project's drive; the record stays in T3's state.
    const heldFile = (id: string) =>
      NodePath.join(workspace, ".t3", "held-working-copies", id, "copy.blend");
    const recordDir = (id: string) =>
      NodePath.join(dir, "userdata", "hosted-blender", "working-copies", id);
    const stateFile = (id: string) => NodePath.join(recordDir(id), "copy.blend");
    const recordOf = (name = COPY) => {
      const root = NodePath.join(dir, "userdata", "hosted-blender", "working-copies");
      for (const id of NodeFS.existsSync(root) ? NodeFS.readdirSync(root) : []) {
        const written = JSON.parse(
          NodeFS.readFileSync(NodePath.join(root, id, "record.json"), "utf8"),
        );
        if (written.path === at(name))
          return { id, ...written, files: NodeFS.readdirSync(NodePath.join(root, id)) };
      }
      return undefined;
    };
    return {
      dir,
      workspace,
      layer,
      at,
      record,
      heldWhen,
      heldFile,
      recordDir,
      stateFile,
      recordOf,
      start: serviceFor(layer),
      startWith: servicesFor(layer),
      /** A restart, with the thread as T3's database has it by then. */
      restart: (patch: Pick<Host, "threadSettled">) => servicesFor(layerFor(hostOf(patch))),
    };
  });

  it.effect("a held copy reopened after a restart brings its master back to the thread", () =>
    Effect.gen(function* () {
      const { record, heldWhen, start } = yield* heldHost("held-master-again");
      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* start;
          yield* record(service);
          yield* service.closeOnSettle({ threadId });
          yield* heldWhen(service, (list) => list.length === 1 && list[0]!.leftInProject !== true);
        }),
      );
      const service = yield* start;
      expect(yield* firstMaster(service, threadId)).toEqual({ status: "none" });
      yield* service.reopen({ threadId, key: `workspace:${COPY}`, restore: false });
      expect(yield* firstMaster(service, threadId)).toMatchObject({ relativePath: "cube.blend" });
    }).pipe(Effect.scoped),
  );

  it.effect("settling or archiving moves the copy out of the project, and its backups go", () =>
    Effect.gen(function* () {
      const { at, record, heldWhen, heldFile, startWith } = yield* heldHost("held-settle");
      NodeFS.writeFileSync(at(`${COPY}1`), "backup");
      NodeFS.writeFileSync(at("notes.py"), "script");
      const git = (...args: ReadonlyArray<string>) =>
        NodeChildProcess.execFileSync("git", args, { cwd: at("."), encoding: "utf8" });
      git("init", "-q");
      const inode = NodeFS.statSync(at(COPY)).ino;
      const { service, thread } = yield* startWith;
      yield* record(service);
      yield* service.closeOnSettle({ threadId });
      const [held] = yield* heldWhen(service, (list) => list.length === 1);
      expect(held).toMatchObject({ threadTitle: "Hero pass", path: at(COPY), bytes: 12 });
      expect(held!.expiresAt! - held!.heldAt).toBe(Duration.toMillis(Duration.days(30)));
      // Held on the project's own drive, in its hidden folder, by a rename: the same file.
      expect(NodeFS.statSync(heldFile(held!.id)).ino).toBe(inode);
      expect(NodeFS.readFileSync(heldFile(held!.id), "utf8")).toBe("working copy");
      // Git never sees it, and the project's own ignore rules are untouched.
      expect(git("status", "--porcelain", "--untracked-files=all")).not.toContain(".t3");
      expect(NodeFS.existsSync(at(".gitignore"))).toBe(false);
      // Nor can it be opened as a file of the project, or chosen as a master.
      const refused = yield* service
        .open({
          threadId: otherThreadId,
          relativePath: `.t3/held-working-copies/${held!.id}/copy.blend`,
          workingCopy: false,
        })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("notInWorkspace");
      // Only the copy and its backups leave; the master and every other file stay.
      const left = NodeFS.readdirSync(NodePath.dirname(at(COPY)));
      expect(left).toEqual(expect.arrayContaining(["cube.blend", "notes.py"]));
      expect(left.filter((name) => name.includes(".wip-"))).toEqual([]);
      // The pane offers it as the thread's kept copy, and Reopen puts it back and opens it.
      const key = `workspace:${COPY}`;
      expect(
        yield* service.threadState(threadId).pipe(
          Stream.filter((state) => "copies" in state),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        ),
      ).toMatchObject({ status: "closed", copies: [{ key, held: true, recovery: false }] });
      yield* service.reopen({ threadId, key, restore: true });
      expect(NodeFS.readFileSync(at(COPY), "utf8")).toBe("working copy");
      // Back by a link, as it left by a rename: still the same file, and nothing left held.
      expect(NodeFS.statSync(at(COPY)).ino).toBe(inode);
      expect(NodeFS.existsSync(heldFile(held!.id))).toBe(false);
      // The thread is still settled, so its Blender quitting holds the copy again.
      yield* service.quit({ threadId, save: false });
      yield* heldWhen(service, (list) => list.length === 1);
      expect(NodeFS.existsSync(at(COPY))).toBe(false);
      yield* service.putBackHeld({ threadId, path: at(COPY) });
      // Then held again when the thread is archived instead.
      yield* heldWhen(service, (list) => list.length === 0);
      yield* thread(threadId, { archived: true });
      yield* service.closeOnSettle({ threadId });
      yield* heldWhen(service, (list) => list.length === 1);
      expect(NodeFS.existsSync(at(COPY))).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "on another drive, a hold never deletes a save that lands as it copies, nor leaves a failed copy behind",
    () => {
      // Runs as each copy into T3's state finishes; a test sets what happens then.
      let afterCopy: () => Effect.Effect<void, PlatformError.PlatformError> = () => Effect.void;
      // Runs at the hold's next thread lookup, once a copy has finished.
      let atLookup: (() => void) | null = null;
      // Runs as the hold renames the project's file aside, once it has.
      let afterAside: (() => void) | null = null;
      // Told as each hold has the copy's lock, before it moves anything.
      let holding: Deferred.Deferred<void> | null = null;
      // A save as Blender makes one: a new file renamed over the old, so a new inode.
      const save = (file: string, contents: string) => {
        NodeFS.writeFileSync(`${file}.saving`, contents);
        NodeFS.renameSync(`${file}.saving`, file);
      };
      return Effect.gen(function* () {
        const { at, record, heldWhen, stateFile, recordOf, start } = yield* heldHost(
          "held-other-drive",
          {
            fileSystem: (base) => {
              const drive = otherDrive(() => afterCopy())(base);
              return {
                ...drive,
                rename: (from, to) =>
                  drive.rename(from, to).pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        if (to.endsWith(".t3-hold")) afterAside?.();
                      }),
                    ),
                  ),
              };
            },
            beforeThreadLookup: () =>
              Effect.sync(() => {
                const run = atLookup;
                atLookup = null;
                run?.();
              }),
            holdGate: () => (holding === null ? Effect.void : Deferred.succeed(holding, undefined)),
          },
        );
        const service = yield* start;
        yield* record(service);
        const settleAndWait = Effect.gen(function* () {
          const gated = yield* Deferred.make<void>();
          holding = gated;
          yield* service.closeOnSettle({ threadId });
          yield* Deferred.await(gated);
          // Takes the copy's lock, so it waits for the hold, and settles nothing itself.
          yield* record(service);
        });

        // The disk fills as the copy is written: nothing is left in T3's state, and the copy is
        // still live in the project, to hold again later.
        const failed = yield* Deferred.make<void>();
        afterCopy = () =>
          Deferred.succeed(failed, undefined).pipe(
            Effect.andThen(Effect.fail(systemError("copyFile", at(COPY), "ENOSPC"))),
          );
        yield* service.closeOnSettle({ threadId });
        yield* Deferred.await(failed);
        yield* record(service);
        expect(recordOf()).toMatchObject({ state: "live", files: ["record.json"] });
        expect(NodeFS.readFileSync(at(COPY), "utf8")).toBe("working copy");

        // Desktop Blender saves the copy just after it is copied out: that save stays in the
        // project, and nothing is held.
        afterCopy = () =>
          Effect.sync(() => {
            atLookup = () => save(at(COPY), "saved on the desktop");
          });
        yield* settleAndWait;
        expect(NodeFS.readFileSync(at(COPY), "utf8")).toBe("saved on the desktop");
        expect(recordOf()).toMatchObject({ state: "live", files: ["record.json"] });
        expect(yield* service.heldWorkingCopies(threadId)).toEqual([]);

        // Saved again as the hold sets the first save aside: neither is lost, and Settings says
        // where the earlier one is.
        afterCopy = () =>
          Effect.sync(() => {
            atLookup = () => save(at(COPY), "saved on the desktop again");
            afterAside = () => {
              afterAside = null;
              save(at(COPY), "and once more");
            };
          });
        yield* settleAndWait;
        const aside = NodePath.join(NodePath.dirname(at(COPY)), `.${COPY}.t3-hold`);
        expect(NodeFS.readFileSync(at(COPY), "utf8")).toBe("and once more");
        expect(NodeFS.readFileSync(aside, "utf8")).toBe("saved on the desktop again");
        expect(yield* heldWhen(service, (list) => list.length === 1)).toMatchObject([
          { leftInProject: true, setAside: aside },
        ]);

        // Once the person moves the newer file away, the next hold puts the save back first
        // and holds that.
        afterCopy = () => Effect.void;
        NodeFS.renameSync(at(COPY), at("kept by hand.blend"));
        yield* settleAndWait;
        const [held] = yield* heldWhen(
          service,
          (list) => list.length === 1 && list[0]!.leftInProject !== true,
        );
        // Across a mount it is held in T3's own state instead.
        expect(NodeFS.readFileSync(stateFile(held!.id), "utf8")).toBe("saved on the desktop again");
        expect(NodeFS.existsSync(aside)).toBe(false);
        expect(NodeFS.existsSync(at(COPY))).toBe(false);
        expect(held!.bytes).toBe("saved on the desktop again".length);
      }).pipe(Effect.scoped);
    },
  );

  it.effect("across drives a copy keeps who may read it, held and put back", () =>
    Effect.gen(function* () {
      const { at, record, heldWhen, heldFile, stateFile, start } = yield* heldHost(
        "held-other-drive-access",
        { fileSystem: otherDrive(() => Effect.void) },
      );
      const aclOf = (file: string) =>
        NodeChildProcess.execFileSync("getfacl", ["-p", "--omit-header", "--skip-base", file], {
          encoding: "utf8",
        });
      NodeFS.chmodSync(at(COPY), 0o600);
      const acl = (() => {
        try {
          NodeChildProcess.execFileSync("setfacl", ["-m", "u:nobody:r", at(COPY)]);
          return aclOf(at(COPY));
        } catch {
          return null;
        }
      })();
      const accessOf = (file: string) => ({
        mode: NodeFS.statSync(file).mode & 0o7777,
        acl: acl === null ? null : aclOf(file),
      });
      const before = accessOf(at(COPY));
      const service = yield* start;
      yield* record(service);
      yield* service.closeOnSettle({ threadId });
      const [held] = yield* heldWhen(service, (list) => list.length === 1);
      const heldAt = [stateFile(held!.id), heldFile(held!.id)].find((file) =>
        NodeFS.existsSync(file),
      );
      expect(NodeFS.existsSync(at(COPY))).toBe(false);
      expect(accessOf(heldAt!)).toEqual(before);
      yield* service.putBackHeld({ threadId, path: at(COPY) });
      expect(NodeFS.readFileSync(at(COPY), "utf8")).toBe("working copy");
      expect(accessOf(at(COPY))).toEqual(before);
    }).pipe(Effect.scoped),
  );

  it.effect("holds a copy in T3's state when the held folder leads out of the workspace", () =>
    Effect.gen(function* () {
      const { dir, workspace, at, record, heldWhen, stateFile, start } = yield* heldHost(
        "held-symlinked",
        {},
        "project",
      );
      const elsewhere = NodePath.join(dir, "elsewhere");
      NodeFS.mkdirSync(elsewhere);
      NodeFS.symlinkSync(elsewhere, NodePath.join(workspace, ".t3"));
      const service = yield* start;
      yield* record(service);
      yield* service.closeOnSettle({ threadId });
      const [held] = yield* heldWhen(service, (list) => list.length === 1);
      expect(NodeFS.readFileSync(stateFile(held!.id), "utf8")).toBe("working copy");
      expect(NodeFS.readdirSync(elsewhere)).toEqual([]);
      yield* service.putBackHeld({ threadId, path: at(COPY) });
      expect(NodeFS.readFileSync(at(COPY), "utf8")).toBe("working copy");

      // A symlink to a folder inside the workspace holds nothing there either: a held file
      // there would be named by a path the guards against opening it don't know.
      const inside = at("assets");
      NodeFS.mkdirSync(inside);
      NodeFS.rmSync(NodePath.join(workspace, ".t3"));
      NodeFS.symlinkSync(inside, NodePath.join(workspace, ".t3"));
      yield* service.closeOnSettle({ threadId });
      yield* heldWhen(service, (list) => list.length === 1 && list[0]!.heldAt > held!.heldAt);
      expect(NodeFS.readFileSync(stateFile(held!.id), "utf8")).toBe("working copy");
      expect(NodeFS.readdirSync(inside)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "a Reopen or an agent's start Hosted Blender can't launch leaves the held copy held",
    () =>
      Effect.gen(function* () {
        const { at, record, heldWhen, start } = yield* heldHost("held-refused-reopen", {
          readiness: { status: "notSetUp", missing: ["enabled"] },
        });
        const service = yield* start;
        yield* record(service);
        yield* service.closeOnSettle({ threadId });
        yield* heldWhen(service, (list) => list.length === 1);
        const refused = yield* service
          .reopen({ threadId, key: `workspace:${COPY}`, restore: true })
          .pipe(Effect.flip);
        expect(refused.reason).toBe("notSetUp");
        // blender_start puts the copy back before it opens it, and is refused the same way.
        const unstarted = yield* service
          .putBackHeld({ threadId, path: at(COPY) })
          .pipe(Effect.flip);
        expect(unstarted.reason).toBe("notSetUp");
        expect(NodeFS.existsSync(at(COPY))).toBe(false);
        expect(yield* heldWhen(service, () => true)).toHaveLength(1);
      }).pipe(Effect.scoped),
  );

  it.effect("a move a crash interrupted ends with one whole copy, never none", () =>
    Effect.gen(function* () {
      let failWrites: (() => void) | null = null;
      // Holds a hold once it has copied the file out, before removing it from the project.
      let paused: {
        readonly copied: Deferred.Deferred<void>;
        readonly release: Deferred.Deferred<void>;
      } | null = null;
      const gated = yield* Deferred.make<void>();
      const { at, record, heldWhen, heldFile, recordDir, stateFile, start, startWith } =
        yield* heldHost("held-crash", {
          holdGate: () =>
            Effect.sync(() => failWrites?.()).pipe(
              Effect.andThen(
                failWrites === null ? Effect.void : Deferred.succeed(gated, undefined),
              ),
              Effect.andThen(
                paused === null
                  ? Effect.void
                  : Deferred.succeed(paused.copied, undefined).pipe(
                      Effect.andThen(Deferred.await(paused.release)),
                    ),
              ),
            ),
        });
      const first = yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* start;
          yield* record(service);
          yield* service.closeOnSettle({ threadId });
          return (yield* heldWhen(service, (list) => list.length === 1))[0]!;
        }),
      );
      const recordPath = NodePath.join(recordDir(first.id), "record.json");
      const holding = (aside?: string) => {
        const written = JSON.parse(NodeFS.readFileSync(recordPath, "utf8"));
        NodeFS.writeFileSync(recordPath, JSON.stringify({ ...written, state: "holding", aside }));
      };
      // Copied out but not yet removed: the project's file is still the copy, and held again.
      NodeFS.copyFileSync(heldFile(first.id), at(COPY));
      holding();
      const again = yield* Effect.scoped(
        start.pipe(Effect.flatMap((service) => heldWhen(service, (list) => list.length === 1))),
      );
      expect(again[0]?.id).toBe(first.id);
      expect(NodeFS.existsSync(at(COPY))).toBe(false);
      expect(NodeFS.readFileSync(heldFile(first.id), "utf8")).toBe("working copy");
      // Removed but not yet marked held: the held copy is whole, so it stays held.
      holding();
      const held = yield* Effect.scoped(
        start.pipe(Effect.flatMap((service) => heldWhen(service, (list) => list.length === 1))),
      );
      expect(held[0]?.id).toBe(first.id);
      expect(NodeFS.readFileSync(heldFile(first.id), "utf8")).toBe("working copy");

      // On another drive, the project's file set aside to be checked once copied out: it goes
      // back, the newest the project had, and the pass at start holds it again.
      const aside = NodePath.join(NodePath.dirname(at(COPY)), `.${COPY}.t3-hold`);
      const restarted = (done: (list: HostedBlenderHeldList) => boolean) =>
        Effect.scoped(start.pipe(Effect.flatMap((service) => heldWhen(service, done))));
      NodeFS.writeFileSync(aside, "set aside");
      holding(aside);
      yield* restarted((list) => list.length === 1);
      expect(NodeFS.readFileSync(heldFile(first.id), "utf8")).toBe("set aside");
      expect(NodeFS.existsSync(aside)).toBe(false);
      expect(NodeFS.existsSync(at(COPY))).toBe(false);
      // Set aside while another file took its place: both stay, and Settings says where.
      NodeFS.writeFileSync(aside, "set aside again");
      NodeFS.writeFileSync(at(COPY), "saved since");
      holding(aside);
      expect(yield* restarted((list) => list.length === 1)).toMatchObject([
        { leftInProject: true, setAside: aside },
      ]);
      expect(NodeFS.readFileSync(aside, "utf8")).toBe("set aside again");
      expect(NodeFS.readFileSync(at(COPY), "utf8")).toBe("saved since");
      NodeFS.rmSync(aside);
      NodeFS.writeFileSync(at(COPY), "working copy");
      yield* restarted((list) => list.length === 1 && list[0]!.leftInProject !== true);
      // A file at that name the record doesn't name is the person's: left where it is.
      NodeFS.writeFileSync(aside, "the person's own");
      holding();
      yield* restarted((list) => list.length === 1 && list[0]!.leftInProject !== true);
      expect(NodeFS.readFileSync(heldFile(first.id), "utf8")).toBe("working copy");
      expect(NodeFS.readFileSync(aside, "utf8")).toBe("the person's own");
      NodeFS.rmSync(aside);

      // Held by an earlier build, in T3's state, its record naming no place: still put back.
      const { heldFile: _, ...earlier } = JSON.parse(NodeFS.readFileSync(recordPath, "utf8"));
      NodeFS.writeFileSync(recordPath, JSON.stringify(earlier));
      NodeFS.renameSync(heldFile(first.id), stateFile(first.id));
      expect(
        yield* Effect.scoped(
          start.pipe(
            Effect.flatMap((service) => service.putBackHeld({ threadId, path: at(COPY) })),
          ),
        ),
      ).toEqual({ masterChanged: false });
      expect(NodeFS.existsSync(stateFile(first.id))).toBe(false);
      expect(
        NodeFS.readFileSync(NodeFS.existsSync(at(COPY)) ? at(COPY) : heldFile(first.id), "utf8"),
      ).toBe("working copy");

      // No crash: the hold's last record write fails (a full disk, say) once the project's file
      // is gone. The thread's next start still gets its own copy back, not a fresh one.
      const { service, thread } = yield* startWith;
      yield* service.putBackHeld({ threadId, path: at(COPY) });
      // Its record can't be written, though the copy can be moved in beside it.
      const blocked = `${recordPath}.partial`;
      failWrites = () => NodeFS.mkdirSync(blocked);
      yield* service.closeOnSettle({ threadId });
      yield* Deferred.await(gated);
      // Waits for the hold to let go of the copy; its own write fails the same way, and says so.
      const unkept = yield* service.keepHeld([{ id: first.id, heldAt: -1 }]).pipe(Effect.flip);
      expect(unkept.reason).toBe("heldCopyNotKept");
      failWrites = null;
      NodeFS.rmdirSync(blocked);
      expect(NodeFS.existsSync(at(COPY))).toBe(false);
      expect(yield* service.putBackHeld({ threadId, path: at(COPY) })).toEqual({
        masterChanged: false,
      });
      expect(NodeFS.readFileSync(at(COPY), "utf8")).toBe("working copy");

      // No crash: the thread is made active while its copy is mid-move. The move waits under
      // the copy's lock and leaves the copy in the project: nothing held, nothing to put back.
      paused = { copied: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() };
      yield* service.closeOnSettle({ threadId });
      yield* Deferred.await(paused.copied);
      yield* thread(threadId, { settled: false });
      yield* Deferred.succeed(paused.release, undefined);
      expect(
        yield* service.putBackHeld({ threadId, path: at(COPY) }),
        "an active thread's copy is never held",
      ).toBeNull();
      expect(NodeFS.readFileSync(at(COPY), "utf8")).toBe("working copy");
      expect(yield* service.heldWorkingCopies(threadId)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("a put-back stopped after its link finishes, and the copy can be held again", () => {
    // A held name whose removal fails, as on a folder the person can't write.
    let stuck: string | null = null;
    return Effect.gen(function* () {
      const { at, record, heldWhen, heldFile, recordDir, recordOf, start, restart } =
        yield* heldHost("held-link-back", {
          fileSystem: (base) => ({
            ...base,
            remove: (path, options) =>
              path === stuck
                ? Effect.fail(systemError("remove", path, "EACCES"))
                : base.remove(path, options),
          }),
        });
      const held = yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* start;
          yield* record(service);
          yield* service.closeOnSettle({ threadId });
          return (yield* heldWhen(service, (list) => list.length === 1))[0]!;
        }),
      );
      // T3 stopped once the copy was linked back, before the held name was removed.
      const recordPath = NodePath.join(recordDir(held.id), "record.json");
      const written = JSON.parse(NodeFS.readFileSync(recordPath, "utf8"));
      NodeFS.writeFileSync(recordPath, JSON.stringify({ ...written, state: "returning" }));
      // Another file of the same length took the name: it isn't the copy, so both stay.
      NodeFS.writeFileSync(at(COPY), "someone else");
      expect("someone else".length).toBe("working copy".length);
      const inTheWay = yield* Effect.scoped(
        start.pipe(
          Effect.flatMap((service) =>
            service.putBackHeld({ threadId, path: at(COPY) }).pipe(Effect.flip),
          ),
        ),
      );
      expect(inTheWay.reason).toBe("heldCopyInTheWay");
      expect(recordOf()).toMatchObject({ state: "held" });
      expect(NodeFS.readFileSync(heldFile(held.id), "utf8")).toBe("working copy");
      expect(NodeFS.readFileSync(at(COPY), "utf8")).toBe("someone else");
      NodeFS.rmSync(at(COPY));
      NodeFS.writeFileSync(recordPath, JSON.stringify({ ...written, state: "returning" }));
      NodeFS.linkSync(heldFile(held.id), at(COPY));
      // Made active again meanwhile, so the pass at start doesn't hold it again at once.
      const { service, thread } = yield* restart({ threadSettled: false });
      expect(recordOf()).toMatchObject({ state: "live" });
      expect(NodeFS.existsSync(heldFile(held.id))).toBe(false);
      expect(NodeFS.statSync(at(COPY)).nlink).toBe(1);
      yield* thread(threadId, { settled: true });
      yield* service.closeOnSettle({ threadId });
      const [again] = yield* heldWhen(service, (list) => list.length === 1);
      expect(again?.leftInProject).toBeUndefined();

      // The held name can't be removed as it goes back: the copy stays returning, and the
      // next try finishes it, so it can be held again.
      stuck = heldFile(held.id);
      const refused = yield* service.putBackHeld({ threadId, path: at(COPY) }).pipe(Effect.flip);
      stuck = null;
      expect(refused.reason).toBe("restoreFailed");
      expect(recordOf()).toMatchObject({ state: "returning" });
      yield* service.putBackHeld({ threadId, path: at(COPY) });
      expect(recordOf()).toMatchObject({ state: "live" });
      expect(NodeFS.statSync(at(COPY)).nlink).toBe(1);
      yield* service.closeOnSettle({ threadId });
      const [third] = yield* heldWhen(
        service,
        (list) => list.length === 1 && list[0]!.heldAt > again!.heldAt,
      );
      expect(third?.leftInProject).toBeUndefined();
      expect(NodeFS.existsSync(at(COPY))).toBe(false);
    }).pipe(Effect.scoped);
  });

  it.effect(
    "on a drive with no hard links a held copy goes back as it left, never over a file there",
    () =>
      Effect.gen(function* () {
        // exFAT, FAT32 and many SMB mounts: every link fails, and a test may act just before.
        let beforeLink: ((to: string) => void) | null = null;
        const copied: Array<string> = [];
        const { at, record, heldWhen, heldFile, recordDir, recordOf, stateFile, start } =
          yield* heldHost("held-no-links", {
            fileSystem: (base) => ({
              ...base,
              link: (from, to) =>
                Effect.sync(() => beforeLink?.(to)).pipe(
                  Effect.andThen(Effect.fail(systemError("link", from, "EPERM"))),
                ),
              copyFile: (from, to) =>
                Effect.sync(() => copied.push(to)).pipe(Effect.andThen(base.copyFile(from, to))),
            }),
          });
        const withService = <A, E>(
          use: (service: HostedProgram.HostedProgram["Service"]) => Effect.Effect<A, E>,
        ) => Effect.scoped(start.pipe(Effect.flatMap(use)));
        const isHeld = (list: HostedBlenderHeldList) =>
          list.length === 1 && list[0]!.leftInProject !== true && recordOf()?.state === "held";
        const inode = NodeFS.statSync(at(COPY)).ino;
        const held = yield* withService((service) =>
          Effect.gen(function* () {
            yield* record(service);
            // The copy's own making copied the master; from here nothing may be copied.
            copied.length = 0;
            yield* service.closeOnSettle({ threadId });
            const [first] = yield* heldWhen(service, isHeld);

            // A file that takes the copy's name as it goes back is never replaced.
            beforeLink = (to) => {
              beforeLink = null;
              NodeFS.writeFileSync(to, "the person's own");
            };
            const refused = yield* service
              .putBackHeld({ threadId, path: at(COPY) })
              .pipe(Effect.flip);
            expect(refused.reason).toBe("heldCopyInTheWay");
            expect(NodeFS.readFileSync(at(COPY), "utf8")).toBe("the person's own");
            expect(NodeFS.readFileSync(heldFile(first!.id), "utf8")).toBe("working copy");
            expect(recordOf()).toMatchObject({ state: "held" });

            // Once it is gone the copy goes back by a rename, the same file, nothing copied.
            NodeFS.rmSync(at(COPY));
            expect(yield* service.putBackHeld({ threadId, path: at(COPY) })).toEqual({
              masterChanged: false,
            });
            expect(NodeFS.statSync(at(COPY)).ino).toBe(inode);
            expect(NodeFS.statSync(at(COPY)).nlink).toBe(1);
            expect(NodeFS.existsSync(heldFile(first!.id))).toBe(false);
            expect(copied).toEqual([]);
            expect(recordOf()).toMatchObject({ state: "live" });
            // And it can be held again.
            yield* service.closeOnSettle({ threadId });
            yield* heldWhen(service, (list) => isHeld(list) && list[0]!.heldAt > first!.heldAt);
            expect(NodeFS.existsSync(at(COPY))).toBe(false);
            return first!;
          }),
        );

        // T3 stopped after claiming the name with an empty file, before the rename: the empty
        // file is T3's, so the copy stays held, never in the way, and the next Reopen has it.
        const recordPath = NodePath.join(recordDir(held.id), "record.json");
        const rewrite = (change: object) =>
          NodeFS.writeFileSync(
            recordPath,
            JSON.stringify({ ...JSON.parse(NodeFS.readFileSync(recordPath, "utf8")), ...change }),
          );
        rewrite({ state: "returning" });
        NodeFS.writeFileSync(at(COPY), "");
        yield* withService((service) =>
          Effect.gen(function* () {
            yield* heldWhen(service, isHeld);
            expect(NodeFS.existsSync(at(COPY))).toBe(false);
            yield* service.putBackHeld({ threadId, path: at(COPY) });
            expect(NodeFS.readFileSync(at(COPY), "utf8")).toBe("working copy");
            yield* service.closeOnSettle({ threadId });
            yield* heldWhen(service, (list) => list.length === 1 && !NodeFS.existsSync(at(COPY)));
          }),
        );

        // A file a hold across drives set aside goes back the same way, over its empty claim,
        // and the pass at start holds it again.
        const aside = NodePath.join(NodePath.dirname(at(COPY)), `.${COPY}.t3-hold`);
        NodeFS.writeFileSync(aside, "set aside");
        NodeFS.writeFileSync(at(COPY), "");
        rewrite({ state: "holding", aside });
        yield* withService((service) =>
          heldWhen(service, (list) => isHeld(list) && !NodeFS.existsSync(at(COPY))),
        );
        expect(NodeFS.existsSync(aside)).toBe(false);
        expect(NodeFS.readFileSync(heldFile(held.id), "utf8")).toBe("set aside");

        // Held in T3's state by an earlier build: copied back whole, then renamed into place.
        const {
          heldFile: _,
          aside: __,
          ...earlier
        } = JSON.parse(NodeFS.readFileSync(recordPath, "utf8"));
        NodeFS.writeFileSync(recordPath, JSON.stringify(earlier));
        NodeFS.renameSync(heldFile(held.id), stateFile(held.id));
        yield* withService((service) => service.putBackHeld({ threadId, path: at(COPY) }));
        expect(NodeFS.readFileSync(at(COPY), "utf8")).toBe("set aside");
        expect(NodeFS.existsSync(stateFile(held.id))).toBe(false);
        expect(
          NodeFS.readdirSync(NodePath.dirname(at(COPY))).filter((name) =>
            name.startsWith(".t3-wip-"),
          ),
        ).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect("leaves a file it can't prove is its own copy, and says so", () =>
    Effect.gen(function* () {
      const { at, record, heldWhen, start } = yield* heldHost("held-refuse");
      // Hard-linked to the master, and a symlink to it: moving either could take the master.
      NodeFS.rmSync(at(COPY));
      NodeFS.linkSync(at("cube.blend"), at(COPY));
      const otherCopy = workingCopyName("cube.blend", otherThreadId);
      NodeFS.symlinkSync(at("cube.blend"), at(otherCopy));
      const service = yield* start;
      yield* record(service);
      yield* record(service, otherCopy, "cube.blend", otherThreadId);
      yield* service.closeOnSettle({ threadId });
      yield* service.closeOnSettle({ threadId: otherThreadId });
      const left = yield* heldWhen(service, (list) => list.length === 2);
      expect(left.map((entry) => entry.leftInProject)).toEqual([true, true]);
      expect(left.every((entry) => entry.expiresAt === undefined)).toBe(true);
      expect(NodeFS.lstatSync(at(otherCopy)).isSymbolicLink()).toBe(true);
      expect(NodeFS.statSync(at(COPY)).nlink).toBe(2);
      expect(NodeFS.readFileSync(at("cube.blend"), "utf8")).toBe("master");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "asks about each master's held copies on its own, and Delete takes only that master's",
    () =>
      Effect.gen(function* () {
        const { dir, at, record, heldWhen, heldFile, start } = yield* heldHost("held-ask-programs");
        NodeFS.writeFileSync(NodePath.join(dir, "bin", "fakecad"), "#!/bin/sh\nexit 1\n", {
          mode: 0o755,
        });
        const fakecadCopy = workingCopyName("drawing.fcad", threadId, FAKECAD);
        NodeFS.writeFileSync(at("drawing.fcad"), "drawing");
        const service = yield* start;
        yield* record(service);
        yield* service
          .makeWorkingCopy({
            threadId,
            master: at("drawing.fcad"),
            path: at(fakecadCopy),
            relativePath: fakecadCopy,
            profile: FAKECAD,
          })
          .pipe(Effect.orDie);
        yield* service.closeOnSettle({ threadId });
        const held = yield* heldWhen(service, (list) => list.length === 2);
        const entry = (name: string) => {
          const found = held.find((copy) => copy.path === at(name));
          assert(found !== undefined);
          return { id: found.id, heldAt: found.heldAt };
        };
        const askedWhen = (done: (behind: HostedBlenderHeldBehind | undefined) => boolean) =>
          service.threadState(otherThreadId).pipe(
            Stream.map((state) => ("heldBehind" in state ? state.heldBehind : undefined)),
            Stream.filter(done),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );
        // Another thread works on both masters, in their own programs, and both change.
        yield* service.knowMaster({ threadId: otherThreadId, relativePath: "cube.blend" });
        yield* service.knowMaster(
          { threadId: otherThreadId, relativePath: "drawing.fcad" },
          { profile: FAKECAD },
        );
        NodeFS.writeFileSync(at("cube.blend"), "master, copied back into");
        NodeFS.writeFileSync(at("drawing.fcad"), "drawing, copied back into");
        yield* service.knowMaster({ threadId: otherThreadId, relativePath: "cube.blend" });
        yield* service.knowMaster(
          { threadId: otherThreadId, relativePath: "drawing.fcad" },
          { profile: FAKECAD },
        );
        // One master's notice at a time, naming that master and listing only its copies.
        const first = yield* askedWhen((behind) => behind !== undefined);
        assert(first !== undefined);
        const [mine, theirs] =
          first.master === "cube.blend" ? [COPY, fakecadCopy] : [fakecadCopy, COPY];
        expect(first.copies).toEqual([entry(mine)]);
        yield* service.deleteHeld(first.copies);
        expect(NodeFS.existsSync(NodePath.dirname(heldFile(entry(theirs).id)))).toBe(true);
        expect(
          yield* askedWhen((behind) => behind?.copies[0]?.id === entry(theirs).id),
        ).toMatchObject({ copies: [entry(theirs)] });
      }).pipe(Effect.scoped),
  );

  it.effect("asks once the master moved on: Delete removes them, Keep isn't asked again", () =>
    Effect.gen(function* () {
      const { at, record, heldWhen, heldFile, recordDir, start } = yield* heldHost("held-ask");
      NodeFS.writeFileSync(at("other.blend"), "other master");
      NodeFS.writeFileSync(at(OTHER_COPY), "other copy");
      const service = yield* start;
      yield* record(service);
      yield* record(service, OTHER_COPY, "other.blend");
      yield* service.closeOnSettle({ threadId });
      const held = yield* heldWhen(service, (list) => list.length === 2);
      const idOf = (name: string) => held.find((entry) => entry.path === at(name))!.id;
      const asked = () =>
        service.threadState(otherThreadId).pipe(
          Stream.runHead,
          Effect.map((state) => {
            const value = Option.getOrThrow(state);
            return "heldBehind" in value ? value.heldBehind : undefined;
          }),
        );
      const askedWhen = (done: (behind: unknown) => boolean) =>
        service.threadState(otherThreadId).pipe(
          Stream.map((state) => ("heldBehind" in state ? state.heldBehind : undefined)),
          Stream.filter(done),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );

      // Another thread works on cube.blend: nothing to ask until the master changes.
      yield* service.knowMaster({ threadId: otherThreadId, relativePath: "cube.blend" });
      expect(yield* asked()).toBeUndefined();
      // Saved outside T3 Code, as a desktop Blender's copy back is: the pane showing asks.
      NodeFS.writeFileSync(at("cube.blend"), "master, copied back into");
      const cube = {
        id: idOf(COPY),
        heldAt: held.find((entry) => entry.path === at(COPY))!.heldAt,
      };
      expect(yield* askedWhen((behind) => behind !== undefined)).toMatchObject({
        copies: [cube],
        threadTitles: ["Hero pass"],
        bytes: 12,
      });
      // A Delete for an earlier hold of that copy leaves this one alone.
      yield* service.deleteHeld([{ ...cube, heldAt: cube.heldAt - 1 }]);
      expect(NodeFS.existsSync(heldFile(idOf(COPY)))).toBe(true);
      // A removal that fails says so, and the copy stays listed to try again.
      const folder = NodePath.dirname(heldFile(idOf(COPY)));
      NodeFS.chmodSync(folder, 0o500);
      const refused = yield* service.deleteHeld([cube]).pipe(Effect.flip);
      NodeFS.chmodSync(folder, 0o700);
      expect(refused.reason).toBe("heldCopyNotDeleted");
      expect(yield* heldWhen(service, () => true)).toHaveLength(2);
      // Only T3's own file goes: anything else put in its folder stays, and the folder with it.
      NodeFS.writeFileSync(NodePath.join(folder, "notes.txt"), "the person's");
      yield* service.deleteHeld([cube]);
      expect(yield* asked()).toBeUndefined();
      expect(NodeFS.readdirSync(folder)).toEqual(["notes.txt"]);

      // On other.blend, Keep: asked no more, however often the master changes again.
      yield* service.knowMaster({ threadId: otherThreadId, relativePath: "other.blend" });
      NodeFS.writeFileSync(at("other.blend"), "other master, copied back into");
      yield* service.knowMaster({ threadId: otherThreadId, relativePath: "other.blend" });
      const other = (yield* askedWhen((behind) => behind !== undefined))!.copies[0];
      // An answer that can't be saved says so, and is asked again.
      const otherFolder = recordDir(idOf(OTHER_COPY));
      NodeFS.chmodSync(otherFolder, 0o500);
      const unkept = yield* service.keepHeld([other]).pipe(Effect.flip);
      NodeFS.chmodSync(otherFolder, 0o700);
      expect(unkept.reason).toBe("heldCopyNotKept");
      expect(yield* asked()).toMatchObject({ copies: [other] });
      yield* service.keepHeld([other]);
      expect(yield* asked()).toBeUndefined();
      NodeFS.writeFileSync(at("other.blend"), "other master, changed again");
      expect(
        yield* heldWhen(service, (list) => list[0]?.kept === true && list[0].behind === true),
      ).toHaveLength(1);
      expect(yield* asked()).toBeUndefined();
      expect(NodeFS.readFileSync(heldFile(idOf(OTHER_COPY)), "utf8")).toBe("other copy");
    }).pipe(Effect.scoped),
  );

  it.effect("deletes a held copy 30 days after it was held, kept or not", () =>
    Effect.gen(function* () {
      const { record, heldWhen, heldFile, start } = yield* heldHost("held-limit");
      const service = yield* start;
      yield* record(service);
      yield* service.closeOnSettle({ threadId });
      const [held] = yield* heldWhen(service, (list) => list.length === 1);
      yield* service.keepHeld([held!]);
      for (let day = 1; day <= 30; day++) {
        yield* TestClock.adjust(Duration.days(1));
        // The day's pass takes the copy's lock as it wakes, so this waits for it.
        yield* service.keepHeld([held!]);
        expect(yield* heldWhen(service, () => true), `day ${day}`).toHaveLength(day < 30 ? 1 : 0);
      }
      expect(NodeFS.existsSync(heldFile(held!.id))).toBe(false);
    }).pipe(Effect.scoped, onTestClock),
  );

  it.effect(
    "keeps a copy whose workspace isn't there, as a drive not mounted, until it is back",
    () =>
      Effect.gen(function* () {
        const { workspace, at, record, heldWhen, heldFile, recordDir, recordOf, start } =
          yield* heldHost("held-unmounted", {}, "drive/project");
        const unmount = () => NodeFS.renameSync(workspace, `${workspace}.away`);
        const mount = () => NodeFS.renameSync(`${workspace}.away`, workspace);
        // Each day's pass takes the copy's lock as it wakes, so a call taking it waits for it.
        const nextPass = (service: HostedProgram.HostedProgram["Service"], id: string) =>
          TestClock.adjust(Duration.days(1)).pipe(
            Effect.andThen(service.deleteHeld([{ id, heldAt: -1 }])),
          );
        const held = yield* Effect.scoped(
          Effect.gen(function* () {
            const service = yield* start;
            yield* record(service);
            // Live, its drive gone at the day's pass for its settled thread: nothing to hold yet,
            // and nothing forgotten.
            unmount();
            yield* nextPass(service, recordOf()!.id);
            expect(recordOf()).toMatchObject({ state: "live" });
            mount();
            yield* service.closeOnSettle({ threadId });
            const [held] = yield* heldWhen(service, (list) => list.length === 1);
            // Held, its drive gone at the day's pass, then only its empty mount point there.
            unmount();
            yield* nextPass(service, held!.id);
            NodeFS.mkdirSync(workspace);
            yield* nextPass(service, held!.id);
            expect(yield* heldWhen(service, () => true)).toHaveLength(1);
            NodeFS.rmdirSync(workspace);
            return held!;
          }),
        );

        // Mid-move as T3 stopped, its drive gone at the next start: still recorded.
        const recordPath = NodePath.join(recordDir(held.id), "record.json");
        const written = JSON.parse(NodeFS.readFileSync(recordPath, "utf8"));
        NodeFS.writeFileSync(recordPath, JSON.stringify({ ...written, state: "holding" }));
        yield* Effect.scoped(start.pipe(Effect.flatMap((service) => nextPass(service, held.id))));
        expect(recordOf()).toMatchObject({ state: "holding" });

        // Back: the move finishes, and Reopen puts the copy back.
        mount();
        const service = yield* start;
        expect(yield* service.putBackHeld({ threadId, path: at(COPY) })).toEqual({
          masterChanged: false,
        });
        expect(NodeFS.readFileSync(at(COPY), "utf8")).toBe("working copy");
        // Removed by hand with its workspace there: forgotten at the next pass.
        yield* service.closeOnSettle({ threadId });
        const [again] = yield* heldWhen(service, (list) => list.length === 1);
        NodeFS.rmSync(heldFile(again!.id));
        // Two days: the first pass of a service just started may not have finished to set the next.
        yield* nextPass(service, again!.id);
        yield* nextPass(service, again!.id);
        yield* heldWhen(service, (list) => list.length === 0);
      }).pipe(Effect.scoped, onTestClock),
  );

  it.effect(
    "at start, holds a finished thread's copy, deletes a gone thread's, leaves the rest",
    () =>
      Effect.gen(function* () {
        const { at, record, heldWhen, start, restart } = yield* heldHost("held-start", {
          threadSettled: false,
        });
        const goneThread = ThreadId.make("thread-long-gone");
        const goneCopy = workingCopyName("cube.blend", goneThread);
        const unknownCopy = workingCopyName("cube.blend", "thread-from-before");
        NodeFS.writeFileSync(at(goneCopy), "gone thread's copy");
        NodeFS.writeFileSync(at(unknownCopy), "a copy T3 has no record of");
        // Recorded while T3 ran; the thread finished, and the other was deleted, while it was stopped.
        yield* Effect.scoped(
          start.pipe(
            Effect.tap((service) => record(service)),
            Effect.tap((service) => record(service, goneCopy, "cube.blend", goneThread)),
          ),
        );
        const { service } = yield* restart({ threadSettled: true });
        // Published once the pass has dealt with every copy.
        const [held] = yield* heldWhen(service, (list) => list.length === 1);
        expect(held?.path).toBe(at(COPY));
        expect(NodeFS.existsSync(at(COPY))).toBe(false);
        expect(NodeFS.existsSync(at(goneCopy))).toBe(false);
        expect(NodeFS.readFileSync(at(unknownCopy), "utf8")).toBe("a copy T3 has no record of");
      }).pipe(Effect.scoped),
  );
});

liveShared("Endings and recovery", (it) => {
  it.effect(
    "a quit without saving that isn't the person's discard keeps what Blender says is unsaved, sending no window word after it",
    () =>
      Effect.gen(function* () {
        // Edited after Blender's last report, which T3 still holds as clean. The words T3 sends
        // on connecting are held until Blender has read the quit.
        const folder = { path: "" };
        const saves = () => NodePath.join(folder.path, "saves.log");
        const { service, awaitStatus, hostedDir, dir } = yield* standIn(
          "late-words",
          "quit-dirty",
          undefined,
          {
            heldWords: (word) =>
              word === "connected" ? fileAppears(folder.path, `${saves()}.quitRead`) : Effect.void,
          },
          { STANDIN_LINGER: "1" },
        );
        folder.path = dir;
        yield* service.open({ threadId, relativePath: "cube.blend", workingCopy: false });
        yield* awaitStatus("running");
        yield* service.quit({ threadId, save: false });
        expect(yield* firstState(service)).toEqual({
          status: "closed",
          relativePath: "cube.blend",
          recovery: true,
        });
        expect(recoveryOf(hostedDir)?.contents).toMatch(/^quit copy /);
        const sent = NodeFS.readFileSync(`${saves()}.control`, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line).type);
        expect(sent.slice(sent.indexOf("quit"))).toEqual(["quit"]);
      }).pipe(Effect.scoped),
  );

  it.effect("says where a copy is once Reopen finds its file gone from the workspace", () =>
    Effect.gen(function* () {
      const { dir, service, openReady, awaitStatus, hostedDir } = yield* standIn("gone", "");
      yield* openReady;
      yield* service.closeOnSettle({ threadId });
      yield* awaitStatus("closed");
      expect((yield* service.keptCopies(threadId))[0]).not.toHaveProperty("copyPath");
      // A checkout removed it.
      NodeFS.rmSync(NodePath.join(dir, "cube.blend"));
      const refused = yield* service
        .reopen({ threadId, key: CUBE, restore: true })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("fileNotFound");
      expect((yield* service.keptCopies(threadId))[0]).toMatchObject({
        missing: true,
        copyPath: recoveryOf(hostedDir)?.session,
      });
      // Back again, it reopens as any copy does.
      NodeFS.writeFileSync(NodePath.join(dir, "cube.blend"), "");
      yield* service.reopen({ threadId, key: CUBE, restore: true });
      yield* awaitStatus("running");
      expect((yield* service.keptCopies(threadId))[0]).not.toHaveProperty("missing");
    }).pipe(Effect.scoped),
  );

  it.effect("reopens with its profile as it is now, and keeps the copy once that was deleted", () =>
    Effect.gen(function* () {
      const { service, openRunning, awaitStatus, dir } = yield* fakecad("deleted-profile", {
        close: "crashes",
      });
      yield* openRunning;
      yield* service.closeOnSettle({ threadId });
      yield* awaitStatus("crashed");
      const [kept] = yield* service.keptCopies(threadId);
      assert(kept !== undefined);
      // FakeCAD has no hook and keeps no autosave, so its crash leaves a record and no session
      // file: the record is what a refused Reopen must leave as it was.
      const record = () =>
        recoveryOf(NodePath.join(dir, "userdata", "hosted-programs", "blender"), kept.key);
      const before = record();
      expect(before?.record).toMatchObject({ profile: "fakecad", kind: "crashed" });
      // The person deleted FakeCAD's profile since: Reopen reads it as it is now, never the
      // profile its launch ran.
      const refused = yield* service
        .reopen({ threadId, key: kept.key, restore: false })
        .pipe(
          Effect.flip,
          Effect.provide(
            HostedProgramProfiles.layer.pipe(
              Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
              Layer.provide(Layer.succeed(ShippedProfiles, [BLENDER_PROFILE])),
            ),
          ),
        );
      expect(refused.reason).toBe("profileDeleted");
      expect((yield* service.keptCopies(threadId))[0]?.key).toBe(kept.key);
      expect(record()).toEqual(before);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps a file outside the workspace under its own name, and says where its copy is",
    () =>
      Effect.gen(function* () {
        const { service, openReady, awaitStatus, hostedDir } = yield* standIn(
          "opens-outside",
          "opens-outside",
        );
        yield* openReady;
        yield* service.closeOnSettle({ threadId });
        expect(yield* awaitStatus("closed")).toEqual({
          status: "closed",
          outside: "/elsewhere/outside.blend",
          recovery: true,
        });
        const key = "outside:/elsewhere/outside.blend";
        const [copy] = yield* service.keptCopies(threadId);
        expect(copy?.copyPath).toBe(recoveryOf(hostedDir, key)?.session);
        expect(recoveryOf(hostedDir, key)?.contents).toMatch(/^quit copy /);
        // T3 can't check where restoring it would save, so it offers no Reopen.
        const refused = yield* service.reopen({ threadId, key, restore: true }).pipe(Effect.flip);
        expect(refused.reason).toBe("notInWorkspace");
        // Nothing was kept for the file it launched with.
        expect(recoveryOf(hostedDir)).toBeNull();
      }).pipe(Effect.scoped),
  );

  it.effect("keeps a waiting recovery copy until it is reopened or dismissed", () =>
    Effect.gen(function* () {
      const {
        dir,
        service,
        openReady,
        awaitStatus,
        awaitDirty,
        saveCommands,
        launches,
        hostedDir,
      } = yield* standIn("pending", "");
      yield* openReady;
      yield* service.closeOnSettle({ threadId });
      yield* awaitStatus("closed");
      // Never saved over the user's file: the copy is Blender's own, moved (not copied, so a
      // large file costs no read or write) into T3's private folder, with no launch folder left.
      expect(saveCommands()).toBe(0);
      expect(String(NodeFS.statSync(recoveryOf(hostedDir)!.session).ino), "moved").toBe(
        NodeFS.readFileSync(NodePath.join(dir, "saves.log.quitInode"), "utf8"),
      );
      expect(NodeFS.readdirSync(NodePath.join(hostedDir, "launches"))).toEqual([]);
      // A Quit with nothing running never removes it.
      yield* service.quit({ threadId, save: false });
      expect((yield* firstState(service)).status, "a Quit with nothing running").toBe("closed");
      expect(recoveryOf(hostedDir)?.contents).toMatch(/^quit copy /);
      // Opening the same file would end in a newer copy of it, so its card comes first.
      const refused = yield* service
        .open({ threadId, relativePath: "cube.blend", workingCopy: false })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("recoveryPending");
      // Another file keeps a copy of its own, so it opens, and its end leaves cube's alone.
      NodeFS.writeFileSync(NodePath.join(dir, "other.blend"), "");
      const cube = recoveryOf(hostedDir)?.contents;
      yield* service.open({ threadId, relativePath: "other.blend", workingCopy: false });
      yield* awaitDirty(true);
      yield* service.closeOnSettle({ threadId });
      expect(yield* awaitStatus("closed")).toMatchObject({ relativePath: "other.blend" });
      expect(recoveryOf(hostedDir)?.contents).toBe(cube);
      yield* service.dismiss({ threadId, key: OTHER });
      expect(yield* awaitStatus("closed")).toEqual({
        status: "closed",
        relativePath: "cube.blend",
        recovery: true,
      });
      // Dismissing a Blender that is running again does nothing, so a stale card can't end it.
      const shown = recoveryOf(hostedDir)?.record.keptAt;
      const session = recoveryOf(hostedDir)?.session;
      yield* service.reopen({ threadId, key: CUBE, restore: true });
      yield* awaitDirty(true);
      // Blender opens the user's file and the copy is restored over it, so saves still go there.
      const reopened = launches().at(-1)!;
      expect(reopened.slice(reopened.indexOf("--t3-recover"))).toEqual([
        "--t3-recover",
        session,
        "--t3-timeline",
      ]);
      expect(reopened).toContain(NodeFS.realpathSync(NodePath.join(dir, "cube.blend")));
      yield* service.dismiss({ threadId, key: CUBE });
      expect((yield* firstState(service)).status).toBe("running");
      expect(recoveryOf(hostedDir)?.contents).toMatch(/^quit copy /);
      yield* service.closeOnSettle({ threadId });
      yield* awaitStatus("closed");
      // A Discard confirmed on the copy from before the reopen leaves the one kept since.
      yield* service.dismiss({ threadId, key: CUBE, keptAt: shown });
      expect(recoveryOf(hostedDir)?.record.keptAt).toBeGreaterThan(shown ?? Infinity);
      expect((yield* firstState(service)).status).toBe("closed");
      yield* service.dismiss({ threadId, key: CUBE });
      yield* awaitStatus("stopped");
      expect(recoveryOf(hostedDir)).toBeNull();
      // The person's Quit without saving discards restored changes, and the copy they came from.
      yield* service.open({ threadId, relativePath: "other.blend", workingCopy: false });
      yield* awaitDirty(true);
      yield* service.closeOnSettle({ threadId });
      yield* awaitStatus("closed");
      yield* service.reopen({ threadId, key: OTHER, restore: true });
      yield* awaitDirty(true);
      yield* service.quit({ threadId, save: false, discard: true });
      expect(yield* awaitStatus("stopped")).toEqual({ status: "stopped" });
      expect(recoveryOf(hostedDir, OTHER), "discarded with its restored changes").toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("a discard released at shutdown brings nothing back after the restart", () =>
    Effect.gen(function* () {
      const { dir, layer, marker } = yield* standIn("slow-discard", "");
      const hostedDir = NodePath.join(dir, "userdata", "hosted-programs", "blender");
      yield* Effect.gen(function* () {
        const first = yield* serviceFor(layer);
        const states = yield* Queue.unbounded<HostedBlenderThreadState>();
        yield* first.threadState(threadId).pipe(
          Stream.runForEach((state) => Queue.offer(states, state)),
          Effect.forkScoped,
        );
        const next = (until: (state: HostedBlenderThreadState) => boolean) =>
          Queue.take(states).pipe(Effect.repeat({ until }));
        yield* first.open({ threadId, relativePath: "cube.blend", workingCopy: false });
        yield* next((state) => state.status === "running" && state.dirty);
        yield* first.closeOnSettle({ threadId });
        yield* next((state) => state.status === "closed");
        NodeFS.rmSync(marker);
        // From here a quit outlasts T3's shutdown deadline.
        NodeFS.writeFileSync(NodePath.join(dir, "slow-quit"), "");
        // Restored, then the person's Quit without saving, and T3 stops while Blender writes.
        yield* first.reopen({ threadId, key: CUBE, restore: true });
        yield* next((state) => state.status === "running" && state.dirty);
        yield* first
          .quit({
            threadId,
            save: false,
            discard: true,
            openFile: { kind: "workspace", relativePath: "cube.blend" },
          })
          .pipe(Effect.forkChild);
        const control = NodePath.join(dir, "saves.log.control");
        yield* fileAppears(dir, control, () =>
          NodeFS.readFileSync(control, "utf8").includes('"filepath"'),
        );
      }).pipe(Effect.scoped);
      yield* fileAppears(dir, marker);
      expect(NodeFS.readFileSync(marker, "utf8")).toBe("finished");
      // The work the person chose to lose, restored copy and quit copy alike, is gone.
      const restarted = yield* serviceFor(layer);
      expect(yield* firstState(restarted)).toEqual({ status: "stopped" });
      expect(recoveryOf(hostedDir)).toBeNull();
      expect(yield* restarted.keptCopies(threadId)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "a quit or a settle leaves a Blender with unsaved image edits open, saying so; Quit without saving still quits",
    () =>
      Effect.gen(function* () {
        const { dir, service, openReady, awaitStatus, saveCommands } = yield* standIn(
          "images",
          "unsaved-images",
        );
        yield* openReady;
        const held = NodePath.join(dir, "saves.log.held");
        const heldCount = () =>
          NodeFS.existsSync(held) ? NodeFS.readFileSync(held, "utf8").split("\n").length - 1 : 0;
        // The pane's one-click quit, an agent's blender_quit and Save and quit all say what to save.
        expect((yield* service.quit({ threadId, save: false }).pipe(Effect.flip)).reason).toBe(
          "unsavedImages",
        );
        const saving = yield* service.quit({ threadId, save: true }).pipe(Effect.flip);
        expect(saving).toMatchObject({ reason: "unsavedImages", images: ["paint"] });
        expect(saving.message).toContain("couldn't save paint,");
        expect(saveCommands()).toBe(0);
        // A settle leaves it running as it was.
        yield* service.closeOnSettle({ threadId });
        yield* fileAppears(dir, held, () => heldCount() === 3);
        expect((yield* firstState(service)).status).toBe("running");
        // The pane's quit that joins a settle's close still waiting on Blender gets its answer.
        const gate = NodePath.join(dir, "held-gate");
        NodeFS.writeFileSync(gate, "");
        const settling = yield* service.closeOnSettle({ threadId }).pipe(Effect.forkChild);
        yield* fileAppears(dir, `${gate}.asked`);
        const joined = yield* service
          .quit({ threadId, save: false })
          .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
        NodeFS.writeFileSync(`${gate}.open`, "");
        expect((yield* Fiber.join(joined)).reason).toBe("unsavedImages");
        yield* Fiber.join(settling);
        expect(heldCount()).toBe(4);
        // The person's discard doesn't ask.
        yield* service.quit({
          threadId,
          save: false,
          discard: true,
          openFile: { kind: "workspace", relativePath: "cube.blend" },
        });
        expect(yield* awaitStatus("stopped")).toEqual({ status: "stopped" });
      }).pipe(Effect.scoped),
  );

  it.effect("keeps the launch folder for the next start when its copy can't be kept", () =>
    Effect.gen(function* () {
      const { layer, service, openReady, awaitStatus, hostedDir } = yield* standIn("disk", "");
      yield* openReady;
      // Stands in for a full disk: the recovery folder can't be made.
      NodeFS.mkdirSync(hostedDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(hostedDir, "recovery"), "");
      yield* service.closeOnSettle({ threadId });
      yield* awaitStatus("stopped");
      expect(NodeFS.readdirSync(NodePath.join(hostedDir, "launches"))).toHaveLength(1);
      NodeFS.rmSync(NodePath.join(hostedDir, "recovery"));
      const next = yield* serviceFor(layer);
      expect(yield* firstState(next)).toEqual({
        status: "closed",
        relativePath: "cube.blend",
        recovery: true,
      });
      expect(recoveryOf(hostedDir)?.contents).toMatch(/^quit copy /);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "B5: deleting a thread ends its Blender and removes every copy it kept, not a master's",
    () =>
      Effect.gen(function* () {
        const { dir, layer, hostedDir } = yield* standIn("deleted", "");
        const at = (name: string) => NodePath.join(NodeFS.realpathSync(dir), name);
        NodeFS.writeFileSync(at("other.blend"), "other master");
        waitingCopy(hostedDir, "waiting copy", "other.blend");
        // The master's one copy, shared by every thread whose master is that file.
        const masterFile = NodePath.join(dir, "master.blend");
        const masterKey = `outside:${masterFile}`;
        const masterFolder = NodePath.join(
          hostedDir,
          "recovery",
          Buffer.from("t3:master").toString("base64url"),
          NodeCrypto.createHash("sha256").update(masterKey).digest("hex"),
        );
        NodeFS.mkdirSync(masterFolder, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(masterFolder, "session.blend"), "master copy");
        NodeFS.writeFileSync(
          NodePath.join(masterFolder, "record.json"),
          JSON.stringify({
            threadId: "t3:master",
            file: { kind: "outside", path: masterFile },
            kind: "closed",
            recovery: true,
            keptAt: 1,
          }),
        );
        const service = yield* serviceFor(layer);
        // Its working copies: one of cube.blend held at settle, one of other.blend still in the
        // project with its backup.
        const copy = workingCopyName("cube.blend", threadId);
        const otherCopy = workingCopyName("other.blend", threadId);
        const recordCopy = (name: string, master: string) =>
          madeCopy(service, {
            threadId,
            master: at(master),
            path: at(name),
            relativePath: name,
          });
        NodeFS.writeFileSync(at(copy), "working copy");
        yield* recordCopy(copy, "cube.blend");
        yield* service.closeOnSettle({ threadId });
        const heldWhen = (done: (list: HostedBlenderHeldList) => boolean) =>
          service.heldCopies.pipe(
            Stream.filter(done),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );
        const [held] = yield* heldWhen((list) => list.length === 1);
        const heldFile = at(NodePath.join(".t3", "held-working-copies", held!.id, "copy.blend"));
        NodeFS.writeFileSync(at(otherCopy), "other copy");
        NodeFS.writeFileSync(at(`${otherCopy}1`), "backup");
        yield* recordCopy(otherCopy, "other.blend");
        yield* service.open({ threadId, relativePath: "cube.blend", workingCopy: false });
        // Running with unsaved changes, which its end keeps as cube.blend's copy at first.
        yield* service.threadState(threadId).pipe(
          Stream.filter((state) => state.status === "running" && state.dirty),
          Stream.runHead,
        );
        yield* service.forgetThread({ threadId });
        yield* service.threadState(threadId).pipe(
          Stream.filter((state) => state.status === "stopped"),
          Stream.runHead,
        );
        expect(recoveryOf(hostedDir)).toBeNull();
        expect(recoveryOf(hostedDir, OTHER)).toBeNull();
        expect(
          NodeFS.existsSync(
            NodePath.join(hostedDir, "recovery", Buffer.from(threadId).toString("base64url")),
          ),
        ).toBe(false);
        expect(recoveryOf(hostedDir, masterKey, "t3:master")?.contents).toBe("master copy");
        expect(yield* service.keptCopies(threadId)).toEqual([]);
        // Its held copy and its copy still in the project go with their backups; masters stay.
        yield* heldWhen((list) => list.length === 0);
        expect(NodeFS.existsSync(heldFile), "held copy").toBe(false);
        expect(NodeFS.existsSync(at(otherCopy)), "copy in the project").toBe(false);
        expect(NodeFS.existsSync(at(`${otherCopy}1`)), "its backup").toBe(false);
        expect(NodeFS.readFileSync(at("other.blend"), "utf8")).toBe("other master");
      }).pipe(Effect.scoped),
  );

  it.effect("a T3 restart saves every Blender's copy on the way down and offers Reopen after", () =>
    Effect.gen(function* () {
      const { layer, hostedDir, marker, launches } = yield* standIn("restart", "");
      // The first server lives in a scope of its own, closed as a shutdown closes it.
      yield* Effect.gen(function* () {
        const first = yield* serviceFor(layer);
        const states = yield* Queue.unbounded<HostedBlenderThreadState>();
        yield* first.threadState(threadId).pipe(
          Stream.runForEach((state) => Queue.offer(states, state)),
          Effect.forkScoped,
        );
        yield* first.open({ threadId, relativePath: "cube.blend", workingCopy: false });
        yield* Queue.take(states).pipe(
          Effect.repeat({ until: (state) => state.status === "running" && state.dirty }),
        );
      }).pipe(Effect.scoped);
      expect(NodeFS.readFileSync(marker, "utf8")).toBe("quit");
      expect(recoveryOf(hostedDir)?.contents).toMatch(/^quit copy /);

      const second = yield* serviceFor(layer);
      assert.deepStrictEqual(yield* firstState(second), {
        status: "closed",
        relativePath: "cube.blend",
        recovery: true,
      });
      yield* second.reopen({ threadId, key: CUBE, restore: true });
      yield* second.threadState(threadId).pipe(
        Stream.filter((state) => state.status === "running" && state.dirty),
        Stream.runHead,
      );
      expect(launches().at(-1)).toContain("--t3-recover");
    }).pipe(Effect.scoped),
  );

  it.effect("restores the newest autosave when asked after a crash", () =>
    Effect.gen(function* () {
      const { service, openReady, awaitStatus, awaitDirty, crash, launches, hostedDir } =
        yield* standIn("crash", "");
      yield* openReady;
      crash();
      assert.deepStrictEqual(yield* awaitStatus("crashed"), {
        status: "crashed",
        relativePath: "cube.blend",
        recovery: true,
      });
      expect(recoveryOf(hostedDir)?.contents).toBe("autosave");
      // No restart loop: nothing launched since.
      expect(launches(), "no relaunch after a crash").toHaveLength(1);
      expect((yield* firstState(service)).status).toBe("crashed");
      // Restart opens the file from disk.
      yield* service.reopen({ threadId, key: CUBE, restore: false });
      yield* awaitDirty(true);
      expect(launches()).toHaveLength(2);
      expect(launches().at(-1), "Restart").not.toContain("--t3-recover");
      // Crashed again, Restore autosave reopens the newest autosave.
      crash();
      yield* awaitStatus("crashed");
      yield* service.reopen({ threadId, key: CUBE, restore: true });
      yield* awaitDirty(true);
      expect(launches().at(-1), "Restore autosave").toContain(recoveryOf(hostedDir)?.session);
    }).pipe(Effect.scoped),
  );

  it.effect("quits a Blender that ignores the quit, as a last resort, on shutdown", () =>
    Effect.gen(function* () {
      const { layer, hostedDir, marker } = yield* standIn("ignores", "ignores-quit");
      yield* Effect.gen(function* () {
        const first = yield* serviceFor(layer);
        const states = yield* Queue.unbounded<HostedBlenderThreadState>();
        yield* first.threadState(threadId).pipe(
          Stream.runForEach((state) => Queue.offer(states, state)),
          Effect.forkScoped,
        );
        yield* first.open({ threadId, relativePath: "cube.blend", workingCopy: false });
        yield* Queue.take(states).pipe(
          Effect.repeat({ until: (state) => state.status === "running" && state.dirty }),
        );
      }).pipe(Effect.scoped);
      // The helper was asked to stop Blender itself once the add-on's quit went unanswered.
      expect(NodeFS.readFileSync(marker, "utf8")).toBe("quit");
      expect(recoveryOf(hostedDir)?.contents).toBeNull();
      expect(NodeFS.readdirSync(NodePath.join(hostedDir, "launches"))).toEqual([]);
    }).pipe(Effect.scoped),
  );
});

liveShared("The viewport window", (it) => {
  it.effect(
    "goes without a screenshot Blender can't render, that's too large, or isn't a plain file in its private folder; and says when there is no viewport or no reply",
    () =>
      Effect.gen(function* () {
        for (const [scenario, reason] of [
          ["no-render", "noScreenshot"],
          ["big-shot", "noScreenshot"],
          ["linked-shot", "noScreenshot"],
          ["no-viewport", "noViewport"],
          ["drop-on-view", "noReply"],
        ] as const) {
          const { service, openReady } = yield* standIn(scenario, scenario);
          yield* openReady;
          const failed = yield* service.captureView(threadId).pipe(Effect.flip);
          expect({ scenario, reason: failed.reason }).toEqual({ scenario, reason });
        }
      }).pipe(Effect.scoped),
  );
});

type Viewer = HostedProgram.ProgramViewer;
type ViewerMessage = Extract<HostedProgram.ProgramViewerOutput, { _tag: "message" }>["message"];

const attach = (service: HostedProgram.HostedProgram["Service"], canOperate: boolean) =>
  service.attachViewer(threadId, { canOperate }).pipe(
    Effect.map((attached) => {
      assert.strictEqual(attached._tag, "attached");
      return (attached as Extract<typeof attached, { _tag: "attached" }>).viewer;
    }),
  );

/** The next message of `type`, skipping frames and other messages. */
const nextMessage = <Type extends ViewerMessage["type"]>(
  viewer: Viewer,
  type: Type,
): Effect.Effect<Extract<ViewerMessage, { type: Type }>> =>
  Queue.take(viewer.output).pipe(
    Effect.flatMap((output) =>
      output._tag === "message" && output.message.type === type
        ? Effect.succeed(output.message as Extract<ViewerMessage, { type: Type }>)
        : nextMessage(viewer, type),
    ),
  );
const controller = (viewer: Viewer) =>
  nextMessage(viewer, "control").pipe(Effect.map((message) => message.controller));

// A middle-button press makes the stand-in hide Blender's cursor, so it marks where the helper
// has every command sent before it.
const syncPoint = (viewer: Viewer) =>
  viewer
    .input({ type: "button", button: 274, pressed: true })
    .pipe(Effect.andThen(nextMessage(viewer, "cursor")));

liveShared("Taking control", (it) => {
  it.effect("moves control between viewers one at a time, releasing what the last one held", () =>
    Effect.gen(function* () {
      const { service, openReady, helperInput } = yield* standIn("control", "");
      yield* openReady;
      const first = yield* attach(service, true);
      const second = yield* attach(service, true);
      const watcher = yield* attach(service, false);
      expect(yield* nextMessage(watcher, "control")).toEqual({
        type: "control",
        canOperate: false,
        controller: "unclaimed",
      });
      expect(yield* controller(first)).toBe("unclaimed");
      expect(yield* controller(second)).toBe("unclaimed");

      yield* first.input({ type: "takeControl", takeOver: false });
      expect(yield* controller(first)).toBe("you");
      expect(yield* controller(second)).toBe("another-viewer");
      expect(yield* controller(watcher)).toBe("another-viewer");

      // Only a take over moves control away from the viewer that has it.
      yield* second.input({ type: "takeControl", takeOver: false });
      yield* second.input({ type: "key", code: 16, pressed: true });
      yield* watcher.input({ type: "takeControl", takeOver: true });
      yield* first.input({ type: "key", code: 42, pressed: true });
      yield* first.input({ type: "key", code: 42, pressed: true });
      yield* first.input({ type: "pointer", x: 100, y: 50 });
      yield* syncPoint(first);
      expect(helperInput()).toEqual([
        { type: "key", code: 42, pressed: true },
        { type: "pointerPosition", x: 100, y: 50 },
        { type: "pointerButton", button: 274, pressed: true },
      ]);
      expect(yield* nextMessage(second, "cursor")).toEqual({ type: "cursor", captured: true });

      yield* second.input({ type: "takeControl", takeOver: true });
      expect(yield* controller(second)).toBe("you");
      expect(yield* controller(first)).toBe("another-viewer");
      yield* first.input({ type: "key", code: 30, pressed: true });
      yield* second.input({ type: "pointerMotion", dx: 3, dy: -2 });
      // The stand-in shows the cursor again once the held middle button is released.
      expect(yield* nextMessage(second, "cursor")).toEqual({ type: "cursor", captured: false });
      yield* syncPoint(second);
      expect(helperInput().slice(3)).toEqual([
        { type: "key", code: 42, pressed: false },
        { type: "pointerButton", button: 274, pressed: false },
        { type: "pointerMotion", dx: 3, dy: -2 },
        { type: "pointerButton", button: 274, pressed: true },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "refuses viewer input and takeovers while the agent's call runs, letting go of what was held",
    () =>
      Effect.gen(function* () {
        const { service, openReady, helperInput, dir } = yield* standIn("agent-lock", "agent-acts");
        yield* openReady;
        const acting = (value: boolean) =>
          service.threadState(threadId).pipe(
            Stream.filter(
              (state) => state.status === "running" && (state.agentActing === true) === value,
            ),
            Stream.runHead,
          );
        const operator = yield* attach(service, true);
        const other = yield* attach(service, true);
        expect(yield* controller(operator)).toBe("unclaimed");
        expect(yield* controller(other)).toBe("unclaimed");
        yield* operator.input({ type: "takeControl", takeOver: false });
        expect(yield* controller(operator)).toBe("you");
        expect(yield* controller(other)).toBe("another-viewer");
        yield* operator.input({ type: "key", code: 42, pressed: true });
        expect(yield* syncPoint(operator)).toEqual({ type: "cursor", captured: true });

        NodeFS.writeFileSync(NodePath.join(dir, "agent-on"), "");
        yield* acting(true);
        // What the viewer held is let go as the call starts: the middle button frees the cursor.
        expect(yield* nextMessage(operator, "cursor")).toEqual({ type: "cursor", captured: false });
        // Nothing the viewer sends reaches Blender meanwhile, and nobody can take over.
        yield* operator.input({ type: "key", code: 30, pressed: true });
        yield* operator.input({ type: "pointer", x: 10, y: 10 });
        yield* operator.input({
          type: "scroll",
          axis: "vertical",
          source: "wheel",
          value: 3,
          steps: 1,
        });
        yield* other.input({ type: "takeControl", takeOver: true });
        expect(yield* controller(other)).toBe("another-viewer");

        NodeFS.writeFileSync(NodePath.join(dir, "agent-off"), "");
        yield* acting(false);
        expect(yield* syncPoint(operator)).toEqual({ type: "cursor", captured: true });
        expect(helperInput()).toEqual([
          { type: "key", code: 42, pressed: true },
          { type: "pointerButton", button: 274, pressed: true },
          { type: "key", code: 42, pressed: false },
          { type: "pointerButton", button: 274, pressed: false },
          { type: "pointerButton", button: 274, pressed: true },
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect("tells viewers when Blender captures the mouse, and frees control on leaving", () =>
    Effect.gen(function* () {
      const { service, openReady, helperInput } = yield* standIn("cursor", "");
      yield* openReady;
      const other = yield* attach(service, true);
      expect(yield* controller(other)).toBe("unclaimed");
      yield* Effect.scoped(
        Effect.gen(function* () {
          const leaving = yield* attach(service, true);
          expect(yield* controller(leaving)).toBe("unclaimed");
          yield* leaving.input({ type: "takeControl", takeOver: false });
          expect(yield* controller(leaving)).toBe("you");
          expect(yield* syncPoint(leaving)).toEqual({ type: "cursor", captured: true });
          expect(yield* controller(other)).toBe("another-viewer");
          expect(yield* nextMessage(other, "cursor")).toEqual({ type: "cursor", captured: true });
        }),
      );
      // Leaving released the middle button it held, and nobody is in control.
      expect(yield* controller(other)).toBe("unclaimed");
      expect(yield* nextMessage(other, "cursor")).toEqual({ type: "cursor", captured: false });
      expect(helperInput()).toEqual([
        { type: "pointerButton", button: 274, pressed: true },
        { type: "pointerButton", button: 274, pressed: false },
      ]);
      // A viewer that joins late learns the cursor state with its first messages.
      yield* other.input({ type: "takeControl", takeOver: false });
      yield* syncPoint(other);
      const late = yield* attach(service, false);
      expect(yield* nextMessage(late, "cursor")).toEqual({ type: "cursor", captured: true });
    }).pipe(Effect.scoped),
  );
});

/** The next frame, skipping messages. */
const nextFrame = (viewer: Viewer): Effect.Effect<Uint8Array> =>
  Queue.take(viewer.output).pipe(
    Effect.flatMap((output) =>
      output._tag === "frame" ? Effect.succeed(output.data) : nextFrame(viewer),
    ),
  );
/** Whether a frame is waiting for `viewer`; empties its queue. */
const hasFrame = (viewer: Viewer) =>
  Queue.clear(viewer.output).pipe(
    Effect.map((outputs) => outputs.some((output) => output._tag === "frame")),
  );
const isKey = (frame: Uint8Array) => (frame[5]! & 1) === 1;
const ofType = <Command extends { readonly type: string }>(
  commands: ReadonlyArray<Command>,
  ...types: ReadonlyArray<string>
) => commands.filter((command) => types.includes(command.type));

liveShared("B13: a file changed on disk", (it) => {
  /** What T3 told the add-on of the file on disk, and how often the stand-in reloaded. */
  const diskOf = (dir: string) => {
    const lines = (file: string) =>
      NodeFS.existsSync(file)
        ? NodeFS.readFileSync(file, "utf8")
            .split("\n")
            .filter((line) => line.length > 0)
        : [];
    const notices = () =>
      lines(NodePath.join(dir, "saves.log.disk")).map(
        (line) =>
          JSON.parse(line) as { type: string; reload?: boolean; path?: string; revision?: string },
      );
    const asked = () =>
      notices()
        .filter((notice) => notice.type === "diskChanged")
        .map((notice) => notice.reload);
    return {
      asked,
      notices,
      reloads: () => lines(NodePath.join(dir, "saves.log.reloads")).length,
      /** Waits for T3's `count`th word on the file. */
      awaitAsked: (count: number) => fileAppears(dir, dir, () => asked().length >= count),
      awaitReloads: (count: number) =>
        fileAppears(dir, dir, () => lines(NodePath.join(dir, "saves.log.reloads")).length >= count),
      change: (body: string) => NodeFS.writeFileSync(NodePath.join(dir, "cube.blend"), body),
    };
  };
  const reloadKept = (states: Stream.Stream<{ readonly status: string }>) =>
    states.pipe(
      Stream.filter((state) => "reloadKept" in state),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );

  it.effect(
    "reloads at once while a pane shows it, and once a pane is back otherwise, never resuming capture for it",
    () =>
      Effect.gen(function* () {
        const { dir, service, openReady, helperCommands, hostedDir } = yield* standIn(
          "disk",
          "reloads",
        );
        const disk = diskOf(dir);
        yield* openReady;
        // Its first look, with no pane yet, finds nothing changed.
        yield* disk.awaitAsked(1);
        const viewer = yield* attach(service, false);
        disk.change("changed once");
        yield* disk.awaitAsked(2);
        expect(disk.asked()).toEqual([false, true]);
        // Its unsaved changes are the file's copy, which the pane offers.
        const shown = yield* reloadKept(service.threadState(threadId));
        expect(shown).toMatchObject({ status: "running", dirty: false, reloadKept: { key: CUBE } });
        expect(recoveryOf(hostedDir)).toMatchObject({
          record: { recovery: true },
          contents: "unsaved 1",
        });

        yield* viewer.setVisible(false);
        const hidden = helperCommands().length;
        disk.change("changed twice");
        yield* disk.awaitAsked(3);
        disk.change("changed three times");
        yield* disk.awaitAsked(4);
        expect(disk.asked().slice(2)).toEqual([false, false]);
        expect(disk.reloads()).toBe(1);
        expect(ofType(helperCommands().slice(hidden), "resume")).toEqual([]);
        // Back on screen: one reload, to the file as it is now.
        yield* viewer.setVisible(true);
        yield* disk.awaitReloads(2);
        expect(disk.asked()).toEqual([false, true, false, false, true]);
      }).pipe(Effect.scoped),
  );

  it.effect("says unsaved changes are unknown until Blender's add-on has reported its file", () =>
    Effect.gen(function* () {
      const { service, bind } = yield* standIn("dirty-unknown", "late-control");
      yield* service.open({ threadId, relativePath: "cube.blend" });
      // Running once its window shows, before the add-on has said anything.
      const before = yield* service.threadState(threadId).pipe(
        Stream.filter((state) => state.status === "running"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(before).toMatchObject({ status: "running", unsavedUnknown: true });
      bind();
      const reported = yield* service.threadState(threadId).pipe(
        Stream.filter((state) => state.status === "running" && state.dirty),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(reported).not.toHaveProperty("unsavedUnknown");
    }).pipe(Effect.scoped),
  );

  it.effect("refuses Save and quit over a file changed on disk, and leaves Blender running", () =>
    Effect.gen(function* () {
      const { dir, service, openReady } = yield* standIn("disk-save", "reloads");
      const disk = diskOf(dir);
      yield* openReady;
      yield* disk.awaitAsked(1);
      disk.change("changed by a checkout");
      const refused = yield* service.quit({ threadId, save: true }).pipe(Effect.flip);
      expect(refused.reason).toBe("changedOnDisk");
      expect((yield* firstState(service)).status).toBe("running");
    }).pipe(Effect.scoped),
  );

  /** Running, the pane on screen, after one reload that kept the unsaved work as the copy. */
  const reloadedWithCopy = (prefix: string) =>
    Effect.gen(function* () {
      const host = yield* standIn(prefix, "reloads");
      const disk = diskOf(host.dir);
      yield* host.openReady;
      yield* disk.awaitAsked(1);
      yield* attach(host.service, false);
      disk.change("changed once");
      yield* reloadKept(host.service.threadState(threadId));
      return host;
    });
  /** Triggers `trigger` in the stand-in and waits for the unsaved, then saved, report after it. */
  const saveInPane = (host: Effect.Success<ReturnType<typeof standIn>>, trigger = "ctrl-s") =>
    Effect.gen(function* () {
      const saved = yield* host.service.threadState(threadId).pipe(
        Stream.filter((state) => state.status === "running"),
        Stream.dropWhile((state) => !("dirty" in state && state.dirty)),
        Stream.filter((state) => "dirty" in state && !state.dirty),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      NodeFS.writeFileSync(NodePath.join(host.dir, trigger), "");
      yield* Fiber.join(saved);
    });

  it.effect(
    "a save after a reload keeps the copy it displaced, and the pane's offer; a save after Restore changes retires it",
    () =>
      Effect.gen(function* () {
        const host = yield* reloadedWithCopy("disk-save-keeps");
        yield* saveInPane(host);
        expect(recoveryOf(host.hostedDir)?.contents).toBe("unsaved 1");
        expect(yield* firstState(host.service)).toMatchObject({ reloadKept: { key: CUBE } });
        // Restored, the copy's work is in the scene, so the next save holds it.
        yield* host.service.reopen({ threadId, key: CUBE, restore: true });
        yield* saveInPane(host);
        expect(recoveryOf(host.hostedDir)).toBeNull();
      }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps the agent's grant, the MCP proxy's gate, through a reload of the same file",
    () =>
      Effect.gen(function* () {
        const host = yield* standIn("disk-grant", "reloads");
        const disk = diskOf(host.dir);
        yield* host.service.open(
          { threadId, relativePath: "cube.blend", workingCopy: false },
          { agentWorkingCopy: true },
        );
        expect((yield* host.service.agentListener(threadId))?.state).toBe("ready");
        const gate = host.service.agentGrant({ threadId, role: "working", session: "session-1" });
        const before = yield* gate;
        expect(before._tag).toBe("granted");
        yield* disk.awaitAsked(1);
        yield* attach(host.service, false);
        disk.change("changed by a headless script");
        yield* disk.awaitReloads(1);
        yield* reloadKept(host.service.threadState(threadId));
        expect(yield* gate).toEqual(before);
      }).pipe(Effect.scoped),
  );
});

liveShared("The stream", (it) => {
  it.effect("stops capturing while no pane is on screen and resumes on a keyframe", () =>
    Effect.gen(function* () {
      const { service, openReady, helperCommands } = yield* standIn("visible", "");
      yield* openReady;
      const first = yield* attach(service, false);
      expect(isKey(yield* nextFrame(first))).toBe(true);
      yield* first.ack;
      yield* first.setVisible(false);
      // A second pane on screen resumes capture and joins on a keyframe; the hidden one gets
      // nothing.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const second = yield* attach(service, false);
          expect(isKey(yield* nextFrame(second))).toBe(true);
          expect(yield* hasFrame(first)).toBe(false);
        }),
      );
      // Showing the first pane again resumes capture, starting on a keyframe.
      yield* first.setVisible(true);
      expect(isKey(yield* nextFrame(first))).toBe(true);
      // The helper starts paused, and nobody watched while Blender started: only each pane
      // coming on screen resumed it, and nothing else did.
      expect(ofType(helperCommands(), "pause", "resume").map((command) => command.type)).toEqual([
        "resume",
        "pause",
        "resume",
        "pause",
        "resume",
      ]);
    }).pipe(Effect.scoped),
  );
});

it.effect("gives up on a start that never shows Blender by asking the helper to quit", () =>
  Effect.gen(function* () {
    const { service, awaitStatus, marker, runtime } = yield* standIn("timeout", "never-shows");
    yield* service.open({ threadId, relativePath: "cube.blend", workingCopy: false });
    const attached = yield* service.attachViewer(threadId, { canOperate: false });
    assert.strictEqual(attached._tag, "attached");
    if (attached._tag !== "attached") return;
    // Stats arrive once the helper reports ready, after the start timer is set.
    yield* Queue.take(attached.viewer.output).pipe(
      Effect.repeat({
        until: (output) => output._tag === "message" && output.message.type === "stats",
      }),
    );
    yield* TestClock.adjust("91 seconds");
    yield* awaitStatus("failed");
    expect(NodeFS.readFileSync(marker, "utf8")).toBe("quit");
    expect(NodeFS.readdirSync(runtime)).toEqual([]);
    // Reported until dismissed.
    yield* service.dismiss({ threadId });
    yield* awaitStatus("stopped");
    // A helper that exits at once, as one does when Blender can't open the file, fails too.
    const exits = yield* idleService(yield* tempDir("failed"));
    yield* exits.open({ threadId, relativePath: "cube.blend", workingCopy: false });
    yield* exits.threadState(threadId).pipe(
      Stream.filter((state) => state.status === "failed"),
      Stream.runHead,
    );
  }).pipe(Effect.scoped, Effect.provide(support)),
);

liveShared("HostedProgram.open", (it) => {
  it.effect("opens only .blend files that really are inside the thread's workspace", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir("paths");
      const bin = fakeTools(dir);
      const workspace = NodePath.join(dir, "work");
      NodeFS.mkdirSync(NodePath.join(workspace, "models"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(dir, "outside.blend"), "");
      NodeFS.writeFileSync(NodePath.join(workspace, "notes.txt"), "");
      NodeFS.symlinkSync(
        NodePath.join(dir, "outside.blend"),
        NodePath.join(workspace, "models", "link.blend"),
      );
      const service = yield* serviceFor(
        layerFor({
          env: { PATH: bin },
          helper: NodePath.join(bin, "helper"),
          workspaceRoot: workspace,
          baseDir: dir,
        }),
      );
      const reason = (relativePath: string, thread = threadId) =>
        service.open({ threadId: thread, relativePath, workingCopy: false }).pipe(
          Effect.flip,
          Effect.map((error) => error.reason),
        );
      expect(yield* reason("notes.txt")).toBe("notBlendFile");
      expect(yield* reason("../outside.blend")).toBe("notInWorkspace");
      expect(yield* reason("models/link.blend")).toBe("notInWorkspace");
      expect(yield* reason("models/missing.blend")).toBe("fileNotFound");
      expect(yield* reason("a.blend", ThreadId.make("other-thread"))).toBe("threadNotFound");
      assert.deepStrictEqual(yield* firstState(service), { status: "stopped" });
      // A name that merely starts with dots is still inside the workspace.
      NodeFS.writeFileSync(NodePath.join(workspace, "..draft.blend"), "");
      yield* service.open({ threadId, relativePath: "..draft.blend", workingCopy: false });
    }).pipe(Effect.scoped, onTestClock),
  );

  it.effect("keeps a file in one hosted Blender and never force-quits one asked to save", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir("lifecycle");
      const bin = fakeTools(dir, WAITING_HELPER);
      const workspace = NodePath.join(dir, "work");
      const runtime = NodePath.join(dir, "run");
      NodeFS.mkdirSync(workspace, { recursive: true });
      NodeFS.mkdirSync(runtime);
      NodeFS.writeFileSync(NodePath.join(workspace, "cube.blend"), "");
      const service = yield* serviceFor(
        layerFor({
          env: {
            PATH: bin,
            XDG_RUNTIME_DIR: runtime,
          },
          helper: NodePath.join(bin, "helper"),
          workspaceRoot: workspace,
          baseDir: dir,
        }),
      );
      const states = yield* Queue.unbounded<HostedBlenderThreadState>();
      yield* service.threadState(threadId).pipe(
        Stream.runForEach((state) => Queue.offer(states, state)),
        Effect.forkScoped,
      );
      const awaitStatus = (status: HostedBlenderThreadState["status"]) =>
        Queue.take(states).pipe(Effect.repeat({ until: (state) => state.status === status }));
      yield* awaitStatus("stopped");
      yield* service.open({ threadId, relativePath: "cube.blend", workingCopy: false });
      yield* awaitStatus("starting");

      const elsewhere = yield* service
        .open({ threadId: otherThreadId, relativePath: "cube.blend", workingCopy: false })
        .pipe(Effect.flip);
      expect(elsewhere.reason).toBe("openInAnotherThread");

      // Blender can't be asked to save yet, so it keeps running instead of losing changes.
      const unsaved = yield* service.quit({ threadId, save: true }).pipe(Effect.flip);
      expect(unsaved.reason).toBe("saveFailed");
      yield* service.quit({ threadId, save: false });
      yield* awaitStatus("stopped");

      // Each launch's runtime, temporary and control folders go with it.
      const launches = NodePath.join(dir, "userdata", "hosted-programs", "blender", "launches");
      expect(NodeFS.readdirSync(runtime)).toEqual([]);
      expect(NodeFS.existsSync(launches) ? NodeFS.readdirSync(launches) : []).toEqual([]);

      // A file counts as open where Blender has it open now, as well as where it started.
      const switched = yield* standIn("switched-open", "switches");
      NodeFS.writeFileSync(NodePath.join(switched.dir, "other.blend"), "");
      yield* switched.service.open({ threadId, relativePath: "cube.blend", workingCopy: false });
      yield* switched.awaitDirty(true);
      const switchedTo = yield* switched.service
        .open({ threadId: otherThreadId, relativePath: "other.blend", workingCopy: false })
        .pipe(Effect.flip);
      expect(switchedTo.reason, "a file Blender switched to").toBe("openInAnotherThread");
    }).pipe(Effect.scoped),
  );
});

/** Decodes a screenshot: an 8-bit RGB or RGBA PNG, its rows under any of PNG's filters. */
const decodePng = (dataUrl: string) => {
  const bytes = Buffer.from(dataUrl.slice("data:image/png;base64,".length), "base64");
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  expect(bytes[24]).toBe(8);
  const channels = bytes[25] === 6 ? 4 : 3;
  const chunks: Buffer[] = [];
  for (let offset = 8; offset < bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    if (bytes.toString("ascii", offset + 4, offset + 8) === "IDAT")
      chunks.push(bytes.subarray(offset + 8, offset + 8 + length));
    offset += 12 + length;
  }
  const raw = NodeZlib.inflateSync(Buffer.concat(chunks));
  const stride = width * channels;
  const rows = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)]!;
    for (let i = 0; i < stride; i += 1) {
      const a = i >= channels ? rows[y * stride + i - channels]! : 0;
      const b = y > 0 ? rows[(y - 1) * stride + i]! : 0;
      const c = i >= channels && y > 0 ? rows[(y - 1) * stride + i - channels]! : 0;
      const p = a + b - c;
      const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
      const paeth = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      const predicted = [0, a, b, (a + b) >> 1, paeth][filter]!;
      rows[y * stride + i] = (raw[y * (stride + 1) + 1 + i]! + predicted) & 0xff;
    }
  }
  return {
    width,
    height,
    pixel: (x: number, y: number) => {
      const start = Math.round(y) * stride + Math.round(x) * channels;
      return [...rows.subarray(start, start + 3)];
    },
  };
};

/** Where a scene point lands in a screenshot, through a row-major perspective matrix. */
const projectToPixel = (
  matrix: ReadonlyArray<number>,
  [x, y, z]: readonly [number, number, number],
  size: { readonly width: number; readonly height: number },
) => {
  const row = (index: number) =>
    matrix[index * 4]! * x +
    matrix[index * 4 + 1]! * y +
    matrix[index * 4 + 2]! * z +
    matrix[index * 4 + 3]!;
  const w = row(3);
  return {
    x: ((row(0) / w + 1) / 2) * size.width,
    y: ((1 - row(1) / w) / 2) * size.height,
  };
};

// The file's 3D views look through a camera of their own, which isn't the scene's camera.
const LOCAL_CAMERA_SETUP = String.raw`import bpy
camera = bpy.data.objects.new("PersonCamera", bpy.data.cameras.new("PersonCamera"))
bpy.context.scene.collection.objects.link(camera)
camera.location = (3, -4, 2)
camera.rotation_euler = (1.2, 0, 0.64)
for screen in bpy.data.screens:
    for area in screen.areas:
        for space in area.spaces:
            if space.type == "VIEW_3D":
                space.use_local_camera = True
                space.camera = camera
                space.region_3d.view_perspective = "CAMERA"`;

// A real hosted Blender: only on a Linux host with Blender, labwc and a built helper.
const FAKE_MCP_MANIFEST = `schema_version = "1.0.0"
id = "mcp"
version = "0.0.1"
name = "Fake MCP"
tagline = "Stand-in for the Blender Lab MCP add-on"
maintainer = "T3 tests"
type = "add-on"
blender_version_min = "4.2.0"
license = ["SPDX:GPL-3.0-or-later"]
`;
const FAKE_MCP_ADDON = `import os
import bpy

def _start():
    port = bpy.context.preferences.addons[__package__].preferences.port
    with open(os.path.join(os.path.dirname(__file__), "started"), "w") as marker:
        marker.write(str(port))

class Preferences(bpy.types.AddonPreferences):
    bl_idname = __package__
    port: bpy.props.IntProperty(default=39999)
    use_autostart: bpy.props.BoolProperty(default=True)

def register():
    bpy.utils.register_class(Preferences)
    preferences = bpy.context.preferences.addons[__package__].preferences
    if not bpy.app.background and preferences.use_autostart:
        bpy.app.timers.register(_start, first_interval=0.0, persistent=True)

def unregister():
    if bpy.app.timers.is_registered(_start):
        bpy.app.timers.unregister(_start)
    bpy.utils.unregister_class(Preferences)
`;
const helperBuild = NodePath.resolve(
  import.meta.dirname,
  "../../../../native/hidden-display/target/release/t3-hidden-display",
);
const hostEnvironment = HostProcess.Environment.defaultValue();
const onPath = (command: string) =>
  NodeChildProcess.spawnSync("sh", ["-c", `command -v ${command}`]).status === 0;
const canHostBlender =
  HostProcess.Platform.defaultValue() === "linux" &&
  NodeFS.existsSync(helperBuild) &&
  onPath("blender") &&
  onPath("labwc");

describe.skipIf(!canHostBlender)("a real hosted Blender", () => {
  /** The first capture once the add-on's connection and viewport window are up. */
  const firstCapture = (service: HostedProgram.HostedProgram["Service"]) =>
    service.captureView(threadId).pipe(
      Effect.retry({
        while: (error) => error.reason === "noReply" || error.reason === "noViewport",
        schedule: Schedule.spaced("500 millis"),
        times: 40,
      }),
    );

  it("Save and quit saves the images it can, holds on one it can't and names it, then saves all once it is packed", () => {
    // Background Blenders of the test's own, settings and temporary files in its folder.
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-hosted-blender-images-"));
    const blender = (script: string) =>
      NodeChildProcess.execFileSync(
        "blender",
        ["--background", "--factory-startup", "--python-expr", script],
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          env: {
            PATH: hostEnvironment.PATH,
            HOME: dir,
            TMPDIR: NodePath.join(dir, "tmp"),
            BLENDER_USER_RESOURCES: dir,
          },
        },
      );
    const result = (output: string) => {
      const line = output.split("\n").find((entry) => entry.startsWith("T3-RESULT "));
      return JSON.parse(line!.slice("T3-RESULT ".length));
    };
    const readOnly = NodePath.join(dir, "read-only");
    try {
      NodeFS.mkdirSync(NodePath.join(dir, "tmp"));
      NodeFS.mkdirSync(readOnly);
      const blend = JSON.stringify(NodePath.join(dir, "scene.blend"));
      const fileImage = (name: string, folder: string) => `
${name} = bpy.data.images.new("${name}", 4, 4)
${name}.filepath_raw = ${JSON.stringify(NodePath.join(folder, `${name}.png`))}
${name}.file_format = "PNG"
${name}.save()
${name}.source = "FILE"
${name}.reload()`;
      const first = blender(`${CONTROL_ADDON_SOURCE}
assert bpy.app.tempdir.startswith(${JSON.stringify(dir)}), bpy.app.tempdir
bpy.ops.wm.save_as_mainfile(filepath=${blend})
${fileImage("paint", dir)}
${fileImage("locked", readOnly)}
os.chmod(${JSON.stringify(NodePath.join(readOnly, "locked.png"))}, 0o444)
os.chmod(${JSON.stringify(readOnly)}, 0o555)
generated = bpy.data.images.new("generated", 4, 4)
for image in (paint, locked, generated):
    # In use, as a material's would be, so the save keeps it.
    image.use_fake_user = True
    image.pixels[0] = 0.25
sent = []
_send = sent.append
# A background Blender has no window to save from, and quits only once its script ends.
_save = lambda: "FINISHED" in bpy.ops.wm.save_mainfile()
_handle({"type": "quit", "save": True, "hold": True})
first = list(sent)
dirty = [image.name for image in bpy.data.images if image.is_dirty]
locked.pack()
sent.clear()
_handle({"type": "quit", "save": True, "hold": True})
second = list(sent)
# Edited again, a quit that asks without saving is held too: had it gone ahead, Blender would
# have exited before printing.
paint.pixels[0] = 0.5
sent.clear()
_handle({"type": "quit", "save": False, "hold": True})
print("T3-RESULT", json.dumps({
    "first": [message["type"] for message in first],
    "held": [message.get("images") for message in first if message["type"] == "quitFailed"],
    "dirty": dirty,
    "second": [message["type"] for message in second],
    "unsaved": sent,
}))`);
      expect(result(first)).toEqual({
        first: ["saving", "quitFailed"],
        held: [["locked"]],
        dirty: ["locked"],
        second: ["saving", "saved"],
        unsaved: [{ type: "quitFailed", reason: "images" }],
      });
      const reopened = blender(`import bpy, json
bpy.ops.wm.open_mainfile(filepath=${blend})
images = bpy.data.images
paint = images.load(${JSON.stringify(NodePath.join(dir, "paint.png"))}, check_existing=False)
print("T3-RESULT", json.dumps({
    "packed": [images["generated"].packed_file is not None, images["locked"].packed_file is not None],
    "pixels": [round(image.pixels[0], 2) for image in (paint, images["generated"], images["locked"])],
}))`);
      expect(result(reopened)).toEqual({ packed: [true, true], pixels: [0.25, 0.25, 0.25] });
    } finally {
      NodeFS.chmodSync(readOnly, 0o755);
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ["Blender's own autosave", []],
    ["the copy writer Blenders before 5.2 use", ["--", "--t3-copy-writer"]],
  ])(
    "S4: stages unsaved work with %s, which restores saving to the file, its relative paths kept",
    (_writer, extra) => {
      // A background Blender of the test's own, settings and temporary files in its folder.
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-hosted-blender-stage-"));
      try {
        NodeFS.mkdirSync(NodePath.join(dir, "tmp"));
        const source = NodePath.join(dir, "hero.blend");
        const output = NodeChildProcess.execFileSync(
          "blender",
          [
            "--background",
            "--factory-startup",
            "--python-expr",
            `${CONTROL_ADDON_SOURCE}
assert bpy.app.tempdir.startswith(${JSON.stringify(dir)}), bpy.app.tempdir
source = ${JSON.stringify(source)}
bpy.ops.wm.save_as_mainfile(filepath=source)
image = bpy.data.images.new("tex", 4, 4)
image.source = "FILE"
image.filepath = "//textures/tex.png"
image.use_fake_user = True
bpy.data.objects["Cube"].location.x = 7.0
bpy.ops.ed.undo_push(message="edit")
name = _stage_unsaved()
base = os.path.dirname(os.path.normpath(bpy.app.tempdir))
note = json.load(open(os.path.join(base, name[:-len(".blend")] + ".json")))
bpy.ops.wm.open_mainfile(filepath=source)
before = bpy.data.objects["Cube"].location.x
bpy.ops.wm.recover_auto_save(filepath=os.path.join(base, name), use_scripts=False)
print("T3-RESULT", json.dumps({
    "note": note["filepath"] == source,
    "before": before,
    "after": bpy.data.objects["Cube"].location.x,
    "savesTo": bpy.data.filepath == source,
    "image": bpy.data.images["tex"].filepath,
}))`,
            ...extra,
          ],
          {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
            env: {
              PATH: hostEnvironment.PATH,
              HOME: dir,
              TMPDIR: NodePath.join(dir, "tmp"),
              BLENDER_USER_RESOURCES: dir,
            },
          },
        );
        const line = output.split("\n").find((entry) => entry.startsWith("T3-RESULT "));
        expect(JSON.parse(line!.slice("T3-RESULT ".length))).toEqual({
          note: true,
          before: 0,
          after: 7,
          savesTo: true,
          image: "//textures/tex.png",
        });
      } finally {
        NodeFS.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.live("starts with its own environment, streams its viewport window, and quits", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir("real");
      const workspace = NodePath.join(dir, "work");
      NodeFS.mkdirSync(NodePath.join(workspace, "models"), { recursive: true });
      const blendPath = NodePath.join(workspace, "models", "cube.blend");
      NodeChildProcess.execFileSync("blender", [
        "--background",
        "--factory-startup",
        "--python-expr",
        `${LOCAL_CAMERA_SETUP}\nbpy.ops.wm.save_as_mainfile(filepath=${JSON.stringify(blendPath)})`,
      ]);
      // Settings of its own to copy, so the developer's Blender config is never read. The link
      // back out stands for one into desktop settings, which the copy must not keep.
      const configHome = NodePath.join(dir, "config");
      const settings = NodePath.join(configHome, "blender", "5.3");
      NodeFS.mkdirSync(NodePath.join(settings, "config", "nested"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(settings, "config", "nested", "note.txt"), "kept");
      NodeFS.mkdirSync(NodePath.join(dir, "desktop-scripts"));
      NodeFS.symlinkSync(NodePath.join(dir, "desktop-scripts"), NodePath.join(settings, "scripts"));
      // An enabled stand-in for Blender Lab's MCP add-on: like it, it starts its listener from a
      // persistent timer it registers when enabled, without reading `use_autostart` again.
      const fakeMcp = NodePath.join(settings, "extensions", "user_default", "mcp");
      NodeFS.mkdirSync(fakeMcp, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(fakeMcp, "blender_manifest.toml"), FAKE_MCP_MANIFEST);
      NodeFS.writeFileSync(NodePath.join(fakeMcp, "__init__.py"), FAKE_MCP_ADDON);
      NodeChildProcess.execFileSync(
        "blender",
        [
          "--background",
          "--python-expr",
          "import addon_utils, bpy; addon_utils.enable('bl_ext.user_default.mcp', default_set=True); bpy.ops.wm.save_userpref()",
        ],
        {
          env: {
            ...Object.fromEntries(
              Object.entries(hostEnvironment).filter(([key]) => !key.startsWith("BLENDER_USER_")),
            ),
            BLENDER_USER_RESOURCES: settings,
            TMPDIR: dir,
          },
          stdio: "ignore",
        },
      );
      const service = yield* serviceFor(
        layerFor({
          env: {
            PATH: hostEnvironment.PATH,
            XDG_RUNTIME_DIR: hostEnvironment.XDG_RUNTIME_DIR,
            XDG_CONFIG_HOME: configHome,
            T3CODE_THREAD_ID: "leaked-thread-id",
          },
          helper: helperBuild,
          workspaceRoot: workspace,
          baseDir: dir,
        }),
      );
      const states = yield* Queue.unbounded<HostedBlenderThreadState>();
      yield* service.threadState(threadId).pipe(
        Stream.runForEach((state) => Queue.offer(states, state)),
        Effect.forkScoped,
      );
      const awaitStatus = (status: HostedBlenderThreadState["status"]) =>
        Queue.take(states).pipe(Effect.repeat({ until: (state) => state.status === status }));

      yield* awaitStatus("stopped");
      yield* service.open({ threadId, relativePath: "models/cube.blend", workingCopy: false });
      const running = yield* awaitStatus("running");
      const userResources = NodePath.join(
        dir,
        "userdata",
        "hosted-programs",
        "blender",
        "user-resources",
      );
      expect(
        NodeFS.readFileSync(NodePath.join(userResources, "config", "nested", "note.txt"), "utf8"),
      ).toBe("kept");
      // The link to desktop scripts isn't followed; T3's own startup gate is all that's there.
      expect(NodeFS.readdirSync(NodePath.join(userResources, "scripts"))).toEqual(["startup"]);
      expect(NodeFS.readdirSync(NodePath.join(dir, "desktop-scripts"))).toEqual([]);
      // The viewport window opens after the stand-in's timer would have fired.
      expect(
        NodeFS.existsSync(
          NodePath.join(userResources, "extensions", "user_default", "mcp", "started"),
        ),
      ).toBe(false);
      assert.deepStrictEqual(running, {
        status: "running",
        relativePath: "models/cube.blend",
        dirty: false,
        openFile: { kind: "workspace", relativePath: "models/cube.blend" },
      });
      // Opening the same file again is a no-op; another file waits for this one to quit.
      yield* service.open({ threadId, relativePath: "models/cube.blend", workingCopy: false });
      NodeFS.copyFileSync(blendPath, NodePath.join(workspace, "models", "other.blend"));
      const otherFile = yield* service
        .open({ threadId, relativePath: "models/other.blend", workingCopy: false })
        .pipe(Effect.flip);
      expect(otherFile.reason).toBe("otherFileOpen");

      const attached = yield* service.attachViewer(threadId, { canOperate: false });
      assert.strictEqual(attached._tag, "attached");
      if (attached._tag !== "attached") return;
      const viewer = attached.viewer;
      const firstFrame = yield* Queue.take(viewer.output).pipe(
        Effect.repeat({ until: (output) => output._tag === "frame" }),
      );
      assert.strictEqual(firstFrame._tag, "frame");
      if (firstFrame._tag !== "frame") return;
      // SEMU magic, then the key flag: every viewer starts on a keyframe.
      expect(new DataView(firstFrame.data.buffer, firstFrame.data.byteOffset).getUint32(0)).toBe(
        0x53454d55,
      );
      expect(firstFrame.data[5]! & 1).toBe(1);

      // A large viewport's screenshot comes back scaled down, keeping its shape. Frames at the
      // new size mean Blender's window, and its 3D view, have grown.
      yield* viewer.resize(3840, 2160);
      yield* nextMessage(viewer, "viewport").pipe(
        Effect.repeat({ until: (message) => message.width >= 3000 }),
      );
      // The viewport looks through its own local camera, not the scene's (until the orbit below
      // leaves camera view), and Blender renders the screenshot from that same view.
      const throughCamera = yield* firstCapture(service);
      const { width, height } = throughCamera.screenshot;
      expect(width * height, "scaled down").toBeLessThanOrEqual(1920 * 1088);
      expect(width * height).toBeGreaterThan(1_800_000);
      expect(width / height, "its shape kept").toBeGreaterThan(1.6);
      expect(width / height).toBeLessThan(2.2);
      const throughShot = decodePng(throughCamera.screenshot.dataUrl);
      expect([throughShot.width, throughShot.height]).toEqual([
        throughCamera.screenshot.width,
        throughCamera.screenshot.height,
      ]);
      throughCamera.cameraView.position.forEach((value, index) =>
        expect(value).toBeCloseTo([3, -4, 2][index]!, 3),
      );

      // A middle-drag orbit in the viewport: Blender hides its cursor while it holds the mouse.
      const operator = yield* attach(service, true);
      yield* operator.input({ type: "takeControl", takeOver: false });
      expect(yield* controller(operator).pipe(Effect.repeat({ until: (c) => c === "you" }))).toBe(
        "you",
      );
      yield* operator.input({ type: "pointer", x: 640, y: 400 });
      yield* operator.input({ type: "button", button: 274, pressed: true });
      expect(yield* nextMessage(operator, "cursor").pipe(Effect.timeout("20 seconds"))).toEqual({
        type: "cursor",
        captured: true,
      });
      yield* operator.input({ type: "pointerMotion", dx: 40, dy: 0 });
      yield* operator.input({ type: "button", button: 274, pressed: false });
      expect(yield* nextMessage(operator, "cursor").pipe(Effect.timeout("20 seconds"))).toEqual({
        type: "cursor",
        captured: false,
      });

      const blenderPid = NodeFS.readdirSync("/proc")
        .filter((entry) => /^\d+$/.test(entry))
        .find((pid) => {
          try {
            const argv = NodeFS.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
            return NodePath.basename(argv[0] ?? "") === "blender" && argv.includes(blendPath);
          } catch {
            return false;
          }
        });
      assert.isDefined(blenderPid);
      const environ = NodeFS.readFileSync(`/proc/${blenderPid}/environ`, "utf8").split("\0");
      const variable = (name: string) =>
        environ.find((entry) => entry.startsWith(`${name}=`))?.slice(name.length + 1);
      expect(variable("T3CODE_THREAD_ID")).toBeUndefined();
      // The run's id and profile, for an MCP an agent wires itself.
      expect(variable("T3_PROGRAM_PROFILE")).toBe("blender");
      expect(variable("T3_PROGRAM_INSTANCE_ID")).toBe(
        (yield* service.programs(threadId))[0]?.instanceId,
      );
      // An agent's screenshot is a new frame of the whole display, as the helper copies it now.
      const frame = yield* service.screenshot({ threadId, profile: "blender" });
      const decodedFrame = decodePng(
        `data:image/png;base64,${Buffer.from(frame.png).toString("base64")}`,
      );
      expect([decodedFrame.width, decodedFrame.height]).toEqual([frame.width, frame.height]);
      expect(frame.width * frame.height).toBeGreaterThan(1_000_000);
      expect(variable("TMPDIR")).toContain(NodePath.join(dir, "userdata"));
      expect(variable("BLENDER_USER_RESOURCES")).toBe(
        NodePath.join(dir, "userdata", "hosted-programs", "blender", "user-resources"),
      );
      const argv = NodeFS.readFileSync(`/proc/${blenderPid}/cmdline`, "utf8").split("\0");
      expect(argv).toContain("--online-mode");
      expect(Number(argv[argv.indexOf("--t3-mcp-port") + 1])).not.toBe(9876);
      // Each screenshot is read, then removed from the control socket's private folder.
      const pngs = () =>
        NodeFS.readdirSync(NodePath.dirname(argv[argv.indexOf("--t3-control") + 1]!)).filter(
          (name) => name.endsWith(".png"),
        );
      expect(pngs()).toEqual([]);

      // A view link moves the person's viewport window; the frame drawn after it is what a
      // freeze would capture, so it is read back once Blender has drawn the new view.
      yield* viewer.ack;
      yield* service.setView({
        threadId,
        relativePath: "models/cube.blend",
        view: { position: [6, -6, 5], target: [0, 0, 0] },
      });
      yield* Queue.take(viewer.output).pipe(
        Effect.repeat({ until: (output) => output._tag === "frame" }),
      );
      const capture = yield* service.captureView(threadId);
      expect(capture.cameraView.upAxis).toBe("z");
      capture.cameraView.position.forEach((value, index) =>
        expect(value).toBeCloseTo([6, -6, 5][index]!, 3),
      );
      capture.cameraView.target.forEach((value) => expect(value).toBeCloseTo(0, 3));
      // The orbit and the view link moved only the view, which leaves the scene the hits are
      // cast in as it was captured.
      expect(capture.scene).toBe(throughCamera.scene);
      const { region } = capture.projection;
      // The factory scene's cube sits at the origin, in the middle of the 3D view; a corner of
      // the view looks past it at nothing.
      const hits = yield* service.findHits({
        threadId,
        projection: capture.projection,
        scene: capture.scene,
        marks: [
          [{ x: region.x + region.width / 2, y: region.y + region.height / 2 }],
          [{ x: region.x + region.width * 0.02, y: region.y + region.height * 0.02 }],
        ],
      });
      expect(hits).toHaveLength(2);
      expect(hits[0]?.object).toBe("Cube");
      // The screenshot and the camera are one view: the cube's hit point, projected through the
      // returned matrix, lands on cube pixels in the screenshot, not on the background.
      const shot = decodePng(capture.screenshot.dataUrl);
      const at = projectToPixel(capture.projection.matrix, hits[0]!.point, shot);
      expect(Math.abs(at.x - shot.width / 2)).toBeLessThan(2);
      expect(Math.abs(at.y - shot.height / 2)).toBeLessThan(2);
      expect(shot.pixel(at.x, at.y)).not.toEqual(shot.pixel(2, 2));
      expect(Math.max(...hits[0]!.point.map(Math.abs))).toBeCloseTo(1, 3);
      expect(hits[1]).toBeNull();

      // A save Blender can't write leaves it running, with the error for the pane.
      NodeFS.chmodSync(NodePath.join(workspace, "models"), 0o555);
      const refused = yield* service.quit({ threadId, save: true }).pipe(Effect.flip);
      NodeFS.chmodSync(NodePath.join(workspace, "models"), 0o755);
      expect(refused.reason).toBe("saveFailed");
      expect((yield* firstState(service)).status).toBe("running");
      yield* service.quit({ threadId, save: true });
      yield* awaitStatus("stopped");
    }).pipe(Effect.scoped, Effect.provide(support)),
  );
});

// Marks the file once, right after Blender first loads it, through the data API alone: like
// agent code, that leaves no undo step and doesn't mark the file unsaved. Writes its pid too.
const EDITING_STARTUP_SCRIPT = `import os
import bpy
from bpy.app.handlers import persistent

@persistent
def _edit(*_args):
    folder = os.environ.get("HB_TEST_DIR")
    if not folder or not bpy.data.filepath.endswith("cube.blend"):
        return
    with open(os.path.join(folder, "blender.pid"), "w") as pid:
        pid.write(str(os.getpid()))
    marker = os.path.join(folder, "edited")
    if os.path.exists(marker):
        return
    # Made once a 3D view has drawn: by then Blender has handled the load's notifiers, which
    # clear the file's unsaved mark and would hide an edit made before them.
    def _edit_now():
        bpy.context.scene.collection.objects.link(bpy.data.objects.new("T3Edit", None))
        open(marker, "w").close()
        # Recorded as an undo step, as an edit through Blender's UI or an agent call is, so
        # Blender reports the file unsaved.
        window = bpy.context.window_manager.windows[0]
        with bpy.context.temp_override(window=window):
            bpy.ops.ed.undo_push(message="T3 test edit")
    handle = []
    def _drawn():
        bpy.types.SpaceView3D.draw_handler_remove(handle[0], "WINDOW")
        bpy.app.timers.register(_edit_now, first_interval=0.1)
    handle.append(bpy.types.SpaceView3D.draw_handler_add(_drawn, (), "WINDOW", "POST_PIXEL"))

def register():
    bpy.app.handlers.load_post.append(_edit)

def unregister():
    bpy.app.handlers.load_post.remove(_edit)
`;

// Opens the file named in HB_TEST_DIR/open-file from inside Blender, as an agent's
// bpy.ops.wm.open_mainfile does, then edits it through undo so it reads unsaved. On
// HB_TEST_DIR/viewports, writes how many viewport windows it has to viewports.count.
const OPENING_STARTUP_SCRIPT = `import os
import bpy

def _edit():
    bpy.context.scene.collection.objects.link(bpy.data.objects.new("T3Other", None))
    with bpy.context.temp_override(window=bpy.context.window_manager.windows[0]):
        bpy.ops.ed.undo_push(message="T3 test edit")

def _poll():
    # As a build before T3 marked its viewport window saved it: a plain lone 3D view.
    unmark = os.path.join(os.environ.get("HB_TEST_DIR", ""), "unmark")
    if os.path.exists(unmark):
        os.remove(unmark)
        for window in bpy.context.window_manager.windows:
            if "t3_viewport" in window.screen:
                del window.screen["t3_viewport"]
        open(unmark + "ed", "w").close()
    # How many of T3's viewport windows Blender has, besides its main window.
    probe = os.path.join(os.environ.get("HB_TEST_DIR", ""), "viewports")
    if os.path.exists(probe):
        os.remove(probe)
        windows = bpy.context.window_manager.windows
        count = len([w for i, w in enumerate(windows) if i > 0 and w.screen.get("t3_viewport")])
        with open(probe + ".part", "w") as out:
            out.write(str(count))
        os.replace(probe + ".part", probe + ".count")
    trigger = os.path.join(os.environ.get("HB_TEST_DIR", ""), "open-file")
    if os.path.exists(trigger):
        target = open(trigger).read()
        os.remove(trigger)
        with bpy.context.temp_override(window=bpy.context.window_manager.windows[0]):
            bpy.ops.wm.open_mainfile(filepath=target)
        bpy.app.timers.register(_edit, first_interval=0.5)
    return 0.2

def register():
    bpy.app.timers.register(_poll, first_interval=1.0, persistent=True)

def unregister():
    pass
`;

const objectsIn = (file: string) =>
  NodeChildProcess.execFileSync(
    "blender",
    [
      "--background",
      "--factory-startup",
      file,
      "--python-expr",
      "import bpy; print('OBJECTS', sorted(o.name for o in bpy.data.objects))",
    ],
    { encoding: "utf8" },
  )
    .split("\n")
    .find((line) => line.startsWith("OBJECTS"));

// Makes every quit outlast T3's 3-second shutdown deadline: Blender runs exit_pre handlers
// before it writes its quit copy.
const SLOW_EXIT_STARTUP_SCRIPT = `import time
import bpy
from bpy.app.handlers import persistent

@persistent
def _slow(*_args):
    time.sleep(5)

def register():
    bpy.app.handlers.exit_pre.append(_slow)

def unregister():
    bpy.app.handlers.exit_pre.remove(_slow)
`;

// Counts each load after the launch's own in HB_TEST_DIR/loads, and on request edits the cube
// through undo (HB_TEST_DIR/edit) or reports what Blender has (HB_TEST_DIR/probe).
const RELOAD_PROBE_SCRIPT = `import json, os
import bpy
from bpy.app.handlers import persistent

def _write(name, text):
    path = os.path.join(os.environ["HB_TEST_DIR"], name)
    with open(path + ".part", "w") as out:
        out.write(text)
    os.replace(path + ".part", path)

@persistent
def _loaded(*_args):
    path = os.path.join(os.environ["HB_TEST_DIR"], "loads")
    _write("loads", str(int(open(path).read()) + 1) if os.path.exists(path) else "0")

def _poll():
    folder = os.environ["HB_TEST_DIR"]
    windows = bpy.context.window_manager.windows
    if os.path.exists(os.path.join(folder, "edit")):
        value = open(os.path.join(folder, "edit")).read()
        os.remove(os.path.join(folder, "edit"))
        bpy.data.objects["Cube"].location.x = float(value or 9)
        with bpy.context.temp_override(window=windows[0]):
            bpy.ops.ed.undo_push(message="T3 test edit")
    if os.path.exists(os.path.join(folder, "probe")):
        os.remove(os.path.join(folder, "probe"))
        _write("probe.json", json.dumps({
            "tempdir": bpy.app.tempdir,
            "cubeX": round(bpy.data.objects["Cube"].location.x, 3),
            "dirty": bpy.data.is_dirty,
            "viewports": len([w for i, w in enumerate(windows) if i > 0 and w.screen.get("t3_viewport")]),
        }))
    return 0.2

def register():
    bpy.app.handlers.load_post.append(_loaded)
    bpy.app.timers.register(_poll, first_interval=1.0, persistent=True)

def unregister():
    pass
`;

// Runs what the test writes to HB_TEST_DIR/command, as a person would in Blender: "edit <name>"
// adds an object through undo, "save" is Ctrl+S, "open <path>" is File > Open; ";" chains them,
// one a tick.
// Writes bpy.app.tempdir to HB_TEST_DIR/tempdir first, to show it is the launch's own.
const COMMAND_STARTUP_SCRIPT = `import os
import bpy

_queue = []

def _poll():
    folder = os.environ.get("HB_TEST_DIR", "")
    with open(os.path.join(folder, "tempdir"), "w") as out:
        out.write(bpy.app.tempdir)
    command_path = os.path.join(folder, "command")
    if os.path.exists(command_path):
        _queue.extend(open(command_path).read().split(";"))
        os.remove(command_path)
    # One a tick: a file opened frees the window the next one would run in.
    if _queue:
        verb, _, argument = _queue.pop(0).partition(" ")
        with bpy.context.temp_override(window=bpy.context.window_manager.windows[0]):
            if verb == "edit":
                bpy.context.scene.collection.objects.link(bpy.data.objects.new(argument, None))
                bpy.ops.ed.undo_push(message="T3 test edit")
            elif verb == "save":
                bpy.ops.wm.save_mainfile()
            elif verb == "open":
                bpy.ops.wm.open_mainfile(filepath=argument)
    return 0.2

def register():
    bpy.app.timers.register(_poll, first_interval=1.0, persistent=True)

def unregister():
    pass
`;

describe.skipIf(!canHostBlender)("B13: a real hosted Blender whose file changes on disk", () => {
  /** A Blender of the test's own, in the background, isolated from the developer's settings. */
  const backgroundBlender = (dir: string, args: ReadonlyArray<string>) => {
    const own = NodePath.join(dir, "background");
    NodeFS.mkdirSync(NodePath.join(own, "tmp"), { recursive: true });
    return NodeChildProcess.execFileSync(
      "blender",
      ["--background", "--factory-startup", ...args],
      {
        encoding: "utf8",
        env: {
          PATH: hostEnvironment.PATH,
          HOME: own,
          TMPDIR: NodePath.join(own, "tmp"),
          BLENDER_USER_RESOURCES: own,
        },
      },
    );
  };
  /** Another Blender saves the cube moved to `x` beside the file, then over it, as Blender does. */
  const changeOnDisk = (dir: string, blendPath: string, x: number) => {
    const next = `${blendPath}.next.blend`;
    backgroundBlender(dir, [
      blendPath,
      "--python-expr",
      `import bpy; bpy.data.objects["Cube"].location.x = ${x}; bpy.ops.wm.save_as_mainfile(filepath=${JSON.stringify(next)}, copy=True)`,
    ]);
    NodeFS.renameSync(next, blendPath);
  };
  const cubeXIn = (dir: string, file: string) =>
    backgroundBlender(dir, [
      file,
      "--python-expr",
      "import bpy; print('CUBE_X', round(bpy.data.objects['Cube'].location.x, 3))",
    ])
      .split("\n")
      .find((line) => line.startsWith("CUBE_X"));

  const realHost = (prefix: string) =>
    Effect.gen(function* () {
      const dir = yield* tempDir(prefix);
      const workspace = NodePath.join(dir, "work");
      NodeFS.mkdirSync(workspace, { recursive: true });
      const blendPath = NodePath.join(workspace, "cube.blend");
      backgroundBlender(dir, [
        "--python-expr",
        `import bpy; bpy.ops.wm.save_as_mainfile(filepath=${JSON.stringify(blendPath)})`,
      ]);
      const configHome = NodePath.join(dir, "config");
      const startup = NodePath.join(configHome, "blender", "5.3", "scripts", "startup");
      NodeFS.mkdirSync(startup, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(startup, "t3_test_reload.py"), RELOAD_PROBE_SCRIPT);
      const service = yield* serviceFor(
        layerFor({
          env: {
            PATH: hostEnvironment.PATH,
            XDG_RUNTIME_DIR: hostEnvironment.XDG_RUNTIME_DIR,
            XDG_CONFIG_HOME: configHome,
            HB_TEST_DIR: dir,
          },
          helper: helperBuild,
          workspaceRoot: workspace,
          baseDir: dir,
        }),
      );
      const probe = Effect.gen(function* () {
        const out = NodePath.join(dir, "probe.json");
        NodeFS.rmSync(out, { force: true });
        NodeFS.writeFileSync(NodePath.join(dir, "probe"), "");
        yield* fileAppears(dir, out);
        return JSON.parse(NodeFS.readFileSync(out, "utf8")) as {
          tempdir: string;
          cubeX: number;
          dirty: boolean;
          viewports: number;
        };
      });
      const loadsPath = NodePath.join(dir, "loads");
      const loads = () =>
        NodeFS.existsSync(loadsPath) ? Number(NodeFS.readFileSync(loadsPath, "utf8")) : -1;
      return {
        dir,
        blendPath,
        service,
        probe,
        loads,
        awaitLoads: (count: number) => fileAppears(dir, loadsPath, () => loads() >= count),
        hostedDir: NodePath.join(dir, "userdata", "hosted-programs", "blender"),
      };
    });

  it.live(
    "shows the file as changed on disk at once while the pane is on screen, from the same view, keeping unsaved work to restore",
    () =>
      Effect.gen(function* () {
        const host = yield* realHost("real-reload");
        const { service, dir } = host;
        yield* service.open({ threadId, relativePath: "cube.blend", workingCopy: false });
        yield* service.threadState(threadId).pipe(
          Stream.filter((state) => state.status === "running"),
          Stream.runHead,
        );
        const viewer = yield* attach(service, false);
        yield* Queue.take(viewer.output).pipe(
          Effect.repeat({ until: (output) => output._tag === "frame" }),
        );
        const first = yield* host.probe;
        // This Blender's temporary files are the test's, never the developer's.
        expect(first.tempdir.startsWith(dir)).toBe(true);
        expect(first).toMatchObject({ cubeX: 0, viewports: 1 });
        yield* service.setView({
          threadId,
          relativePath: "cube.blend",
          view: { position: [6, -6, 5], target: [0, 0, 0] },
        });
        NodeFS.writeFileSync(NodePath.join(dir, "edit"), "");
        yield* service.threadState(threadId).pipe(
          Stream.filter((state) => state.status === "running" && state.dirty),
          Stream.runHead,
        );

        const launched = host.loads();
        changeOnDisk(dir, host.blendPath, 4);
        // Blender clears the loaded file's unsaved mark a moment after the load.
        const reloaded = yield* service.threadState(threadId).pipe(
          Stream.filter((state) => "reloadKept" in state && !state.dirty),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(reloaded).toMatchObject({ dirty: false, reloadKept: { key: CUBE } });
        expect(yield* host.probe).toMatchObject({ cubeX: 4, dirty: false, viewports: 1 });
        expect(host.loads()).toBe(launched + 1);
        // The person's view is where they left it, not the file's stored one.
        const view = yield* service.captureView(threadId);
        view.cameraView.position.forEach((value, index) =>
          expect(value).toBeCloseTo([6, -6, 5][index]!, 3),
        );
        // The work it had unsaved is the file's copy.
        const copy = recoveryOf(host.hostedDir);
        expect(copy?.record.recovery).toBe(true);
        expect(cubeXIn(dir, copy!.session)).toBe("CUBE_X 9.0");
        // S1: edited since the reload, Restore asks first rather than replacing that work...
        NodeFS.writeFileSync(NodePath.join(dir, "edit"), "2");
        yield* service.threadState(threadId).pipe(
          Stream.filter((state) => state.status === "running" && state.dirty),
          Stream.runHead,
        );
        const asked = yield* service
          .reopen({ threadId, key: CUBE, restore: true })
          .pipe(Effect.flip);
        expect(asked.reason).toBe("restoreReplacesUnsaved");
        expect(yield* host.probe).toMatchObject({ cubeX: 2 });
        // ...and agreed, puts the kept work back and keeps what it replaced as the copy, which
        // the pane offers in turn: the same step undoes it.
        yield* service.reopen({ threadId, key: CUBE, restore: true, replaceUnsaved: true });
        expect(yield* host.probe).toMatchObject({ cubeX: 9, viewports: 1 });
        expect(cubeXIn(dir, recoveryOf(host.hostedDir)!.session)).toBe("CUBE_X 2.0");
        const restored = yield* service.threadState(threadId).pipe(
          Stream.filter((state) => state.status === "running" && state.dirty),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(restored).toMatchObject({ reloadKept: { key: CUBE } });
        yield* service.quit({ threadId, save: false, discard: true });
      }).pipe(Effect.scoped, Effect.provide(support)),
  );
});

// Writes T3's viewport windows to HB_TEST_DIR/layout.json each tick, and runs HB_TEST_DIR/command
// one a tick (";" chains): "strip|view <type>" switches the strip's or 3D view's editor, "open
// <path>" is File > Open, "edit|move <name>" adds or moves an object through undo, "hide|unhide
// <name>" hides one as H does, "scene <name>" shows that scene in T3's viewport window.
const LAYOUT_STARTUP_SCRIPT = `import json, os
import bpy
from bpy.app.handlers import persistent

_queue = []
_ticks = [0]

def _areas(window):
    found = []
    for area in window.screen.areas:
        regions = {region.type: region for region in area.regions}
        main = regions.get("WINDOW")
        entry = {"type": area.type, "ui": area.ui_type, "x": area.x, "y": area.y,
                 "width": area.width, "height": area.height}
        if area.type == "VIEW_3D":
            entry["sidebar"] = area.spaces.active.show_region_ui
            entry["shading"] = area.spaces.active.shading.type
        if main is not None:
            entry["region"] = {"x": main.x, "y": main.y, "width": main.width, "height": main.height}
            if area.type == "DOPESHEET_EDITOR":
                entry["frames"] = [main.view2d.region_to_view(0, 0)[0],
                                   main.view2d.region_to_view(main.width, 0)[0]]
        found.append(entry)
    return sorted(found, key=lambda entry: -entry["y"])

def _viewport_windows():
    windows = bpy.context.window_manager.windows
    return [window for index, window in enumerate(windows) if index > 0 and window.screen.get("t3_viewport")]

def _poll():
    folder = os.environ.get("HB_TEST_DIR", "")
    command_path = os.path.join(folder, "command")
    if os.path.exists(command_path):
        _queue.extend(open(command_path).read().split(";"))
        os.remove(command_path)
    if _queue:
        verb, _, argument = _queue.pop(0).partition(" ")
        windows = _viewport_windows()
        if verb == "open":
            with bpy.context.temp_override(window=bpy.context.window_manager.windows[0]):
                bpy.ops.wm.open_mainfile(filepath=argument)
        elif verb == "keys":
            cube = bpy.data.objects["Cube"]
            for frame, angle in ((10, 0.0), (70, 1.5)):
                cube.rotation_euler.z = angle
                cube.keyframe_insert("rotation_euler", frame=frame)
            with bpy.context.temp_override(window=bpy.context.window_manager.windows[0]):
                bpy.ops.ed.undo_push(message="T3 test keys")
        elif verb == "edit":
            bpy.context.scene.collection.objects.link(bpy.data.objects.new(argument, None))
            with bpy.context.temp_override(window=bpy.context.window_manager.windows[0]):
                bpy.ops.ed.undo_push(message="T3 test edit")
        elif verb == "move":
            bpy.data.objects[argument].location.x += 1
            with bpy.context.temp_override(window=bpy.context.window_manager.windows[0]):
                bpy.ops.ed.undo_push(message="T3 test move")
        elif verb in ("hide", "unhide"):
            bpy.data.objects[argument].hide_set(verb == "hide")
        # F12 renders a flat magenta picture this size.
        elif verb == "flat":
            scene = bpy.context.scene
            scene.render.engine = "BLENDER_WORKBENCH"
            scene.render.resolution_x, scene.render.resolution_y = (int(n) for n in argument.split("x"))
            scene.render.resolution_percentage = 100
            scene.view_settings.view_transform = "Standard"
            scene.display.shading.light = "FLAT"
            scene.display.shading.color_type = "SINGLE"
            scene.display.shading.single_color = (1.0, 0.0, 1.0)
            scene.world.color = (1.0, 0.0, 1.0)
        elif windows:
            window = windows[0]
            view = next(area for area in window.screen.areas if area.type == "VIEW_3D")
            strip = next((area for area in window.screen.areas if area.type != "VIEW_3D"), None)
            if verb == "view":
                view.type = argument
            elif verb == "strip" and strip is not None:
                strip.type = argument
            elif verb == "scene":
                window.scene = bpy.data.scenes.get(argument) or bpy.data.scenes.new(argument)
            elif verb == "shading":
                # "<engine> <shading>": Cycles on the CPU at one sample, so the view costs little.
                engine, shading = argument.split(" ")
                scene = window.scene
                scene.render.engine = engine
                if engine == "CYCLES":
                    scene.cycles.device = "CPU"
                    scene.cycles.preview_samples = 1
                view.spaces.active.shading.type = shading
    _ticks[0] += 1
    layout = {
        "tick": _ticks[0],
        "pid": os.getpid(),
        "mark": bpy.context.scene.get("t3_mark"),
        "frame": bpy.context.scene.frame_current,
        "selected": [o.name for o in bpy.context.view_layer.objects if o.select_get()],
        "moves": bpy.data.objects["Cube"].location.x if "Cube" in bpy.data.objects else None,
        "hidden": [o.name for o in bpy.context.view_layer.objects if o.hide_get()],
        "windows": [{"pointer": window.as_pointer(), "width": window.width, "height": window.height,
                     "scene": window.scene.name, "areas": _areas(window)}
                    for window in _viewport_windows()],
        "render": "%s %dx%d" % (bpy.context.scene.render.engine, bpy.context.scene.render.resolution_x,
                                bpy.context.scene.render.resolution_y),
        "others": [{"width": window.width, "height": window.height,
                    "areas": [area.type for area in window.screen.areas]}
                   for index, window in enumerate(bpy.context.window_manager.windows)
                   if index > 0 and not window.screen.get("t3_viewport")],
    }
    with open(os.path.join(folder, "layout.json.part"), "w") as out:
        json.dump(layout, out)
    os.replace(os.path.join(folder, "layout.json.part"), os.path.join(folder, "layout.json"))
    return 0.2

# Blender's main window shows green where its Properties editor was, which T3's viewport window
# never has: a frame showing it shows green.
@persistent
def _mark_main(*_args):
    windows = bpy.context.window_manager.windows
    if not os.environ.get("HB_TEST_MARK_MAIN") or not len(windows):
        return
    for area in windows[0].screen.areas:
        if area.type == "PROPERTIES":
            area.type = "VIEW_3D"
            area.spaces.active.shading.background_type = "VIEWPORT"
            area.spaces.active.shading.background_color = (0.0, 1.0, 0.0)

def register():
    bpy.app.timers.register(_poll, first_interval=1.0, persistent=True)
    bpy.app.handlers.load_post.append(_mark_main)

def unregister():
    pass
`;

interface LayoutArea {
  readonly type: string;
  readonly ui: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly region?: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly frames?: readonly [number, number];
  /** A 3D view's sidebar (N) is shown. */
  readonly sidebar?: boolean;
  /** A 3D view's shading, such as SOLID or RENDERED. */
  readonly shading?: string;
}
interface Layout {
  /** Blender's own count of the script's ticks. */
  readonly tick: number;
  readonly pid: number;
  /** What the last outside write marked the scene with. */
  readonly mark: number | null;
  readonly frame: number;
  readonly selected: ReadonlyArray<string>;
  /** Where the cube sits along x, which "move Cube" changes. */
  readonly moves: number | null;
  /** The objects hidden in the view layer, as H hides them. */
  readonly hidden: ReadonlyArray<string>;
  readonly windows: ReadonlyArray<{
    readonly pointer: number;
    readonly width: number;
    readonly height: number;
    readonly scene: string;
    /** Top first. */
    readonly areas: ReadonlyArray<LayoutArea>;
  }>;
  /** The scene's render engine and size, as "<engine> <width>x<height>". */
  readonly render: string;
  /** Blender's windows besides its main window and T3's viewport windows. */
  readonly others: ReadonlyArray<{
    readonly width: number;
    readonly height: number;
    readonly areas: ReadonlyArray<string>;
  }>;
}

describe.skipIf(!canHostBlender)("a real hosted Blender's Timeline strip", () => {
  const KEY_LEFTCTRL = 29;
  // The cube rises from z 0 at frame 1 to z 6 at frame 100.
  const KEYFRAMED_CUBE = `cube = bpy.data.objects["Cube"]
scene = bpy.context.scene
scene.frame_start, scene.frame_end = 1, 100
scene.frame_set(1)
cube.location.z = 0
cube.keyframe_insert("location", frame=1)
cube.location.z = 6
cube.keyframe_insert("location", frame=100)
scene.frame_set(1)`;

  const launch = Effect.fn(function* (
    prefix: string,
    viewportGate?: Effect.Effect<void>,
    options: { readonly markMain?: boolean } = {},
  ) {
    const dir = yield* tempDir(prefix);
    const workspace = NodePath.join(dir, "work");
    NodeFS.mkdirSync(workspace, { recursive: true });
    for (const name of ["cube.blend", "other.blend"]) {
      NodeChildProcess.execFileSync("blender", [
        "--background",
        "--factory-startup",
        "--python-expr",
        `import bpy\n${KEYFRAMED_CUBE}\nbpy.ops.wm.save_as_mainfile(filepath=${JSON.stringify(NodePath.join(workspace, name))})`,
      ]);
    }
    const configHome = NodePath.join(dir, "config");
    const startup = NodePath.join(configHome, "blender", "5.3", "scripts", "startup");
    NodeFS.mkdirSync(startup, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(startup, "t3_test_layout.py"), LAYOUT_STARTUP_SCRIPT);
    const context = yield* Layer.build(
      layerFor({
        env: {
          PATH: hostEnvironment.PATH,
          XDG_RUNTIME_DIR: hostEnvironment.XDG_RUNTIME_DIR,
          XDG_CONFIG_HOME: configHome,
          HB_TEST_DIR: dir,
          ...(options.markMain === true ? { HB_TEST_MARK_MAIN: "1" } : {}),
        },
        helper: helperBuild,
        workspaceRoot: workspace,
        baseDir: dir,
        ...(viewportGate === undefined
          ? {}
          : {
              heldWords: (word: "connected" | "viewportShown") =>
                word === "viewportShown" ? viewportGate : Effect.void,
            }),
      }),
    );
    const service = Context.get(context, HostedProgram.HostedProgram);
    const settings = Context.get(context, ServerSettings.ServerSettingsService);
    yield* service.open({ threadId, relativePath: "cube.blend", workingCopy: false });
    const command = (text: string) => NodeFS.writeFileSync(NodePath.join(dir, "command"), text);
    /** The layout once `ready` holds for it: Blender reports it each tick. */
    const layoutWhen = (ready: (layout: Layout) => boolean, ticks = 150) =>
      Effect.sync((): Layout | null => {
        try {
          return JSON.parse(NodeFS.readFileSync(NodePath.join(dir, "layout.json"), "utf8"));
        } catch {
          return null;
        }
      }).pipe(
        Effect.filterOrFail(
          (layout): layout is Layout => layout !== null && ready(layout),
          (layout) => `not yet: ${JSON.stringify(layout)}`,
        ),
        Effect.retry({ schedule: Schedule.spaced("200 millis"), times: ticks }),
      );
    /** Another program writes the file, as #64's tests do: a copy saved, then moved over it. */
    const writeOutside = (mark: number) => {
      const own = NodePath.join(dir, "outside");
      NodeFS.mkdirSync(NodePath.join(own, "tmp"), { recursive: true });
      const blendPath = NodePath.join(workspace, "cube.blend");
      const next = `${blendPath}.next.blend`;
      NodeChildProcess.execFileSync(
        "blender",
        [
          "--background",
          "--factory-startup",
          blendPath,
          "--python-expr",
          `import bpy; bpy.context.scene["t3_mark"] = ${mark}; bpy.ops.wm.save_as_mainfile(filepath=${JSON.stringify(next)}, copy=True)`,
        ],
        {
          env: {
            PATH: hostEnvironment.PATH,
            HOME: own,
            TMPDIR: NodePath.join(own, "tmp"),
            BLENDER_USER_RESOURCES: own,
          },
          stdio: "ignore",
        },
      );
      NodeFS.renameSync(next, blendPath);
    };
    return { dir, workspace, service, settings, command, layoutWhen, writeOutside };
  });

  /** The first capture once the add-on's connection is up. */
  const firstCapture = (service: HostedProgram.HostedProgram["Service"]) =>
    service.captureView(threadId).pipe(
      Effect.retry({
        while: (error) => error.reason === "noReply" || error.reason === "noViewport",
        schedule: Schedule.spaced("500 millis"),
        times: 40,
      }),
    );

  /**
   * The stream as it is now, not a frame already waiting: a viewer attached now starts on a
   * keyframe of whatever the hidden display captures, at the size it says.
   */
  const freshFrame = (service: HostedProgram.HostedProgram["Service"]) =>
    Effect.gen(function* () {
      const viewer = yield* attach(service, false);
      let size: string | null = null;
      while (true) {
        const output = yield* Queue.take(viewer.output);
        if (output._tag !== "message") {
          expect(output._tag).toBe("frame");
          break;
        }
        if (output.message.type === "viewport") {
          size = `${output.message.width}x${output.message.height}`;
        }
      }
      expect(size).toBe("1280x720");
    }).pipe(Effect.scoped);

  /** One T3 viewport window: a 3D view with the Timeline under it, or a lone 3D view. */
  const withStrip = (layout: Layout) =>
    layout.windows.length === 1 &&
    layout.windows[0]!.areas.length === 2 &&
    layout.windows[0]!.areas[0]!.type === "VIEW_3D" &&
    layout.windows[0]!.areas[1]!.type === "DOPESHEET_EDITOR";
  const alone = (layout: Layout) =>
    layout.windows.length === 1 &&
    layout.windows[0]!.areas.length === 1 &&
    layout.windows[0]!.areas[0]!.type === "VIEW_3D";

  it.live(
    "S1: keeps a new viewport window whole until the hidden display has it filling the output, then adds the strip",
    () =>
      Effect.gen(function* () {
        let held = yield* Deferred.make<void>();
        const gate = Effect.suspend(() => Deferred.await(held));
        const { service, command, layoutWhen } = yield* launch("timeline-gate", gate);
        /** Held back: streamed at full size, the window stays a lone 3D view tick after tick. */
        const staysWhole = (pointer?: number) =>
          Effect.gen(function* () {
            const shown = yield* layoutWhen(
              (layout) =>
                alone(layout) &&
                layout.windows[0]!.pointer !== pointer &&
                layout.windows[0]!.width === 1280 &&
                layout.windows[0]!.height === 720,
            );
            yield* freshFrame(service);
            const later = yield* layoutWhen((layout) => layout.tick >= shown.tick + 10);
            expect(alone(later)).toBe(true);
            expect(later.windows[0]!.pointer).toBe(shown.windows[0]!.pointer);
            return shown.windows[0]!.pointer;
          });
        const first = yield* staysWhole();
        yield* Deferred.succeed(held, undefined);
        yield* layoutWhen((layout) => withStrip(layout) && layout.windows[0]!.pointer === first);
        yield* freshFrame(service);

        // A replacement window waits the same way.
        held = yield* Deferred.make<void>();
        command("view IMAGE_EDITOR");
        const replacement = yield* staysWhole(first);
        yield* Deferred.succeed(held, undefined);
        const split = yield* layoutWhen(
          (layout) => withStrip(layout) && layout.windows[0]!.pointer === replacement,
        );
        expect([split.windows[0]!.width, split.windows[0]!.height]).toEqual([1280, 720]);
        yield* freshFrame(service);
        yield* service.quit({ threadId, save: false, discard: true });
      }).pipe(Effect.scoped, Effect.provide(support)),
  );

  it.live(
    "shows the Timeline under the 3D view, scrubs it in control, reads and moves only the 3D view, and keeps hits through a selection but not a move",
    () =>
      Effect.gen(function* () {
        const { service, command, layoutWhen, workspace } = yield* launch("timeline-strip");
        const first = yield* layoutWhen(withStrip);
        const window = first.windows[0]!;
        const [view, strip] = window.areas as [LayoutArea, LayoutArea];
        // It still fills the display: the hidden display found it by its lone 3D view's title
        // before the strip came.
        expect([window.width, window.height]).toEqual([1280, 720]);
        // Blender's own Timeline, about as tall as in its default layout; the 3D view has the rest.
        expect(strip.ui).toBe("TIMELINE");
        expect(strip.height).toBeGreaterThan(30);
        expect(strip.height).toBeLessThan(80);
        expect(view.height).toBeGreaterThan(window.height - strip.height - 10);

        // Screenshots draw the 3D view's own region, not the whole window.
        const capture = yield* firstCapture(service);
        expect([capture.screenshot.width, capture.screenshot.height]).toEqual([
          view.region!.width,
          view.region!.height,
        ]);
        // Never a blank picture: Cycles' rendered shading can't be drawn offscreen, so it has no
        // screenshot; every other engine and shading can.
        const engine = first.render.split(" ")[0]!;
        for (const [shownWith, drawn] of [
          ["CYCLES RENDERED", false],
          ["CYCLES SOLID", true],
          ["BLENDER_EEVEE RENDERED", true],
          ["BLENDER_WORKBENCH RENDERED", true],
          [`${engine} SOLID`, true],
        ] as const) {
          command(`shading ${shownWith}`);
          const [shownEngine, shading] = shownWith.split(" ");
          yield* layoutWhen(
            (layout) =>
              layout.render.startsWith(`${shownEngine} `) &&
              layout.windows[0]?.areas[0]?.shading === shading,
          );
          // EEVEE compiles its shaders on its first render, which can outlast one reply.
          const shot = yield* firstCapture(service).pipe(
            Effect.as(true),
            Effect.catchIf(
              (error) => error.reason === "noScreenshot",
              () => Effect.succeed(false),
            ),
          );
          expect(shot, shownWith).toBe(drawn);
        }
        const centre = ({ projection, scene }: typeof capture) =>
          service.findHits({ threadId, projection, scene, marks: [[{ x: 0.5, y: 0.5 }]] });
        // A link's view frames the 3D view, and a mark in its middle finds the cube.
        yield* service.setView({
          threadId,
          relativePath: "cube.blend",
          view: { position: [0, -12, 1], target: [0, 0, 1] },
        });
        const framed = yield* service.captureView(threadId);
        framed.cameraView.position.forEach((value, index) =>
          expect(value).toBeCloseTo([0, -12, 1][index]!, 3),
        );
        expect((yield* centre(framed))[0]?.object).toBe("Cube");

        // In control, a drag along the strip scrubs, and the 3D view follows: the cube rises
        // out of the middle of the view.
        const operator = yield* attach(service, true);
        yield* operator.input({ type: "takeControl", takeOver: false });
        expect(yield* controller(operator).pipe(Effect.repeat({ until: (c) => c === "you" }))).toBe(
          "you",
        );
        const band = strip.region!;
        const scrubY = window.height - (band.y + band.height - 6);
        yield* operator.input({ type: "pointer", x: band.x + band.width * 0.3, y: scrubY });
        yield* operator.input({ type: "button", button: 272, pressed: true });
        yield* operator.input({ type: "pointer", x: band.x + band.width * 0.5, y: scrubY });
        yield* operator.input({ type: "pointer", x: band.x + band.width * 0.7, y: scrubY });
        yield* operator.input({ type: "button", button: 272, pressed: false });
        const scrubbed = yield* layoutWhen((layout) => layout.frame > 10);
        expect(scrubbed.frame).toBeLessThanOrEqual(100);
        const risen = yield* service.captureView(threadId);
        expect((yield* centre(risen))[0]?.object ?? null).toBeNull();
        // Another frame is another scene to a mark: the earlier picture's hits are refused.
        expect(risen.scene, "a frame change names a new scene").not.toBe(framed.scene);
        expect((yield* centre(framed).pipe(Effect.flip)).reason).toBe("sceneChanged");

        // A selection click moves nothing a mark could hit, so the picture's scene still holds;
        // moving an object ends it.
        const area3d = view.region!;
        yield* operator.input({
          type: "pointer",
          x: area3d.x + area3d.width * 0.5,
          y: window.height - (area3d.y + 40),
        });
        yield* operator.input({ type: "button", button: 272, pressed: true });
        yield* operator.input({ type: "button", button: 272, pressed: false });
        const deselected = yield* layoutWhen((layout) => layout.selected.length === 0);
        expect((yield* service.captureView(threadId)).scene).toBe(risen.scene);
        command("move Cube");
        yield* layoutWhen((layout) => layout.moves !== deselected.moves);
        expect((yield* service.captureView(threadId)).scene).not.toBe(risen.scene);
        expect((yield* centre(risen).pipe(Effect.flip)).reason).toBe("sceneChanged");
        // Hiding an object, as H does, changes what a mark would hit; so does showing another
        // scene in the window.
        const moved = yield* service.captureView(threadId);
        command("hide Cube");
        yield* layoutWhen((layout) => layout.hidden.includes("Cube"));
        const hidden = yield* service.captureView(threadId);
        expect(hidden.scene).not.toBe(moved.scene);
        command("scene Other");
        yield* layoutWhen((layout) => layout.windows[0]?.scene === "Other");
        expect((yield* service.captureView(threadId)).scene).not.toBe(hidden.scene);
        command("scene Scene;unhide Cube");
        yield* layoutWhen(
          (layout) => layout.windows[0]?.scene === "Scene" && !layout.hidden.includes("Cube"),
        );

        // The wheel over the strip reaches the Timeline: Ctrl+wheel moves its frame range.
        const span = (layout: Layout) => layout.windows[0]!.areas[1]!.frames!;
        const before = span(scrubbed);
        yield* operator.input({ type: "pointer", x: band.x + band.width * 0.5, y: scrubY });
        yield* operator.input({ type: "key", code: KEY_LEFTCTRL, pressed: true });
        yield* operator.input({
          type: "scroll",
          axis: "vertical",
          source: "wheel",
          value: 45,
          steps: 3,
        });
        yield* operator.input({ type: "key", code: KEY_LEFTCTRL, pressed: false });
        const panned = yield* layoutWhen(
          (layout) =>
            withStrip(layout) && (span(layout)[0] !== before[0] || span(layout)[1] !== before[1]),
        );
        expect(panned.windows[0]!.pointer).toBe(window.pointer);

        // The strip is the person's to size: the window stays T3's viewport, screenshots follow
        // the 3D view's new size, and the wheel below the scrubbing band zooms the range.
        // Dragged by its top edge: Blender's screen operators refuse scripts in a temporary window.
        // Each step waits for a tick of Blender's, so it reads the drag as motion, not all at once.
        const edge = Math.round(window.height - (strip.y + strip.height + view.y) / 2);
        const middle = Math.round(band.x + band.width * 0.5);
        const tick = Effect.gen(function* () {
          const now = yield* layoutWhen(() => true);
          yield* layoutWhen((layout) => layout.tick > now.tick);
        });
        yield* operator.input({ type: "pointer", x: middle, y: edge });
        yield* operator.input({ type: "button", button: 272, pressed: true });
        yield* tick;
        for (const step of [5, 10, 20, 30, 40, 50, 60]) {
          yield* operator.input({ type: "pointer", x: middle, y: edge - step });
          yield* tick;
        }
        yield* operator.input({ type: "button", button: 272, pressed: false });
        const grown = yield* layoutWhen(
          (layout) => withStrip(layout) && layout.windows[0]!.areas[1]!.height > strip.height + 30,
          25,
        );
        expect(grown.windows[0]!.pointer).toBe(window.pointer);
        const shrunk = grown.windows[0]!.areas[0]!;
        const shot = yield* service.captureView(threadId);
        expect([shot.screenshot.width, shot.screenshot.height]).toEqual([
          shrunk.region!.width,
          shrunk.region!.height,
        ]);
        const tall = grown.windows[0]!.areas[1]!.region!;
        const wide = span(grown)[1] - span(grown)[0];
        yield* operator.input({
          type: "pointer",
          x: tall.x + tall.width * 0.5,
          y: window.height - (tall.y + 10),
        });
        yield* operator.input({
          type: "scroll",
          axis: "vertical",
          source: "wheel",
          value: 45,
          steps: 3,
        });
        yield* layoutWhen(
          (layout) => withStrip(layout) && Math.abs(span(layout)[1] - span(layout)[0] - wide) > 1,
        );

        // Or to switch to another animation editor.
        command("strip GRAPH_EDITOR");
        const graph = yield* layoutWhen(
          (layout) => layout.windows[0]?.areas[1]?.type === "GRAPH_EDITOR",
        );
        expect(graph.windows).toHaveLength(1);
        expect(graph.windows[0]!.pointer).toBe(window.pointer);
        expect((yield* service.captureView(threadId)).screenshot.width).toBe(shrunk.region!.width);

        // Turning the 3D view itself into another editor loses the viewport: a fresh window
        // opens, with the strip, and the stream shows it at full size.
        command("view IMAGE_EDITOR");
        const fresh = yield* layoutWhen(
          (layout) => withStrip(layout) && layout.windows[0]!.pointer !== window.pointer,
        );
        expect(fresh.windows[0]!.areas[1]!.ui).toBe("TIMELINE");
        expect(fresh.pid).toBe(first.pid);
        expect([fresh.windows[0]!.width, fresh.windows[0]!.height]).toEqual([1280, 720]);
        yield* freshFrame(service);

        // Save and quit with unsaved edits and the frame picked in the strip ends saved,
        // keeping nothing, with the edit on disk.
        // Already unsaved from the moves above: two of Blender's ticks see the edit made.
        command("edit T3Edit");
        yield* tick;
        yield* tick;
        yield* operator.input({ type: "releaseControl" });
        yield* service.quit({ threadId, save: true });
        const ended = yield* service.threadState(threadId).pipe(
          Stream.filter((state) => state.status !== "running"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(card(ended), "Save and quit after a frame pick").toEqual({ status: "stopped" });
        expect(objectsIn(NodePath.join(workspace, "cube.blend"))).toContain("T3Edit");
      }).pipe(Effect.scoped, Effect.provide(support)),
  );

  it.live(
    "switches the strip on a running Blender without restarting it, and keeps it as switched after a load and a reopen",
    () =>
      Effect.gen(function* () {
        const { service, settings, command, layoutWhen, workspace, writeOutside } =
          yield* launch("timeline-switch-real");
        const first = yield* layoutWhen(withStrip);
        const pointer = first.windows[0]!.pointer;
        yield* settings.updateSettings({ hostedBlenderTimeline: false });
        const off = yield* layoutWhen(alone);
        // The pane's menu writes the same setting.
        yield* service.setTimeline(true);
        const on = yield* layoutWhen(withStrip);
        expect((yield* settings.getSettings).hostedBlenderTimeline).toBe(true);
        // The same Blender and the same window, so the stream never restarted.
        for (const layout of [off, on]) {
          expect(layout.pid).toBe(first.pid);
          expect(layout.windows[0]!.pointer).toBe(pointer);
        }
        yield* freshFrame(service);

        // After a load the fresh viewport window has the strip as the switch says.
        yield* settings.updateSettings({ hostedBlenderTimeline: false });
        yield* layoutWhen(alone);
        command(`open ${NodePath.join(workspace, "other.blend")}`);
        const loaded = yield* layoutWhen(
          (layout) => alone(layout) && layout.windows[0]!.pointer !== pointer,
        );
        expect(loaded.pid).toBe(first.pid);
        yield* settings.updateSettings({ hostedBlenderTimeline: true });
        yield* layoutWhen(
          (layout) =>
            withStrip(layout) && layout.windows[0]!.pointer === loaded.windows[0]!.pointer,
        );
        command(`open ${NodePath.join(workspace, "cube.blend")};edit T3Edit`);
        yield* layoutWhen(
          (layout) =>
            withStrip(layout) && layout.windows[0]!.pointer !== loaded.windows[0]!.pointer,
        );
        yield* service.threadState(threadId).pipe(
          Stream.filter((state) => state.status === "running" && state.dirty),
          Stream.runHead,
        );

        // A reopen of its kept copy restores into a new Blender, strip and all.
        yield* service.closeOnSettle({ threadId });
        yield* service.threadState(threadId).pipe(
          Stream.filter((state) => state.status === "closed"),
          Stream.runHead,
        );
        yield* service.reopen({ threadId, key: CUBE, restore: true });
        const reopened = yield* layoutWhen(
          (layout) => withStrip(layout) && layout.pid !== first.pid,
        );
        expect(reopened.windows[0]!.areas[1]!.ui).toBe("TIMELINE");
        // In it, a reload when the file changes on disk keeps the one viewport window, the strip
        // as switched and the view. Reloads run while a pane is on screen.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const viewer = yield* attach(service, false);
            yield* Queue.take(viewer.output).pipe(
              Effect.repeat({ until: (output) => output._tag === "frame" }),
            );
            // The window the copy brought back has been replaced by now, as the stream shows.
            const shown = yield* layoutWhen(
              (layout) => withStrip(layout) && layout.pid === reopened.pid,
            );
            const same = (layout: Layout) =>
              layout.windows.length === 1 &&
              layout.windows[0]!.pointer === shown.windows[0]!.pointer;
            yield* service.setView({
              threadId,
              relativePath: "cube.blend",
              view: { position: [6, -6, 5], target: [0, 0, 0] },
            });
            const sameView = Effect.gen(function* () {
              const view = yield* service.captureView(threadId);
              view.cameraView.position.forEach((value, index) =>
                expect(value).toBeCloseTo([6, -6, 5][index]!, 3),
              );
            });
            writeOutside(4);
            const reloaded = yield* layoutWhen((layout) => layout.mark === 4);
            expect(withStrip(reloaded) && same(reloaded), "a reload with the strip on").toBe(true);
            yield* sameView;
            // Switched off from the pane's menu, a reload leaves it off.
            yield* service.setTimeline(false);
            yield* layoutWhen((layout) => alone(layout) && same(layout));
            writeOutside(-3);
            const again = yield* layoutWhen((layout) => layout.mark === -3);
            expect(alone(again) && same(again), "a reload with the strip off").toBe(true);
            yield* sameView;
          }),
        );
        yield* service.quit({ threadId, save: false, discard: true });

        // A launch while it is off starts without the strip (of the other file: the reload
        // kept cube.blend's unsaved work as its copy).
        yield* service.open({ threadId, relativePath: "other.blend", workingCopy: false });
        const launchedOff = yield* layoutWhen(
          (layout) => alone(layout) && layout.pid !== reopened.pid,
        );
        expect(
          NodeFS.readFileSync(`/proc/${launchedOff.pid}/cmdline`, "utf8").split("\0"),
        ).not.toContain("--t3-timeline");
        yield* service.quit({ threadId, save: false, discard: true });
      }).pipe(Effect.scoped, Effect.provide(support)),
  );

  // The frames are decoded with ffmpeg.
  const canDecode = onPath("ffmpeg");
  const KEY_ESC = 1;
  const KEY_O = 24;
  const KEY_N = 49;
  const KEY_COMMA = 51;
  const KEY_F12 = 88;
  const SEMU_HEADER_BYTES = 16;
  // Frames are decoded this small: enough to tell the colours apart.
  const SMALL = { width: 160, height: 90 };
  // The title bar over a floating window, in output pixels: as tall as the helper's close button.
  const TITLE_BAR = 40;

  /** Every frame streamed from now, as H.264 access units, acked as a client acks them. */
  const recordStream = Effect.fn(function* (service: HostedProgram.HostedProgram["Service"]) {
    const viewer = yield* attach(service, false);
    const units: Array<Uint8Array> = [];
    const arrivals = yield* Queue.unbounded<void>();
    yield* Queue.take(viewer.output).pipe(
      Effect.flatMap((output) =>
        output._tag === "frame"
          ? Effect.sync(() => units.push(output.data.subarray(SEMU_HEADER_BYTES))).pipe(
              Effect.andThen(Queue.offer(arrivals, undefined)),
              Effect.andThen(viewer.ack),
            )
          : Effect.void,
      ),
      Effect.forever,
      Effect.forkScoped,
    );
    return { units, arrivals };
  });
  type Recording = Effect.Success<ReturnType<typeof recordStream>>;

  /**
   * The number of frames once a frame after the `count`th has come and none for a while after:
   * frames are sent only as the picture changes, and a few more once it settles.
   */
  const framesAfter = (recording: Recording, count: number) =>
    Effect.gen(function* () {
      yield* Queue.clear(recording.arrivals);
      if (recording.units.length <= count) yield* Queue.take(recording.arrivals);
      let more = yield* Queue.take(recording.arrivals).pipe(Effect.timeoutOption("500 millis"));
      while (Option.isSome(more)) {
        more = yield* Queue.take(recording.arrivals).pipe(Effect.timeoutOption("500 millis"));
      }
      return recording.units.length;
    }).pipe(Effect.timeout("30 seconds"));

  const decodeFrames = (units: ReadonlyArray<Uint8Array>) => {
    const raw = NodeChildProcess.execFileSync(
      "ffmpeg",
      [
        "-loglevel",
        "error",
        "-f",
        "h264",
        "-i",
        "pipe:0",
        "-fps_mode",
        "passthrough",
        "-vf",
        `scale=${SMALL.width}:${SMALL.height}`,
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "pipe:1",
      ],
      { input: Buffer.concat(units), maxBuffer: 1 << 30 },
    );
    const size = SMALL.width * SMALL.height * 3;
    return Array.from({ length: raw.length / size }, (_, index) =>
      raw.subarray(index * size, (index + 1) * size),
    );
  };
  type Rgb = readonly [number, number, number];
  const pixel = (frame: Uint8Array, x: number, y: number): Rgb => {
    const at =
      (Math.min(SMALL.height - 1, Math.floor(y * SMALL.height)) * SMALL.width +
        Math.min(SMALL.width - 1, Math.floor(x * SMALL.width))) *
      3;
    return [frame[at]!, frame[at + 1]!, frame[at + 2]!];
  };
  const isMagenta = ([r, g, b]: Rgb) => r > 170 && b > 170 && g < 90;
  const isGreen = ([r, g, b]: Rgb) => g > 170 && r < 90 && b < 90;
  /** The fraction of the frame `test` holds for, and the centre of where it holds. */
  const coverage = (frame: Uint8Array, holds: (rgb: Rgb) => boolean) => {
    let count = 0;
    let sumX = 0;
    let sumY = 0;
    for (let y = 0; y < SMALL.height; y++) {
      for (let x = 0; x < SMALL.width; x++) {
        if (!holds(pixel(frame, (x + 0.5) / SMALL.width, (y + 0.5) / SMALL.height))) continue;
        count++;
        sumX += (x + 0.5) / SMALL.width;
        sumY += (y + 0.5) / SMALL.height;
      }
    }
    const share = count / (SMALL.width * SMALL.height);
    return { share, x: count ? sumX / count : null, y: count ? sumY / count : null };
  };
  /** Blender's main window, painted green, is in none of the frames. */
  const expectNoMainWindow = (frames: ReadonlyArray<Uint8Array>) =>
    expect(
      frames
        .map((frame, index) => [index, coverage(frame, isGreen).share] as const)
        .filter(([, share]) => share > 0.005),
    ).toEqual([]);

  /** A viewer in control, for the keys and clicks a person would send. */
  const takeControl = Effect.fn(function* (service: HostedProgram.HostedProgram["Service"]) {
    const operator = yield* attach(service, true);
    yield* operator.input({ type: "takeControl", takeOver: false });
    yield* controller(operator).pipe(Effect.repeat({ until: (c) => c === "you" }));
    const keys = (...codes: ReadonlyArray<number>) =>
      Effect.gen(function* () {
        for (const code of codes) yield* operator.input({ type: "key", code, pressed: true });
        for (const code of codes.toReversed()) {
          yield* operator.input({ type: "key", code, pressed: false });
        }
      });
    const click = (x: number, y: number) =>
      Effect.gen(function* () {
        yield* operator.input({ type: "pointer", x, y });
        yield* operator.input({ type: "button", button: 272, pressed: true });
        yield* operator.input({ type: "button", button: 272, pressed: false });
      });
    return { operator, keys, click };
  });

  it.live.skipIf(!canDecode)(
    "F12's render view floats centred in front of the viewport, Esc closes it, keys reach the viewport again, and Blender's main window is in no frame",
    () =>
      Effect.gen(function* () {
        const { service, command, layoutWhen } = yield* launch("floating-render", undefined, {
          markMain: true,
        });
        const recording = yield* recordStream(service);
        const { units } = recording;
        const first = yield* layoutWhen(withStrip);
        command("flat 200x150");
        yield* layoutWhen((layout) => layout.render === "BLENDER_WORKBENCH 200x150");
        const { operator, keys } = yield* takeControl(service);
        // Over the 3D view, where the render view will float.
        yield* operator.input({ type: "pointer", x: 640, y: 330 });
        const viewport = yield* framesAfter(recording, 0);

        yield* keys(KEY_F12);
        yield* layoutWhen((layout) =>
          layout.others.some((window) => window.areas.includes("IMAGE_EDITOR")),
        );
        const rendered = yield* framesAfter(recording, units.length);
        // Blender's picture of the 3D view alone isn't what the pane shows now, so there is none:
        // Screenshot & annotate freezes the pane's own frame instead.
        const covered = yield* Effect.flip(service.captureView(threadId));
        expect(covered.reason).toBe("noViewport");

        // Esc reaches the render view under the pointer, as on a desktop.
        yield* keys(KEY_ESC);
        yield* layoutWhen(
          (layout) =>
            layout.others.length === 0 &&
            withStrip(layout) &&
            layout.windows[0]!.pointer === first.windows[0]!.pointer,
        );
        const closed = yield* framesAfter(recording, units.length);
        yield* service.captureView(threadId);

        // The viewport has the keyboard again without a click: N shows its sidebar.
        yield* keys(KEY_N);
        yield* layoutWhen((layout) => layout.windows[0]?.areas[0]?.sidebar === true);

        const frames = decodeFrames(units);
        expect(frames.length).toBe(units.length);
        expect(coverage(frames[viewport - 1]!, isMagenta).share).toBe(0);
        const render = coverage(frames[rendered - 1]!, isMagenta);
        // The render floats in the middle, the viewport and its Timeline strip around it.
        expect(render.share).toBeGreaterThan(0.01);
        expect(render.share).toBeLessThan(0.3);
        expect(render.x).toBeCloseTo(0.5, 1);
        expect(render.y).toBeCloseTo(0.5, 1);
        expect(coverage(frames[closed - 1]!, isMagenta).share).toBe(0);
        expectNoMainWindow(frames);
        yield* service.quit({ threadId, save: false, discard: true });
      }).pipe(Effect.scoped, Effect.provide(support)),
  );

  it.live.skipIf(!canDecode)(
    "a render view larger than the pane is fitted inside it, and stays inside as the pane narrows",
    () =>
      Effect.gen(function* () {
        const { service, command, layoutWhen } = yield* launch("floating-large", undefined, {
          markMain: true,
        });
        const recording = yield* recordStream(service);
        const { units } = recording;
        yield* layoutWhen(withStrip);
        command("flat 2400x1600");
        yield* layoutWhen((layout) => layout.render === "BLENDER_WORKBENCH 2400x1600");
        const { operator, keys } = yield* takeControl(service);
        yield* operator.input({ type: "pointer", x: 640, y: 330 });
        yield* keys(KEY_F12);
        const shown = yield* layoutWhen((layout) =>
          layout.others.some((window) => window.areas.includes("IMAGE_EDITOR")),
        );
        expect(shown.others[0]!.width).toBeLessThanOrEqual(1280);
        expect(shown.others[0]!.height).toBeLessThanOrEqual(720 - TITLE_BAR);
        const fitted = yield* framesAfter(recording, units.length);

        // The person in control narrows the pane, as a phone would.
        yield* operator.resize(360, 640);
        const narrowed = yield* layoutWhen(
          (layout) =>
            layout.others[0] !== undefined &&
            layout.windows[0]?.width === 360 &&
            layout.others[0].width <= 360 &&
            layout.others[0].height <= 640 - TITLE_BAR,
        );
        expect(narrowed.others[0]!.areas).toEqual(["IMAGE_EDITOR"]);
        const small = yield* framesAfter(recording, units.length);

        const frames = decodeFrames(units);
        expect(frames.length).toBe(units.length);
        // The render fills most of the picture, its title bar and edges inside it.
        expect(coverage(frames[fitted - 1]!, isMagenta).share).toBeGreaterThan(0.5);
        expect(coverage(frames[small - 1]!, isMagenta).share).toBeGreaterThan(0.4);
        expectNoMainWindow(frames);
        yield* service.quit({ threadId, save: false, discard: true });
      }).pipe(Effect.scoped, Effect.provide(support)),
  );

  it.live.skipIf(!canDecode)(
    "File > Open's browser floats in front and Esc returns, and Preferences floats and its close button closes it",
    () =>
      Effect.gen(function* () {
        const { service, layoutWhen } = yield* launch("floating-browser", undefined, {
          markMain: true,
        });
        const recording = yield* recordStream(service);
        const { units } = recording;
        const first = yield* layoutWhen(withStrip);
        const { operator, keys, click } = yield* takeControl(service);
        yield* operator.input({ type: "pointer", x: 640, y: 330 });

        yield* keys(KEY_LEFTCTRL, KEY_O);
        yield* layoutWhen((layout) =>
          layout.others.some((window) => window.areas.includes("FILE_BROWSER")),
        );
        yield* keys(KEY_ESC);
        yield* layoutWhen(
          (layout) =>
            layout.others.length === 0 &&
            withStrip(layout) &&
            layout.windows[0]!.pointer === first.windows[0]!.pointer,
        );

        yield* keys(KEY_LEFTCTRL, KEY_COMMA);
        const preferences = yield* layoutWhen((layout) =>
          layout.others.some((window) => window.areas.includes("PREFERENCES")),
        );
        // Centred, so its close button is at the right end of a title bar over it.
        const { width, height } = preferences.others[0]!;
        const left = (1280 - width) / 2;
        const top = (720 - height - TITLE_BAR) / 2;
        yield* click(left + width - TITLE_BAR / 2, top + TITLE_BAR / 2);
        yield* layoutWhen((layout) => layout.others.length === 0 && withStrip(layout));
        yield* framesAfter(recording, units.length);

        const frames = decodeFrames(units);
        expect(frames.length).toBe(units.length);
        expectNoMainWindow(frames);
        yield* service.quit({ threadId, save: false, discard: true });
      }).pipe(Effect.scoped, Effect.provide(support)),
  );
});

describe.skipIf(!canHostBlender)("B19: a real hosted Blender's held working copy", () => {
  /** A workspace with cube.blend, and a Blender of this test's own settings. */
  const realHeld = Effect.fn(function* (prefix: string) {
    const dir = NodeFS.realpathSync(yield* tempDir(prefix));
    const workspace = NodePath.join(dir, "work");
    NodeFS.mkdirSync(workspace, { recursive: true });
    const configHome = NodePath.join(dir, "config");
    const startup = NodePath.join(configHome, "blender", "5.3", "scripts", "startup");
    NodeFS.mkdirSync(startup, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(startup, "t3_test_command.py"), COMMAND_STARTUP_SCRIPT);
    // Its own Blender settings, never the developer's, for the files it writes and reads.
    const background = (args: ReadonlyArray<string>) =>
      NodeChildProcess.execFileSync("blender", ["--background", "--factory-startup", ...args], {
        encoding: "utf8",
        env: { ...process.env, XDG_CONFIG_HOME: configHome },
      });
    background([
      "--python-expr",
      `import bpy; bpy.ops.wm.save_as_mainfile(filepath=${JSON.stringify(NodePath.join(workspace, "cube.blend"))})`,
    ]);
    const objects = (file: string) =>
      background([
        file,
        "--python-expr",
        "import bpy; print('OBJECTS', sorted(o.name for o in bpy.data.objects))",
      ])
        .split("\n")
        .find((line) => line.startsWith("OBJECTS"));
    const { service, thread, context } = yield* servicesFor(
      layerFor({
        env: {
          PATH: hostEnvironment.PATH,
          XDG_RUNTIME_DIR: hostEnvironment.XDG_RUNTIME_DIR,
          XDG_CONFIG_HOME: configHome,
          HB_TEST_DIR: dir,
        },
        helper: helperBuild,
        workspaceRoot: workspace,
        baseDir: dir,
      }),
    );
    const states = yield* Queue.unbounded<HostedBlenderThreadState>();
    yield* service.threadState(threadId).pipe(
      Stream.runForEach((state) => Queue.offer(states, state)),
      Effect.forkScoped,
    );
    const awaitState = (matches: (state: HostedBlenderThreadState) => boolean) =>
      Queue.take(states).pipe(Effect.repeat({ until: matches }));
    const command = (text: string) => {
      NodeFS.writeFileSync(NodePath.join(dir, "command.partial"), text);
      NodeFS.renameSync(NodePath.join(dir, "command.partial"), NodePath.join(dir, "command"));
    };
    // No Blender Lab in these settings, so blender_start says the agent has no access; the
    // copy is made, recorded and opened all the same.
    const blenderStart = startAgentWorkingCopy({ threadId, path: "cube.blend" }).pipe(
      Effect.provide(context),
      Effect.ignore,
    );
    const copy = NodePath.join(workspace, workingCopyName("cube.blend", threadId));
    const heldWhen = (done: (list: HostedBlenderHeldList) => boolean) =>
      service.heldCopies.pipe(Stream.filter(done), Stream.runHead, Effect.map(Option.getOrThrow));
    const heldFile = (id: string) =>
      NodePath.join(workspace, ".t3", "held-working-copies", id, "copy.blend");
    const running = (dirty: boolean) => (state: HostedBlenderThreadState) =>
      state.status === "running" && state.dirty === dirty;
    const ended = (state: HostedBlenderThreadState) =>
      state.status !== "running" && state.status !== "starting";
    return {
      // Settled until a test makes it active again, as an agent's next turn does.
      activate: thread(threadId, { settled: false }),
      service,
      awaitState,
      command,
      blenderStart,
      copy,
      heldWhen,
      heldFile,
      objects,
      running,
      ended,
    };
  });

  it.live("a saved working copy leaves the project at settle and comes back with its edit", () =>
    Effect.gen(function* () {
      const {
        activate,
        service,
        awaitState,
        command,
        blenderStart,
        copy,
        heldWhen,
        heldFile,
        objects,
        running,
        ended,
      } = yield* realHeld("real-held-saved");
      yield* blenderStart;
      yield* awaitState(running(false));
      command("edit T3Saved;save");
      yield* awaitState(running(true));
      yield* awaitState(running(false));
      const saved = NodeFS.statSync(copy).ino;
      yield* service.closeOnSettle({ threadId });
      yield* awaitState(ended);
      const [held] = yield* heldWhen((list) => list.length === 1);
      expect(NodeFS.existsSync(copy)).toBe(false);
      expect(NodeFS.existsSync(`${copy}1`)).toBe(false);
      expect(objects(heldFile(held!.id))).toContain("T3Saved");
      // Renamed into the workspace's own folder, the same file, which git ignores.
      expect(NodeFS.statSync(heldFile(held!.id)).ino).toBe(saved);
      const git = (...args: ReadonlyArray<string>) =>
        NodeChildProcess.execFileSync("git", args, {
          cwd: NodePath.dirname(copy),
          encoding: "utf8",
        });
      git("init", "-q");
      expect(git("check-ignore", heldFile(held!.id)).trim()).toBe(heldFile(held!.id));

      // The agent's next turn makes the thread active, so its quit leaves the copy in place.
      yield* activate;
      yield* blenderStart;
      expect(NodeFS.existsSync(heldFile(held!.id))).toBe(false);
      yield* awaitState(running(false));
      yield* service.quit({ threadId, save: false });
      yield* awaitState(ended);
      expect(objects(copy)).toContain("T3Saved");
    }).pipe(Effect.scoped, Effect.provide(support)),
  );

  it.live("an edited working copy comes back from being held with its unsaved changes", () =>
    Effect.gen(function* () {
      const {
        activate,
        service,
        awaitState,
        command,
        blenderStart,
        copy,
        heldWhen,
        heldFile,
        objects,
        running,
        ended,
      } = yield* realHeld("real-held-unsaved");
      yield* blenderStart;
      yield* awaitState(running(false));
      command("edit T3Unsaved");
      yield* awaitState(running(true));
      yield* service.closeOnSettle({ threadId });
      expect(yield* awaitState(ended)).toMatchObject({ status: "closed" });
      const [held] = yield* heldWhen((list) => list.length === 1);
      expect(NodeFS.existsSync(copy)).toBe(false);
      // Held as last saved; the unsaved work is the recovery copy, restored over it.
      expect(objects(heldFile(held!.id))).not.toContain("T3Unsaved");

      yield* activate;
      yield* blenderStart;
      expect(NodeFS.existsSync(heldFile(held!.id))).toBe(false);
      yield* awaitState(running(true));
      command("save");
      yield* awaitState(running(false));
      yield* service.quit({ threadId, save: false });
      yield* awaitState(ended);
      expect(objects(copy)).toContain("T3Unsaved");
    }).pipe(Effect.scoped, Effect.provide(support)),
  );
});

describe.skipIf(!canHostBlender)("a real hosted Blender's endings", () => {
  it.live(
    "N1: a quit names the file Blender has open, and a discard named for another is refused",
    () =>
      Effect.gen(function* () {
        const dir = yield* tempDir("real-discard-other");
        const workspace = NodePath.join(dir, "work");
        NodeFS.mkdirSync(workspace, { recursive: true });
        for (const name of ["cube.blend", "other.blend"]) {
          NodeChildProcess.execFileSync("blender", [
            "--background",
            "--factory-startup",
            "--python-expr",
            `import bpy; bpy.ops.wm.save_as_mainfile(filepath=${JSON.stringify(NodePath.join(workspace, name))})`,
          ]);
        }
        const configHome = NodePath.join(dir, "config");
        const startup = NodePath.join(configHome, "blender", "5.3", "scripts", "startup");
        NodeFS.mkdirSync(startup, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(startup, "t3_test_command.py"), COMMAND_STARTUP_SCRIPT);
        const service = yield* serviceFor(
          layerFor({
            env: {
              PATH: hostEnvironment.PATH,
              XDG_RUNTIME_DIR: hostEnvironment.XDG_RUNTIME_DIR,
              XDG_CONFIG_HOME: configHome,
              HB_TEST_DIR: dir,
            },
            helper: helperBuild,
            workspaceRoot: workspace,
            baseDir: dir,
          }),
        );
        const states = yield* Queue.unbounded<HostedBlenderThreadState>();
        yield* service.threadState(threadId).pipe(
          Stream.runForEach((state) => Queue.offer(states, state)),
          Effect.forkScoped,
        );
        const awaitState = (matches: (state: HostedBlenderThreadState) => boolean) =>
          Queue.take(states).pipe(Effect.repeat({ until: matches }));
        const command = (text: string) => {
          NodeFS.writeFileSync(NodePath.join(dir, "command.partial"), text);
          NodeFS.renameSync(NodePath.join(dir, "command.partial"), NodePath.join(dir, "command"));
        };
        const cube = { kind: "workspace", relativePath: "cube.blend" } as const;
        const other = { kind: "workspace", relativePath: "other.blend" } as const;

        yield* service.open({ threadId, relativePath: "cube.blend", workingCopy: false });
        command("edit T3Edit");
        expect(
          yield* awaitState((state) => state.status === "running" && state.dirty),
        ).toMatchObject({ relativePath: "cube.blend", openFile: cube });
        expect(NodeFS.readFileSync(NodePath.join(dir, "tempdir"), "utf8")).toContain(dir);
        // File > Open in the pane, then an edit there: the pane now names other.blend.
        command(`open ${NodePath.join(workspace, "other.blend")};edit T3Other`);
        yield* awaitState(
          (state) =>
            state.status === "running" &&
            state.dirty &&
            "openFile" in state &&
            state.openFile?.kind === "workspace" &&
            state.openFile.relativePath === "other.blend",
        );
        // A dialog opened before the switch named cube.blend: its discard is refused, and so
        // is its Save and quit, which would write other.blend.
        const refused = yield* service
          .quit({ threadId, save: false, discard: true, openFile: cube })
          .pipe(Effect.flip);
        expect(refused.reason).toBe("openFileChanged");
        const saveRefused = yield* service
          .quit({ threadId, save: true, openFile: cube })
          .pipe(Effect.flip);
        expect(saveRefused.reason).toBe("openFileChanged");
        expect(
          Option.getOrThrow(yield* Stream.runHead(service.threadState(threadId))),
        ).toMatchObject({ status: "running", openFile: other });
        // Named for the file open now, it discards that file's changes.
        yield* service.quit({ threadId, save: false, discard: true, openFile: other });
        expect(
          yield* awaitState((state) => state.status !== "running" && state.status !== "starting"),
        ).toEqual({ status: "stopped" });
        expect(objectsIn(NodePath.join(workspace, "other.blend"))).not.toContain("T3Other");
      }).pipe(Effect.scoped, Effect.provide(support)),
  );

  it.live(
    "R2: a save in Blender after Reopen removes the file's copy, whether it stays open or not",
    () =>
      Effect.gen(function* () {
        const dir = yield* tempDir("real-save-in-blender");
        const workspace = NodePath.join(dir, "work");
        NodeFS.mkdirSync(workspace, { recursive: true });
        for (const name of ["cube.blend", "other.blend"]) {
          NodeChildProcess.execFileSync("blender", [
            "--background",
            "--factory-startup",
            "--python-expr",
            `import bpy; bpy.ops.wm.save_as_mainfile(filepath=${JSON.stringify(NodePath.join(workspace, name))})`,
          ]);
        }
        const configHome = NodePath.join(dir, "config");
        const startup = NodePath.join(configHome, "blender", "5.3", "scripts", "startup");
        NodeFS.mkdirSync(startup, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(startup, "t3_test_command.py"), COMMAND_STARTUP_SCRIPT);
        const service = yield* serviceFor(
          layerFor({
            env: {
              PATH: hostEnvironment.PATH,
              XDG_RUNTIME_DIR: hostEnvironment.XDG_RUNTIME_DIR,
              XDG_CONFIG_HOME: configHome,
              HB_TEST_DIR: dir,
            },
            helper: helperBuild,
            workspaceRoot: workspace,
            baseDir: dir,
          }),
        );
        const states = yield* Queue.unbounded<HostedBlenderThreadState>();
        yield* service.threadState(threadId).pipe(
          Stream.runForEach((state) => Queue.offer(states, state)),
          Effect.forkScoped,
        );
        const awaitState = (matches: (state: HostedBlenderThreadState) => boolean) =>
          Queue.take(states).pipe(Effect.repeat({ until: matches }));
        const running = (dirty: boolean) => (state: HostedBlenderThreadState) =>
          state.status === "running" && state.dirty === dirty;
        const ended = (state: HostedBlenderThreadState) =>
          state.status !== "running" && state.status !== "starting";
        const command = (text: string) => {
          NodeFS.writeFileSync(NodePath.join(dir, "command.partial"), text);
          NodeFS.renameSync(NodePath.join(dir, "command.partial"), NodePath.join(dir, "command"));
        };
        // Settling an edited cube.blend keeps its copy, which Reopen restores as unsaved work.
        const restoredCopy = Effect.fnUntraced(function* () {
          yield* service.open({ threadId, relativePath: "cube.blend", workingCopy: false });
          yield* awaitState(running(false));
          command("edit T3Edit");
          yield* awaitState(running(true));
          yield* service.closeOnSettle({ threadId });
          expect(card(yield* awaitState(ended))).toMatchObject({
            status: "closed",
            relativePath: "cube.blend",
          });
          yield* service.reopen({ threadId, key: CUBE, restore: true });
          yield* awaitState(running(true));
        });

        // Saved in Blender and still open when it ends: nothing is left to offer.
        yield* restoredCopy();
        expect(NodeFS.readFileSync(NodePath.join(dir, "tempdir"), "utf8")).toContain(dir);
        command("edit T3More;save");
        yield* awaitState(running(false));
        yield* service.closeOnSettle({ threadId });
        expect(yield* awaitState(ended)).toEqual({ status: "stopped" });
        expect(objectsIn(NodePath.join(workspace, "cube.blend"))).toContain("T3More");

        // Saved, then another file opened and edited: only that file's copy is kept.
        yield* restoredCopy();
        command("edit T3Again;save");
        yield* awaitState(running(false));
        command(`open ${NodePath.join(workspace, "other.blend")};edit T3Other`);
        yield* awaitState(running(true));
        yield* service.closeOnSettle({ threadId });
        const last = yield* awaitState(ended);
        expect("copies" in last ? last.copies.map((copy) => copy.file) : last).toEqual([
          { kind: "workspace", relativePath: "other.blend" },
        ]);
      }).pipe(Effect.scoped, Effect.provide(support)),
  );

  it.live(
    "streams one fresh viewport window, filling the pane, after Blender opens a file saved from a hosted Blender, and after Reopen of its copy",
    () =>
      Effect.gen(function* () {
        const dir = yield* tempDir("real-open-stored");
        const workspace = NodePath.join(dir, "work");
        NodeFS.mkdirSync(workspace, { recursive: true });
        for (const name of ["cube.blend", "other.blend"]) {
          NodeChildProcess.execFileSync("blender", [
            "--background",
            "--factory-startup",
            "--python-expr",
            `import bpy; bpy.ops.wm.save_as_mainfile(filepath=${JSON.stringify(NodePath.join(workspace, name))})`,
          ]);
        }
        const configHome = NodePath.join(dir, "config");
        const startup = NodePath.join(configHome, "blender", "5.3", "scripts", "startup");
        NodeFS.mkdirSync(startup, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(startup, "t3_test_open.py"), OPENING_STARTUP_SCRIPT);
        // Every reader of setup's readiness hears each switch, as Settings' changes reach them.
        const switches = yield* PubSub.unbounded<HostedBlenderSetup.HostedBlenderReadiness>();
        const host = {
          env: {
            PATH: hostEnvironment.PATH,
            XDG_RUNTIME_DIR: hostEnvironment.XDG_RUNTIME_DIR,
            XDG_CONFIG_HOME: configHome,
            HB_TEST_DIR: dir,
          },
          helper: helperBuild,
          workspaceRoot: workspace,
          baseDir: dir,
          readinessChanges: Stream.fromPubSub(switches),
        };
        const service = yield* serviceFor(layerFor(host));
        const states = yield* Queue.unbounded<HostedBlenderThreadState>();
        yield* service.threadState(threadId).pipe(
          Stream.runForEach((state) => Queue.offer(states, state)),
          Effect.forkScoped,
        );
        const awaitState = (matches: (state: HostedBlenderThreadState) => boolean) =>
          Queue.take(states).pipe(Effect.repeat({ until: matches }), Effect.map(card));
        // How many of T3's viewport windows the running Blender has.
        const viewports = Effect.gen(function* () {
          const count = NodePath.join(dir, "viewports.count");
          NodeFS.rmSync(count, { force: true });
          NodeFS.writeFileSync(NodePath.join(dir, "viewports"), "");
          yield* fileAppears(dir, count);
          return Number(NodeFS.readFileSync(count, "utf8"));
        });
        // The size the stream settles at, asked for 1046x1336, after `then` runs.
        const settledSize = (then: Effect.Effect<void> = Effect.void, role?: "master") =>
          Effect.gen(function* () {
            const attached = yield* service.attachViewer(threadId, {
              canOperate: false,
              ...(role === undefined ? {} : { role }),
            });
            if (attached._tag !== "attached") return attached._tag;
            yield* attached.viewer.resize(1046, 1336);
            yield* then;
            const sizes = Queue.take(attached.viewer.output).pipe(
              Effect.repeat({
                until: (output) => output._tag === "message" && output.message.type === "viewport",
              }),
              Effect.map((output) =>
                output._tag === "message" && output.message.type === "viewport"
                  ? `${output.message.width}x${output.message.height}`
                  : "",
              ),
            );
            let settled = yield* sizes.pipe(Effect.timeoutOption("30 seconds"));
            while (Option.isSome(settled)) {
              const next = yield* sizes.pipe(Effect.timeoutOption("6 seconds"));
              if (Option.isNone(next)) break;
              settled = next;
            }
            return Option.getOrElse(settled, () => "no frames");
          }).pipe(Effect.scoped);

        // other.blend, saved from a hosted Blender of an earlier build, keeps T3's viewport
        // window in its UI, unmarked.
        yield* service.open({ threadId, relativePath: "other.blend", workingCopy: false });
        yield* awaitState((state) => state.status === "running");
        NodeFS.writeFileSync(NodePath.join(dir, "unmark"), "");
        yield* fileAppears(dir, NodePath.join(dir, "unmarked"));
        yield* service.quit({ threadId, save: true });
        yield* awaitState((state) => state.status === "stopped");

        yield* service.open({ threadId, relativePath: "cube.blend", workingCopy: false });
        yield* awaitState((state) => state.status === "running");
        expect(yield* settledSize()).toBe("1046x1336");
        const opened = Effect.sync(() =>
          NodeFS.writeFileSync(
            NodePath.join(dir, "open-file"),
            NodePath.join(workspace, "other.blend"),
          ),
        );
        expect(yield* settledSize(opened)).toBe("1046x1336");

        expect(yield* viewports, "after File > Open").toBe(1);

        yield* service.closeOnSettle({ threadId });
        yield* awaitState((state) => state.status === "closed");
        yield* service.reopen({ threadId, key: OTHER, restore: true });
        expect(yield* settledSize()).toBe("1046x1336");
        // The copy brings T3's viewport window back with it: it is replaced, never a second.
        expect(yield* viewports, "after Reopen of a copy").toBe(1);
        yield* service.quit({ threadId, save: false, discard: true });
        yield* awaitState((state) => state.status === "stopped");

        // A master the same: edited, switched off it closes into its copy, and switched on
        // again its Reopen fills the pane, the viewer attached from its first frame.
        yield* service.openMaster({ threadId, relativePath: "cube.blend" });
        yield* service.masterState(threadId).pipe(
          Stream.filter((state) => state.status === "running"),
          Stream.runHead,
        );
        NodeFS.writeFileSync(
          NodePath.join(dir, "open-file"),
          NodePath.join(workspace, "cube.blend"),
        );
        yield* service.masterState(threadId).pipe(
          Stream.filter((state) => state.status === "running" && state.dirty),
          Stream.runHead,
        );
        yield* PubSub.publish(switches, { status: "notSetUp", missing: ["enabled"] });
        const closed = yield* service.masterState(threadId).pipe(
          Stream.filter((state) => state.status === "closed"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        yield* PubSub.publish(switches, readinessFor(host));
        const key = "copies" in closed ? closed.copies[0].key : "";
        yield* service.reopen({ threadId, key, restore: true, role: "master" });
        expect(yield* settledSize(Effect.void, "master"), "a master's Reopen").toBe("1046x1336");
        expect(yield* viewports, "after a master's Reopen").toBe(1);
      }).pipe(Effect.scoped, Effect.provide(support)),
  );

  it.live(
    "settles into a recovery copy that Reopen restores and saves to the user's file, and crashes into Restart",
    () =>
      Effect.gen(function* () {
        const dir = yield* tempDir("real-endings");
        const workspace = NodePath.join(dir, "work");
        NodeFS.mkdirSync(workspace, { recursive: true });
        const blendPath = NodePath.join(workspace, "cube.blend");
        NodeChildProcess.execFileSync("blender", [
          "--background",
          "--factory-startup",
          "--python-expr",
          `import bpy; bpy.ops.wm.save_as_mainfile(filepath=${JSON.stringify(blendPath)})`,
        ]);
        const configHome = NodePath.join(dir, "config");
        const startup = NodePath.join(configHome, "blender", "5.3", "scripts", "startup");
        NodeFS.mkdirSync(startup, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(startup, "t3_test_edit.py"), EDITING_STARTUP_SCRIPT);
        const service = yield* serviceFor(
          layerFor({
            env: {
              PATH: hostEnvironment.PATH,
              XDG_RUNTIME_DIR: hostEnvironment.XDG_RUNTIME_DIR,
              XDG_CONFIG_HOME: configHome,
              HB_TEST_DIR: dir,
            },
            helper: helperBuild,
            workspaceRoot: workspace,
            baseDir: dir,
          }),
        );
        const states = yield* Queue.unbounded<HostedBlenderThreadState>();
        yield* service.threadState(threadId).pipe(
          Stream.runForEach((state) => Queue.offer(states, state)),
          Effect.forkScoped,
        );
        const awaitState = (matches: (state: HostedBlenderThreadState) => boolean) =>
          Queue.take(states).pipe(Effect.repeat({ until: matches }), Effect.map(card));

        yield* service.open({ threadId, relativePath: "cube.blend", workingCopy: false });
        yield* awaitState((state) => state.status === "running" && state.dirty);
        expect(NodeFS.existsSync(NodePath.join(dir, "edited"))).toBe(true);

        // Settling quits without saving; the edit survives only in the recovery copy.
        yield* service.closeOnSettle({ threadId });
        const closed = yield* awaitState((state) => state.status === "closed");
        assert.deepStrictEqual(closed, {
          status: "closed",
          relativePath: "cube.blend",
          recovery: true,
        });
        expect(objectsIn(blendPath)).not.toContain("T3Edit");

        // Reopen restores it as unsaved changes to the user's own file, which saving writes.
        yield* service.reopen({ threadId, key: CUBE, restore: true });
        yield* awaitState((state) => state.status === "running" && state.dirty);
        yield* service.quit({ threadId, save: true });
        yield* awaitState((state) => state.status === "stopped");
        expect(objectsIn(blendPath)).toContain("T3Edit");

        // A crash leaves it stopped, with Restart opening the file as saved.
        yield* service.open({ threadId, relativePath: "cube.blend", workingCopy: false });
        yield* awaitState((state) => state.status === "running");
        // The pid Blender itself wrote, in a folder only this test uses.
        process.kill(
          Number(NodeFS.readFileSync(NodePath.join(dir, "blender.pid"), "utf8")),
          "SIGSEGV",
        );
        const crashed = yield* awaitState((state) => state.status === "crashed");
        expect(crashed).toMatchObject({ status: "crashed", relativePath: "cube.blend" });
        yield* service.reopen({ threadId, key: CUBE, restore: false });
        // Blender's own word that the file is clean: a file saved from a restored session reads
        // unsaved as it loads, until Blender handles the load.
        yield* awaitState(
          (state) => state.status === "running" && state.openFile !== undefined && !state.dirty,
        );
        // Quitting without saving keeps nothing new and removes only by Discard.
        yield* service.quit({ threadId, save: false });
        expect(yield* awaitState((state) => state.status === "crashed")).toMatchObject({
          relativePath: "cube.blend",
        });
      }).pipe(Effect.scoped, Effect.provide(support)),
  );

  it.live(
    "a slow quit: settling waits for its copy, a shutdown leaves it to finish its copy for the next start; restores run no scripts, and a failed one keeps the copy",
    () =>
      Effect.gen(function* () {
        const dir = yield* tempDir("real-slow-exit");
        const workspace = NodePath.join(dir, "work");
        NodeFS.mkdirSync(workspace, { recursive: true });
        const blendPath = NodePath.join(workspace, "cube.blend");
        // The file carries a script that would run on load if scripts were allowed.
        NodeChildProcess.execFileSync("blender", [
          "--background",
          "--factory-startup",
          "--python-expr",
          [
            "import bpy",
            "text = bpy.data.texts.new('t3_marker.py')",
            `text.write('import os\\nopen(os.path.join(os.environ["HB_TEST_DIR"], "script-ran"), "w").close()\\n')`,
            "text.use_module = True",
            `bpy.ops.wm.save_as_mainfile(filepath=${JSON.stringify(blendPath)})`,
          ].join("; "),
        ]);
        const configHome = NodePath.join(dir, "config");
        const settings = NodePath.join(configHome, "blender", "5.3");
        const startup = NodePath.join(settings, "scripts", "startup");
        NodeFS.mkdirSync(startup, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(startup, "t3_test_edit.py"), EDITING_STARTUP_SCRIPT);
        NodeFS.writeFileSync(NodePath.join(startup, "t3_test_slow.py"), SLOW_EXIT_STARTUP_SCRIPT);
        // Preferences that would let it run: only T3's own setting may keep it off.
        NodeChildProcess.execFileSync(
          "blender",
          [
            "--background",
            "--factory-startup",
            "--python-expr",
            "import bpy; bpy.context.preferences.filepaths.use_scripts_auto_execute = True; bpy.ops.wm.save_userpref()",
          ],
          {
            env: {
              ...Object.fromEntries(
                Object.entries(hostEnvironment).filter(([key]) => !key.startsWith("BLENDER_USER_")),
              ),
              BLENDER_USER_RESOURCES: settings,
              TMPDIR: dir,
            },
            stdio: "ignore",
          },
        );
        const layer = layerFor({
          env: {
            PATH: hostEnvironment.PATH,
            XDG_RUNTIME_DIR: hostEnvironment.XDG_RUNTIME_DIR,
            XDG_CONFIG_HOME: configHome,
            HB_TEST_DIR: dir,
          },
          helper: helperBuild,
          workspaceRoot: workspace,
          baseDir: dir,
        });
        const watch = Effect.fn(function* (service: HostedProgram.HostedProgram["Service"]) {
          const states = yield* Queue.unbounded<HostedBlenderThreadState>();
          yield* service.threadState(threadId).pipe(
            Stream.runForEach((state) => Queue.offer(states, state)),
            Effect.forkScoped,
          );
          return (matches: (state: HostedBlenderThreadState) => boolean) =>
            Queue.take(states).pipe(Effect.repeat({ until: matches }), Effect.map(card));
        });

        const hostedDir = NodePath.join(dir, "userdata", "hosted-programs", "blender");
        const before = NodeFS.readFileSync(blendPath);

        // N2: T3 stops while Blender is still writing its quit copy, the only copy of the edit.
        // T3 exits in time; Blender is left to finish, and the user's file is as it was.
        yield* Effect.gen(function* () {
          const first = yield* serviceFor(layer);
          const awaitState = yield* watch(first);
          yield* first.open({ threadId, relativePath: "cube.blend", workingCopy: false });
          yield* awaitState((state) => state.status === "running" && state.dirty);
        }).pipe(Effect.scoped);
        // T3 is gone while Blender, by the pid it wrote itself, still writes.
        const stat = NodeFS.readFileSync(
          `/proc/${NodeFS.readFileSync(NodePath.join(dir, "blender.pid"), "utf8")}/stat`,
          "utf8",
        );
        expect(stat.slice(stat.lastIndexOf(")") + 2)[0], "T3 never waited for it").not.toBe("Z");
        expect(NodeFS.readFileSync(blendPath).equals(before)).toBe(true);
        expect(objectsIn(blendPath)).not.toContain("T3Edit");

        // The next start offers that copy, whole, once Blender has finished it.
        const service = yield* serviceFor(layer);
        const awaitState = yield* watch(service);
        expect(yield* awaitState((state) => state.status === "closed")).toEqual({
          status: "closed",
          relativePath: "cube.blend",
          recovery: true,
        });
        expect(objectsIn(recoveryOf(hostedDir)!.session)).toContain("T3Edit");

        // Settling waits for the same slow quit, so its copy keeps the edit.
        yield* service.dismiss({ threadId, key: CUBE });
        NodeFS.rmSync(NodePath.join(dir, "edited"), { force: true });
        yield* service.open({ threadId, relativePath: "cube.blend", workingCopy: false });
        yield* awaitState((state) => state.status === "running" && state.dirty);
        yield* service.closeOnSettle({ threadId });
        expect(yield* awaitState((state) => state.status === "closed")).toEqual({
          status: "closed",
          relativePath: "cube.blend",
          recovery: true,
        });
        const session = recoveryOf(hostedDir)!.session;
        expect(objectsIn(session)).toContain("T3Edit");

        // Restoring it never runs the file's script.
        yield* service.reopen({ threadId, key: CUBE, restore: true });
        yield* awaitState((state) => state.status === "running" && state.dirty);
        expect(NodeFS.existsSync(NodePath.join(dir, "script-ran"))).toBe(false);

        // A copy Blender can't read is reported and kept, never replaced by the saved file.
        yield* service.closeOnSettle({ threadId });
        yield* awaitState((state) => state.status === "closed");
        NodeFS.writeFileSync(session, "not a blend file");
        yield* service.reopen({ threadId, key: CUBE, restore: true });
        expect(yield* awaitState((state) => state.status === "closed")).toEqual({
          status: "closed",
          relativePath: "cube.blend",
          recovery: true,
          restoreFailed: true,
        });
        expect(NodeFS.readFileSync(session, "utf8")).toBe("not a blend file");
      }).pipe(Effect.scoped, Effect.provide(support)),
  );
});

// Blender Lab's MCP add-on (its `mcp` extension folder, version 1.0.3), which a granted launch
// snapshots from the user's Blender. Its source isn't in this repo; set this to run the cases.
const blenderLabAddon = hostEnvironment.T3_TEST_BLENDER_LAB_MCP;
const canGrantAgents =
  canHostBlender &&
  blenderLabAddon !== undefined &&
  NodeFS.existsSync(NodePath.join(blenderLabAddon, "blender_manifest.toml"));

/** One call as an agent's Blender Lab MCP server makes it: JSON, then NUL, answered alike. */
const agentCall = (port: number, code: string) =>
  Effect.promise(
    () =>
      new Promise<{
        readonly status?: string;
        readonly message?: string;
        readonly result?: unknown;
      }>((resolve) => {
        const socket = NodeNet.connect(port, "127.0.0.1");
        let received = Buffer.alloc(0);
        socket.on("connect", () =>
          socket.write(`${JSON.stringify({ type: "execute", code, strict_json: false })}\0`),
        );
        socket.on("data", (chunk) => {
          received = Buffer.concat([received, chunk]);
          const end = received.indexOf(0);
          if (end < 0) return;
          socket.destroy();
          resolve(JSON.parse(received.subarray(0, end).toString("utf8")));
        });
        socket.on("error", (error) => resolve({ status: "unreachable", message: error.message }));
        socket.on("close", () => resolve({ status: "closed" }));
      }),
  );

// Rewrites the file named second with the one named first, a slice every 100 ms, as another
// program saving a large file does; "writing" and "written" in the folder named third mark it.
const SLOW_WRITER = String.raw`
import os, sys, time
source, target, folder = sys.argv[1:4]
data = open(source, "rb").read()
with open(target, "wb") as out:
    open(os.path.join(folder, "writing"), "w").close()
    step = max(1, len(data) // 30)
    for start in range(0, len(data), step):
        out.write(data[start:start + step])
        out.flush()
        time.sleep(0.1)
open(os.path.join(folder, "written"), "w").close()
`;

// Drives an asset browser in Blender's main window from HB_TEST_DIR/command, one word a tick
// ("assets", "local", "catalog", "files", "save-catalogs"), and writes what it shows to
// report.json.
const CATALOG_STARTUP_SCRIPT = `import json, os
import bpy

_queue = []

def _browser(window):
    return next((area for area in window.screen.areas if area.type == "FILE_BROWSER"), None)

def _report(folder, window):
    area = _browser(window)
    report = {"dirty": bool(bpy.data.is_dirty), "ui": area.ui_type if area else None,
              "library": None, "editable": None, "unsaved": None}
    if area is not None and area.ui_type == "ASSETS" and area.spaces.active.params is not None:
        report["library"] = area.spaces.active.params.asset_library_reference
        with bpy.context.temp_override(window=window, area=area, space_data=area.spaces.active):
            report["editable"] = bool(bpy.ops.asset.catalog_new.poll())
            report["unsaved"] = bool(bpy.ops.asset.catalogs_save.poll())
    with open(os.path.join(folder, "report.json.part"), "w") as out:
        json.dump(report, out)
    os.replace(os.path.join(folder, "report.json.part"), os.path.join(folder, "report.json"))

def _poll():
    folder = os.environ.get("HB_TEST_DIR", "")
    window = bpy.context.window_manager.windows[0]
    command_path = os.path.join(folder, "command")
    if os.path.exists(command_path):
        _queue.extend(open(command_path).read().split(";"))
        os.remove(command_path)
    if _queue:
        verb = _queue.pop(0)
        area = _browser(window)
        if verb == "assets":
            if area is None:
                area = next(area for area in window.screen.areas if area.type == "DOPESHEET_EDITOR")
                area.type = "FILE_BROWSER"
            area.ui_type = "ASSETS"
        elif verb == "files":
            area.ui_type = "FILES"
        elif verb == "local":
            area.spaces.active.params.asset_library_reference = "LOCAL"
        else:
            with bpy.context.temp_override(window=window, area=area, space_data=area.spaces.active):
                if verb == "catalog":
                    bpy.ops.asset.catalog_new()
                elif verb == "save-catalogs":
                    bpy.ops.asset.catalogs_save()
    _report(folder, window)
    return 0.2

def register():
    bpy.app.timers.register(_poll, first_interval=1.0, persistent=True)

def unregister():
    pass
`;

describe.skipIf(!canHostBlender)("a real hosted Blender's agent access and its endings", () => {
  /** A file in `work`, and a host whose settings hold `startup` scripts and Blender Lab. */
  const realHost = Effect.fn(function* (
    prefix: string,
    startup: Readonly<Record<string, string>> = {},
  ) {
    const dir = yield* tempDir(prefix);
    const workspace = NodePath.join(dir, "work");
    NodeFS.mkdirSync(workspace, { recursive: true });
    NodeChildProcess.execFileSync("blender", [
      "--background",
      "--factory-startup",
      "--python-expr",
      `import bpy; bpy.ops.wm.save_as_mainfile(filepath=${JSON.stringify(NodePath.join(workspace, "cube.blend"))})`,
    ]);
    const configHome = NodePath.join(dir, "config");
    const settings = NodePath.join(configHome, "blender", "5.3");
    const scripts = NodePath.join(settings, "scripts", "startup");
    NodeFS.mkdirSync(scripts, { recursive: true });
    for (const [name, source] of Object.entries(startup)) {
      NodeFS.writeFileSync(NodePath.join(scripts, name), source);
    }
    if (blenderLabAddon !== undefined) {
      NodeFS.cpSync(
        blenderLabAddon,
        NodePath.join(settings, "extensions", "lab_blender_org", "mcp"),
        { recursive: true },
      );
    }
    const accessEnded = yield* Queue.unbounded<{
      readonly threadId: ThreadId;
      readonly role: HostedBlenderAgents.HostedBlenderRole;
      readonly grant: string;
    }>();
    const host = {
      env: {
        PATH: hostEnvironment.PATH,
        XDG_RUNTIME_DIR: hostEnvironment.XDG_RUNTIME_DIR,
        XDG_CONFIG_HOME: configHome,
        HB_TEST_DIR: dir,
      },
      helper: helperBuild,
      workspaceRoot: workspace,
      baseDir: dir,
      accessEnded,
    };
    const command = (text: string) => {
      NodeFS.writeFileSync(NodePath.join(dir, "command.partial"), text);
      NodeFS.renameSync(NodePath.join(dir, "command.partial"), NodePath.join(dir, "command"));
    };
    return { dir, workspace, host, accessEnded, command };
  });

  /** The agent's own Blender on the working copy, its Blender Lab listener up on this port. */
  const agentBlender = Effect.fn(function* (service: HostedProgram.HostedProgram["Service"]) {
    yield* service.open(
      { threadId, relativePath: "cube.blend", workingCopy: false },
      { agentWorkingCopy: true },
    );
    yield* service.threadState(threadId).pipe(
      Stream.filter((state) => state.status === "running"),
      Stream.runHead,
    );
    expect((yield* service.agentListener(threadId, { wait: true }))?.state).toBe("ready");
    const grant = yield* service.agentGrant({ threadId, role: "working", session: "session-1" });
    assert(grant._tag === "granted");
    return grant.port;
  });

  const ended = (service: HostedProgram.HostedProgram["Service"]) =>
    service.threadState(threadId).pipe(
      Stream.filter((state) => state.status !== "running" && state.status !== "starting"),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
      Effect.map(card),
    );

  it.live.skipIf(!canGrantAgents)(
    "S3: refuses the agent while another program is still writing the .blend, and runs it on the file once written",
    () =>
      Effect.gen(function* () {
        const { dir, workspace, host } = yield* realHost("real-agent-writing");
        const newer = NodePath.join(dir, "newer.blend");
        NodeChildProcess.execFileSync("blender", [
          "--background",
          "--factory-startup",
          "--python-expr",
          `import bpy; bpy.context.scene.collection.objects.link(bpy.data.objects.new("T3Outside", None)); bpy.ops.wm.save_as_mainfile(filepath=${JSON.stringify(newer)})`,
        ]);
        const service = yield* serviceFor(layerFor(host));
        const agentPort = yield* agentBlender(service);
        const code = `import os, bpy\nopen(os.path.join(${JSON.stringify(dir)}, "ran"), "a").write("x")\nresult = {"objects": sorted(o.name for o in bpy.data.objects)}`;

        const writer = NodeChildProcess.spawn(python, [
          "-c",
          SLOW_WRITER,
          newer,
          NodePath.join(workspace, "cube.blend"),
          dir,
        ]);
        yield* Effect.addFinalizer(() => Effect.sync(() => writer.kill()));
        yield* fileAppears(dir, NodePath.join(dir, "writing"));
        const refused = yield* agentCall(agentPort, code);
        expect(NodeFS.existsSync(NodePath.join(dir, "written"))).toBe(false);
        expect(refused.status).toBe("error");
        expect(refused.message).toMatch(/still being written/);
        expect(NodeFS.existsSync(NodePath.join(dir, "ran"))).toBe(false);

        // Written and settled, the next call loads the file first and runs on it.
        yield* fileAppears(dir, NodePath.join(dir, "written"));
        const ran = yield* agentCall(agentPort, code).pipe(
          Effect.filterOrFail(
            (reply) => reply.status === "ok",
            (reply) => reply,
          ),
          Effect.retry({
            while: (reply) => reply.status === "error",
            // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- T3's word that the write settled reaches Blender in its own time, with no event here to await.
            schedule: Schedule.spaced("500 millis"),
            times: 20,
          }),
        );
        expect(ran.result).toMatchObject({ objects: expect.arrayContaining(["T3Outside"]) });
        expect(NodeFS.readFileSync(NodePath.join(dir, "ran"), "utf8")).toBe("x");
        yield* service.quit({ threadId, save: false, discard: true });
      }).pipe(Effect.scoped, Effect.provide(support)),
  );

  it.live.skipIf(!canGrantAgents)(
    "ends the agent's access as revoked, never as a lost connection, when T3 closes its Blender or stops",
    () =>
      Effect.gen(function* () {
        const { host, accessEnded } = yield* realHost("real-agent-revoked");
        /** Every `ended` the agent could read from now until Blender is gone. */
        const watchEnded = (service: HostedProgram.HostedProgram["Service"]) => {
          const seen: Array<string | null> = [];
          const done = service.agentListener(threadId, { wait: false }).pipe(
            Effect.tap((report) => Effect.sync(() => seen.push(report?.ended ?? null))),
            Effect.repeat({
              until: (report) => report === null,
              // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- T3 publishes nothing as Blender's connection drops; each tick's read is what an agent could see.
              schedule: Schedule.spaced("20 millis"),
            }),
            Effect.catchCause(() => Effect.void),
          );
          return { seen, done };
        };

        // Settled: T3 closes it.
        const service = yield* serviceFor(layerFor(host));
        const agentPort = yield* agentBlender(service);
        const closing = watchEnded(service);
        const watching = yield* closing.done.pipe(Effect.forkChild);
        yield* service.closeOnSettle({ threadId });
        yield* Queue.take(accessEnded);
        expect(yield* ended(service)).toEqual({ status: "stopped" });
        yield* Fiber.join(watching);
        expect(closing.seen).toContain("revoked");
        expect(closing.seen.filter((value) => value !== null && value !== "revoked")).toEqual([]);
        expect((yield* agentCall(agentPort, "result = {}")).status).not.toBe("ok");

        // T3 stops with the agent's Blender running.
        const stopping = yield* Effect.gen(function* () {
          const first = yield* serviceFor(layerFor(host));
          yield* agentBlender(first);
          const watched = watchEnded(first);
          yield* watched.done.pipe(Effect.forkDetach);
          return watched.seen;
        }).pipe(Effect.scoped);
        expect(stopping).toContain("revoked");
        expect(stopping.filter((value) => value !== null && value !== "revoked")).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(support)),
  );

  it.live.skipIf(!canGrantAgents)(
    "Save and quit with the agent's call still running keeps the quit copy, and without one ends saved",
    () =>
      Effect.gen(function* () {
        const { dir, workspace, host } = yield* realHost("real-agent-save-quit");
        const service = yield* serviceFor(layerFor(host));
        const hostedDir = NodePath.join(dir, "userdata", "hosted-programs", "blender");

        // The agent's edit, finished: Save and quit writes it and keeps nothing.
        const edit = yield* agentCall(
          yield* agentBlender(service),
          `import bpy\nbpy.context.scene.collection.objects.link(bpy.data.objects.new("T3Agent", None))\nresult = {}`,
        );
        expect(edit.status).toBe("ok");
        yield* service.threadState(threadId).pipe(
          Stream.filter((state) => state.status === "running" && state.dirty),
          Stream.runHead,
        );
        yield* service.quit({ threadId, save: true });
        expect(yield* ended(service)).toEqual({ status: "stopped" });
        expect(objectsIn(NodePath.join(workspace, "cube.blend"))).toContain("T3Agent");
        expect(recoveryOf(hostedDir)).toBeNull();

        // A call whose deferred part can still write when the save lands: Blender is unsaved
        // again as it quits, so its quit copy is kept.
        const agentPort = yield* agentBlender(service);
        const release = NodePath.join(dir, "release");
        const deferred = yield* agentCall(
          agentPort,
          `import os\nopen(os.path.join(${JSON.stringify(dir)}, "deferred"), "w").close()\ndef check_is_finished():\n    return {"status": "ok"} if os.path.exists(${JSON.stringify(release)}) else None\n`,
        ).pipe(Effect.forkChild);
        yield* fileAppears(dir, NodePath.join(dir, "deferred"));
        yield* service.quit({ threadId, save: true });
        expect(yield* ended(service)).toEqual({
          status: "closed",
          relativePath: "cube.blend",
          recovery: true,
        });
        expect(objectsIn(recoveryOf(hostedDir)!.session)).toContain("T3Agent");
        NodeFS.writeFileSync(release, "");
        expect((yield* Fiber.join(deferred)).status).not.toBe("ok");
      }).pipe(Effect.scoped, Effect.provide(support)),
  );

  it.live(
    "keeps the master open after a catalog edit whose asset browser became a File Browser, and quits it once they are saved",
    () =>
      Effect.gen(function* () {
        const { dir, host, command } = yield* realHost("real-master-catalogs", {
          "t3_test_catalogs.py": CATALOG_STARTUP_SCRIPT,
        });
        const service = yield* serviceFor(layerFor(host));
        type Report = {
          readonly dirty: boolean;
          readonly ui: string | null;
          readonly library: string | null;
          readonly editable: boolean | null;
          readonly unsaved: boolean | null;
        };
        const reportPath = NodePath.join(dir, "report.json");
        const read = (): Report | null =>
          NodeFS.existsSync(reportPath)
            ? JSON.parse(NodeFS.readFileSync(reportPath, "utf8"))
            : null;
        const reportWhen = (matches: (report: Report) => boolean) =>
          fileAppears(dir, reportPath, () => {
            const report = read();
            return report !== null && matches(report);
          }).pipe(Effect.map(() => read()!));
        const masterStatus = service.masterState(threadId).pipe(
          Stream.runHead,
          Effect.map((state) => Option.getOrThrow(state).status),
        );

        yield* service.openMaster({ threadId, relativePath: "cube.blend" });
        yield* service.masterState(threadId).pipe(
          Stream.filter((state) => state.status === "running"),
          Stream.runHead,
        );
        command("assets;local");
        const shown = yield* reportWhen((report) => report.editable === true).pipe(
          Effect.timeoutOption("30 seconds"),
        );
        expect(Option.getOrElse(shown, () => read())).toMatchObject({
          library: "LOCAL",
          editable: true,
          unsaved: false,
        });
        command("catalog");
        expect(yield* reportWhen((report) => report.unsaved === true)).toMatchObject({
          dirty: false,
        });
        command("files");
        yield* reportWhen((report) => report.ui === "FILES");
        yield* service.releaseMaster(threadId);
        expect(yield* masterStatus).toBe("running");

        // Back in an asset browser and saved, nothing holds it.
        command("assets");
        expect(yield* reportWhen((report) => report.editable === true)).toMatchObject({
          unsaved: true,
        });
        command("save-catalogs");
        yield* reportWhen((report) => report.editable === true && report.unsaved === false);
        yield* service.releaseMaster(threadId);
        yield* service.masterState(threadId).pipe(
          Stream.filter((state) => state.status === "none"),
          Stream.runHead,
        );
      }).pipe(Effect.scoped, Effect.provide(support)),
  );

  it.live("keeps a restored copy unsaved when it would save to where its workspace was", () =>
    Effect.gen(function* () {
      const { dir, workspace, host } = yield* realHost("real-restore-moved", {
        "t3_test_edit.py": EDITING_STARTUP_SCRIPT,
      });
      const hostedDir = NodePath.join(dir, "userdata", "hosted-programs", "blender");
      yield* Effect.gen(function* () {
        const service = yield* serviceFor(layerFor(host));
        yield* service.open({ threadId, relativePath: "cube.blend", workingCopy: false });
        yield* service.threadState(threadId).pipe(
          Stream.filter((state) => state.status === "running" && state.dirty),
          Stream.runHead,
        );
        yield* service.closeOnSettle({ threadId });
        expect(yield* ended(service)).toMatchObject({ status: "closed", recovery: true });
      }).pipe(Effect.scoped);
      const kept = recoveryOf(hostedDir)!;
      const keptBytes = NodeFS.readFileSync(kept.session);

      // The thread's worktree moved; the copy still names the file where it was.
      const moved = NodePath.join(dir, "moved");
      NodeFS.renameSync(workspace, moved);
      const service = yield* serviceFor(layerFor({ ...host, workspaceRoot: moved }));
      expect(yield* firstState(service)).toEqual({
        status: "closed",
        relativePath: "cube.blend",
        recovery: true,
      });
      yield* service.reopen({ threadId, key: CUBE, restore: true });
      expect(yield* ended(service)).toEqual({
        status: "closed",
        relativePath: "cube.blend",
        recovery: true,
        restoreFailed: true,
      });
      expect(NodeFS.readFileSync(recoveryOf(hostedDir)!.session).equals(keptBytes)).toBe(true);
      expect(NodeFS.existsSync(workspace)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(support)),
  );
});

// Records Blender's command line, then shows the viewport window and waits to be asked to quit.
const ARGS_HELPER = String.raw`
import json, os, struct, sys
with open(os.environ["STANDIN_ARGS"], "w") as log:
    log.write("\n".join(sys.argv[1:]))
with open(os.environ["STANDIN_ARGS"] + ".launches", "a") as log:
    log.write("launch\n")
def event(value):
    data = json.dumps(value).encode()
    sys.stdout.buffer.write(struct.pack(">IB", len(data) + 1, 1) + data)
    sys.stdout.buffer.flush()
event({"type": "ready", "capture": "extImageCopyCapture", "target": "window",
       "encoder": "x264enc", "width": 1280, "height": 720, "cursorTracking": True})
event({"type": "windowCaptured", "title": "3D Viewport"})
# Answers the control socket as the add-on would: its listener, and what T3 asks of it.
import socket, threading
t3 = sys.argv[sys.argv.index("--t3-control"):]
# Like the add-on: starting until T3's grant, then ready.
listener = ["starting" if "--t3-mcp-listen" in t3 else "off"]
blend = next(arg for arg in sys.argv if arg.endswith(".blend"))
def control():
    server = socket.socket(socket.AF_UNIX)
    server.bind(t3[1])
    server.listen(1)
    connection, _ = server.accept()
    def state(filepath, dirty=os.environ.get("STANDIN_DIRTY") == "1", **extra):
        connection.sendall((json.dumps({"type": "state", "filepath": filepath, "dirty": dirty,
                                        "agentListener": listener[0], **extra}) + "\n").encode())
    after = os.environ.get("STANDIN_AFTER")
    # Another file already open by the time T3 hears, claiming its listener is ready.
    if after == "otherFileFirst":
        listener[0] = "ready"
        state(os.environ.get("STANDIN_OTHER", "/elsewhere/other.blend"))
    else:
        # As the add-on does once a restore T3 asked for has run.
        state(blend, **({"restore": "ok"} if "--t3-recover" in t3 else {}))
    for line in connection.makefile():
        with open(os.environ["STANDIN_ARGS"] + ".control", "a") as log:
            log.write(line)
        kind = json.loads(line).get("type")
        if kind == "grantAgentListener" and listener[0] == "starting":
            # Blender Lab's listener: answers "pong" to anything, on the port T3 gave it.
            mcp = socket.socket()
            mcp.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            mcp.bind(("127.0.0.1", int(t3[t3.index("--t3-mcp-port") + 1])))
            mcp.listen(8)
            def answer():
                def serve(client):
                    if client.recv(64):
                        client.sendall(b"pong")
                    client.close()
                while True:
                    client, _ = mcp.accept()
                    threading.Thread(target=serve, args=(client,), daemon=True).start()
            threading.Thread(target=answer, daemon=True).start()
            listener[0] = "ready"
            state(blend, agentActing=after == "acting", mcpVersion="1.0.3")
            if after == "otherFile":
                # Someone opens another file through Blender's own UI.
                state(os.environ.get("STANDIN_OTHER", "/elsewhere/other.blend"))
        command = json.loads(line)
        if kind == "quit" and command.get("save"):
            # As Blender does: saved, then quitting, reading no more commands (T3's stop
            # included) while it writes its quit copy and exits.
            import time
            for reply in ({"type": "saving"}, {"type": "saved", "filepath": blend, "dirty": False}):
                connection.sendall((json.dumps(dict(reply, id=command.get("id"))) + "\n").encode())
            if after == "offAfterSaved":
                # The add-on ended the grant on saving; its next state says the listener is off,
                # then (dirty again) marks that T3 has read both.
                listener[0] = "off"
                state(blend)
                state(blend, dirty=True)
                while not os.path.exists(os.environ["STANDIN_ARGS"] + ".hold"):
                    time.sleep(0.02)
            time.sleep(0.3)
            event({"type": "exited", "process": "blender", "code": 0, "signal": None})
            os._exit(0)
        if kind == "stopAgentListener" and after == "acting":
            # The add-on stops acting as access ends; then Blender is gone, as below.
            state(blend, agentActing=False, mcpVersion="1.0.3")
        if kind == "stopAgentListener" and os.environ.get("STANDIN_STAY_ON_STOP") == "1":
            # As the add-on does: access ends, Blender stays open for what T3 asks next.
            listener[0] = "off"
            continue
        if kind == "stopAgentListener":
            # Gone once it has heard the stop, so a test can wait for the stopped state; it says
            # Blender exited cleanly, as one quit from its own menu does (otherwise, a crash).
            event({"type": "exited", "process": "blender", "code": 0, "signal": None})
            os._exit(0)
        if kind == "quit" and not command.get("save") and command.get("hold") and after == "holdsQuit":
            # Unsaved image edits hold it, as the add-on does, and it says so until they're saved.
            connection.sendall((json.dumps({"type": "quitFailed", "reason": "images",
                                            "id": command.get("id")}) + "\n").encode())
            state(blend, quitHeld="images")
            continue
        if kind == "quit" and not command.get("save"):
            # As the add-on does: its last word on the file it has open, unsaved as it is now
            # (STANDIN_UNSAVED: edited since its last report), then Blender's quit copy.
            open_file = os.environ["STANDIN_OTHER"] if after == "otherFileFirst" else blend
            dirty = os.environ.get("STANDIN_DIRTY") == "1" or os.environ.get("STANDIN_UNSAVED") == "1"
            connection.sendall((json.dumps({"type": "quitting", "filepath": open_file, "id": command.get("id"),
                                            "dirty": dirty}) + "\n").encode())
            state_dir = sys.argv[sys.argv.index("--state-dir") + 1]
            os.makedirs(os.path.join(state_dir, "tmp"), exist_ok=True)
            open(os.path.join(state_dir, "tmp", "quit.blend"), "w").write("quit copy %d" % os.getpid())
            event({"type": "exited", "process": "blender", "code": 0, "signal": None})
            os._exit(0)
        if kind == "quitIfClean":
            def exit_now():
                # The same last word as any quit, clean as it was found.
                connection.sendall((json.dumps({"type": "quitting", "filepath": blend, "id": asked,
                                                "dirty": False}) + "\n").encode())
                os._exit(0)
            asked = json.loads(line).get("id")
            def refuse():
                connection.sendall((json.dumps({"type": "quitRefused", "id": asked}) + "\n").encode())
            # STANDIN_UNSAVED: edits made after the last state T3 heard, so Blender won't quit.
            (refuse if os.environ.get("STANDIN_UNSAVED") == "1" else exit_now)()
threading.Thread(target=control, daemon=True).start()
for line in sys.stdin:
    if '"quit"' in line:
        break
`;

liveShared("Agent access at launch", (it) => {
  const launch = Effect.fn(function* (
    host: Pick<Host, "runtimeMode" | "interactionMode" | "revocations" | "accessEnded">,
    options: { readonly agentWorkingCopy?: boolean; readonly edited?: boolean } = {
      agentWorkingCopy: true,
    },
    after?: "otherFile" | "otherFileFirst" | "holdsQuit" | "offAfterSaved" | "acting",
    prepare?: (dir: string) => void,
  ) {
    const dir = yield* tempDir("agent-access");
    prepare?.(dir);
    const bin = fakeTools(dir);
    NodeFS.writeFileSync(NodePath.join(bin, "helper"), `#!${python}\n${ARGS_HELPER}`, {
      mode: 0o755,
    });
    const runtime = NodePath.join(dir, "run");
    NodeFS.mkdirSync(runtime);
    NodeFS.writeFileSync(NodePath.join(dir, "cube.blend"), "");
    const argsLog = NodePath.join(dir, "args.log");
    const service = yield* serviceFor(
      layerFor({
        env: {
          PATH: bin,
          XDG_RUNTIME_DIR: runtime,
          STANDIN_ARGS: argsLog,
          ...(after === undefined ? {} : { STANDIN_AFTER: after }),
          // The agent edited the working copy, so Blender reports it unsaved.
          ...(options.edited ? { STANDIN_DIRTY: "1" } : {}),
        },
        helper: NodePath.join(bin, "helper"),
        workspaceRoot: dir,
        baseDir: dir,
        ...host,
      }),
    );
    yield* service.open(
      { threadId, relativePath: "cube.blend", workingCopy: false },
      { agentWorkingCopy: options.agentWorkingCopy === true },
    );
    yield* service.threadState(threadId).pipe(
      Stream.filter((state) => state.status === "running"),
      Stream.runHead,
    );
    const args = NodeFS.readFileSync(argsLog, "utf8").split("\n");
    const controlLog = () =>
      NodeFS.existsSync(`${argsLog}.control`)
        ? NodeFS.readFileSync(`${argsLog}.control`, "utf8")
        : "";
    const lastArgs = () => NodeFS.readFileSync(argsLog, "utf8").split("\n");
    const release = () => NodeFS.writeFileSync(`${argsLog}.hold`, "");
    return { service, args, controlLog, lastArgs, release, argsLog };
  });
  const launchArgs = Effect.fn(function* (
    host: Pick<Host, "runtimeMode" | "interactionMode">,
    options?: { readonly agentWorkingCopy?: boolean },
  ) {
    const { service, args } = yield* launch(host, options);
    yield* service.quit({ threadId, save: false });
    return args;
  });
  it.effect(
    "R3: the agent's blender_start after its own quit without saving restores what it kept",
    () =>
      Effect.gen(function* () {
        const dir = yield* tempDir("agent-restart");
        const bin = fakeTools(dir);
        NodeFS.writeFileSync(NodePath.join(bin, "helper"), `#!${python}\n${ARGS_HELPER}`, {
          mode: 0o755,
        });
        const runtime = NodePath.join(dir, "run");
        NodeFS.mkdirSync(runtime);
        NodeFS.writeFileSync(NodePath.join(dir, "cube.blend"), "");
        const argsLog = NodePath.join(dir, "args.log");
        const { service, context } = yield* servicesFor(
          layerFor({
            env: {
              PATH: bin,
              XDG_RUNTIME_DIR: runtime,
              STANDIN_ARGS: argsLog,
              // Every agent call marks the working copy unsaved.
              STANDIN_DIRTY: "1",
              // Blender stays open when its access ends, as the add-on's does, until it quits.
              STANDIN_STAY_ON_STOP: "1",
            },
            helper: NodePath.join(bin, "helper"),
            workspaceRoot: dir,
            baseDir: dir,
          }),
        );
        const blenderStart = startAgentWorkingCopy({ threadId, path: "cube.blend" }).pipe(
          Effect.provide(context),
        );
        const first = yield* blenderStart;
        expect(first).not.toHaveProperty("restoredUnsavedChanges");
        // blender_quit({ save: false }): Blender says the copy is unsaved, so its work is kept.
        yield* service.quit({ threadId, save: false });
        const ended = yield* service.threadState(threadId).pipe(
          Stream.filter((state) => state.status === "closed"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect("copies" in ended && ended.copies[0].recovery).toBe(true);

        const again = yield* blenderStart;
        expect(again).toMatchObject({ created: false, restoredUnsavedChanges: true });
        const args = NodeFS.readFileSync(argsLog, "utf8").split("\n");
        expect(args).toContain("--t3-recover");
        expect((yield* service.agentListener(threadId))?.state).toBe("ready");
        // A restored launch is granted like any agent launch: the session's first call reaches it.
        expect(
          yield* service.agentGrant({ threadId, role: "working", session: "session-1" }),
        ).toMatchObject({ _tag: "granted", port: Number(args[args.indexOf("--t3-mcp-port") + 1]) });
        yield* service.quit({ threadId, save: false });
      }).pipe(Effect.scoped),
  );

  it.effect("lets embedded scripts follow the user's setting only in full-access threads", () =>
    Effect.gen(function* () {
      expect(yield* launchArgs({ runtimeMode: "full-access" })).not.toContain("--disable-autoexec");
      for (const runtimeMode of ["approval-required", "auto-accept-edits", "auto"] as const) {
        expect(yield* launchArgs({ runtimeMode })).toContain("--disable-autoexec");
      }
      // Plan mode is read-only whatever the runtime mode.
      expect(yield* launchArgs({ runtimeMode: "full-access", interactionMode: "plan" })).toContain(
        "--disable-autoexec",
      );
    }).pipe(Effect.scoped),
  );

  it.effect(
    "a held quit leaves the agent its access to save what holds it, and the pane says why",
    () =>
      Effect.gen(function* () {
        const { service, controlLog } = yield* launch({}, { agentWorkingCopy: true }, "holdsQuit");
        expect((yield* service.agentListener(threadId))?.state).toBe("ready");
        const held = yield* service.quit({ threadId, save: false }).pipe(Effect.flip);
        expect(held.reason).toBe("unsavedImages");
        expect(
          (yield* service.agentGrant({ threadId, role: "working", session: "any" }))._tag,
        ).toBe("granted");
        expect(controlLog()).not.toContain("stopAgentListener");
        const notice = yield* service.threadState(threadId).pipe(
          Stream.filter((state) => state.status === "running" && state.quitHeld !== undefined),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(notice).toMatchObject({ status: "running", quitHeld: "images" });
        // Settings' Running Blenders says so too, so its Quit asks first.
        const [listed] = yield* service.runningPrograms.pipe(
          Stream.filter((list) => list[0]?.quitHeld !== undefined),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(listed?.quitHeld).toBe("images");
      }).pipe(Effect.scoped),
  );

  it.effect("gives a reopened working copy no agent access: it was the person's to reopen", () =>
    Effect.gen(function* () {
      const { service, lastArgs } = yield* launch({}, { agentWorkingCopy: true, edited: true });
      expect(lastArgs()).toContain("--t3-mcp-listen");
      yield* service.closeOnSettle({ threadId });
      yield* service.threadState(threadId).pipe(
        Stream.filter((state) => state.status === "closed"),
        Stream.runHead,
      );
      yield* service.reopen({ threadId, key: CUBE, restore: true });
      yield* service.threadState(threadId).pipe(
        Stream.filter((state) => state.status === "running"),
        Stream.runHead,
      );
      expect(lastArgs()).not.toContain("--t3-mcp-listen");
      expect((yield* service.agentListener(threadId, { wait: false }))?.state).toBe("off");
    }).pipe(Effect.scoped),
  );

  it.effect("closes the listener once Blender opens a file other than the working copy", () =>
    Effect.gen(function* () {
      const { service, controlLog } = yield* launch({}, undefined, "otherFile");
      // The stand-in exits when it hears the stop.
      yield* service.threadState(threadId).pipe(
        Stream.filter((state) => state.status === "stopped"),
        Stream.runHead,
      );
      expect(controlLog()).toContain("stopAgentListener");

      // Another file open from Blender's first report: no listener state is taken from it.
      const first = yield* launch({}, undefined, "otherFileFirst");
      expect(yield* first.service.agentListener(threadId)).toEqual({
        state: "off",
        ended: "otherFile",
        openFile: "/elsewhere/other.blend",
        mcpVersion: null,
      });
      yield* first.service.threadState(threadId).pipe(
        Stream.filter((state) => state.status === "stopped"),
        Stream.runHead,
      );
      // The grant waits for a snapshot of the launch file, which never came.
      expect(first.controlLog(), "nothing granted").not.toContain("grantAgentListener");
    }).pipe(Effect.scoped),
  );

  // The user's own Blender Lab, and T3's settings copy from a launch before it was kept out.
  const withBlenderLab =
    (unreadable = false) =>
    (dir: string) => {
      const mine = NodePath.join(dir, ".config/blender/5.3/extensions/lab_blender_org/mcp");
      NodeFS.mkdirSync(NodePath.join(mine, "tools"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(mine, "blender_manifest.toml"), 'version = "1.0.3"\n');
      NodeFS.writeFileSync(NodePath.join(mine, "__init__.py"), "# Blender Lab\n");
      NodeFS.writeFileSync(NodePath.join(mine, "tools", "execute.py"), "# tool\n");
      if (unreadable) NodeFS.chmodSync(NodePath.join(mine, "tools", "execute.py"), 0o000);
      const resources = NodePath.join(dir, "userdata/hosted-blender/user-resources");
      NodeFS.mkdirSync(NodePath.join(resources, "extensions/lab_blender_org/mcp"), {
        recursive: true,
      });
      NodeFS.mkdirSync(NodePath.join(resources, "config"));
      NodeFS.writeFileSync(NodePath.join(resources, "config", "kept.txt"), "kept");
    };
  const snapshotArg = (args: ReadonlyArray<string>) =>
    args.includes("--t3-mcp-snapshot") ? args[args.indexOf("--t3-mcp-snapshot") + 1] : undefined;

  it.effect("keeps Blender Lab out of the settings copy, behind T3's startup gate", () =>
    Effect.gen(function* () {
      let resources = "";
      const { service } = yield* launch({}, {}, undefined, (dir) => {
        withBlenderLab()(dir);
        resources = NodePath.join(dir, "userdata/hosted-blender/user-resources");
      });
      expect(NodeFS.existsSync(NodePath.join(resources, "extensions/lab_blender_org/mcp"))).toBe(
        false,
      );
      expect(NodeFS.readFileSync(NodePath.join(resources, "config", "kept.txt"), "utf8")).toBe(
        "kept",
      );
      expect(
        NodeFS.readFileSync(NodePath.join(resources, "scripts/startup/t3_hosted_gate.py"), "utf8"),
      ).toBe(HOSTED_STARTUP_GATE_SOURCE);
      yield* service.quit({ threadId, save: false });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "gives a granted launch a whole private snapshot of Blender Lab, and the pane none",
    () =>
      Effect.gen(function* () {
        const granted = yield* launch({}, undefined, undefined, withBlenderLab());
        const snapshot = snapshotArg(granted.args);
        expect(snapshot).toContain(NodePath.join("hosted-programs", "blender", "launches"));
        expect(
          NodeFS.readFileSync(NodePath.join(snapshot!, "mcp", "tools", "execute.py"), "utf8"),
        ).toBe("# tool\n");
        yield* granted.service.quit({ threadId, save: false });
        const pane = yield* launch({}, {}, undefined, withBlenderLab());
        expect(snapshotArg(pane.args), "the pane's launch").toBeUndefined();
        yield* pane.service.quit({ threadId, save: false });
        // None when Blender Lab can't be copied whole.
        const partial = yield* launch({}, undefined, undefined, withBlenderLab(true));
        expect(snapshotArg(partial.args), "a partial copy").toBeUndefined();
        yield* partial.service.quit({ threadId, save: false });
      }).pipe(Effect.scoped),
  );
});

/** Sends a byte to the loopback port and answers what comes back, or how it failed. */
const onLinux = HostProcess.Platform.defaultValue() === "linux";

/** Connects through a relay and stays connected, saying nothing, until the far end closes. */
const holdOpen = (port: number) =>
  Effect.callback<{ readonly closed: Promise<void> }>((resume) => {
    const socket = NodeNet.connect(port, "127.0.0.1");
    const closed = new Promise<void>((done) => socket.on("close", () => done()));
    socket.on("error", () => undefined);
    socket.on("connect", () => resume(Effect.succeed({ closed })));
  });

const ping = (port: number) =>
  Effect.callback<string>((resume) => {
    const socket = NodeNet.connect(port, "127.0.0.1");
    let answer = "";
    socket.on("connect", () => socket.write("x"));
    socket.on("data", (data) => {
      answer += data.toString();
    });
    socket.on("error", (error: NodeJS.ErrnoException) => resume(Effect.succeed(error.code ?? "")));
    socket.on("close", () => resume(Effect.succeed(answer)));
  });

/** A master relay of `threadId`'s has closed: that thread's access to the master has ended. */
const masterAccessEnded = (accessEnded: Queue.Queue<AccessEnd>, threadId: ThreadId) =>
  Queue.take(accessEnded).pipe(
    Effect.repeat({ until: (end) => end.threadId === threadId && end.role === "master" }),
  );

const masterHost = Effect.fn(function* (
  host: Pick<
    Host,
    | "masterPorts"
    | "beforeMasterPort"
    | "privatePorts"
    | "revocations"
    | "accessEnded"
    | "agentsAllowed"
    | "desktop"
    | "endedSessions"
    | "sessions"
    | "tcpTables"
    | "readinessChanges"
    | "beforeThreadLookup"
  > & {
    /** Blender reports `other.blend` open, beside `cube.blend`, from its first word. */
    readonly otherFileFirst?: boolean;
    /** What Blender reports; T3 hears it once the control connection is up. */
    readonly dirty?: boolean;
    /** Unsaved changes when T3 asks it to quit, whatever it last reported. */
    readonly unsaved?: boolean;
    /** Lays out the home folder before the service starts, as the user's own Blender Lab. */
    readonly home?: (dir: string) => void;
    /** Blender stays open when its agent's access ends, as the add-on does. */
    readonly stayOnStop?: boolean;
    /** Blender says its agent is acting as soon as it is granted access. */
    readonly acting?: boolean;
  } = {},
) {
  const dir = yield* tempDir("master");
  host.home?.(dir);
  const bin = fakeTools(dir);
  NodeFS.writeFileSync(NodePath.join(bin, "helper"), `#!${python}\n${ARGS_HELPER}`, {
    mode: 0o755,
  });
  const runtime = NodePath.join(dir, "run");
  NodeFS.mkdirSync(runtime);
  NodeFS.writeFileSync(NodePath.join(dir, "cube.blend"), "");
  NodeFS.writeFileSync(NodePath.join(dir, "other.blend"), "");
  const argsLog = NodePath.join(dir, "args.log");
  const layer = layerFor({
    env: {
      PATH: bin,
      XDG_RUNTIME_DIR: runtime,
      STANDIN_ARGS: argsLog,
      ...(host.otherFileFirst
        ? {
            STANDIN_AFTER: "otherFileFirst",
            STANDIN_OTHER: NodeFS.realpathSync(NodePath.join(dir, "other.blend")),
          }
        : {}),
      ...(host.dirty ? { STANDIN_DIRTY: "1" } : {}),
      ...(host.unsaved ? { STANDIN_UNSAVED: "1" } : {}),
      ...(host.stayOnStop ? { STANDIN_STAY_ON_STOP: "1" } : {}),
      ...(host.acting ? { STANDIN_AFTER: "acting" } : {}),
    },
    helper: NodePath.join(bin, "helper"),
    workspaceRoot: dir,
    baseDir: dir,
    ...host,
  });
  const { service, session } = yield* servicesFor(layer);
  const read = (suffix: string) =>
    NodeFS.existsSync(`${argsLog}${suffix}`)
      ? NodeFS.readFileSync(`${argsLog}${suffix}`, "utf8")
      : "";
  const masterStatus = (id: ThreadId, status: string) =>
    service.masterState(id).pipe(
      Stream.filter((state) => state.status === status),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  return {
    service,
    /** The thread's next agent session starting, or (null) its session ending. */
    session: (id: ThreadId, providerSessionId: string | null) =>
      session(id, providerSessionId, host.masterPorts?.get(id)),
    layer,
    dir,
    masterStatus,
    blendPath: NodeFS.realpathSync(NodePath.join(dir, "cube.blend")),
    launches: () => read(".launches").split("\n").length - 1,
    controlLog: () => read(".control"),
    args: () => read("").split("\n"),
  };
});

/** A viewer on the master, whose output says `stopped` once that Blender has quit. */
const watchMaster = Effect.fn(function* (
  service: HostedProgram.HostedProgram["Service"],
  id: ThreadId,
) {
  const attached = yield* service.attachViewer(id, { canOperate: false, role: "master" });
  assert(attached._tag === "attached");
  return Queue.take(attached.viewer.output).pipe(
    Effect.repeat({ until: (output) => output._tag === "stopped" }),
  );
});

liveShared("Master Blenders", (it) => {
  it.effect("is shared by the threads working on a master and quits when the last one leaves", () =>
    Effect.gen(function* () {
      // It reports unsaved changes, but has none by the time it is asked to quit.
      const host = yield* masterHost({ dirty: true });
      const { service } = host;
      expect(yield* firstMaster(service, threadId)).toEqual({ status: "none" });
      yield* service.openMaster({ threadId, relativePath: "cube.blend" });
      // Its control connection is up once Blender's report arrives.
      yield* service.masterState(threadId).pipe(
        Stream.filter((state) => state.status === "running" && state.dirty),
        Stream.runHead,
      );
      yield* service.openMaster({ threadId: otherThreadId, relativePath: "cube.blend" });
      expect(yield* host.masterStatus(otherThreadId, "running")).toEqual({
        profile: "blender",
        status: "running",
        relativePath: "cube.blend",
        dirty: true,
        openFile: { kind: "workspace", relativePath: "cube.blend" },
      });
      expect(host.launches()).toBe(1);
      // A master never shows as the thread's working Blender.
      expect(yield* firstState(service)).toEqual({ status: "stopped" });
      // A master serves threads of every mode, so its embedded scripts never run.
      expect(host.args()).toContain("--disable-autoexec");

      const stopped = yield* watchMaster(service, otherThreadId);
      yield* service.releaseMaster(threadId);
      expect((yield* firstMaster(service, otherThreadId)).status).toBe("running");
      yield* service.releaseMaster(otherThreadId);
      yield* stopped;
      expect(yield* firstMaster(service, otherThreadId)).toEqual({ status: "none" });
      expect(masterCopyIn(host.dir, host.blendPath), "a clean quit keeps nothing").toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("runs only while its pane shows it or an agent copies back through it", () =>
    Effect.gen(function* () {
      const revoked = yield* Queue.unbounded<HostedBlenderAgents.HostedBlenderRevocation | null>();
      // It reports unsaved changes, but has none by the time it is asked to quit.
      const host = yield* masterHost({ revocations: Stream.fromQueue(revoked), dirty: true });
      const { service } = host;
      const status = () => firstMaster(service, threadId).pipe(Effect.map((state) => state.status));
      // Its control connection is up once Blender's report arrives.
      const reported = service.masterState(threadId).pipe(
        Stream.filter((state) => state.status === "running" && state.dirty),
        Stream.runHead,
      );
      // An agent's copy-back joins only a master a Blender has open: with none it starts nothing,
      // and the thread's master stays as it was.
      const unopened = yield* service
        .openMaster(
          { threadId, relativePath: "cube.blend" },
          { agentSession: "session-1", joinOnly: true },
        )
        .pipe(Effect.flip);
      expect(unopened.reason).toBe("notRunning");
      expect(yield* firstMaster(service, threadId)).toEqual({ status: "none" });
      expect(host.launches()).toBe(0);
      // An agent's copy-back opens it, and closing ends it: nothing else holds it.
      yield* service.openMaster(
        { threadId, relativePath: "cube.blend" },
        { agentSession: "session-1" },
      );
      yield* reported;
      let stopped = yield* watchMaster(service, threadId);
      expect(yield* service.closeMaster(threadId, { agentSession: "session-1" })).toBe("closed");
      yield* stopped;
      // Still the thread's master, which the Master side offers again.
      expect(yield* status()).toBe("notOpen");

      // Shown in the pane, it outlives the agent's copy-back, which joins it.
      yield* service.openMaster({ threadId, relativePath: "cube.blend" });
      yield* reported;
      yield* service.openMaster(
        { threadId, relativePath: "cube.blend" },
        { agentSession: "session-1", joinOnly: true },
      );
      expect(yield* service.closeMaster(threadId, { agentSession: "session-1" })).toBe("shown");
      expect(yield* status()).toBe("running");

      // Switched away from mid copy-back, it stays the agent's until its session ends.
      yield* service.openMaster(
        { threadId, relativePath: "cube.blend" },
        { agentSession: "session-2" },
      );
      yield* service.quit({ threadId, save: false, role: "master" });
      expect(yield* status()).toBe("running");
      stopped = yield* watchMaster(service, threadId);
      yield* Queue.offer(revoked, { threadId, session: "session-2" });
      yield* stopped;
      expect(yield* status()).toBe("notOpen");
      expect(host.launches()).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "N8: a master blender_start only knows starts nothing, joins no other thread's master Blender, and settles into nothing",
    () =>
      Effect.gen(function* () {
        const host = yield* masterHost();
        const { service } = host;
        yield* service.knowMaster({ threadId, relativePath: "cube.blend" });
        // The Master side offers Open in T3 Code; no Blender started for it.
        expect(yield* firstMaster(service, threadId)).toEqual({
          profile: "blender",
          status: "notOpen",
          relativePath: "cube.blend",
          desktop: null,
          desktopDirty: false,
        });
        expect(host.launches()).toBe(0);
        // Another thread's master Blender on the same file is not this thread's to keep.
        yield* service.openMaster({ threadId: otherThreadId, relativePath: "cube.blend" });
        yield* host.masterStatus(otherThreadId, "running");
        expect((yield* firstMaster(service, threadId)).status).toBe("notOpen");
        // Known is not chosen: no relay, so the thread's blender-master calls start nothing.
        expect(
          yield* service.agentGrant({ threadId, role: "master", session: "session-1" }),
        ).toMatchObject({ _tag: "none", relativePath: null });
        const stopped = yield* watchMaster(service, otherThreadId);
        yield* service.releaseMaster(otherThreadId);
        yield* stopped;
        // Settled, it was only ever known: nothing starts, and nothing is kept.
        yield* service.closeOnSettle({ threadId });
        yield* service.releaseMaster(threadId);
        expect(yield* firstMaster(service, threadId)).toEqual({ status: "none" });
        expect(host.launches()).toBe(1);

        // Open in T3 Code on the Master side, as the preview button and the pane's card do,
        // chooses it and joins the running master Blender.
        yield* service.knowMaster({ threadId, relativePath: "cube.blend" });
        yield* service.openMaster({ threadId: otherThreadId, relativePath: "cube.blend" });
        yield* host.masterStatus(otherThreadId, "running");
        yield* service.reopenMaster(threadId);
        expect((yield* host.masterStatus(threadId, "running")).status).toBe("running");
        expect(host.launches(), "joined, not started").toBe(2);
        // Chosen now, it keeps the master Blender open after the other thread leaves.
        yield* service.releaseMaster(otherThreadId);
        expect((yield* firstMaster(service, threadId)).status, "chosen").toBe("running");
        const left = yield* watchMaster(service, threadId);
        yield* service.releaseMaster(threadId);
        yield* left;
      }).pipe(Effect.scoped),
  );

  it.effect(
    "counts the pane as showing the master only once it opened, and once chosen while an agent's runs",
    () =>
      Effect.gen(function* () {
        // It reports unsaved changes, but has none by the time it is asked to quit.
        const host = yield* masterHost({ dirty: true });
        const { service } = host;
        const reported = service.masterState(threadId).pipe(
          Stream.filter((state) => state.status === "running" && state.dirty),
          Stream.runHead,
        );
        const agent = { agentSession: "session-1" };
        // Refused, as for memory: the pane isn't showing a master, so it holds nothing later.
        const refused = yield* service
          .openMaster(
            { threadId, relativePath: "cube.blend" },
            { authorize: Effect.fail(new HostedBlenderError({ reason: "notEnoughMemory" })) },
          )
          .pipe(Effect.flip);
        expect(refused.reason).toBe("notEnoughMemory");
        yield* service.openMaster({ threadId, relativePath: "cube.blend" }, agent);
        yield* reported;
        let stopped = yield* watchMaster(service, threadId);
        expect(yield* service.closeMaster(threadId, agent)).toBe("closed");
        yield* stopped;
        // Switching back to the working copy with nothing running releases it, never an error.
        yield* service.quit({ threadId, save: false, role: "master" }, { profile: "blender" });

        // Choosing the Master side while an agent's copy-back runs it shows it from then on.
        yield* service.openMaster({ threadId, relativePath: "cube.blend" }, agent);
        yield* reported;
        yield* service.openMaster({ threadId, relativePath: "cube.blend" });
        expect(yield* service.closeMaster(threadId, agent)).toBe("shown");
        expect((yield* firstMaster(service, threadId)).status).toBe("running");
        expect(host.launches()).toBe(2);
        stopped = yield* watchMaster(service, threadId);
        yield* service.quit({ threadId, save: false, role: "master" });
        yield* stopped;
      }).pipe(Effect.scoped),
  );

  it.effect("never keeps a master the pane left while its open waited to start", () =>
    Effect.gen(function* () {
      // It reports unsaved changes, but has none by the time it is asked to quit.
      const host = yield* masterHost({ dirty: true });
      const { service } = host;
      const waiting = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      // Held at its prelaunch authorization, as an open waits on memory or the desktop probe.
      const opening = yield* service
        .openMaster(
          { threadId, relativePath: "cube.blend" },
          {
            authorize: Deferred.succeed(waiting, undefined).pipe(
              Effect.andThen(Deferred.await(gate)),
            ),
          },
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(waiting);
      // The pane switches back to the working copy meanwhile: nothing runs yet to quit.
      yield* service.quit({ threadId, save: false, role: "master" }, { profile: "blender" });
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(opening);
      // What the open started goes again, and the pane holds nothing for a later copy-back.
      yield* service.masterState(threadId).pipe(
        Stream.filter((state) => state.status === "notOpen"),
        Stream.runHead,
      );
      expect(host.launches()).toBe(1);
      const agent = { agentSession: "session-1" };
      yield* service.openMaster({ threadId, relativePath: "cube.blend" }, agent);
      yield* service.masterState(threadId).pipe(
        Stream.filter((state) => state.status === "running" && state.dirty),
        Stream.runHead,
      );
      const stopped = yield* watchMaster(service, threadId);
      expect(yield* service.closeMaster(threadId, agent)).toBe("closed");
      yield* stopped;
    }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps an agent's access when its close finds unsaved changes, to save and close again",
    () =>
      Effect.gen(function* () {
        const net = yield* NetService.NetService;
        const host = yield* masterHost({
          masterPorts: new Map([[threadId, yield* net.reserveLoopbackPort()]]),
          unsaved: true,
          stayOnStop: true,
        });
        const { service } = host;
        yield* service.openMaster(
          { threadId, relativePath: "cube.blend" },
          { agentSession: "session-1" },
        );
        expect((yield* service.agentListener(threadId, { role: "master" }))?.state).toBe("ready");
        expect(yield* service.closeMaster(threadId, { agentSession: "session-1" })).toBe("unsaved");
        expect((yield* firstMaster(service, threadId)).status).toBe("running");
        expect(
          (yield* service.agentGrant({ threadId, role: "master", session: "session-1" }))._tag,
          "its relay still reaches the master",
        ).toBe("granted");
      }).pipe(Effect.scoped, Effect.provide(NetService.layer)),
  );

  it.effect("stays open with unsaved changes after the last thread leaves", () =>
    Effect.gen(function* () {
      const net = yield* NetService.NetService;
      const switches = yield* Queue.unbounded<HostedBlenderSetup.HostedBlenderReadiness>();
      // Reported clean, then edited before T3 asks it to quit: only Blender itself can say.
      const host = yield* masterHost({
        masterPorts: new Map([[threadId, yield* net.reserveLoopbackPort()]]),
        unsaved: true,
        stayOnStop: true,
        readinessChanges: Stream.fromQueue(switches),
      });
      const { service } = host;
      yield* service.openMaster(
        { threadId, relativePath: "cube.blend" },
        { agentSession: "session-1" },
      );
      // Ready only once the control connection carried the grant.
      expect((yield* service.agentListener(threadId, { role: "master" }))?.state).toBe("ready");
      expect(yield* firstMaster(service, threadId)).toMatchObject({
        status: "running",
        dirty: false,
      });
      yield* service.releaseMaster(threadId);
      expect(host.controlLog(), "asks Blender, not its last report").toContain("quitIfClean");
      // Still the thread's to see and quit, so nothing is lost or left running unseen.
      expect((yield* firstMaster(service, threadId)).status).toBe("running");
      yield* service.openMaster({ threadId, relativePath: "cube.blend" });
      expect(host.launches()).toBe(1);
      // Nor does the thread switch to another master, leaving it where no thread can reach it.
      const refused = yield* service
        .openMaster({ threadId, relativePath: "other.blend" })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("masterUnsaved");
      expect(yield* firstMaster(service, threadId)).toMatchObject({ relativePath: "cube.blend" });
      // A refusal records nothing: a later close still keeps its copy.
      yield* Queue.offer(switches, { status: "notSetUp", missing: ["enabled"] });
      yield* host.masterStatus(threadId, "closed");
      expect(masterCopyIn(host.dir, host.blendPath)?.contents).toMatch(/^quit copy /);
    }).pipe(Effect.scoped, Effect.provide(NetService.layer)),
  );

  it.effect(
    "locks viewers out from the moment Blender says the agent acts, while the master's relays are still being set up",
    () =>
      Effect.gen(function* () {
        const net = yield* NetService.NetService;
        const relaying = yield* Deferred.make<void>();
        const relayed = yield* Deferred.make<void>();
        const host = yield* masterHost({
          masterPorts: new Map([[threadId, yield* net.reserveLoopbackPort()]]),
          acting: true,
          // The report saying the agent acts waits here, behind its relay bookkeeping.
          beforeMasterPort: () =>
            Deferred.succeed(relaying, undefined).pipe(Effect.andThen(Deferred.await(relayed))),
        });
        const { service } = host;
        const opening = yield* service
          .openMaster({ threadId, relativePath: "cube.blend" }, { agentSession: "session-1" })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(relaying);
        const attached = yield* service.attachViewer(threadId, {
          canOperate: true,
          role: "master",
        });
        assert(attached._tag === "attached");
        const viewer = attached.viewer;
        expect(yield* controller(viewer)).toBe("unclaimed");
        yield* viewer.input({ type: "takeControl", takeOver: false });
        const answered = yield* controller(viewer);
        // What panes see says so at the same time, so none offers control the server refuses.
        const published = yield* service
          .masterState(threadId)
          .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
        // The report goes on before anything is checked, so a failure never leaves it stuck.
        yield* Deferred.succeed(relayed, undefined);
        yield* Fiber.join(opening);
        expect(answered, "refused while the report waits").toBe("unclaimed");
        expect(published, "published while the report waits").toMatchObject({
          status: "running",
          agentActing: true,
        });
      }).pipe(Effect.scoped, Effect.provide(NetService.layer)),
  );

  it.effect("never shares its file with a working Blender", () =>
    Effect.gen(function* () {
      const { service, dir } = yield* masterHost();
      NodeFS.linkSync(NodePath.join(dir, "cube.blend"), NodePath.join(dir, "linked.blend"));
      yield* service.open({ threadId, relativePath: "cube.blend", workingCopy: false });
      const refused = yield* service
        .openMaster({ threadId: otherThreadId, relativePath: "cube.blend" })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("openInAnotherThread");
      // A hard link to the open file is that file.
      const linked = yield* service
        .openMaster({ threadId: otherThreadId, relativePath: "linked.blend" })
        .pipe(Effect.flip);
      expect(linked.reason, "a hard link").toBe("openInAnotherThread");
      yield* service.quit({ threadId, save: false });
      yield* service.threadState(threadId).pipe(
        Stream.filter((state) => state.status === "stopped"),
        Stream.runHead,
      );

      yield* service.openMaster({ threadId, relativePath: "cube.blend" });
      const working = yield* service
        .open({ threadId: otherThreadId, relativePath: "cube.blend", workingCopy: false })
        .pipe(Effect.flip);
      expect(working.reason).toBe("openInAnotherThread");
      yield* service.quit({ threadId, save: false, role: "master" });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "reaches each agent thread only through its own port, closing one when its access ends",
    () =>
      Effect.gen(function* () {
        const net = yield* NetService.NetService;
        const ports = new Map([
          [threadId, yield* net.reserveLoopbackPort()],
          [otherThreadId, yield* net.reserveLoopbackPort()],
        ]);
        const revoked =
          yield* Queue.unbounded<HostedBlenderAgents.HostedBlenderRevocation | null>();
        const accessEnded = yield* Queue.unbounded<AccessEnd>();
        const privatePorts: Array<number> = [];
        const host = yield* masterHost({
          masterPorts: ports,
          revocations: Stream.fromQueue(revoked),
          accessEnded,
          privatePorts,
        });
        const { service } = host;
        // Opened from the pane first: no agent, so nothing listens yet.
        yield* service.openMaster({ threadId, relativePath: "cube.blend" });
        expect(
          (yield* service.agentListener(threadId, { role: "master", wait: false }))?.state,
        ).not.toBe("ready");
        yield* service.openMaster(
          { threadId, relativePath: "cube.blend" },
          { agentSession: "session-1" },
        );
        yield* service.openMaster(
          { threadId: otherThreadId, relativePath: "cube.blend" },
          { agentSession: "session-1" },
        );
        expect((yield* service.agentListener(threadId, { role: "master" }))?.state).toBe("ready");
        expect((yield* service.agentListener(otherThreadId, { role: "master" }))?.state).toBe(
          "ready",
        );
        // Blender Lab listens on a private port from the threads' registry, never on either
        // thread's.
        const own = Number(host.args()[host.args().indexOf("--t3-mcp-port") + 1]);
        expect(privatePorts).toEqual([own]);
        expect([...ports.values()]).not.toContain(own);
        expect(yield* ping(ports.get(threadId)!)).toBe("pong");
        expect(yield* ping(ports.get(otherThreadId)!)).toBe("pong");
        expect(host.controlLog().match(/grantAgentListener/g)).toHaveLength(1);

        yield* Queue.offer(revoked, { threadId: threadId, session: undefined });
        yield* masterAccessEnded(accessEnded, threadId);
        expect(yield* service.agentListener(threadId, { role: "master" })).toMatchObject({
          state: "off",
          ended: "revoked",
        });
        expect(yield* ping(ports.get(threadId)!)).toBe("ECONNREFUSED");
        expect(yield* ping(ports.get(otherThreadId)!)).toBe("pong");
        // Asked again for a session that has since ended, it never listens for that thread.
        yield* service.openMaster(
          { threadId, relativePath: "cube.blend" },
          { agentSession: "session-1" },
        );
        expect(
          (yield* service.agentListener(threadId, { role: "master", wait: false }))?.state,
          "an ended session",
        ).not.toBe("ready");
        expect(yield* ping(ports.get(threadId)!)).toBe("ECONNREFUSED");

        // Switched off for every thread: the master's own listener closes too.
        const stopped = yield* watchMaster(service, otherThreadId);
        yield* Queue.offer(revoked, null);
        yield* stopped;
        expect(host.controlLog()).toContain("stopAgentListener");
        expect(yield* ping(ports.get(otherThreadId)!)).toBe("ECONNREFUSED");
      }).pipe(Effect.scoped, Effect.provide(NetService.layer)),
  );

  it.effect(
    "keeps a master's grant for its launch, each agent session reaching it by its own relay",
    () =>
      Effect.gen(function* () {
        const net = yield* NetService.NetService;
        const ports = new Map([
          [threadId, yield* net.reserveLoopbackPort()],
          [otherThreadId, yield* net.reserveLoopbackPort()],
        ]);
        const revoked =
          yield* Queue.unbounded<HostedBlenderAgents.HostedBlenderRevocation | null>();
        const accessEnded = yield* Queue.unbounded<AccessEnd>();
        let installed = "";
        const host = yield* masterHost({
          masterPorts: ports,
          revocations: Stream.fromQueue(revoked),
          accessEnded,
          home: (dir) => {
            installed = NodePath.join(dir, ".config/blender/5.3/extensions/lab_blender_org/mcp");
            NodeFS.mkdirSync(installed, { recursive: true });
            NodeFS.writeFileSync(
              NodePath.join(installed, "blender_manifest.toml"),
              'version = "1.0.3"\n',
            );
            NodeFS.writeFileSync(NodePath.join(installed, "__init__.py"), "# 1.0.3\n");
          },
        });
        const { service } = host;
        const offWhen = (id: ThreadId) =>
          masterAccessEnded(accessEnded, id).pipe(
            Effect.andThen(service.agentListener(id, { role: "master" })),
            Effect.map((report) => expect(report?.state).toBe("off")),
          );
        const join = (id: ThreadId, session: string) =>
          Effect.gen(function* () {
            yield* host.session(id, session);
            yield* service.openMaster(
              { threadId: id, relativePath: "cube.blend" },
              { agentSession: session },
            );
            expect((yield* service.agentListener(id, { role: "master" }))?.state).toBe("ready");
          });
        // The person shows it in the thread's pane, so it outlives every agent session below.
        yield* service.openMaster({ threadId, relativePath: "cube.blend" });
        yield* join(threadId, "session-1");
        expect(yield* ping(ports.get(threadId)!)).toBe("pong");
        // Blender Lab loads from a snapshot taken for this launch.
        const snapshot = host.args()[host.args().indexOf("--t3-mcp-snapshot") + 1]!;
        const snapshotted = () =>
          NodeFS.readFileSync(NodePath.join(snapshot, "mcp", "__init__.py"), "utf8");
        expect(snapshotted()).toBe("# 1.0.3\n");

        // The thread's only agent session ends: no agent thread is left, and no relay listens.
        yield* Queue.offer(revoked, { threadId, session: "session-1" });
        yield* offWhen(threadId);
        expect(yield* ping(ports.get(threadId)!)).toBe("ECONNREFUSED");
        expect(yield* ping(ports.get(otherThreadId)!)).toBe("ECONNREFUSED");

        // The same thread's next session reaches the running master through a fresh relay.
        yield* join(threadId, "session-2");
        expect(yield* ping(ports.get(threadId)!)).toBe("pong");

        // So does a second thread arriving after the first one's access ended, though the
        // user updated Blender Lab meanwhile: the launch's snapshot is never retaken.
        yield* Queue.offer(revoked, { threadId, session: "session-2" });
        yield* offWhen(threadId);
        NodeFS.writeFileSync(NodePath.join(installed, "__init__.py"), "# newer\n");
        yield* join(otherThreadId, "session-1");
        expect(yield* ping(ports.get(otherThreadId)!)).toBe("pong");
        expect(snapshotted(), "one snapshot per launch").toBe("# 1.0.3\n");

        // A relay serves only the session it was opened for, and a revocation ends only what
        // that session was granted: one for a session replaced before this one ends nothing.
        yield* join(threadId, "session-3");
        yield* Queue.clear(accessEnded);
        const relay = yield* service.agentGrant({
          threadId: otherThreadId,
          role: "master",
          session: "session-1",
        });
        expect(relay).toMatchObject({ _tag: "granted", port: ports.get(otherThreadId) });
        expect(
          (yield* service.agentGrant({ threadId, role: "master", session: "session-9" }))._tag,
          "another session",
        ).toBe("none");
        yield* Queue.offer(revoked, { threadId, session: "session-0" });
        yield* Queue.offer(revoked, { threadId: otherThreadId, session: "session-1" });
        // Its relay's closing stops that session's Blender Lab server too, and no other.
        expect(yield* Queue.take(accessEnded)).toEqual({
          threadId: otherThreadId,
          role: "master",
          grant: relay._tag === "granted" ? relay.grant : "",
        });
        expect((yield* service.agentListener(otherThreadId, { role: "master" }))?.state).toBe(
          "off",
        );
        expect(yield* ping(ports.get(threadId)!), "an older session's revocation").toBe("pong");
        expect(yield* ping(ports.get(otherThreadId)!)).toBe("ECONNREFUSED");
        expect(yield* Queue.size(accessEnded)).toBe(0);

        // A session that is no longer the one that asked loses its relay at the next change.
        yield* host.session(threadId, null);
        yield* join(otherThreadId, "session-2");
        expect(yield* ping(ports.get(threadId)!), "a replaced session's relay").toBe(
          "ECONNREFUSED",
        );
        expect(yield* ping(ports.get(otherThreadId)!)).toBe("pong");

        // A connection still open on a replaced session closes once its revocation arrives,
        // though the new session's grant came first.
        yield* join(threadId, "session-4");
        const old = yield* holdOpen(ports.get(threadId)!);
        yield* join(threadId, "session-5");
        yield* Queue.offer(revoked, { threadId, session: "session-4" });
        yield* Effect.promise(() => old.closed);
        expect(yield* ping(ports.get(threadId)!)).toBe("pong");

        // One grant for the launch, never ended by a thread leaving.
        expect(host.controlLog().match(/grantAgentListener/g)).toHaveLength(1);
        expect(host.controlLog()).not.toContain("stopAgentListener");
        expect(host.launches()).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(NetService.layer)),
  );

  // The relay checks its clients against the kernel's own tables, which only Linux has.
  it.effect.skipIf(!onLinux)(
    "relays only this OS account's connections to the master, as Blender's add-on checks them",
    () =>
      Effect.gen(function* () {
        const net = yield* NetService.NetService;
        const ports = new Map([
          [threadId, yield* net.reserveLoopbackPort()],
          [otherThreadId, yield* net.reserveLoopbackPort()],
        ]);
        // This account's own connection, read from the real tables, passes.
        const owner = yield* masterHost({ masterPorts: ports });
        yield* owner.service.openMaster(
          { threadId, relativePath: "cube.blend" },
          { agentSession: "session-1" },
        );
        expect((yield* owner.service.agentListener(threadId, { role: "master" }))?.state).toBe(
          "ready",
        );
        expect(yield* ping(ports.get(threadId)!)).toBe("pong");

        // Tables that don't show the client as this account: the relay closes it unanswered.
        const dir = yield* tempDir("tcp");
        const empty = NodePath.join(dir, "tcp");
        NodeFS.writeFileSync(empty, "  sl  local_address rem_address   st\n");
        const strangerPort = yield* net.reserveLoopbackPort();
        const stranger = yield* masterHost({
          masterPorts: new Map([[otherThreadId, strangerPort]]),
          tcpTables: [empty],
        });
        yield* stranger.service.openMaster(
          { threadId: otherThreadId, relativePath: "cube.blend" },
          { agentSession: "session-1" },
        );
        expect(
          (yield* stranger.service.agentListener(otherThreadId, { role: "master" }))?.state,
        ).toBe("ready");
        expect(["", "ECONNRESET"]).toContain(yield* ping(strangerPort));
      }).pipe(Effect.scoped, Effect.provide(NetService.layer)),
  );

  it.effect("never listens for agents while agents aren't allowed", () =>
    Effect.gen(function* () {
      const host = yield* masterHost({ agentsAllowed: false });
      yield* host.service.openMaster(
        { threadId, relativePath: "cube.blend" },
        { agentSession: "session-1" },
      );
      expect(host.args()).not.toContain("--t3-mcp-listen");
      expect((yield* host.service.agentListener(threadId, { role: "master" }))?.state).toBe("off");
      yield* host.service.quit({ threadId, save: false, role: "master" });
    }).pipe(Effect.scoped),
  );

  it.effect("shows only to the threads using it", () =>
    Effect.gen(function* () {
      const { service, masterStatus } = yield* masterHost();
      yield* service.openMaster({ threadId, relativePath: "cube.blend" });
      yield* masterStatus(threadId, "running");
      expect(
        (yield* service.attachViewer(otherThreadId, { canOperate: false, role: "master" }))._tag,
      ).toBe("stopped");
      expect((yield* service.attachViewer(threadId, { canOperate: false }))._tag).toBe("stopped");
      yield* service.quit({ threadId, save: false, role: "master" });
      expect((yield* masterStatus(threadId, "notOpen")).status).toBe("notOpen");
    }).pipe(Effect.scoped),
  );
});

const firstMaster = (
  service: HostedProgram.HostedProgram["Service"],
  id: ThreadId,
  profile?: HostedProgramProfileId,
) => service.masterState(id, profile).pipe(Stream.runHead, Effect.map(Option.getOrThrow));

/** A desktop Blender with `file` open (or nothing), recording what T3 asks of it. */
const fakeDesktop = (initial: DesktopBlender.DesktopBlenderProbe, quits = true) => {
  let probe = initial;
  const saved: Array<string> = [];
  const service = DesktopBlender.DesktopBlender.of({
    probe: Effect.sync(() => probe),
    saveAndQuit: (file) =>
      Effect.gen(function* () {
        if (probe._tag !== "open") {
          return yield* new DesktopBlender.DesktopBlenderError({ reason: "unreachable" });
        }
        saved.push(file);
        if (!quits) return yield* new DesktopBlender.DesktopBlenderError({ reason: "didNotQuit" });
        probe = { _tag: "none" };
      }),
  });
  return {
    service,
    saved,
    /** What the desktop Blender has open from now on. */
    set: (next: DesktopBlender.DesktopBlenderProbe) => {
      probe = next;
    },
  };
};

const desktopHost = Effect.fn(function* (
  desktopFor: (blendPath: string) => ReturnType<typeof fakeDesktop>,
  host: Pick<Host, "masterPorts" | "revocations" | "endedSessions" | "threadSettled"> = {},
) {
  const dir = yield* tempDir("move");
  const bin = fakeTools(dir);
  NodeFS.writeFileSync(NodePath.join(bin, "helper"), `#!${python}\n${ARGS_HELPER}`, {
    mode: 0o755,
  });
  const runtime = NodePath.join(dir, "run");
  NodeFS.mkdirSync(runtime);
  NodeFS.writeFileSync(NodePath.join(dir, "cube.blend"), "");
  NodeFS.writeFileSync(NodePath.join(dir, "other.blend"), "");
  // Another name for cube.blend, as a desktop Blender may have it open under.
  NodeFS.linkSync(NodePath.join(dir, "cube.blend"), NodePath.join(dir, "alias.blend"));
  // And a symlink to it, whose own entry is what Blender replaces when it saves.
  NodeFS.symlinkSync(NodePath.join(dir, "cube.blend"), NodePath.join(dir, "linked.blend"));
  const argsLog = NodePath.join(dir, "args.log");
  const desktop = desktopFor(NodeFS.realpathSync(NodePath.join(dir, "cube.blend")));
  const service = yield* serviceFor(
    layerFor({
      env: { PATH: bin, XDG_RUNTIME_DIR: runtime, STANDIN_ARGS: argsLog },
      helper: NodePath.join(bin, "helper"),
      workspaceRoot: dir,
      baseDir: dir,
      desktop: desktop.service,
      ...host,
    }),
  );
  return {
    service,
    desktop,
    dir: NodeFS.realpathSync(dir),
    launched: () => NodeFS.existsSync(argsLog),
    launches: () =>
      NodeFS.existsSync(`${argsLog}.launches`)
        ? NodeFS.readFileSync(`${argsLog}.launches`, "utf8").split("\n").length - 1
        : 0,
  };
});

/** The master's one copy of cube.blend, under the master owner, and what it holds. */
const masterCopyIn = (dir: string, blendPath: string) =>
  recoveryOf(
    NodePath.join(dir, "userdata", "hosted-programs", "blender"),
    `outside:${blendPath}`,
    "t3:master",
  );

liveShared("Master Blenders' endings", (it) => {
  it.effect("a copy-back never replaces a master the desktop Blender opened while it merged", () =>
    Effect.gen(function* () {
      // An active thread: quitting its Blender leaves its copy in the project.
      const host = yield* desktopHost(() => fakeDesktop({ _tag: "none" }), {
        threadSettled: false,
      });
      const { service, desktop, dir } = host;
      const master = NodePath.join(dir, "cube.blend");
      NodeFS.writeFileSync(master, "master\n");
      const awaitState = yield* statesOf(service, threadId);
      yield* service.open({ threadId, relativePath: "cube.blend" });
      yield* awaitState((state) => state.status === "running");
      yield* service.quit({ threadId, save: false, discard: true });
      yield* awaitState((state) => state.status !== "running" && state.status !== "starting");
      // Another thread copied back since: only a merge, once agreed, replaces the master now.
      NodeFS.writeFileSync(`${master}.theirs`, "master\n");
      NodeFS.renameSync(`${master}.theirs`, master);
      const changed = yield* service.copyBack({ threadId }, { merge: () => Effect.void });
      assert(changed.status === "masterChanged");
      const refused = yield* service
        .copyBack(
          { threadId, masterRevision: changed.masterRevision },
          {
            merge: ({ out }) =>
              Effect.sync(() => {
                // The person opens the master in their desktop Blender as the merge runs.
                desktop.set({ _tag: "open", filepath: master, dirty: false });
                NodeFS.writeFileSync(out, "merged\n");
              }),
          },
        )
        .pipe(Effect.flip);
      expect(refused.reason).toBe("masterOpen");
      expect(NodeFS.readFileSync(master, "utf8")).toBe("master\n");

      // Or as the rename is about to happen, after everything else it waits on.
      desktop.set({ _tag: "none" });
      const late = yield* service
        .copyBack(
          { threadId, masterRevision: changed.masterRevision },
          {
            merge: ({ out }) => Effect.sync(() => NodeFS.writeFileSync(out, "merged\n")),
            onPhase: ({ phase }) =>
              Effect.sync(() => {
                if (phase === "installing") {
                  desktop.set({ _tag: "open", filepath: master, dirty: false });
                }
              }),
          },
        )
        .pipe(Effect.flip);
      expect(late.reason).toBe("masterOpen");
      expect(NodeFS.readFileSync(master, "utf8")).toBe("master\n");

      // Refused there, no backup it would have kept replaces or joins the person's own.
      NodeFS.writeFileSync(`${master}1`, "an older version\n");
      const files = NodeFS.readdirSync(dir).toSorted();
      for (const backup of ["previous", "timestamped"] as const) {
        desktop.set({ _tag: "none" });
        const refusedWithBackup = yield* service
          .copyBack(
            { threadId, masterRevision: changed.masterRevision },
            {
              backup,
              merge: ({ out }) => Effect.sync(() => NodeFS.writeFileSync(out, "merged\n")),
              onPhase: ({ phase }) =>
                Effect.sync(() => {
                  if (phase === "installing") {
                    desktop.set({ _tag: "open", filepath: master, dirty: false });
                  }
                }),
            },
          )
          .pipe(Effect.flip);
        expect(refusedWithBackup.reason).toBe("masterOpen");
        expect(NodeFS.readFileSync(master, "utf8")).toBe("master\n");
        expect(NodeFS.readFileSync(`${master}1`, "utf8")).toBe("an older version\n");
        expect(NodeFS.readdirSync(dir).toSorted()).toEqual(files);
      }

      // Opened while the backup is copied, as a large master's copy takes a while: refused too.
      desktop.set({ _tag: "none" });
      const whileCopying = yield* service
        .copyBack(
          { threadId, masterRevision: changed.masterRevision },
          {
            backup: "previous",
            merge: ({ out }) => Effect.sync(() => NodeFS.writeFileSync(out, "merged\n")),
          },
        )
        .pipe(
          Effect.provideService(
            AfterBackupCopy,
            Effect.sync(() => desktop.set({ _tag: "open", filepath: master, dirty: false })),
          ),
          Effect.flip,
        );
      expect(whileCopying.reason).toBe("masterOpen");
      expect(NodeFS.readFileSync(master, "utf8")).toBe("master\n");
      expect(NodeFS.readFileSync(`${master}1`, "utf8")).toBe("an older version\n");
      expect(NodeFS.readdirSync(dir).toSorted()).toEqual(files);
    }).pipe(Effect.scoped),
  );

  const openRunning = Effect.fn(function* (
    service: HostedProgram.HostedProgram["Service"],
    id: ThreadId,
  ) {
    yield* service.openMaster({ threadId: id, relativePath: "cube.blend" });
    // Its control connection is up once Blender's report arrives.
    yield* service.masterState(id).pipe(
      Stream.filter((state) => state.status === "running" && state.dirty),
      Stream.runHead,
    );
  });

  it.effect(
    "switching off closes a master into one copy, which every thread sees on its Master side, and a restart keeps",
    () =>
      Effect.gen(function* () {
        const switches = yield* Queue.unbounded<HostedBlenderSetup.HostedBlenderReadiness>();
        const host = yield* masterHost({
          stayOnStop: true,
          dirty: true,
          readinessChanges: Stream.fromQueue(switches),
        });
        const { service, blendPath, dir } = host;
        yield* openRunning(service, threadId);
        yield* service.openMaster({ threadId: otherThreadId, relativePath: "cube.blend" });
        yield* Queue.offer(switches, { status: "notSetUp", missing: ["enabled"] });
        // Never saved over the user's file: Blender quit without saving, into its copy.
        const closed = yield* host.masterStatus(threadId, "closed");
        expect(closed).toMatchObject({
          relativePath: "cube.blend",
          copies: [{ kind: "closed", recovery: true, file: { relativePath: "cube.blend" } }],
        });
        expect(yield* host.masterStatus(otherThreadId, "closed")).toEqual(closed);
        expect(masterCopyIn(dir, blendPath)?.contents).toMatch(/^quit copy /);
        // One copy, kept once: neither thread holds one of its own.
        expect(recoveryOf(NodePath.join(dir, "userdata", "hosted-programs", "blender"))).toBeNull();
        // The working side lists only working files' copies.
        expect(yield* service.keptCopies(threadId)).toEqual([]);

        // After a restart, opening the master shows its card first, for any thread.
        const next = yield* serviceFor(host.layer);
        const refused = yield* next
          .openMaster({ threadId: otherThreadId, relativePath: "cube.blend" })
          .pipe(Effect.flip);
        expect(refused.reason).toBe("recoveryPending");
        expect((yield* firstMaster(next, otherThreadId)).status).toBe("closed");

        // Reopen restores the copy in a master Blender, which other threads then join.
        const key = "copies" in closed ? closed.copies[0].key : "";
        yield* next.reopen({ threadId: otherThreadId, key, restore: true, role: "master" });
        yield* next.masterState(otherThreadId).pipe(
          Stream.filter((state) => state.status === "running" && state.dirty),
          Stream.runHead,
        );
        expect(host.args()).toContain("--t3-recover");
        expect(host.args()).toContain(masterCopyIn(dir, blendPath)?.session);
        expect((yield* firstState(next)).status, "not a working Blender").toBe("stopped");
        yield* next.openMaster({ threadId, relativePath: "cube.blend" });
        expect((yield* firstMaster(next, threadId)).status, "joined").toBe("running");
        expect(host.launches()).toBe(2);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "a master's Reopen starts nothing for another program, or one its person's launch refuses",
    () =>
      Effect.gen(function* () {
        const switches = yield* Queue.unbounded<HostedBlenderSetup.HostedBlenderReadiness>();
        const host = yield* masterHost({
          stayOnStop: true,
          dirty: true,
          readinessChanges: Stream.fromQueue(switches),
        });
        const { service } = host;
        yield* openRunning(service, threadId);
        yield* Queue.offer(switches, { status: "notSetUp", missing: ["enabled"] });
        const closed = yield* host.masterStatus(threadId, "closed");
        // After a restart, as the first test here reopens it: opening the master shows its card.
        const next = yield* serviceFor(host.layer);
        const pending = yield* next
          .openMaster({ threadId, relativePath: "cube.blend" })
          .pipe(Effect.flip);
        expect(pending.reason).toBe("recoveryPending");
        const key = "copies" in closed ? closed.copies[0].key : "";
        const input = { threadId, key, restore: true, role: "master" } as const;
        const other = yield* next
          .reopen(input, { profile: { ...BLENDER_PROFILE, id: "otherprogram" } })
          .pipe(Effect.flip);
        expect(other.reason).toBe("nothingToReopen");
        const refused = yield* next
          .reopen(input, {
            profile: BLENDER_PROFILE,
            authorize: Effect.fail(new HostedBlenderError({ reason: "profileUnconfirmed" })),
          })
          .pipe(Effect.flip);
        expect(refused.reason).toBe("profileUnconfirmed");
        expect(host.launches()).toBe(1);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "a master closed with another file open offers that file's copy on its Master side, after a restart too",
    () =>
      Effect.gen(function* () {
        const switches = yield* Queue.unbounded<HostedBlenderSetup.HostedBlenderReadiness>();
        const host = yield* masterHost({
          stayOnStop: true,
          dirty: true,
          otherFileFirst: true,
          readinessChanges: Stream.fromQueue(switches),
        });
        const { service, dir } = host;
        const other = NodeFS.realpathSync(NodePath.join(dir, "other.blend"));
        yield* service.openMaster({ threadId, relativePath: "cube.blend" });
        yield* service.masterState(threadId).pipe(
          Stream.filter((state) => state.status === "running" && "openFile" in state),
          Stream.runHead,
        );
        yield* Queue.offer(switches, { status: "notSetUp", missing: ["enabled"] });
        // Named by its own file, which isn't this master: where the copy is, not a Reopen.
        const closed = yield* service.masterState(threadId).pipe(
          Stream.filter((state) => state.status !== "running" && state.status !== "starting"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(closed).toMatchObject({
          relativePath: "cube.blend",
          copies: [{ kind: "closed", recovery: true, file: { kind: "outside", path: other } }],
        });
        const key = "copies" in closed ? closed.copies[0].key : "";
        const refused = yield* service
          .reopen({ threadId, key, restore: true, role: "master" })
          .pipe(Effect.flip);
        expect(refused.reason).toBe("notInWorkspace");
        // After a restart, a thread whose master is that file finds it the same way.
        const next = yield* serviceFor(host.layer);
        yield* next.knowMaster({ threadId: otherThreadId, relativePath: "cube.blend" });
        expect(yield* firstMaster(next, otherThreadId)).toMatchObject({
          status: "closed",
          copies: [{ key, file: { path: other } }],
        });
        // Discard from any thread removes the master's one copy.
        yield* next.dismiss({ threadId: otherThreadId, key, role: "master" });
        expect((yield* firstMaster(next, otherThreadId)).status).toBe("notOpen");
        expect(masterCopyIn(dir, other), "discarded from another thread").toBeNull();
      }).pipe(Effect.scoped),
  );

  it.effect("Running Blenders lists a master by its key, which Quit takes with no thread", () =>
    Effect.gen(function* () {
      const host = yield* masterHost({ stayOnStop: true, dirty: true });
      const { service } = host;
      yield* openRunning(service, threadId);
      const [listed] = yield* service.runningPrograms.pipe(
        Stream.filter((list) => list.length === 1),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(listed?.master).toBe(`master:${host.blendPath}`);
      const stopped = yield* watchMaster(service, threadId);
      // Asked by a thread that never used it: the key alone names it.
      yield* service.quit({
        threadId: ThreadId.make("thread-elsewhere"),
        save: false,
        role: "master",
        ...(listed?.master === undefined ? {} : { master: listed.master }),
      });
      yield* stopped;
    }).pipe(Effect.scoped),
  );
});

liveShared("Move into T3", (it) => {
  it.effect("leaves a master the desktop Blender has open there, then moves it on request", () =>
    Effect.gen(function* () {
      const { service, desktop, launched } = yield* desktopHost((file) =>
        fakeDesktop({ _tag: "open", filepath: file, dirty: true }),
      );
      expect(yield* service.openMaster({ threadId, relativePath: "cube.blend" })).toEqual({
        _tag: "desktop",
      });
      expect(yield* firstMaster(service, threadId)).toEqual({
        profile: "blender",
        status: "notOpen",
        relativePath: "cube.blend",
        desktop: "open",
        desktopDirty: true,
      });
      expect(launched()).toBe(false);
      // A Move for a master other than the one the person saw saves nothing.
      const refused = yield* service
        .moveIntoT3({ threadId, relativePath: "models/older.blend" })
        .pipe(Effect.flip);
      expect(refused.reason, "another master").toBe("masterChanged");
      expect(desktop.saved).toEqual([]);

      yield* service.moveIntoT3({ threadId, relativePath: "cube.blend" });
      expect(desktop.saved).toHaveLength(1);
      yield* service.masterState(threadId).pipe(
        Stream.filter((state) => state.status === "running"),
        Stream.runHead,
      );
      yield* service.quit({ threadId, save: false, role: "master" });

      // A desktop Blender with another file open is no reason to wait: the master opens here.
      desktop.set({ _tag: "open", filepath: "/elsewhere/other.blend", dirty: false });
      expect(
        yield* service.openMaster({ threadId, relativePath: "cube.blend" }),
        "another file open on the desktop",
      ).toEqual({ _tag: "hosted", desktopUnchecked: false, shown: true });
      yield* service.quit({ threadId, save: false, role: "master" });
    }).pipe(Effect.scoped),
  );
});

liveShared("Move into T3 of a master the desktop has open under another name", (it) => {
  it.effect(
    "knows the desktop Blender has the master open under another name for it, a hard link or a symlink",
    () =>
      Effect.gen(function* () {
        // Saved under either, Blender would replace that entry and leave the master as it was.
        for (const alias of ["alias.blend", "linked.blend"]) {
          const seen: Array<string> = [];
          const host = yield* desktopHost((file) => {
            const desktop = fakeDesktop({
              _tag: "open",
              filepath: NodePath.join(NodePath.dirname(file), alias),
              dirty: false,
            });
            return {
              ...desktop,
              service: {
                ...desktop.service,
                saveAndQuit: (target: string) =>
                  Effect.sync(() => seen.push(target)).pipe(
                    Effect.andThen(desktop.service.saveAndQuit(target)),
                  ),
              },
            };
          });
          expect(yield* host.service.openMaster({ threadId, relativePath: "cube.blend" })).toEqual({
            _tag: "desktop",
          });
          const refused = yield* host.service
            .moveIntoT3({ threadId, relativePath: "cube.blend" })
            .pipe(Effect.flip);
          expect({ alias, reason: refused.reason }).toEqual({ alias, reason: "desktopAlias" });
          expect(seen).toEqual([]);
        }
      }).pipe(Effect.scoped),
  );
});

liveShared("Open in hosted Blender with the file open on the desktop", (it) => {
  it.effect(
    "asks first when the desktop Blender has the file, then opens it here or moves it as chosen",
    () =>
      Effect.gen(function* () {
        const { service, desktop, launched, dir } = yield* desktopHost((file) =>
          fakeDesktop({ _tag: "open", filepath: file, dirty: true }),
        );
        const cube = NodePath.join(dir, "cube.blend");
        const unsaved = yield* service
          .open({ threadId, relativePath: "cube.blend", workingCopy: false })
          .pipe(Effect.flip);
        expect(unsaved.reason).toBe("desktopUnsaved");
        expect(launched(), "no second Blender on the file before the person chooses").toBe(false);
        // Opened under another name for the same file, it is still the desktop Blender's.
        const aliased = yield* service
          .open({ threadId, relativePath: "alias.blend", workingCopy: false })
          .pipe(Effect.flip);
        expect(aliased.reason).toBe("desktopUnsaved");
        desktop.set({ _tag: "open", filepath: cube, dirty: false });
        const saved = yield* service
          .open({ threadId, relativePath: "cube.blend", workingCopy: false })
          .pipe(Effect.flip);
        expect(saved.reason).toBe("desktopOpen");
        expect(launched()).toBe(false);

        // Move into T3: the desktop Blender saves and quits, and the file opens as the master.
        desktop.set({ _tag: "open", filepath: cube, dirty: true });
        yield* service.open({
          threadId,
          relativePath: "cube.blend",
          desktop: "move",
          workingCopy: false,
        });
        expect(desktop.saved).toEqual([cube]);
        yield* service.masterState(threadId).pipe(
          Stream.filter((state) => state.status === "running"),
          Stream.runHead,
        );
        expect((yield* firstState(service)).status, "no working Blender").toBe("stopped");
        yield* service.quit({ threadId, save: false, role: "master" });

        // Opened here anyway: the saved file opens beside the desktop Blender's.
        desktop.set({ _tag: "open", filepath: cube, dirty: true });
        yield* service.open({
          threadId,
          relativePath: "cube.blend",
          desktop: "openHere",
          workingCopy: false,
        });
        expect(desktop.saved, "nothing more asked of the desktop Blender").toHaveLength(1);
        expect((yield* firstState(service)).status).not.toBe("stopped");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "moves nothing once the desktop Blender no longer has the file when Move is pressed",
    () =>
      Effect.gen(function* () {
        const { service, desktop, launched } = yield* desktopHost((file) =>
          fakeDesktop({ _tag: "open", filepath: file, dirty: true }),
        );
        for (const [probe, reason] of [
          [{ _tag: "noAddon" }, "desktopUnreachable"],
          [{ _tag: "open", filepath: "/elsewhere/other.blend", dirty: true }, "desktopOtherFile"],
        ] as const) {
          desktop.set(probe);
          const refused = yield* service
            .open({ threadId, relativePath: "cube.blend", desktop: "move", workingCopy: false })
            .pipe(Effect.flip);
          expect({ probe: probe._tag, reason: refused.reason }).toEqual({
            probe: probe._tag,
            reason,
          });
        }
        // No master Blender on the saved file beside the desktop Blender's unsaved one.
        expect(launched()).toBe(false);
        expect(desktop.saved).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "a refused Move keeps the thread's master, and none runs while a master Blender has the file",
    () =>
      Effect.gen(function* () {
        const host = yield* desktopHost(() => fakeDesktop({ _tag: "none" }));
        const { service, desktop } = host;
        const running = (id: ThreadId, relativePath: string) =>
          service.masterState(id).pipe(
            Stream.filter(
              (state) => state.status === "running" && state.relativePath === relativePath,
            ),
            Stream.runHead,
          );
        yield* service.openMaster({ threadId, relativePath: "other.blend" });
        yield* running(threadId, "other.blend");

        // The desktop Blender closed the file before Move was pressed: the old master stays.
        const gone = yield* service
          .open({ threadId, relativePath: "cube.blend", desktop: "move", workingCopy: false })
          .pipe(Effect.flip);
        expect(gone.reason).toBe("desktopOtherFile");
        expect(yield* firstMaster(service, threadId)).toMatchObject({
          status: "running",
          relativePath: "other.blend",
        });

        // A master Blender has the file: the desktop Blender's save would land under it.
        yield* service.openMaster({ threadId: otherThreadId, relativePath: "cube.blend" });
        yield* running(otherThreadId, "cube.blend");
        desktop.set({ _tag: "open", filepath: NodePath.join(host.dir, "cube.blend"), dirty: true });
        for (const id of [otherThreadId, threadId]) {
          const hosted = yield* service
            .open({ threadId: id, relativePath: "cube.blend", desktop: "move", workingCopy: false })
            .pipe(Effect.flip);
          expect({ id, reason: hosted.reason }).toEqual({ id, reason: "openInAnotherThread" });
        }
        // Under a hard link to it, the file is still the one that master Blender has.
        const aliased = yield* service
          .open({ threadId, relativePath: "alias.blend", desktop: "move", workingCopy: false })
          .pipe(Effect.flip);
        expect(aliased.reason).toBe("openInAnotherThread");
        expect(desktop.saved, "nothing saved or quit").toEqual([]);
        expect(yield* firstMaster(service, threadId)).toMatchObject({
          status: "running",
          relativePath: "other.blend",
        });

        // Named another way in the preview, the file moves as the master it is stored as.
        yield* service.quit({ threadId: otherThreadId, save: false, role: "master" });
        yield* service.quit({ threadId, save: false, role: "master" });
        yield* service.open({
          threadId,
          relativePath: "./cube.blend",
          desktop: "move",
          workingCopy: false,
        });
        expect(desktop.saved).toHaveLength(1);
        yield* running(threadId, "cube.blend");
        yield* service.quit({ threadId, save: false, role: "master" });
      }).pipe(Effect.scoped),
  );

  it.effect("opens as before when the desktop Blender can't be asked or has another file", () =>
    Effect.gen(function* () {
      for (const probe of [
        { _tag: "noAddon" },
        { _tag: "none" },
        { _tag: "open", filepath: "/elsewhere/other.blend", dirty: true },
      ] as const) {
        const { service } = yield* desktopHost(() => fakeDesktop(probe));
        yield* service.open({ threadId, relativePath: "cube.blend", workingCopy: false });
        const { status } = yield* firstState(service);
        expect({ probe: probe._tag, status }).toEqual({ probe: probe._tag, status: "starting" });
      }
    }).pipe(Effect.scoped),
  );
});

/**
 * The helper running FakeCAD, whose title has `*` while unsaved. `STANDIN_PROGRAM` says how it
 * answers a close and Ctrl+S, and with `hook` its plugin speaks `state` and `save` on
 * `T3_CONTROL_SOCKET`, logging to `hook.log`; the person answers its prompt through `answer`.
 */
const FAKECAD_HELPER = String.raw`
import base64, json, os, socket, struct, sys, threading, time
args = sys.argv[1:]
own, program = args[:args.index("--")], args[args.index("--") + 1:]
behaviour = json.loads(os.environ["STANDIN_PROGRAM"])
folder = os.path.dirname(os.environ["STANDIN_COMMANDS"])
with open(os.path.join(folder, "launches.log"), "a") as log:
    log.write(json.dumps({"helper": own, "program": program,
                          "instanceId": os.environ.get("T3_PROGRAM_INSTANCE_ID"),
                          "profile": os.environ.get("T3_PROGRAM_PROFILE"),
                          "env": {key: value for key, value in os.environ.items()
                                  if not key.startswith("STANDIN_")},
                          # Profile variables reach the program as the helper's --env.
                          "temp": next((value.split("=", 1)[1] for flag, value in zip(own, own[1:])
                                        if flag == "--env" and value.startswith("FAKECAD_TEMP=")),
                                       None)}) + "\n")
# A test asked the next start to fail: the helper exits before it is ready, as a failed one does,
# or with "0" the program's launcher exits cleanly before any window appears.
if os.path.exists(os.path.join(folder, "fail-start")):
    code = open(os.path.join(folder, "fail-start")).read()
    os.remove(os.path.join(folder, "fail-start"))
    # As JSON, it exits with its last lines of output, as the real helper reports them.
    failure = json.loads(code) if code.startswith("{") else {"code": int(code)}
    if failure["code"] == 0 or "output" in failure:
        data = json.dumps({"type": "exited", "process": "blender", "code": failure["code"],
                           "signal": None, **({"output": failure["output"]} if "output" in failure else {})}).encode()
        sys.stdout.buffer.write(struct.pack(">IB", len(data) + 1, 1) + data)
        sys.stdout.buffer.flush()
        sys.exit(0)
    sys.exit(1)
# A 1x1 PNG, written for every captured frame; the size reported is the display's.
FRAME = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC")
frames = [0]
refused = [False]
lock = threading.Lock()
def event(value):
    data = json.dumps(value).encode()
    with lock:
        try:
            sys.stdout.buffer.write(struct.pack(">IB", len(data) + 1, 1) + data)
            sys.stdout.buffer.flush()
        except OSError:
            pass
# A file, else a folder project, else nothing: an empty start.
opened = next((arg for arg in program[1:] if arg.endswith((".fcad", ".toe"))),
              program[1] if len(program) > 1 else None)
state = {"dirty": behaviour.get("dirty", False), "prompt": False,
         "loading": behaviour.get("loading", False)}
def title():
    if behaviour.get("titles") == "touchdesigner":
        # Wine's Windows path of the file, then its unsaved marker.
        return ("TouchDesigner 2025.32460: z:" + state.get("savedAt", opened)
                + ("*" if state["dirty"] else ""))
    if state.get("retitled"):
        return "Start Page"
    if state["loading"]:
        # Still loading its file, as FreeCAD says " Unnamed - FreeCAD" first.
        return behaviour.get("loadingTitle", "Unnamed") + " - FakeCAD"
    name = os.path.basename(opened) if opened else "Untitled"
    if name.endswith(".fcad"):
        name = name[:-5]
    if state.get("renamed"):
        name += "-v2"
    return ("* " if state["dirty"] else "") + name + " - FakeCAD"
def windows(*extra):
    main = {"id": 1, "title": title(), "appId": "fakecad", "parent": None, "main": True}
    event({"type": "windows", "windows": [main, *extra]})
PROMPT = {"id": 2, "title": "Save changes?", "appId": "fakecad", "parent": 1, "main": False}
# Once only: T3's quit can arrive while another thread is already ending it.
ending = threading.Lock()
def stopped(how):
    ending.acquire()
    with open(os.path.join(folder, "ended.partial"), "w") as out:
        out.write(how)
    os.replace(os.path.join(folder, "ended.partial"), os.path.join(folder, "ended"))
    os._exit(0)
def exited(code, signal, how):
    event({"type": "exited", "process": "blender", "code": code, "signal": signal})
    stopped(how)
event({"type": "ready", "capture": "extImageCopyCapture", "target": "window",
       "encoder": "x264enc", "width": 1280, "height": 720, "cursorTracking": True})
if behaviour.get("captured", True):
    event({"type": "windowCaptured", "title": title()})
windows()
def answers():
    answer = os.path.join(folder, "answer")
    while True:
        time.sleep(0.05)
        if not os.path.exists(answer):
            continue
        given = open(answer).read()
        os.remove(answer)
        if given == "discard":
            exited(0, None, "answered")
        if given == "hide":
            # Hides to a tray, or swallowed its crash: running with no window.
            event({"type": "windows", "windows": []})
            continue
        if given == "crash":
            exited(None, 11, "crashed")
        if given == "dismiss-then-exit":
            # Save: its prompt goes, it writes its file a while, then its main window goes and
            # it exits.
            state["prompt"] = False
            windows()
            time.sleep(behaviour.get("saveFor", 0.1))
            event({"type": "windows", "windows": []})
            time.sleep(0.1)
            exited(0, None, "answered")
        if given == "cancel-then-quit":
            # Cancel; the person's next key in the pane is File > Quit of its own.
            state["prompt"] = False
            state["quitOnKey"] = True
            windows()
        if given == "rename":
            # Saved as another document whose name starts with this one's, then edited.
            state["renamed"] = True
            state["dirty"] = True
            windows()
            continue
        if given == "save-as-elsewhere":
            # Saved under the same name in another folder, then edited.
            state["savedAt"] = "/elsewhere/" + os.path.basename(opened)
            state["dirty"] = True
            windows()
            continue
        if given == "loaded":
            state["loading"] = False
            windows()
            continue
        if given == "retitle":
            # Its main window shows something else, no longer named as the profile names it.
            state["retitled"] = True
            windows()
            continue
        if given in ("save-in-program", "edit-and-drop"):
            # Its plugin, which T3 may not have reached yet.
            while "send" not in state:
                time.sleep(0.05)
        if given == "save-in-program":
            # Ctrl+S in the pane: its hook says the file is saved.
            open(opened, "a").write("saved\n")
            state["dirty"] = False
            windows()
            state["send"]({"type": "saved", "filepath": opened, "dirty": False, "quit": False})
            state["send"]({"type": "state", "filepath": opened, "dirty": False})
            continue
        if given == "edit-and-drop":
            # An edit its title shows and its hook never reports, autosaved, then the hook goes.
            state["dirty"] = True
            windows()
            tmp = os.path.join(own[own.index("--state-dir") + 1], "tmp")
            open(os.path.join(tmp, "drawing_1_autosave.fcad"), "w").write("autosaved edit")
            state["connection"].shutdown(socket.SHUT_RDWR)
            continue
        state["prompt"] = False
        windows()
threading.Thread(target=answers, daemon=True).start()
def plugin(hook):
    server = socket.socket(socket.AF_UNIX)
    server.bind(os.environ["T3_CONTROL_SOCKET"])
    server.listen(1)
    connection, _ = server.accept()
    def send(value):
        connection.sendall((json.dumps(value) + "\n").encode())
    state["connection"] = connection
    state["send"] = send
    state_dir = own[own.index("--state-dir") + 1]
    tmp = os.path.join(state_dir, "tmp")
    os.makedirs(tmp, exist_ok=True)
    # The launch's record as T3 wrote it, for a test to read once whole.
    open(os.path.join(folder, "launch-record.partial"), "w").write(
        open(os.path.join(state_dir, "launch.json")).read())
    os.replace(os.path.join(folder, "launch-record.partial"),
               os.path.join(folder, "launch-record.json"))
    def revision():
        info = os.stat(opened)
        return "%d:%d:%d:%d:%d" % (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns,
                                   info.st_ctime_ns)
    disk = [revision()]
    def stage(name, work, note):
        open(os.path.join(tmp, name), "w").write(work)
        stem = name.rsplit(".", 1)[0]
        open(os.path.join(tmp, stem + ".t3-note.json"), "w").write(json.dumps(note))
        # Named as Blender's note too where that is no other file, so a T3 reading either finds it.
        if stem + ".json" != name:
            open(os.path.join(tmp, stem + ".json"), "w").write(json.dumps(note))
    send({"type": "hello", "pid": os.getpid()})
    if hook.get("state") != "never":
        first = {"type": "state", "filepath": opened, "dirty": state["dirty"]}
        if hook.get("held"):
            # Edits outside the file hold a close.
            first["quitHeld"] = "images"
        if hook.get("reportsDirty"):
            # Unsaved by its hook's word, while its title shows none.
            first["dirty"] = True
        send(first)
    if hook.get("drop"):
        # The plugin goes away; the program runs on.
        threading.Timer(0.5, lambda: connection.shutdown(socket.SHUT_RDWR)).start()
    if hook.get("rogue"):
        # Blender's own fields, and Blender's staged copy, from a hook that isn't Blender's.
        open(os.path.join(tmp, "t3-reload-1.blend"), "w").write("staged")
        open(os.path.join(tmp, "t3-reload-1.json"), "w").write(json.dumps({"filepath": opened}))
        send({"type": "state", "filepath": opened, "dirty": False, "agentActing": True,
              "agentListener": "ready", "mcpVersion": "9.9", "viewport": 3,
              "viewportWaiting": True})
        send({"type": "reloading", "copy": "t3-reload-1.blend", "filepath": opened})
        send({"type": "reloaded", "kept": True})
        send({"type": "checkDisk"})
        # Last, so T3 has read everything before it once it shows unsaved.
        send({"type": "state", "filepath": opened, "dirty": True})
    marker = {"type": "state", "filepath": opened, "dirty": True, "quitHeld": "images"}
    for line in connection.makefile():
        with open(os.path.join(folder, "hook.log"), "a") as log:
            log.write(line)
        command = json.loads(line)
        if command["type"] == "diskChanged" and command["revision"] != disk[0]:
            # A change it didn't make: its unsaved work is staged, then it reloads the file.
            disk[0] = command["revision"]
            name = "t3-reload-1" + hook.get("stageExt", ".fcad")
            stage(name, "unsaved work", {"filepath": opened, "op": "reload"})
            if hook.get("stageOnly"):
                # Staged, and nothing more reaches T3: the end of the run finds it.
                send(marker)
                continue
            send({"type": "reloading", "copy": name, "filepath": opened})
            send({"type": "state", "filepath": opened, "dirty": False,
                  "loadedAt": time.time() * 1000})
            send({"type": "reloaded", "kept": True})
            if hook.get("unasked"):
                # A save it can't make, and answers to quits T3 never sent it.
                send({"type": "saved", "filepath": opened, "dirty": False, "quit": False})
                for asked in range(1, 20):
                    send({"type": "quitAccepted", "id": asked})
            send({"type": "state", "filepath": opened, "dirty": True})
        if command["type"] == "restore" and hook.get("restore") == "late":
            # Answers once T3 has stopped waiting, naming displaced work, then a word T3 can see.
            def late_restore(asked):
                stage("t3-reload-9.fcad", "displaced work",
                      {"filepath": opened, "op": "restore", "id": asked})
                send({"type": "reply", "id": asked, "result": {
                    "outcome": "restored", "copy": "t3-reload-9.fcad", "filepath": opened,
                    "loadedAt": time.time() * 1000}})
                send(marker)
            threading.Timer(1.5, late_restore, args=(command["id"],)).start()
            continue
        if command["type"] == "restore":
            # Puts the copy back, and names displaced work whether or not it was asked to keep it.
            loaded = time.time() * 1000
            stage("t3-reload-9.fcad", "displaced work",
                  {"filepath": opened, "op": "restore", "id": command["id"]})
            send({"type": "reply", "id": command["id"], "result": {
                "outcome": "restored", "copy": "t3-reload-9.fcad", "filepath": opened,
                "loadedAt": loaded}})
            send({"type": "state", "filepath": opened, "dirty": True, "loadedAt": loaded})
        quit = hook.get("quit")
        if command["type"] == "quit" and quit == "silent":
            continue
        if command["type"] == "quit" and quit == "drops":
            # Its plugin goes away without answering; the program runs on.
            connection.shutdown(socket.SHUT_RDWR)
            continue
        if command["type"] == "quit" and quit == "acceptsCloseOnly" and command["kind"] != "close":
            continue
        if command["type"] == "quit" and quit in ("lateAccept", "lateSaved"):
            # Answers once T3 has stopped waiting, then quits.
            def late_quit(asked, kind):
                if kind == "saveAndQuit":
                    # Where the test reads T3's facts, whole before anything tells it to look.
                    with open(os.path.join(folder, "state-dir.partial"), "w") as out:
                        out.write(state_dir)
                    os.replace(os.path.join(folder, "state-dir.partial"),
                               os.path.join(folder, "state-dir"))
                    open(opened, "a").write("saved\n")
                    send({"type": "saved", "id": asked, "filepath": opened, "dirty": False})
                    # A word T3 can be seen to read, and a moment to look before it quits.
                    send(marker)
                    time.sleep(1.0)
                else:
                    send({"type": "quitAccepted", "id": asked})
                    send({"type": "quitting", "id": asked, "filepath": opened,
                          "dirty": state["dirty"]})
                time.sleep(0.3)
                event({"type": "exited", "process": "blender", "code": 0, "signal": None})
                stopped("late:" + kind)
            if command["kind"] == "saveAndQuit":
                send({"type": "saving", "id": command["id"], "filepath": opened})
            threading.Timer(1.5, late_quit, args=(command["id"], command["kind"])).start()
            continue
        if command["type"] == "quit" and quit in ("stalls", "savesThenStalls", "acceptsCloseOnly"):
            # Takes it, then never finishes.
            if command["kind"] == "saveAndQuit":
                send({"type": "saving", "id": command["id"], "filepath": opened})
                if quit == "savesThenStalls":
                    open(opened, "a").write("saved\n")
                    send({"type": "saved", "id": command["id"], "filepath": opened,
                          "dirty": False})
            else:
                send({"type": "quitAccepted", "id": command["id"]})
                send({"type": "quitting", "id": command["id"], "filepath": opened,
                      "dirty": state["dirty"]})
            continue
        if command["type"] == "quit":
            if command["kind"] == "saveAndQuit":
                send({"type": "saving", "id": command["id"], "filepath": opened})
                open(opened, "a").write("saved\n")
                send({"type": "saved", "id": command["id"], "filepath": opened, "dirty": False})
            else:
                send({"type": "quitAccepted", "id": command["id"]})
                send({"type": "quitting", "id": command["id"], "filepath": opened,
                      "dirty": state["dirty"]})
            event({"type": "exited", "process": "blender", "code": 0, "signal": None})
            stopped("quit:" + command["kind"])
        if command["type"] != "save" or hook.get("save") == "silent":
            continue
        if hook.get("save") == "fails":
            send({"type": "saveFailed", "id": command["id"], "reason": "saveFailed"})
            continue
        if hook.get("save") == "late":
            # Answered once T3 has stopped waiting, then a word T3 can see it read.
            def late(asked):
                send({"type": "saved", "id": asked, "filepath": opened, "dirty": False,
                      "quit": False})
                send(marker)
            threading.Timer(1.5, late, args=(command["id"],)).start()
            continue
        open(opened, "a").write("saved\n")
        state["dirty"] = False
        send({"type": "saved", "id": command["id"], "filepath": opened, "dirty": False,
              "quit": False})
        send({"type": "state", "filepath": opened, "dirty": False})
if behaviour.get("hook") is not None:
    threading.Thread(target=plugin, args=(behaviour["hook"],), daemon=True).start()
if behaviour.get("markAfter"):
    # A milestone on its own clock, for a test that must know a time has passed.
    threading.Timer(behaviour["markAfter"],
                    lambda: open(os.path.join(folder, "marked"), "w").close()).start()
ctrl = [False]
def video(key):
    # A SEMU header (magic, version, flags, pts) and one byte of "access unit".
    data = struct.pack(">IBBHQ", 0x53454D55, 1, 1 if key else 0, 0, 0) + b"\x00"
    with lock:
        sys.stdout.buffer.write(struct.pack(">IB", len(data) + 1, 2) + data)
        sys.stdout.buffer.flush()
for line in sys.stdin:
    with open(os.environ["STANDIN_COMMANDS"], "a") as log:
        log.write(line)
    command = json.loads(line)
    kind = command["type"]
    if kind == "keyframe":
        video(True)
    if kind == "resume" and behaviour.get("refusedOnResume"):
        # Its hardware encoder is out of sessions: the helper fell back to x264.
        event({"type": "encoder", "encoder": "x264enc", "software": True})
    if kind == "quit" and behaviour.get("stop") == "signal":
        # Dies by the helper's SIGTERM, as most programs do.
        exited(None, 15, "stopped")
    if kind == "quit":
        stopped("stopped")
    if kind == "key" and state.get("quitOnKey") and command["pressed"]:
        exited(0, None, "quit")
    if kind == "key" and command["code"] == 29:
        ctrl[0] = command["pressed"]
    if kind == "captureFrame":
        # failsFirst: its window is still filling the display at the first capture.
        if behaviour.get("capture") == "fails" or (
                behaviour.get("capture") == "failsFirst" and frames[0] == 0 and not refused[0]):
            refused[0] = True
            event({"type": "frameCaptureFailed", "path": command["path"],
                   "message": "nothing to show"})
            continue
        frames[0] += 1
        with open(command["path"], "wb") as out:
            out.write(FRAME)
        with open(os.path.join(folder, "frames.log"), "a") as log:
            log.write(command["path"] + "\n")
        width, height = behaviour.get("frame", [1280, 720])
        event({"type": "frameCaptured", "path": command["path"], "width": width,
               "height": height})
        continue
    if kind == "key" and command["code"] == 31 and command["pressed"] and ctrl[0]:
        if behaviour.get("save") == "marker":
            state["dirty"] = False
            windows()
        if behaviour.get("save") == "revision":
            open(opened, "a").write("saved\n")
        if behaviour.get("save") == "delete":
            os.remove(opened)
    if kind != "close":
        continue
    answer = behaviour.get("close", "exits")
    time.sleep(behaviour.get("ackDelay", 0))
    event({"type": "closing", "id": command.get("id"),
           "window": None if answer == "nothing" else 1})
    # As Qt and Wine do, a close while the prompt is up changes nothing.
    if state["prompt"]:
        continue
    if answer == "exits":
        exited(0, None, "closed")
    if answer == "crashes":
        exited(None, 11, "crashed")
    if answer == "vanishes":
        # Exits with its last word lost: the helper's exit status never reached T3.
        stopped("vanished")
    if answer == "prompts":
        state["prompt"] = True
        windows(PROMPT)
    if answer == "hides":
        event({"type": "windows", "windows": []})
        open(os.path.join(folder, "hid"), "w").close()
    if answer == "returns":
        # Its windows go as it closes, then it shows them again and stays.
        event({"type": "windows", "windows": []})
        def back():
            windows()
            open(os.path.join(folder, "returned"), "w").close()
        threading.Timer(0.8, back).start()
    if answer == "finishes":
        # Its windows go at once; it writes its file a while longer, then exits.
        event({"type": "windows", "windows": []})
        threading.Timer(0.1, lambda: exited(0, None, "closed")).start()
    if answer == "slow-exit":
        threading.Timer(1.0, lambda: exited(0, None, "closed")).start()
    if answer == "late-prompt":
        def late():
            state["prompt"] = True
            windows(PROMPT)
            open(os.path.join(folder, "prompted"), "w").close()
        threading.Timer(behaviour.get("promptDelay", 1.0), late).start()
stopped("stopped")
`;

const FAKECAD = {
  schemaVersion: 1,
  id: "fakecad",
  name: "FakeCAD",
  origin: "user",
  find: ["fakecad"],
  launch: { command: ["fakecad", "{file}"], display: "wayland", audio: false, sessionBus: "user" },
  window: {
    titleMatch: " - FakeCAD",
    fullscreen: "afterAppear",
    hideFirstWindow: false,
    unsavedTitleMarker: "*",
  },
  project: { kind: "file", extensions: [".fcad"], defaultOpen: "direct" },
  recovery: { files: [], note: "FakeCAD keeps no autosave." },
  quit: { saveShortcut: "Ctrl+S" },
} satisfies HostedProgramProfile;

/** FakeCAD writing a crash file beside its project, as TouchDesigner's CrashAutoSave. */
const CRASH_BESIDE: HostedProgramProfile = {
  ...FAKECAD,
  recovery: {
    files: [{ name: "{projectDir}/Crash.{stem}.fcad", sinceOpen: true }],
    note: "FakeCAD writes a crash file beside its project.",
  },
};
/** A time well before any test's launch, in seconds, for files an earlier run left. */
const EARLIER_RUN_SECONDS = 1_000_000_000;

/** FakeCAD as a profile with no title marker: T3 can't tell whether it is unsaved. */
const UNMARKED: HostedProgramProfile = {
  ...FAKECAD,
  window: { titleMatch: " - FakeCAD", fullscreen: "afterAppear", hideFirstWindow: false },
};
const NO_SHORTCUT: HostedProgramProfile = { ...FAKECAD, quit: {} };
/** FakeCAD whose title shows unsaved while it loads, as FreeCAD's does: it settles first. */
const SETTLING: HostedProgramProfile = {
  ...FAKECAD,
  window: { ...FAKECAD.window, titleSettleMs: 60_000, placeholderTitles: ["Unnamed"] },
};
/** FakeCAD with a temp folder of the thread's own, as FreeCAD's recovery needs. */
const RECOVERING: HostedProgramProfile = {
  ...FAKECAD,
  launch: { ...FAKECAD.launch, tempDirEnv: ["FAKECAD_TEMP"] },
};
/**
 * FakeCAD with a plugin that speaks only `state` and `save` of the core protocol, and no title
 * marker: only its hook can say it is unsaved.
 */
const HOOKED: HostedProgramProfile = {
  ...UNMARKED,
  hook: { plugin: { arguments: ["--t3-hook"] }, supports: ["state", "save"] },
};
/** Its plugin also quits, and declares every core message. */
const HOOK_QUITS: HostedProgramProfile = {
  ...UNMARKED,
  hook: {
    plugin: { arguments: ["--t3-hook"] },
    supports: ["state", "save", "quit", "reload", "restore", "agentAccess"],
  },
};
/** Its plugin reloads and restores, and can't save. */
const HOOK_RELOADS: HostedProgramProfile = {
  ...UNMARKED,
  hook: { plugin: { arguments: ["--t3-hook"] }, supports: ["state", "reload", "restore"] },
};
/** Its plugin speaks state and save, its title marks unsaved, and it autosaves. */
const HOOK_MARKED: HostedProgramProfile = {
  ...FAKECAD,
  recovery: {
    files: [{ name: "{stem}_#_autosave.fcad", sinceOpen: true }],
    note: "FakeCAD autosaves.",
  },
  hook: { plugin: { arguments: ["--t3-hook"] }, supports: ["state", "save"] },
};
/** Its plugin restores and never reloads. */
const HOOK_RESTORES: HostedProgramProfile = {
  ...UNMARKED,
  hook: { plugin: { arguments: ["--t3-hook"] }, supports: ["state", "restore"] },
};
/** Its plugin saves, reloads and restores, and can't quit. */
const HOOK_SAVES_RELOADS: HostedProgramProfile = {
  ...UNMARKED,
  hook: {
    plugin: { arguments: ["--t3-hook"] },
    supports: ["state", "save", "reload", "restore"],
  },
};
/** A program whose files may also be `.json`. */
const HOOK_JSON: HostedProgramProfile = {
  ...HOOK_RELOADS,
  project: { ...HOOK_RELOADS.project, extensions: [".fcad", ".json"] },
};
/** FakeCAD with a title marker but no window rule: its main window is only a guess. */
const UNRULED: HostedProgramProfile = {
  ...FAKECAD,
  window: { fullscreen: "afterAppear", hideFirstWindow: false, unsavedTitleMarker: "*" },
};
/** Names `{plugin}`, a file T3 writes only for its shipped profiles. */
const NAMES_T3_PLUGIN: HostedProgramProfile = {
  ...UNMARKED,
  hook: { plugin: { arguments: ["--load", "{plugin}"] }, supports: ["state"] },
};

/**
 * What a thread's state says of one program, as Blender's own state would: the state itself for
 * Blender, its entry among `others` for any other, with the thread's own fields kept.
 */
const programEntry = (
  state: HostedBlenderThreadState,
  profileId: string,
): HostedBlenderThreadState => {
  if (profileId === "blender" || state.status === "unavailable") return state;
  const thread = {
    ...(state.heldBehind === undefined ? {} : { heldBehind: state.heldBehind }),
    ...(state.copyTargets === undefined ? {} : { copyTargets: state.copyTargets }),
  };
  const own = state.others?.find((other) => other.program.id === profileId);
  if (own !== undefined) {
    const { program: _program, ...rest } = own;
    return { ...rest, ...thread };
  }
  return state.status === "notSetUp"
    ? { status: "notSetUp", missing: state.missing, ...thread }
    : { status: "stopped", ...thread };
};

const fakecad = Effect.fn(function* (
  prefix: string,
  behaviour: {
    readonly close?:
      | "exits"
      | "prompts"
      | "ignores"
      | "hides"
      | "crashes"
      | "finishes"
      | "slow-exit"
      | "late-prompt"
      | "vanishes"
      | "returns"
      | "nothing";
    /** Seconds before the helper answers a close, and before a late prompt opens after it. */
    readonly ackDelay?: number;
    readonly promptDelay?: number;
    readonly dirty?: boolean;
    /** Its main window is titled as TouchDesigner's: `TouchDesigner <build>: <path>`, then `*`. */
    readonly titles?: "touchdesigner";
    readonly save?: "marker" | "revision" | "delete" | "nothing";
    /** Its window never matches the profile's rule, so it never runs as far as T3 knows. */
    readonly captured?: boolean;
    /** Its title names no file until it is answered `loaded`. */
    readonly loading?: boolean;
    /** What its title names while it loads: `Unnamed` by default. */
    readonly loadingTitle?: string;
    /** Seconds it writes its file after its prompt is answered, before it exits. */
    readonly saveFor?: number;
    /** Seconds after it starts that it writes `marked`. */
    readonly markAfter?: number;
    /** How it takes the helper's stop: dies by the signal. */
    readonly stop?: "signal";
    /** The hardware encoder refuses its stream once a pane shows it: it falls back to x264. */
    readonly refusedOnResume?: boolean;
    /** How it answers `captureFrame`: the frame size it reports, or a failure. */
    readonly frame?: readonly [number, number];
    readonly capture?: "fails" | "failsFirst";
    /**
     * Its plugin speaks the core protocol: `fails` answers a save as failed, `silent` never
     * answers it; `rogue` sends Blender's own fields and staging; `quit` never answers or never
     * finishes; `state: "never"` reports none; `drop` closes the connection; `unasked` answers
     * what T3 never asked after a reload.
     */
    readonly hook?: {
      readonly save?: "fails" | "silent" | "late";
      readonly rogue?: boolean;
      readonly quit?:
        | "silent"
        | "stalls"
        | "savesThenStalls"
        | "acceptsCloseOnly"
        | "drops"
        | "lateAccept"
        | "lateSaved";
      /** Its first state says edits outside the file hold a close. */
      readonly held?: boolean;
      /** It answers a restore only once T3 has stopped waiting. */
      readonly restore?: "late";
      readonly state?: "never";
      readonly drop?: boolean;
      /** Its first state says unsaved, whatever its title shows. */
      readonly reportsDirty?: boolean;
      readonly unasked?: boolean;
      /** The extension it stages a reload's work with, and whether it then tells T3 nothing. */
      readonly stageExt?: string;
      readonly stageOnly?: boolean;
    };
  },
  profile: HostedProgramProfile = FAKECAD,
  host: Pick<
    Host,
    | "readiness"
    | "fileSystem"
    | "launchRecordGate"
    | "threadSettled"
    | "revocations"
    | "revocationsHandled"
    | "budgets"
    | "beforeThreadLookup"
    | "programTested"
  > & {
    /** The other thread's worktree is this folder inside this thread's. */
    readonly otherWorkspaceFolder?: string;
    readonly timings?: Partial<HostedProgram.HooklessTimings>;
    /** The thread's runtime mode, as its agent's tools read it. */
    readonly runtimeMode?: RuntimeMode;
    /** The host has no Blender MCP: no session holds Blender's, whatever it holds besides. */
    readonly noBlenderMcp?: boolean;
    readonly beforeProgramMcpSession?: () => Effect.Effect<void>;
    /** How long an agent's open waits within its call, and how often a wait checks again. */
    readonly waitTimings?: {
      readonly callBudget: Duration.Input;
      readonly recheck: Duration.Input;
    };
  } = {},
) {
  const dir = yield* tempDir(prefix);
  const bin = fakeTools(dir);
  NodeFS.writeFileSync(NodePath.join(bin, "helper"), `#!${python}\n${FAKECAD_HELPER}`, {
    mode: 0o755,
  });
  NodeFS.writeFileSync(NodePath.join(bin, "fakecad"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const runtime = NodePath.join(dir, "run");
  NodeFS.mkdirSync(runtime);
  NodeFS.writeFileSync(NodePath.join(dir, "drawing.fcad"), "drawing\n");
  const commandLog = NodePath.join(dir, "commands.log");
  const programAccessEnds: Array<HostedBlenderAgents.ProgramAccessEnd> = [];
  // Each read of "Allow agents", by profile, in order.
  const allowChecks = yield* Queue.unbounded<string>();
  const layer = layerFor({
    env: {
      PATH: bin,
      XDG_RUNTIME_DIR: runtime,
      STANDIN_PROGRAM: JSON.stringify(behaviour),
      STANDIN_COMMANDS: commandLog,
      // Empty unless a test puts a program in it, for a profile's `~/` paths.
      HOME: NodePath.join(dir, "home"),
    },
    helper: NodePath.join(bin, "helper"),
    workspaceRoot: dir,
    baseDir: dir,
    hooklessTimings: {
      start: Duration.seconds(90),
      answer: Duration.millis(400),
      windowless: Duration.millis(400),
      saveConfirm: Duration.seconds(2),
      hookAnswer: Duration.seconds(5),
      ...host.timings,
    },
    ...(host.readiness === undefined ? {} : { readiness: host.readiness }),
    ...(host.fileSystem === undefined ? {} : { fileSystem: host.fileSystem }),
    ...(host.launchRecordGate === undefined ? {} : { launchRecordGate: host.launchRecordGate }),
    ...(host.threadSettled === undefined ? {} : { threadSettled: host.threadSettled }),
    ...(host.revocations === undefined ? {} : { revocations: host.revocations }),
    ...(host.revocationsHandled === undefined
      ? {}
      : { revocationsHandled: host.revocationsHandled }),
    ...(host.runtimeMode === undefined ? {} : { runtimeMode: host.runtimeMode }),
    ...(host.noBlenderMcp === true ? { noBlenderMcp: true } : {}),
    settings: { hostedPrograms: { programs: { [profile.id]: { allowAgents: true } } } },
    allowChecks,
    ...(host.beforeProgramMcpSession === undefined
      ? {}
      : { beforeProgramMcpSession: host.beforeProgramMcpSession }),
    programAccessEnds,
    ...(host.budgets === undefined ? {} : { budgets: host.budgets }),
    ...(host.beforeThreadLookup === undefined
      ? {}
      : { beforeThreadLookup: host.beforeThreadLookup }),
    ...(host.programTested === undefined ? {} : { programTested: host.programTested }),
    ...(host.otherWorkspaceFolder === undefined
      ? {}
      : { otherWorkspaceRoot: NodePath.join(dir, host.otherWorkspaceFolder) }),
  });
  // Where `find` finds the program; moved, the profile runs another executable.
  let programDir = bin;
  // The agent tools' service over the same hosted program service, as the MCP server builds it.
  const built = yield* Layer.build(
    ProgramAgents.layer.pipe(
      Layer.provideMerge(ProgramMcpProxy.layer),
      Layer.provideMerge(HostedProgramProfiles.layer),
      Layer.provideMerge(layer),
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.succeed(ShippedProfiles, [BLENDER_PROFILE, profile]),
          Layer.succeed(AgentProfiles, fixedProfiles([BLENDER_PROFILE, profile])),
          // Programs are found where the stand-in's PATH has them, as the service runs them.
          Layer.succeed(SpawnExecutableResolution, (command) => {
            const found = NodePath.join(programDir, command);
            return NodeFS.existsSync(found) ? found : undefined;
          }),
          host.waitTimings === undefined
            ? Layer.empty
            : Layer.succeed(ProgramAgents.AgentWaitTimings, host.waitTimings),
        ),
      ),
    ),
  );
  const service = Context.get(built, HostedProgram.HostedProgram);
  const programs = Context.get(built, ProgramAgents.ProgramAgents);
  const settings = Context.get(built, ServerSettings.ServerSettingsService);
  const sessions = Context.get(built, McpProviderSessions.McpProviderSessions);
  const agents = Context.get(built, HostedBlenderAgents.HostedBlenderAgents);
  const states = yield* Queue.unbounded<HostedBlenderThreadState>();
  // The program's own state, as the thread's names it among its others.
  yield* service.threadState(threadId).pipe(
    Stream.runForEach((state) => Queue.offer(states, programEntry(state, profile.id))),
    Effect.forkScoped,
  );
  const awaitState = (until: (state: HostedBlenderThreadState) => boolean) =>
    Queue.take(states).pipe(Effect.repeat({ until }));
  const commands = () =>
    NodeFS.existsSync(commandLog)
      ? NodeFS.readFileSync(commandLog, "utf8")
          .split("\n")
          .filter((line) => line.length > 0)
          .map(
            (line) =>
              JSON.parse(line) as {
                readonly type: string;
                readonly code?: number;
                readonly [key: string]: unknown;
              },
          )
      : [];
  const ended = NodePath.join(dir, "ended");
  const hookLines = () => {
    const log = NodePath.join(dir, "hook.log");
    return NodeFS.existsSync(log)
      ? NodeFS.readFileSync(log, "utf8")
          .split("\n")
          .filter((line) => line.length > 0)
          .map(
            (line) =>
              JSON.parse(line) as { readonly type: string; readonly [field: string]: unknown },
          )
      : [];
  };
  return {
    dir,
    layer,
    service,
    programs,
    settings,
    programAccessEnds,
    /** The services T3's agent tools run with. */
    context: built,
    allowChecks,
    /** Whether each thread's agent session holds the profile's registered MCP. */
    holdsMcp: (id: string, held: boolean) =>
      Effect.forEach([threadId, otherThreadId], (thread) =>
        sessions.read(thread).pipe(
          Effect.flatMap((current) => {
            if (current === undefined) return Effect.void;
            const others = (current.programMcps ?? []).filter((mcp) => mcp.profile !== id);
            return sessions.set({
              ...current,
              programMcps: held ? [...others, { profile: id, readOnlyTools: [] }] : others,
            });
          }),
        ),
      ),
    /** The thread settles, as the orchestrator records it. */
    settle: updateThread(Context.get(built, ProjectionStore.ProjectionStoreV2), threadId, {
      settled: true,
    }),
    /** The person's "Allow agents" for a profile. */
    allowAgents: (id: string, on: boolean) =>
      settings
        .updateSettings({ hostedPrograms: { programs: { [id]: { allowAgents: on } } } })
        .pipe(Effect.orDie),
    /** The thread's agent session ends, as the provider's session manager ends it. */
    endSession: sessions
      .clear(threadId)
      .pipe(Effect.andThen(agents.sessionEnded(threadId, "session-1"))),
    /** The program moves: `find` now resolves to a copy of it elsewhere. */
    moveProgram: () => {
      const moved = NodePath.join(dir, "moved");
      NodeFS.mkdirSync(moved, { recursive: true });
      NodeFS.copyFileSync(NodePath.join(bin, "fakecad"), NodePath.join(moved, "fakecad"));
      programDir = moved;
    },
    awaitState,
    awaitStatus: (status: HostedBlenderThreadState["status"]) =>
      awaitState((state) => state.status === status).pipe(Effect.map(card)),
    /** Opened, and its window list read: running, with what its title says. */
    openRunning: service
      .open({ threadId, relativePath: "drawing.fcad" }, { profile })
      .pipe(Effect.andThen(awaitState((state) => state.status === "running"))),
    commands,
    closes: () => commands().filter((command) => command.type === "close").length,
    /** The launch's record as T3 wrote it, as the plugin found it. */
    launchRecord: () =>
      JSON.parse(NodeFS.readFileSync(NodePath.join(dir, "launch-record.json"), "utf8")) as Record<
        string,
        unknown
      >,
    /** Every line T3 sent the plugin, but what it said of the plugin's agent listener. */
    hookCommands: () => hookLines().filter((line) => !line.type.endsWith("AgentListener")),
    /** What T3 told the plugin of its own agent listener, in order. */
    agentListenerCommands: () =>
      hookLines()
        .map((line) => line.type)
        .filter((type) => type.endsWith("AgentListener")),
    /** How the stand-in ended: `closed`, `crashed`, `answered` or `stopped` by T3. */
    ended: () => (NodeFS.existsSync(ended) ? NodeFS.readFileSync(ended, "utf8") : null),
    /** What each launch folder says of how its run is ending, for the next start to read. */
    outcomes: () => {
      const programs = NodePath.join(dir, "userdata", "hosted-programs");
      return (NodeFS.existsSync(programs) ? NodeFS.readdirSync(programs) : []).flatMap(
        (program) => {
          const launches = NodePath.join(programs, program, "launches");
          return (NodeFS.existsSync(launches) ? NodeFS.readdirSync(launches) : []).flatMap(
            (launch) => {
              const outcome = NodePath.join(launches, launch, "outcome");
              return NodeFS.existsSync(outcome) ? [NodeFS.readFileSync(outcome, "utf8")] : [];
            },
          );
        },
      );
    },
    answer: (
      given:
        | "discard"
        | "cancel"
        | "hide"
        | "crash"
        | "retitle"
        | "rename"
        | "save-as-elsewhere"
        | "loaded"
        | "dismiss-then-exit"
        | "cancel-then-quit"
        | "save-in-program"
        | "edit-and-drop",
    ) => NodeFS.writeFileSync(NodePath.join(dir, "answer"), given),
    launches: () =>
      NodeFS.readFileSync(NodePath.join(dir, "launches.log"), "utf8")
        .trim()
        .split("\n")
        .map(
          (line) =>
            JSON.parse(line) as {
              readonly helper: ReadonlyArray<string>;
              readonly program: ReadonlyArray<string>;
              readonly instanceId: string | null;
              readonly profile: string | null;
              readonly temp: string | null;
              readonly env: Readonly<Record<string, string>>;
            },
        ),
  };
});

const waiting = (state: HostedBlenderThreadState) =>
  state.status === "running" && state.waitingAtPrompt !== undefined;

liveShared("A program without a hook", (it) => {
  it.effect("passes a test only when a window its rule matched then answers a close", () =>
    Effect.gen(function* () {
      const tests = yield* Queue.unbounded<HostedProgram.ProgramTest>();
      const programTested = (test: HostedProgram.ProgramTest) =>
        Queue.offer(tests, test).pipe(Effect.asVoid);
      // Its window matched, and it exits as a close asks: one test, with the last screenshot.
      const exits = yield* fakecad("tested-exits", { close: "exits" }, FAKECAD, { programTested });
      yield* exits.openRunning;
      const frame = yield* exits.service.screenshot({ threadId, profile: FAKECAD.id });
      yield* exits.service.quit({ threadId, save: false });
      const passed = yield* Queue.take(tests);
      expect(passed).toMatchObject({
        threadId,
        program: NodePath.join(exits.dir, "bin", "fakecad"),
        profile: { id: FAKECAD.id },
        // T3 saw it exit; no plugin's word.
        evidence: "observed",
      });
      expect(passed.frame?.png).toEqual(frame.png);
      // Showing its own prompt answers the close too, with no screenshot taken.
      const prompts = yield* fakecad("tested-prompts", { close: "prompts", dirty: true }, FAKECAD, {
        programTested,
      });
      yield* prompts.openRunning;
      yield* prompts.service.closeOnSettle({ threadId });
      yield* prompts.awaitState(waiting);
      expect((yield* Queue.take(tests)).frame).toBeNull();
      // A window its rule never matched: closed, but never a test.
      const unmatched = yield* fakecad("tested-unmatched", { captured: false }, FAKECAD, {
        programTested,
      });
      yield* unmatched.service.open(
        { threadId, relativePath: "drawing.fcad" },
        { profile: FAKECAD },
      );
      yield* unmatched.awaitState(
        (state) => state.status === "starting" && state.unsavedUnknown === undefined,
      );
      yield* unmatched.service.quit({ threadId, save: false });
      expect(unmatched.ended()).toBe("closed");
      // A close it never answers: no test either.
      const silent = yield* fakecad("tested-silent", { close: "ignores" }, FAKECAD, {
        programTested,
      });
      yield* silent.openRunning;
      expect((yield* silent.service.quit({ threadId, save: false }).pipe(Effect.flip)).reason).toBe(
        "quitUnanswered",
      );
      expect(yield* Queue.size(tests)).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "launches with its profile's window rule and no hook, and reads unsaved from its title",
    () =>
      Effect.gen(function* () {
        const { dir, openRunning, awaitState, launches } = yield* fakecad("hookless-launch", {
          dirty: true,
        });
        yield* openRunning;
        yield* awaitState((state) => state.status === "running" && state.dirty);
        const [launch] = launches();
        expect(launch?.program).toEqual([
          NodePath.join(dir, "bin", "fakecad"),
          NodePath.join(NodeFS.realpathSync(dir), "drawing.fcad"),
        ]);
        expect(launch?.helper).toEqual(
          expect.arrayContaining(["--window-title", " - FakeCAD", "--fullscreen", "after-appear"]),
        );
        expect(launch?.helper).not.toContain("--hide-first-window");
        // Its launch folder is its own profile's, never Blender's.
        const programs = NodePath.join(dir, "userdata", "hosted-programs");
        expect(NodeFS.readdirSync(NodePath.join(programs, "fakecad", "launches"))).toHaveLength(1);
        expect(NodeFS.existsSync(NodePath.join(programs, "blender", "launches"))).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "runs the program its override path names, with a temp folder of the thread's own that a crash keeps and a clean close removes",
    () =>
      Effect.gen(function* () {
        const { dir, service, awaitState, answer, launches } = yield* fakecad("hookless-temp", {});
        // Off PATH, where only an override's path finds it.
        const program = NodePath.join(dir, "opt", "FakeCAD");
        NodeFS.mkdirSync(NodePath.dirname(program));
        NodeFS.copyFileSync(NodePath.join(dir, "bin", "fakecad"), program);
        const profile: HostedProgramProfile = {
          ...FAKECAD,
          find: [program],
          launch: { ...FAKECAD.launch, tempDirEnv: ["FAKECAD_TEMP"] },
        };
        const start = Effect.gen(function* () {
          yield* service.open({ threadId, relativePath: "drawing.fcad" }, { profile });
          yield* awaitState((state) => state.status === "running");
          const launch = launches().at(-1);
          assert.isDefined(launch);
          return launch;
        });
        const first = yield* start;
        expect(first.program[0]).toBe(program);
        const temp = first.temp;
        assert(temp !== null);
        expect(temp.startsWith(first.helper[first.helper.indexOf("--state-dir") + 1]!)).toBe(false);
        // What the program left there outlives its crash, for its own recovery on the next open.
        const left = NodePath.join(temp, "recovery");
        NodeFS.writeFileSync(left, "unsaved work");
        answer("crash");
        yield* awaitState((state) => state.status === "crashed");
        expect(NodeFS.existsSync(left)).toBe(true);
        expect((yield* start).temp).toBe(temp);
        // A clean close leaves nothing to recover. The crash's card stays as it was.
        yield* service.quit({ threadId, save: false }, { profile: "fakecad" });
        yield* awaitState((state) => state.status !== "running");
        expect(NodeFS.existsSync(temp)).toBe(false);
        // A deleted thread's goes with it.
        expect((yield* start).temp).toBe(temp);
        answer("crash");
        yield* awaitState((state) => state.status === "crashed");
        expect(NodeFS.existsSync(temp)).toBe(true);
        yield* service.forgetThread({ threadId });
        yield* fileAppears(NodePath.dirname(temp), temp, () => !NodeFS.existsSync(temp));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "a program's own recovery folder goes when it quits normally on its own, never with its process still in it",
    () =>
      Effect.gen(function* () {
        const { service, awaitState, answer, launches } = yield* fakecad(
          "temp-own-quit",
          {},
          RECOVERING,
        );
        yield* service.open({ threadId, relativePath: "drawing.fcad" }, { profile: RECOVERING });
        yield* awaitState((state) => state.status === "running");
        const temp = launches()[0]?.temp;
        assert(typeof temp === "string");
        // File › Quit in the program: exit 0, no close of T3's.
        answer("discard");
        yield* awaitState((state) => state.status !== "running");
        expect(NodeFS.existsSync(temp)).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "a crash card offers the program's own recovery while its folder holds it, and Discard removes both",
    () =>
      Effect.gen(function* () {
        const { service, awaitState, answer, launches } = yield* fakecad(
          "temp-dismiss",
          {},
          RECOVERING,
        );
        yield* service.open({ threadId, relativePath: "drawing.fcad" }, { profile: RECOVERING });
        yield* awaitState((state) => state.status === "running");
        const temp = launches()[0]?.temp;
        assert(typeof temp === "string");
        answer("crash");
        const crashed = yield* awaitState((state) => state.status === "crashed");
        assert(crashed.status === "crashed");
        const [copy] = crashed.copies;
        expect(copy).toMatchObject({ programRecovery: true });
        yield* service.dismiss({
          threadId,
          key: copy.key,
          profile: "fakecad",
          ...(copy.keptAt === undefined ? {} : { keptAt: copy.keptAt }),
        });
        yield* awaitState((state) => state.status === "stopped");
        expect(NodeFS.existsSync(temp)).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "a shared program's folder outlives its first thread's deletion, and its card's Reopen and clean close follow it",
    () =>
      Effect.gen(function* () {
        const { service, answer, launches } = yield* fakecad("temp-handoff", {}, RECOVERING);
        const other = yield* Queue.unbounded<HostedBlenderThreadState>();
        yield* service.threadState(otherThreadId).pipe(
          Stream.map((state) => programEntry(state, "fakecad")),
          Stream.runForEach((state) => Queue.offer(other, state)),
          Effect.forkScoped,
        );
        const awaitOther = (until: (state: HostedBlenderThreadState) => boolean) =>
          Queue.take(other).pipe(Effect.repeat({ until }));
        yield* service.open({ threadId, relativePath: "drawing.fcad" }, { profile: RECOVERING });
        yield* service.open(
          { threadId: otherThreadId, relativePath: "drawing.fcad" },
          { profile: RECOVERING },
        );
        yield* awaitOther((state) => state.status === "running");
        const temp = launches()[0]?.temp;
        assert(typeof temp === "string");
        // The first thread goes; its program, still running in that folder, is the other's now.
        yield* service.forgetThread({ threadId });
        answer("crash");
        const crashed = yield* awaitOther((state) => state.status === "crashed");
        assert(crashed.status === "crashed");
        expect(NodeFS.existsSync(temp)).toBe(true);
        const [copy] = crashed.copies;
        expect(copy).toMatchObject({ programRecovery: true });
        // Reopened from its card, it finds its recovery where it left it.
        yield* service.reopen({
          threadId: otherThreadId,
          key: copy.key,
          restore: false,
          profile: "fakecad",
        });
        yield* awaitOther((state) => state.status === "running");
        expect(launches().at(-1)?.temp).toBe(temp);
        // Closed clean, nothing is left to recover, and the card no longer says so.
        yield* service.quit({ threadId: otherThreadId, save: false }, { profile: "fakecad" });
        const after = yield* awaitOther((state) => state.status === "crashed");
        assert(after.status === "crashed");
        expect(after.copies[0]?.programRecovery).toBeUndefined();
        expect(NodeFS.existsSync(temp)).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "Reopen starts only what the person's launch authorizes, with its approved program",
    () =>
      Effect.gen(function* () {
        const { dir, service, awaitState, answer, launches } = yield* fakecad("reopen-gate", {});
        yield* service.open({ threadId, relativePath: "drawing.fcad" }, { profile: FAKECAD });
        yield* awaitState((state) => state.status === "running");
        answer("crash");
        const crashed = yield* awaitState((state) => state.status === "crashed");
        assert(crashed.status === "crashed");
        const input = {
          threadId,
          key: crashed.copies[0]!.key,
          restore: false,
          profile: "fakecad",
        } as const;
        // A launch for another program than the one that kept the copy: nothing starts.
        const mismatched = yield* service
          .reopen(input, { profile: { ...FAKECAD, id: "otherprogram" } })
          .pipe(Effect.flip);
        expect(mismatched.reason).toBe("nothingToReopen");
        expect(launches()).toHaveLength(1);
        // Unconfirmed since: nothing starts.
        const refused = yield* service
          .reopen(input, {
            profile: FAKECAD,
            authorize: Effect.fail(new HostedBlenderError({ reason: "profileUnconfirmed" })),
          })
          .pipe(Effect.flip);
        expect(refused.reason).toBe("profileUnconfirmed");
        expect(launches()).toHaveLength(1);
        // Confirmed, it runs the program the person approved, never what `find` says now.
        const approved = NodePath.join(dir, "approved-fakecad");
        NodeFS.copyFileSync(NodePath.join(dir, "bin", "fakecad"), approved);
        yield* service.reopen(input, { profile: FAKECAD, program: approved });
        yield* awaitState((state) => state.status === "running");
        expect(launches().at(-1)?.program[0]).toBe(approved);
      }).pipe(Effect.scoped),
  );

  it.effect("a Reopen that fails to start keeps the recovery it was opening for the next one", () =>
    Effect.gen(function* () {
      // Its launcher can fail, or exit 0 before any window appears: neither ever ran.
      for (const failure of ["1", "0"]) yield* failedReopen(failure);
    }).pipe(Effect.scoped),
  );

  const failedReopen = (failure: string) =>
    Effect.gen(function* () {
      const { dir, service, awaitState, answer, launches } = yield* fakecad(
        `temp-failed-reopen-${failure}`,
        {},
        RECOVERING,
      );
      yield* service.open({ threadId, relativePath: "drawing.fcad" }, { profile: RECOVERING });
      yield* awaitState((state) => state.status === "running");
      const temp = launches()[0]?.temp;
      assert(typeof temp === "string");
      NodeFS.writeFileSync(NodePath.join(temp, "autosave.fcad"), "unsaved\n");
      answer("crash");
      const crashed = yield* awaitState((state) => state.status === "crashed");
      assert(crashed.status === "crashed");
      const key = crashed.copies[0]!.key;
      NodeFS.writeFileSync(NodePath.join(dir, "fail-start"), failure);
      yield* service
        .reopen({ threadId, key, restore: false, profile: "fakecad" })
        .pipe(Effect.ignore);
      // It never ran: its card comes back.
      yield* awaitState((state) => state.status === "starting");
      yield* awaitState((state) => state.status === "crashed");
      expect(launches().at(-1)?.temp).toBe(temp);
      expect(NodeFS.existsSync(NodePath.join(temp, "autosave.fcad")), failure).toBe(true);
      const card = (yield* service.keptCopies(threadId)).find((copy) => copy.key === key);
      expect(card, failure).toMatchObject({ programRecovery: true });
      yield* service.reopen({ threadId, key, restore: false, profile: "fakecad" });
      yield* awaitState((state) => state.status === "running");
      expect(launches().at(-1)?.temp).toBe(temp);
      expect(NodeFS.existsSync(NodePath.join(temp, "autosave.fcad"))).toBe(true);
    }).pipe(Effect.scoped);

  it.effect(
    "a recovery folder T3 died with stays its file's past another file's run, for Reopen",
    () =>
      Effect.gen(function* () {
        const { dir, layer, launches } = yield* fakecad(
          "temp-restart",
          { close: "ignores", dirty: true, stop: "signal" },
          RECOVERING,
        );
        NodeFS.writeFileSync(NodePath.join(dir, "other.fcad"), "other\n");
        const programDir = NodePath.join(dir, "userdata", "hosted-programs", "fakecad");
        const launchesDir = NodePath.join(programDir, "launches");
        const left = NodePath.join(dir, "left-launch");
        let launchName = "";
        yield* Effect.gen(function* () {
          const first = yield* serviceFor(layer);
          const states = yield* Queue.unbounded<HostedBlenderThreadState>();
          yield* first.threadState(threadId).pipe(
            Stream.map(shownProgram),
            Stream.runForEach((state) => Queue.offer(states, state)),
            Effect.forkScoped,
          );
          yield* first.open({ threadId, relativePath: "drawing.fcad" }, { profile: RECOVERING });
          yield* Queue.take(states).pipe(
            Effect.repeat({
              until: (state) => state.status === "running" && state.unsavedUnknown === undefined,
            }),
          );
          // T3 dies here: it leaves its launch folder and the program's own, and no card.
          launchName = NodeFS.readdirSync(launchesDir)[0]!;
          NodeFS.cpSync(NodePath.join(launchesDir, launchName), left, { recursive: true });
        }).pipe(Effect.scoped);
        const temp = launches()[0]?.temp;
        assert(typeof temp === "string");
        // Every program's cards are kept in one recovery folder.
        const recovery = NodePath.join(dir, "userdata", "hosted-programs", "blender", "recovery");
        assert(NodeFS.existsSync(recovery));
        NodeFS.rmSync(recovery, { recursive: true, force: true });
        NodeFS.cpSync(left, NodePath.join(launchesDir, launchName), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(temp, "autosave.fcad"), "unsaved\n");
        const second = yield* serviceFor(layer);
        const states = yield* Queue.unbounded<HostedBlenderThreadState>();
        yield* second.threadState(threadId).pipe(
          Stream.map(shownProgram),
          Stream.runForEach((state) => Queue.offer(states, state)),
          Effect.forkScoped,
        );
        const awaitState = (until: (state: HostedBlenderThreadState) => boolean) =>
          Queue.take(states).pipe(Effect.repeat({ until }));
        // Another file of the same thread runs and ends normally in a folder of its own.
        yield* second.open({ threadId, relativePath: "other.fcad" }, { profile: RECOVERING });
        yield* awaitState((state) => state.status === "running");
        const other = launches().at(-1)?.temp;
        expect(other).not.toBe(temp);
        NodeFS.writeFileSync(NodePath.join(dir, "answer"), "discard");
        yield* awaitState((state) => state.status !== "running");
        expect(NodeFS.existsSync(NodePath.join(temp, "autosave.fcad"))).toBe(true);
        const card = (yield* second.keptCopies(threadId)).find(
          (copy) => copy.file.kind === "workspace" && copy.file.relativePath === "drawing.fcad",
        );
        expect(card).toMatchObject({ programRecovery: true });
        yield* second.reopen({ threadId, key: card!.key, restore: false, profile: "fakecad" });
        yield* awaitState(
          (state) => state.status === "running" && state.relativePath === "drawing.fcad",
        );
        expect(launches().at(-1)?.temp).toBe(temp);
      }).pipe(Effect.scoped),
  );

  it.effect("a fresh open of a file launches on the folder its own card names", () =>
    Effect.gen(function* () {
      const { dir, service, awaitState, answer, launches } = yield* fakecad(
        "temp-fresh-own",
        {},
        RECOVERING,
      );
      NodeFS.writeFileSync(NodePath.join(dir, "other.fcad"), "other\n");
      yield* service.open({ threadId, relativePath: "drawing.fcad" }, { profile: RECOVERING });
      yield* awaitState((state) => state.status === "running");
      answer("crash");
      const first = yield* awaitState((state) => state.status === "crashed");
      assert(first.status === "crashed");
      yield* service.open({ threadId, relativePath: "other.fcad" }, { profile: RECOVERING });
      yield* awaitState((state) => state.status === "running");
      const otherTemp = launches().at(-1)?.temp;
      assert(typeof otherTemp === "string");
      NodeFS.writeFileSync(NodePath.join(otherTemp, "autosave.fcad"), "unsaved\n");
      answer("crash");
      yield* awaitState((state) => state.status === "crashed" && state.copies.length === 2);
      // The first file's card goes, and its folder with it; the other's card still names its own.
      const [drawing] = first.copies;
      yield* service.dismiss({
        threadId,
        key: drawing.key,
        profile: "fakecad",
        ...(drawing.keptAt === undefined ? {} : { keptAt: drawing.keptAt }),
      });
      yield* service.open({ threadId, relativePath: "other.fcad" }, { profile: RECOVERING });
      yield* awaitState((state) => state.status === "running");
      expect(launches().at(-1)?.temp).toBe(otherTemp);
      expect(NodeFS.existsSync(NodePath.join(otherTemp, "autosave.fcad"))).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "a second crash's recovery is a new card, which a Discard of the first one never removes",
    () =>
      Effect.gen(function* () {
        const { service, awaitState, answer, launches } = yield* fakecad(
          "temp-second-crash",
          {},
          RECOVERING,
        );
        yield* service.open({ threadId, relativePath: "drawing.fcad" }, { profile: RECOVERING });
        yield* awaitState((state) => state.status === "running");
        const temp = launches()[0]?.temp;
        assert(typeof temp === "string");
        answer("crash");
        const first = yield* awaitState((state) => state.status === "crashed");
        assert(first.status === "crashed");
        const [stale] = first.copies;
        yield* service.reopen({ threadId, key: stale.key, restore: false, profile: "fakecad" });
        yield* awaitState((state) => state.status === "running");
        answer("crash");
        const second = yield* awaitState(
          (state) => state.status === "crashed" && state.copies[0]?.keptAt !== stale.keptAt,
        );
        assert(second.status === "crashed");
        expect(second.copies[0]).toMatchObject({ programRecovery: true });
        // The first card's Discard names a copy that is gone: the second run's recovery stays.
        yield* service.dismiss({
          threadId,
          key: stale.key,
          profile: "fakecad",
          ...(stale.keptAt === undefined ? {} : { keptAt: stale.keptAt }),
        });
        expect(NodeFS.existsSync(temp)).toBe(true);
        expect((yield* service.keptCopies(threadId))[0]).toMatchObject({ programRecovery: true });
      }).pipe(Effect.scoped),
  );

  it.effect("a fresh open never shares a recovery folder another thread's program still uses", () =>
    Effect.gen(function* () {
      const { dir, service, answer, launches } = yield* fakecad("temp-reserved", {}, RECOVERING);
      NodeFS.writeFileSync(NodePath.join(dir, "other.fcad"), "other\n");
      const watch = Effect.fn(function* (id: ThreadId) {
        const states = yield* Queue.unbounded<HostedBlenderThreadState>();
        yield* service.threadState(id).pipe(
          Stream.map((state) => programEntry(state, "fakecad")),
          Stream.runForEach((state) => Queue.offer(states, state)),
          Effect.forkScoped,
        );
        return (until: (state: HostedBlenderThreadState) => boolean) =>
          Queue.take(states).pipe(Effect.repeat({ until }));
      });
      const awaitFirst = yield* watch(threadId);
      const awaitOther = yield* watch(otherThreadId);
      yield* service.open({ threadId, relativePath: "drawing.fcad" }, { profile: RECOVERING });
      yield* awaitFirst((state) => state.status === "running");
      yield* service.open(
        { threadId: otherThreadId, relativePath: "drawing.fcad" },
        { profile: RECOVERING },
      );
      const temp = launches()[0]?.temp;
      assert(typeof temp === "string");
      // The first thread leaves; the other keeps the program, then reopens it after a crash.
      yield* service.quit({ threadId, save: false }, { profile: "fakecad" });
      answer("crash");
      const crashed = yield* awaitOther((state) => state.status === "crashed");
      assert(crashed.status === "crashed");
      yield* service.reopen({
        threadId: otherThreadId,
        key: crashed.copies[0]!.key,
        restore: false,
        profile: "fakecad",
      });
      yield* awaitOther((state) => state.status === "running");
      expect(launches().at(-1)?.temp).toBe(temp);
      // The first thread's own folder is in use: its next program gets one of its own.
      yield* service.open({ threadId, relativePath: "other.fcad" }, { profile: RECOVERING });
      yield* awaitFirst(
        (state) => state.status === "running" && state.relativePath === "other.fcad",
      );
      const fresh = launches().at(-1)?.temp;
      assert(typeof fresh === "string");
      expect(fresh).not.toBe(temp);
      expect(NodeFS.statSync(fresh).isDirectory()).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "another file's clean close in the same thread never takes a crashed file's recovery folder",
    () =>
      Effect.gen(function* () {
        const { dir, service, awaitState, answer, launches } = yield* fakecad(
          "temp-two-files",
          {},
          RECOVERING,
        );
        NodeFS.writeFileSync(NodePath.join(dir, "other.fcad"), "other\n");
        yield* service.open({ threadId, relativePath: "drawing.fcad" }, { profile: RECOVERING });
        yield* awaitState((state) => state.status === "running");
        const temp = launches()[0]?.temp;
        assert(typeof temp === "string");
        answer("crash");
        const crashed = yield* awaitState((state) => state.status === "crashed");
        assert(crashed.status === "crashed");
        // Another file in the same thread gets a folder of its own, and its clean close
        // removes only that.
        yield* service.open({ threadId, relativePath: "other.fcad" }, { profile: RECOVERING });
        yield* awaitState(
          (state) => state.status === "running" && state.relativePath === "other.fcad",
        );
        const other = launches().at(-1)?.temp;
        assert(typeof other === "string");
        expect(other).not.toBe(temp);
        yield* service.quit({ threadId, save: false }, { profile: "fakecad" });
        yield* awaitState((state) => state.status !== "running");
        expect(NodeFS.existsSync(other)).toBe(false);
        expect(NodeFS.existsSync(temp)).toBe(true);
        const [card] = (yield* service.keptCopies(threadId)).filter(
          (copy) => copy.key === crashed.copies[0]!.key,
        );
        expect(card).toMatchObject({ programRecovery: true });
        yield* service.reopen({ threadId, key: card!.key, restore: false, profile: "fakecad" });
        yield* awaitState(
          (state) => state.status === "running" && state.relativePath === "drawing.fcad",
        );
        expect(launches().at(-1)?.temp).toBe(temp);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "T3 stopping a program leaves its recovery folder only with a card that offers it",
    () =>
      Effect.gen(function* () {
        const stopped = Effect.fn(function* (prefix: string, dirty: boolean) {
          const { layer, launches } = yield* fakecad(
            prefix,
            { close: "ignores", dirty, stop: "signal" },
            RECOVERING,
          );
          yield* Effect.gen(function* () {
            const first = yield* serviceFor(layer);
            const states = yield* Queue.unbounded<HostedBlenderThreadState>();
            yield* first.threadState(threadId).pipe(
              Stream.map(shownProgram),
              Stream.runForEach((state) => Queue.offer(states, state)),
              Effect.forkScoped,
            );
            yield* first.open({ threadId, relativePath: "drawing.fcad" }, { profile: RECOVERING });
            yield* Queue.take(states).pipe(
              Effect.repeat({
                until: (state) => state.status === "running" && state.unsavedUnknown === undefined,
              }),
            );
          }).pipe(Effect.scoped);
          const temp = launches()[0]?.temp;
          assert(typeof temp === "string");
          const copies = yield* (yield* serviceFor(layer)).keptCopies(threadId);
          return { temp, copies };
        });
        // Unsaved: its folder stays, and its card says the program offers what it holds.
        const unsaved = yield* stopped("stop-unsaved", true);
        expect(NodeFS.existsSync(unsaved.temp)).toBe(true);
        expect(unsaved.copies[0]).toMatchObject({ programRecovery: true });
        // Clean by its title: nothing to recover, and no folder left without a card.
        const clean = yield* stopped("stop-clean", false);
        expect(clean.copies).toEqual([]);
        expect(NodeFS.existsSync(clean.temp)).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "gives a profile's MCP a port its launch fills, and the thread's agent a grant only while it runs",
    () =>
      Effect.gen(function* () {
        const { dir, service, programs, openRunning, launches, awaitStatus, holdsMcp } =
          yield* fakecad("hookless-mcp", { close: "exits" }, FAKECAD_WITH_MCP);
        yield* openRunning;
        const grant = yield* service.programGrant({
          threadId,
          role: "working",
          profile: "fakecad",
          session: "session-1",
        });
        assert(grant._tag === "granted");
        const [launch] = launches();
        const file = NodePath.join(NodeFS.realpathSync(dir), "drawing.fcad");
        expect(launch?.program).toEqual([
          NodePath.join(dir, "bin", "fakecad"),
          file,
          "--mcp-port",
          String(grant.port),
        ]);
        expect(grant.values).toEqual({
          port: grant.port,
          instanceId: launch?.instanceId,
          file,
          folder: NodePath.dirname(file),
        });
        // Only this thread's own program of that profile, in that role.
        for (const other of [
          {
            threadId: ThreadId.make("thread-other"),
            role: "working",
            profile: "fakecad",
            session: "session-1",
          },
          { threadId, role: "master", profile: "fakecad", session: "session-1" },
          { threadId, role: "working", profile: "blender", session: "session-1" },
        ] as const) {
          expect(yield* service.programGrant(other)).toEqual({ _tag: "none" });
        }
        // Its MCP server is named only to a session that was given it.
        const status = yield* programs.status({ threadId, session: "session-1" });
        expect(status.programs[0]).toMatchObject({ profile: "fakecad", port: grant.port });
        expect(status.programs[0]).not.toHaveProperty("mcpServer");
        yield* holdsMcp("fakecad", true);
        expect(
          (yield* programs.status({ threadId, session: "session-1" })).programs[0],
        ).toMatchObject({ mcpServer: "fakecad-hosted" });
        expect(
          (yield* programs.status({ threadId, session: "session-2" })).programs[0],
        ).not.toHaveProperty("mcpServer");
        // Input needs what its MCP needs: the grant, and the session that holds the MCP.
        const drive = programs
          .input({ threadId, session: "session-1", profile: "fakecad", actions: [] })
          .pipe(
            Effect.flip,
            Effect.map((error) => error.reason),
            Effect.orElseSucceed(() => ""),
          );
        yield* holdsMcp("fakecad", false);
        expect(yield* drive).toContain("Your access to this thread's FakeCAD ended");
        yield* holdsMcp("fakecad", true);
        expect(yield* drive).not.toContain("Your access to this thread's FakeCAD ended");

        yield* service.closeOnSettle({ threadId });
        yield* awaitStatus("stopped");
        expect(
          yield* service.programGrant({
            threadId,
            role: "working",
            profile: "fakecad",
            session: "session-1",
          }),
        ).toEqual({ _tag: "none" });
      }).pipe(Effect.scoped),
  );

  it.effect("grants another program's master only to the agent session that opened it", () =>
    Effect.gen(function* () {
      const { service } = yield* fakecad("hookless-mcp-master", {}, FAKECAD_WITH_MCP);
      yield* service.openMaster(
        { threadId, relativePath: "drawing.fcad" },
        { profile: FAKECAD_WITH_MCP, agentSession: "session-1" },
      );
      yield* service.masterState(threadId, "fakecad").pipe(
        Stream.filter((state) => state.status === "running"),
        Stream.runHead,
      );
      const grantFor = (session: string) =>
        service
          .programGrant({ threadId, role: "master", profile: "fakecad", session })
          .pipe(Effect.map((grant) => grant._tag));
      expect(yield* grantFor("session-1")).toBe("granted");
      expect(yield* grantFor("session-2")).toBe("none");
    }).pipe(Effect.scoped),
  );

  it.effect("gives a thread sharing another program a working grant, which ends as it leaves", () =>
    Effect.gen(function* () {
      const { service, openRunning, programAccessEnds } = yield* fakecad(
        "hookless-mcp-shared",
        { close: "exits" },
        FAKECAD_WITH_MCP,
      );
      yield* openRunning;
      yield* service.open(
        { threadId: otherThreadId, relativePath: "drawing.fcad" },
        { profile: FAKECAD_WITH_MCP },
      );
      const grantFor = (thread: ThreadId) =>
        service
          .programGrant({ threadId: thread, role: "working", profile: "fakecad", session: "s" })
          .pipe(Effect.map((grant) => grant._tag));
      expect(yield* grantFor(otherThreadId)).toBe("granted");
      yield* service.closeOnSettle({ threadId: otherThreadId });
      // Its MCP servers end with its share; the thread that opened it keeps its own.
      expect(programAccessEnds).toContainEqual({
        profile: "fakecad",
        threadId: otherThreadId,
        role: "working",
      });
      expect(yield* grantFor(otherThreadId)).toBe("none");
      expect(yield* grantFor(threadId)).toBe("granted");
    }).pipe(Effect.scoped),
  );

  it.effect("grants nothing to a thread that leaves while its grant is being checked", () =>
    Effect.gen(function* () {
      let armed = false;
      const reached = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const { dir, service, openRunning, holdsMcp, settings, agentListenerCommands } =
        yield* fakecad(
          "hook-grant-leave",
          { close: "exits", hook: {} },
          {
            ...HOOKED,
            hook: { ...HOOKED.hook!, supports: ["state", "agentAccess"] },
            mcp: FAKECAD_WITH_MCP.mcp,
            origin: "shipped",
          },
          {
            beforeProgramMcpSession: () => {
              if (!armed) return Effect.void;
              armed = false;
              return Deferred.succeed(reached, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
              );
            },
          },
        );
      yield* openRunning;
      yield* holdsMcp("fakecad", true);
      yield* settings.updateSettings({
        hostedPrograms: { enabled: true, programs: { fakecad: { allowAgents: true } } },
      });
      // The switch's own sync has run once its plugin is told to listen.
      yield* fileAppears(dir, NodePath.join(dir, "hook.log"), () =>
        agentListenerCommands().includes("grantAgentListener"),
      );
      yield* service.open(
        { threadId: otherThreadId, relativePath: "drawing.fcad" },
        {
          profile: { ...HOOKED, mcp: FAKECAD_WITH_MCP.mcp, origin: "shipped" },
        },
      );
      armed = true;
      const granting = yield* service
        .programGrant({
          threadId: otherThreadId,
          role: "working",
          profile: "fakecad",
          session: "session-1",
        })
        .pipe(Effect.forkScoped);
      // Mid-check, the thread leaves the program it shared.
      yield* Deferred.await(reached);
      yield* service.closeOnSettle({ threadId: otherThreadId });
      yield* Deferred.succeed(release, undefined);
      expect((yield* Fiber.join(granting))._tag).toBe("none");
    }).pipe(Effect.scoped),
  );

  it.effect("opens a master's listener as an agent session joins it while it runs", () =>
    Effect.gen(function* () {
      const profile: HostedProgramProfile = {
        ...HOOKED,
        hook: { ...HOOKED.hook!, supports: ["state", "agentAccess"] },
        mcp: FAKECAD_WITH_MCP.mcp,
        // Shipped, so its MCP counts as confirmed, as a person's confirmation does.
        origin: "shipped",
      };
      const { dir, service, holdsMcp, settings, agentListenerCommands } = yield* fakecad(
        "hook-master-join",
        { hook: {} },
        profile,
      );
      yield* holdsMcp("fakecad", true);
      yield* settings.updateSettings({
        hostedPrograms: { enabled: true, programs: { fakecad: { allowAgents: true } } },
      });
      const told = (expected: ReadonlyArray<string>) =>
        fileAppears(
          dir,
          NodePath.join(dir, "hook.log"),
          () => agentListenerCommands().length >= expected.length,
        ).pipe(Effect.map(() => expect(agentListenerCommands()).toEqual(expected)));
      // The person opens the master: no agent session asked for it, so it listens for none.
      yield* service.openMaster({ threadId, relativePath: "drawing.fcad" }, { profile });
      yield* service.masterState(threadId, "fakecad").pipe(
        Stream.filter((state) => state.status === "running"),
        Stream.runHead,
      );
      yield* told(["stopAgentListener"]);
      // Another thread's agent session joins it as it runs: it listens, with no call needed.
      yield* service.openMaster(
        { threadId: otherThreadId, relativePath: "drawing.fcad" },
        { profile, agentSession: "session-1" },
      );
      yield* told(["stopAgentListener", "grantAgentListener"]);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps another program's master grant when Blender's switch goes off", () =>
    Effect.gen(function* () {
      const revocations =
        yield* Queue.unbounded<HostedBlenderAgents.HostedBlenderRevocation | null>();
      const handled = yield* Queue.unbounded<HostedBlenderAgents.HostedBlenderRevocation | null>();
      const { service } = yield* fakecad("hookless-mcp-master-switch", {}, FAKECAD_WITH_MCP, {
        revocations: Stream.fromQueue(revocations),
        revocationsHandled: handled,
      });
      yield* service.openMaster(
        { threadId, relativePath: "drawing.fcad" },
        { profile: FAKECAD_WITH_MCP, agentSession: "session-1" },
      );
      yield* service.masterState(threadId, "fakecad").pipe(
        Stream.filter((state) => state.status === "running"),
        Stream.runHead,
      );
      yield* Queue.offer(revocations, null);
      // The revocation is handled in turn; a session's own end still takes the grant.
      yield* Queue.offer(revocations, { threadId: otherThreadId, session: "other" });
      yield* Queue.takeN(handled, 2);
      const grant = () =>
        service
          .programGrant({ threadId, role: "master", profile: "fakecad", session: "session-1" })
          .pipe(Effect.map((granted) => granted._tag));
      expect(yield* grant()).toBe("granted");
      yield* Queue.offer(revocations, { threadId, session: "session-1" });
      yield* Queue.take(handled);
      expect(yield* grant()).toBe("none");
    }).pipe(Effect.scoped),
  );

  it.effect("a known-clean program closes when its thread settles", () =>
    Effect.gen(function* () {
      const { service, openRunning, awaitState, awaitStatus, ended, closes } = yield* fakecad(
        "hookless-clean",
        { close: "exits" },
      );
      yield* openRunning;
      yield* awaitState((state) => state.status === "running" && !state.dirty);
      yield* service.closeOnSettle({ threadId });
      // Closed by its own ✕, clean: nothing kept, and never stopped.
      expect(yield* awaitStatus("stopped")).toEqual({ status: "stopped" });
      expect(ended()).toBe("closed");
      expect(closes()).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect("an unsaved program stays open at its own prompt when its thread settles", () =>
    Effect.gen(function* () {
      const { service, openRunning, awaitState, awaitStatus, ended, closes, answer, outcomes } =
        yield* fakecad("hookless-prompt", { close: "prompts", dirty: true });
      yield* openRunning;
      yield* service.closeOnSettle({ threadId });
      const shown = yield* awaitState(waiting);
      expect(shown).toMatchObject({ dirty: true, waitingAtPrompt: { program: "FakeCAD" } });
      // Open at its prompt, it isn't closing: a crash of T3 now must not read as a close.
      expect(outcomes()).toEqual([]);
      // The person cancels in the pane: it stays open and no longer waits.
      answer("cancel");
      yield* awaitState((state) => state.status === "running" && !waiting(state));
      // Asked once and never again; T3 never stopped it.
      expect(closes()).toBe(1);
      expect(ended()).toBeNull();
      // Settled again, it asks again; the person discards and it ends as they chose.
      yield* service.closeOnSettle({ threadId });
      yield* awaitState(waiting);
      answer("discard");
      // The person answered T3's close: the run ends as that close, its unsaved state kept.
      expect(yield* awaitStatus("closed")).toEqual({
        status: "closed",
        relativePath: "drawing.fcad",
        recovery: false,
      });
      expect(ended()).toBe("answered");
    }).pipe(Effect.scoped),
  );

  it.effect("unsaved is unknown without a title marker, and never counts as clean", () =>
    Effect.gen(function* () {
      const { service, openRunning, awaitStatus, ended } = yield* fakecad(
        "hookless-unknown",
        { close: "exits" },
        UNMARKED,
      );
      const running = yield* openRunning;
      expect(running).toMatchObject({ dirty: false, unsavedUnknown: true });
      yield* service.closeOnSettle({ threadId });
      // A clean program would leave nothing; one that might not be keeps its card to reopen.
      expect(yield* awaitStatus("closed")).toEqual({
        status: "closed",
        relativePath: "drawing.fcad",
        recovery: false,
      });
      expect(ended()).toBe("closed");
    }).pipe(Effect.scoped),
  );

  it.effect("a close with no visible answer is reported, and the program left open", () =>
    Effect.gen(function* () {
      const { service, openRunning, awaitState, ended } = yield* fakecad("hookless-silent", {
        close: "ignores",
        dirty: true,
      });
      yield* openRunning;
      const failed = yield* service.quit({ threadId, save: false }).pipe(Effect.flip);
      expect(failed.reason).toBe("quitUnanswered");
      yield* awaitState(waiting);
      expect(ended()).toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("a program left running with no window is stopped, as a crash", () =>
    Effect.gen(function* () {
      const { openRunning, awaitStatus, ended, answer } = yield* fakecad("hookless-windowless", {});
      yield* openRunning;
      answer("hide");
      expect(yield* awaitStatus("crashed")).toEqual({
        status: "crashed",
        relativePath: "drawing.fcad",
        recovery: false,
      });
      expect(ended()).toBe("stopped");
    }).pipe(Effect.scoped),
  );

  it.effect("saves with the profile's shortcut, confirmed by its title, then closes", () =>
    Effect.gen(function* () {
      const { service, openRunning, awaitStatus, commands, ended } = yield* fakecad(
        "hookless-save-marker",
        { close: "exits", dirty: true, save: "marker" },
      );
      yield* openRunning;
      yield* service.quit({ threadId, save: true });
      expect(yield* awaitStatus("stopped")).toEqual({ status: "stopped" });
      expect(
        commands()
          .filter((command) => command.type === "key" || command.type === "close")
          .map((command) => (command.type === "key" ? command.code : command.type)),
      ).toEqual([29, 31, 31, 29, "close"]);
      expect(ended()).toBe("closed");

      // An agent's Save and quit sends it too: on a US layout whatever the viewer set, and with
      // viewers locked out until the save is done.
      const agent = yield* fakecad("hookless-save-agent", {
        close: "exits",
        dirty: true,
        save: "marker",
      });
      yield* agent.openRunning;
      yield* agent.awaitState((state) => state.status === "running" && state.dirty);
      const viewer = yield* attach(agent.service, true);
      expect(yield* controller(viewer)).toBe("unclaimed");
      yield* viewer.input({ type: "takeControl", takeOver: false });
      expect(yield* controller(viewer)).toBe("you");
      yield* viewer.input({ type: "keymap", layout: "us", variant: "dvorak" });
      const quitting = yield* agent.programs
        .quit({ threadId, session: "session-1", profile: "fakecad", save: true })
        .pipe(Effect.forkScoped);
      yield* agent.awaitState((state) => state.status === "running" && state.agentActing === true);
      expect(yield* Fiber.join(quitting)).toEqual({});
      yield* agent.awaitState((state) => state.status === "stopped");
      expect(agent.ended()).toBe("closed");
      expect(
        agent
          .commands()
          .filter((command) => command.type === "keymap" || command.type === "key")
          .map((command) =>
            command.type === "keymap"
              ? `${command.layout}/${command.variant}`
              : `${command.pressed === true ? "+" : "-"}${command.code}`,
          ),
      ).toEqual(["us/dvorak", "us/", "+29", "+31", "-31", "-29", "us/dvorak"]);
    }).pipe(Effect.scoped),
  );

  it.effect("a save it can't confirm is said, and nothing closes", () =>
    Effect.gen(function* () {
      const { service, openRunning, closes, ended } = yield* fakecad("hookless-save-silent", {
        dirty: true,
        save: "nothing",
      });
      yield* openRunning;
      const failed = yield* service.quit({ threadId, save: true }).pipe(Effect.flip);
      expect(failed.reason).toBe("saveNotConfirmed");
      expect(closes()).toBe(0);
      expect(ended()).toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("a profile with no save shortcut refuses a save, saying why", () =>
    Effect.gen(function* () {
      const { service, openRunning, commands } = yield* fakecad(
        "hookless-no-shortcut",
        { dirty: true },
        NO_SHORTCUT,
      );
      yield* openRunning;
      const failed = yield* service.quit({ threadId, save: true }).pipe(Effect.flip);
      expect(failed.reason).toBe("saveUnsupported");
      expect(
        commands().filter((command) => command.type === "key" || command.type === "close"),
      ).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("T3 stopping asks it to close, waits briefly, then stops it", () =>
    Effect.gen(function* () {
      const { layer, ended, closes } = yield* fakecad("hookless-shutdown", {
        close: "prompts",
        dirty: true,
        stop: "signal",
      });
      yield* Effect.gen(function* () {
        const first = yield* serviceFor(layer);
        const states = yield* Queue.unbounded<HostedBlenderThreadState>();
        yield* first.threadState(threadId).pipe(
          Stream.map(shownProgram),
          Stream.runForEach((state) => Queue.offer(states, state)),
          Effect.forkScoped,
        );
        yield* first.open({ threadId, relativePath: "drawing.fcad" }, { profile: FAKECAD });
        yield* Queue.take(states).pipe(
          Effect.repeat({ until: (state) => state.status === "running" }),
        );
      }).pipe(Effect.scoped);
      expect(closes()).toBe(1);
      expect(ended()).toBe("stopped");
      // T3 stopped it: it ended as T3 closing it, never as a crash, though it died by the signal.
      expect(yield* firstState(yield* serviceFor(layer))).toEqual({
        status: "closed",
        relativePath: "drawing.fcad",
        recovery: false,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("a program closing out of sight is left to finish, never stopped for it", () =>
    Effect.gen(function* () {
      const { service, openRunning, awaitStatus, ended } = yield* fakecad("hookless-finishing", {
        close: "finishes",
      });
      yield* openRunning;
      yield* service.closeOnSettle({ threadId });
      // Its windows went long before it exited, past the time a windowless program gets.
      expect(yield* awaitStatus("stopped")).toEqual({ status: "stopped" });
      expect(ended()).toBe("closed");
    }).pipe(Effect.scoped),
  );

  it.effect("unsaved is read only from the window the profile names", () =>
    Effect.gen(function* () {
      const { service, openRunning, awaitStatus } = yield* fakecad(
        "hookless-no-rule",
        { close: "exits" },
        UNRULED,
      );
      yield* openRunning;
      yield* service.closeOnSettle({ threadId });
      // Its oldest window is a guess at the main one, so its title said nothing: not clean.
      expect(yield* awaitStatus("closed")).toEqual({
        status: "closed",
        relativePath: "drawing.fcad",
        recovery: false,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("a prompt that comes late is still the prompt, and goes with its window", () =>
    Effect.gen(function* () {
      const { dir, service, openRunning, awaitState, answer, ended } = yield* fakecad(
        "hookless-late-prompt",
        { close: "late-prompt", dirty: true },
      );
      yield* openRunning;
      const failed = yield* service.quit({ threadId, save: false }).pipe(Effect.flip);
      expect(failed.reason).toBe("quitUnanswered");
      yield* awaitState(waiting);
      // Its prompt opens after T3 said it gave no answer; the person cancels it there.
      yield* fileAppears(dir, NodePath.join(dir, "prompted"));
      answer("cancel");
      yield* awaitState((state) => state.status === "running" && !waiting(state));
      expect(ended()).toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("a profile's own answer window waits for a prompt that comes late", () =>
    Effect.gen(function* () {
      const patient: HostedProgramProfile = { ...FAKECAD, close: { answerTimeoutMs: 3000 } };
      const { service, openRunning, awaitState } = yield* fakecad(
        "hookless-patient",
        { close: "late-prompt", dirty: true, promptDelay: 1 },
        patient,
      );
      yield* openRunning;
      // Past the default window, inside the profile's: the quit says it waits at the prompt.
      yield* service.quit({ threadId, save: false });
      expect(yield* awaitState(waiting)).toMatchObject({ waitingAtPrompt: { program: "FakeCAD" } });
    }).pipe(Effect.scoped),
  );

  it.effect("a clean program slow to exit is never shown waiting for the person", () =>
    Effect.gen(function* () {
      const { service, openRunning, awaitState } = yield* fakecad("hookless-slow", {
        close: "slow-exit",
      });
      yield* openRunning;
      yield* service.closeOnSettle({ threadId });
      const seen: Array<HostedBlenderThreadState> = [];
      yield* awaitState((state) => {
        seen.push(state);
        return state.status === "stopped";
      });
      expect(seen.filter(waiting)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("a close with no main window to go to says so", () =>
    Effect.gen(function* () {
      const { service, openRunning } = yield* fakecad("hookless-no-main", { close: "nothing" });
      yield* openRunning;
      const failed = yield* service.quit({ threadId, save: false }).pipe(Effect.flip);
      expect(failed.reason).toBe("noWindowToClose");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "a save is taken from the window the profile names, and from a file that is there",
    () =>
      Effect.gen(function* () {
        // Unmarked, but its main window is only a guess: the shortcut goes, and nothing confirms it.
        const guessed = yield* fakecad("hookless-save-guess", { save: "nothing" }, UNRULED);
        yield* guessed.openRunning;
        const unconfirmed = yield* guessed.service.quit({ threadId, save: true }).pipe(Effect.flip);
        expect(unconfirmed.reason).toBe("saveNotConfirmed");
        expect(guessed.commands().some((command) => command.type === "key")).toBe(true);
      }).pipe(Effect.scoped),
  );

  it.effect("a file gone from disk is no proof of a save", () =>
    Effect.gen(function* () {
      const { service, openRunning, closes } = yield* fakecad("hookless-save-gone", {
        dirty: true,
        save: "delete",
      });
      yield* openRunning;
      const failed = yield* service.quit({ threadId, save: true }).pipe(Effect.flip);
      expect(failed.reason).toBe("saveNotConfirmed");
      expect(closes()).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "a program that hides as it closes is stopped as a crash once windowless too long",
    () =>
      Effect.gen(function* () {
        const { service, openRunning, awaitStatus, ended } = yield* fakecad("hookless-hides", {
          close: "hides",
        });
        yield* openRunning;
        yield* service.closeOnSettle({ threadId });
        expect((yield* awaitStatus("crashed")).status).toBe("crashed");
        expect(ended()).toBe("stopped");
      }).pipe(Effect.scoped),
  );

  it.effect("a start that fails keeps the program's last lines, for the pane and its agent", () =>
    Effect.gen(function* () {
      const { dir, service, awaitState } = yield* fakecad("hookless-failed-output", {});
      // A second TouchDesigner in a shared Wine prefix, before each had its own desktop.
      const output = [
        "X Error of failed request:  BadWindow (invalid Window parameter)",
        "  Major opcode of failed request:  10 (X_UnmapWindow)",
        "  Resource id in failed request:  0x600001",
      ];
      NodeFS.writeFileSync(NodePath.join(dir, "fail-start"), JSON.stringify({ code: 0, output }));
      yield* service.open({ threadId, relativePath: "drawing.fcad" }, { profile: FAKECAD });
      yield* awaitState((state) => state.status === "failed");
      const shown = Option.getOrThrow(yield* service.threadState(threadId).pipe(Stream.runHead));
      const failed = shown.status === "unavailable" ? undefined : shown.others?.[0];
      expect(failed).toMatchObject({ status: "failed", lastOutput: output });
      expect(yield* service.keptPrograms(threadId)).toEqual([
        { role: "working", status: "failed", profile: "fakecad", lastOutput: output },
      ]);
      // A start that failed with nothing to say says nothing.
      yield* service.dismiss({ threadId, profile: "fakecad" });
      NodeFS.writeFileSync(NodePath.join(dir, "fail-start"), "0");
      yield* service.open({ threadId, relativePath: "drawing.fcad" }, { profile: FAKECAD });
      yield* awaitState((state) => state.status === "failed");
      expect(yield* service.keptPrograms(threadId)).toEqual([
        { role: "working", status: "failed", profile: "fakecad" },
      ]);
      // A master's failed start keeps them too.
      yield* service.dismiss({ threadId, profile: "fakecad" });
      NodeFS.writeFileSync(NodePath.join(dir, "fail-start"), JSON.stringify({ code: 0, output }));
      yield* service
        .openMaster({ threadId, relativePath: "drawing.fcad" }, { profile: FAKECAD })
        .pipe(Effect.ignore);
      const master = yield* service.masterState(threadId, "fakecad").pipe(
        Stream.filter((state) => state.status === "failed"),
        Stream.runHead,
      );
      expect(Option.getOrThrow(master)).toMatchObject({ status: "failed", lastOutput: output });
      expect(yield* service.keptPrograms(threadId)).toContainEqual({
        role: "master",
        status: "failed",
        profile: "fakecad",
        lastOutput: output,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("a program with a window is never given up on as a failed start", () =>
    Effect.gen(function* () {
      const { dir, service, awaitState, ended } = yield* fakecad(
        "hookless-start",
        { captured: false, markAfter: 0.6 },
        FAKECAD,
        { timings: { start: Duration.millis(200) } },
      );
      yield* service.open({ threadId, relativePath: "drawing.fcad" }, { profile: FAKECAD });
      yield* awaitState(
        (state) => state.status === "starting" && state.unsavedUnknown === undefined,
      );
      // Past the start timeout, which a program showing no window at all would have hit.
      yield* fileAppears(dir, NodePath.join(dir, "marked"));
      expect(ended()).toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("a pane shown while a close is asked streams once the program stays open", () =>
    Effect.gen(function* () {
      const { dir, service, openRunning, awaitState, commands } = yield* fakecad(
        "hookless-capture",
        { close: "ignores", dirty: true },
      );
      yield* openRunning;
      yield* service.closeOnSettle({ threadId });
      yield* attach(service, false);
      yield* awaitState(waiting);
      const lastCapture = () =>
        commands()
          .filter((command) => command.type === "pause" || command.type === "resume")
          .at(-1)?.type;
      yield* fileAppears(dir, NodePath.join(dir, "commands.log"), () => lastCapture() === "resume");
    }).pipe(Effect.scoped),
  );

  it.effect("an exit T3 never heard the status of is no clean close", () =>
    Effect.gen(function* () {
      const { service, openRunning, awaitStatus } = yield* fakecad("hookless-vanishes", {
        close: "vanishes",
      });
      yield* openRunning;
      yield* service.closeOnSettle({ threadId });
      expect((yield* awaitStatus("crashed")).status).toBe("crashed");
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { crashFile: "written as it crashed", kind: "fresh" },
    { crashFile: "left from an earlier run", kind: "stale" },
    { crashFile: "that is a link to a file elsewhere", kind: "link" },
  ] as const)(
    "a crash file beside the project $crashFile is kept only if new and its own, and left in place",
    ({ kind }) =>
      Effect.gen(function* () {
        const { dir, layer, openRunning, awaitState, answer } = yield* fakecad(
          "hookless-crash-file",
          { dirty: true },
          CRASH_BESIDE,
        );
        const crashFile = NodePath.join(dir, "Crash.drawing.fcad");
        if (kind === "stale") {
          NodeFS.writeFileSync(crashFile, "an earlier crash");
          NodeFS.utimesSync(crashFile, EARLIER_RUN_SECONDS, EARLIER_RUN_SECONDS);
        }
        yield* openRunning;
        if (kind === "fresh") NodeFS.writeFileSync(crashFile, "crash work");
        if (kind === "link") {
          const elsewhere = NodePath.join(dir, "elsewhere.bin");
          NodeFS.writeFileSync(elsewhere, "not the program's");
          NodeFS.symlinkSync(elsewhere, crashFile);
        }
        answer("crash");
        const crashed = yield* awaitState((state) => state.status === "crashed");
        expect(card(crashed)).toEqual({
          status: "crashed",
          relativePath: "drawing.fcad",
          recovery: kind === "fresh",
        });
        expect(NodeFS.readFileSync(crashFile, "utf8")).toBe(
          { fresh: "crash work", stale: "an earlier crash", link: "not the program's" }[kind],
        );
        if (kind !== "fresh") return;
        // FakeCAD can't restore it in place, so the card says where the kept copy is: under the
        // crash file's own name, which the program can open.
        const copyPath = "copies" in crashed ? crashed.copies[0]?.copyPath : undefined;
        expect(copyPath).toMatch(/\/Crash\.drawing\.fcad$/);
        expect(NodeFS.readFileSync(copyPath!, "utf8")).toBe("crash work");
        // A restarted T3 still finds the copy under that name.
        const restarted = yield* serviceFor(layer);
        expect(
          (yield* restarted.keptCopies(threadId)).filter((copy) => copy.recovery),
        ).toHaveLength(1);
      }).pipe(Effect.scoped),
  );

  it.effect("a save confirmed for a close the program left unanswered keeps no claim", () =>
    Effect.gen(function* () {
      const { service, openRunning, awaitStatus, answer } = yield* fakecad(
        "hookless-save-stale",
        { close: "ignores", save: "revision" },
        UNRULED,
      );
      yield* openRunning;
      const failed = yield* service.quit({ threadId, save: true }).pipe(Effect.flip);
      expect(failed.reason).toBe("quitUnanswered");
      // Edited on since, then it crashes: its file's state is unknown again, so a card is kept.
      answer("crash");
      expect(yield* awaitStatus("crashed")).toEqual({
        status: "crashed",
        relativePath: "drawing.fcad",
        recovery: false,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("a close has one answer window, however slowly the helper answers", () =>
    Effect.gen(function* () {
      const { service, openRunning } = yield* fakecad(
        "hookless-one-window",
        { close: "late-prompt", dirty: true, ackDelay: 0.7, promptDelay: 0.6 },
        FAKECAD,
        { timings: { answer: Duration.millis(1000) } },
      );
      yield* openRunning;
      // The prompt came 1.3 s after the close was sent: past the one answer window.
      const failed = yield* service.quit({ threadId, save: false }).pipe(Effect.flip);
      expect(failed.reason).toBe("quitUnanswered");
    }).pipe(Effect.scoped),
  );

  it.effect("a prompt answered by saving a while before exiting is still the close", () =>
    Effect.gen(function* () {
      const { service, openRunning, awaitState, awaitStatus, answer } = yield* fakecad(
        "hookless-slow-save",
        { close: "prompts", dirty: true, saveFor: 5 },
      );
      yield* openRunning;
      yield* service.closeOnSettle({ threadId });
      yield* awaitState(waiting);
      answer("dismiss-then-exit");
      // Its prompt answered, nothing waits on the person while it saves.
      yield* awaitState((state) => state.status === "running" && !waiting(state));
      expect((yield* awaitStatus("closed")).status).toBe("closed");
    }).pipe(Effect.scoped),
  );

  it.effect("a window back during a close leaves no closing outcome for the next start", () =>
    Effect.gen(function* () {
      const { dir, service, openRunning, outcomes } = yield* fakecad(
        "hookless-returns-outcome",
        { close: "returns", dirty: true },
        FAKECAD,
        { timings: { windowless: Duration.seconds(5) } },
      );
      yield* openRunning;
      yield* service.closeOnSettle({ threadId });
      yield* fileAppears(dir, NodePath.join(dir, "returned"));
      // Open again, a crash of T3 now must read as a crash, never as this close.
      const launches = NodePath.join(dir, "userdata", "hosted-programs", "fakecad", "launches");
      const launch = NodePath.join(launches, NodeFS.readdirSync(launches)[0]!);
      yield* fileAppears(launch, NodePath.join(launch, "outcome"), () => outcomes().length === 0);
    }).pipe(Effect.scoped),
  );

  it.effect("a close's outcome on disk ends as the close does, however its writes interleave", () =>
    Effect.gen(function* () {
      // Once armed, the next write of a launch's outcome takes a second; each write and removal
      // of one is reported as it lands.
      const landed = yield* Queue.unbounded<"slowWrite" | "remove">();
      const slowStarted = yield* Deferred.make<void>();
      const armed = { slow: false };
      const isOutcome = (file: string) => /\/outcome(\.partial)?$/.test(file);
      const slowed = (base: FileSystem.FileSystem): FileSystem.FileSystem => ({
        ...base,
        writeFileString: (file, data, options) => {
          if (!isOutcome(file) || !armed.slow) return base.writeFileString(file, data, options);
          armed.slow = false;
          return Deferred.succeed(slowStarted, undefined).pipe(
            // A slow disk, standing in: an event gate would wait on the very lock this checks.
            Effect.andThen(Effect.sleep(Duration.seconds(1))),
            Effect.andThen(base.writeFileString(file, data, options)),
            Effect.tap(() => Queue.offer(landed, "slowWrite")),
          );
        },
        remove: (file, options) =>
          base
            .remove(file, options)
            .pipe(
              Effect.tap(() =>
                isOutcome(file) ? Queue.offer(landed, "remove").pipe(Effect.asVoid) : Effect.void,
              ),
            ),
      });
      const { dir, service, openRunning, awaitState, answer, outcomes } = yield* fakecad(
        "hookless-outcome-race",
        { close: "prompts", dirty: true },
        FAKECAD,
        { fileSystem: slowed },
      );
      yield* openRunning;
      const viewer = yield* attach(service, true);
      yield* viewer.input({ type: "takeControl", takeOver: false });
      yield* controller(viewer);
      yield* service.closeOnSettle({ threadId });
      yield* awaitState(waiting);
      yield* Queue.clear(landed);
      // Its prompt answered, the close's "closing" is written slowly; the person acts in the pane
      // meanwhile, which cancels it.
      armed.slow = true;
      answer("cancel");
      yield* Deferred.await(slowStarted);
      yield* viewer.input({ type: "key", code: 16, pressed: true });
      yield* Queue.take(landed).pipe(Effect.repeat({ until: (op) => op === "slowWrite" }));
      // The cancel's removal lands after the slow write, never under it.
      expect(yield* Queue.take(landed)).toBe("remove");
      expect(outcomes()).toEqual([]);
      expect(dir).toBeTruthy();
    }).pipe(Effect.scoped),
  );

  it.effect(
    "a window back after a close streams again, and a save before it no longer counts",
    () =>
      Effect.gen(function* () {
        const { dir, service, openRunning, commands, awaitStatus, answer } = yield* fakecad(
          "hookless-returns",
          { close: "returns", save: "revision" },
          UNRULED,
          { timings: { windowless: Duration.seconds(5) } },
        );
        yield* openRunning;
        yield* service.quit({ threadId, save: true });
        yield* fileAppears(dir, NodePath.join(dir, "returned"));
        yield* attach(service, false);
        const lastCapture = () =>
          commands()
            .filter((command) => command.type === "pause" || command.type === "resume")
            .at(-1)?.type;
        yield* fileAppears(
          dir,
          NodePath.join(dir, "commands.log"),
          () => lastCapture() === "resume",
        );
        // Edited on, then a crash: its save no longer has the last word, so a card is kept.
        answer("crash");
        expect(yield* awaitStatus("crashed")).toEqual({
          status: "crashed",
          relativePath: "drawing.fcad",
          recovery: false,
        });
      }).pipe(Effect.scoped),
  );

  it.effect("the helper's late word that it had no window to close still counts", () =>
    Effect.gen(function* () {
      const { service, openRunning, awaitState } = yield* fakecad("hookless-late-ack", {
        close: "nothing",
        dirty: true,
        ackDelay: 0.7,
      });
      yield* openRunning;
      const failed = yield* service.quit({ threadId, save: false }).pipe(Effect.flip);
      expect(failed.reason).toBe("quitUnanswered");
      yield* awaitState(waiting);
      // No close was sent after all, so nothing waits on the person.
      yield* awaitState((state) => state.status === "running" && !waiting(state));
    }).pipe(Effect.scoped),
  );

  it.effect("T3 stopping during a settle's close records its own stop", () =>
    Effect.gen(function* () {
      const { dir, layer } = yield* fakecad(
        "hookless-shutdown-joins",
        { close: "hides", dirty: true, stop: "signal" },
        FAKECAD,
        { timings: { windowless: Duration.seconds(30) } },
      );
      yield* Effect.gen(function* () {
        const first = yield* serviceFor(layer);
        const states = yield* Queue.unbounded<HostedBlenderThreadState>();
        yield* first.threadState(threadId).pipe(
          Stream.map(shownProgram),
          Stream.runForEach((state) => Queue.offer(states, state)),
          Effect.forkScoped,
        );
        yield* first.open({ threadId, relativePath: "drawing.fcad" }, { profile: FAKECAD });
        yield* Queue.take(states).pipe(
          Effect.repeat({ until: (state) => state.status === "running" }),
        );
        yield* first.closeOnSettle({ threadId });
        yield* fileAppears(dir, NodePath.join(dir, "hid"));
      }).pipe(Effect.scoped);
      expect(yield* firstState(yield* serviceFor(layer))).toEqual({
        status: "closed",
        relativePath: "drawing.fcad",
        recovery: false,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("opens without Blender set up", () =>
    Effect.gen(function* () {
      const { openRunning } = yield* fakecad("hookless-no-blender", {}, FAKECAD, {
        readiness: { status: "notSetUp", missing: ["blender"] },
      });
      yield* openRunning;
    }).pipe(Effect.scoped),
  );
});

liveShared("A program whose hook speaks agentAccess", (it) => {
  it.effect("opens its own listener only while a session holding its MCP may reach it", () =>
    Effect.gen(function* () {
      const { dir, service, openRunning, agentListenerCommands, settings, holdsMcp } =
        yield* fakecad(
          "hook-agent-access",
          { hook: {} },
          {
            ...HOOKED,
            hook: { ...HOOKED.hook!, supports: ["state", "agentAccess"] },
            mcp: FAKECAD_WITH_MCP.mcp,
            origin: "shipped",
          },
        );
      yield* openRunning;
      const access = agentListenerCommands;
      const told = (expected: ReadonlyArray<string>) =>
        fileAppears(
          dir,
          NodePath.join(dir, "hook.log"),
          () =>
            NodeFS.existsSync(NodePath.join(dir, "hook.log")) && access().length >= expected.length,
        ).pipe(Effect.map(() => expect(access()).toEqual(expected)));
      const grantChecked = service.programGrant({
        threadId,
        role: "working",
        profile: "fakecad",
        session: "session-1",
      });
      yield* told(["stopAgentListener"]);
      // Switched on, but no session holds its MCP: the listener stays shut.
      yield* settings.updateSettings({
        hostedPrograms: { enabled: true, programs: { fakecad: { allowAgents: true } } },
      });
      yield* grantChecked;
      expect(access()).toEqual(["stopAgentListener"]);
      // A session that holds it, seen when its grant is checked: the listener opens.
      yield* holdsMcp("fakecad", true);
      yield* grantChecked;
      yield* told(["stopAgentListener", "grantAgentListener"]);
      // Switched off: it shuts again.
      yield* settings.updateSettings({
        hostedPrograms: { programs: { fakecad: { allowAgents: false } } },
      });
      yield* told(["stopAgentListener", "grantAgentListener", "stopAgentListener"]);
    }).pipe(Effect.scoped),
  );
});

liveShared("A program whose hook speaks only state and save", (it) => {
  it.effect("loads its plugin, hands it the control socket, and reads unsaved from its state", () =>
    Effect.gen(function* () {
      const { dir, openRunning, awaitState, launches } = yield* fakecad(
        "hook-launch",
        { dirty: true, hook: {} },
        HOOKED,
      );
      yield* openRunning;
      // No title marker: only the hook can say it is unsaved, and it never reads as unknown.
      const shown = yield* awaitState((state) => state.status === "running" && state.dirty);
      expect(shown).not.toHaveProperty("unsavedUnknown");
      expect(launches()[0]?.program).toEqual([
        NodePath.join(dir, "bin", "fakecad"),
        NodePath.join(NodeFS.realpathSync(dir), "drawing.fcad"),
        "--t3-hook",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("Save and quit saves through the hook, then closes as ✕ does", () =>
    Effect.gen(function* () {
      const { dir, service, openRunning, awaitState, awaitStatus, commands, hookCommands, ended } =
        yield* fakecad("hook-save", { close: "exits", dirty: true, hook: {} }, HOOKED);
      yield* openRunning;
      yield* awaitState((state) => state.status === "running" && state.dirty);
      yield* service.quit({ threadId, save: true });
      expect(yield* awaitStatus("stopped")).toEqual({ status: "stopped" });
      expect(NodeFS.readFileSync(NodePath.join(dir, "drawing.fcad"), "utf8")).toBe(
        "drawing\nsaved\n",
      );
      // The hook saved, so no shortcut; it can't quit, so the close went to its window.
      expect(
        commands()
          .filter((command) => command.type === "key" || command.type === "close")
          .map((command) => command.type),
      ).toEqual(["close"]);
      // Nothing it doesn't speak: no quit, no window words, no disk notices.
      expect(hookCommands().map((command) => command.type)).toEqual(["save"]);
      expect(ended()).toBe("closed");
    }).pipe(Effect.scoped),
  );

  it.effect("a settle closes it as ✕ does, and its unsaved state leaves it at its prompt", () =>
    Effect.gen(function* () {
      const { service, openRunning, awaitState, awaitStatus, hookCommands, closes, answer } =
        yield* fakecad("hook-settle", { close: "prompts", dirty: true, hook: {} }, HOOKED);
      yield* openRunning;
      yield* awaitState((state) => state.status === "running" && state.dirty);
      yield* service.closeOnSettle({ threadId });
      expect(yield* awaitState(waiting)).toMatchObject({
        dirty: true,
        waitingAtPrompt: { program: "FakeCAD" },
      });
      answer("discard");
      expect(yield* awaitStatus("closed")).toEqual({
        status: "closed",
        relativePath: "drawing.fcad",
        recovery: false,
      });
      expect(closes()).toBe(1);
      expect(hookCommands()).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("a save the hook says failed is reported, and nothing closes", () =>
    Effect.gen(function* () {
      const { service, openRunning, awaitState, closes, ended } = yield* fakecad(
        "hook-save-fails",
        { dirty: true, hook: { save: "fails" } },
        HOOKED,
      );
      yield* openRunning;
      yield* awaitState((state) => state.status === "running" && state.dirty);
      const failed = yield* service.quit({ threadId, save: true }).pipe(Effect.flip);
      expect(failed.reason).toBe("saveFailed");
      expect(closes()).toBe(0);
      expect(ended()).toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("a save the hook never answers is not confirmed, and nothing closes", () =>
    Effect.gen(function* () {
      const { service, openRunning, awaitState, closes, ended } = yield* fakecad(
        "hook-save-silent",
        { dirty: true, hook: { save: "silent" } },
        HOOKED,
        { timings: { hookAnswer: Duration.millis(500) } },
      );
      yield* openRunning;
      yield* awaitState((state) => state.status === "running" && state.dirty);
      const failed = yield* service.quit({ threadId, save: true }).pipe(Effect.flip);
      expect(failed.reason).toBe("saveNotConfirmed");
      expect(closes()).toBe(0);
      expect(ended()).toBeNull();
    }).pipe(Effect.scoped),
  );
});

liveShared("A program whose hook declares every core message", (it) => {
  it.effect("takes nothing from it that only Blender's hook says: agent, viewport or reload", () =>
    Effect.gen(function* () {
      const { service, openRunning, awaitState, hookCommands } = yield* fakecad(
        "hook-rogue",
        { close: "exits", hook: { rogue: true } },
        HOOK_QUITS,
      );
      yield* openRunning;
      const shown = yield* awaitState((state) => state.status === "running" && state.dirty);
      expect(shown).not.toHaveProperty("agentActing");
      expect(shown).not.toHaveProperty("reloadKept");
      expect(yield* service.keptCopies(threadId)).toEqual([]);
      yield* service.quit({ threadId, save: false });
      // The staged copy was never its, so nothing is kept of it at the end either.
      const last = card(
        yield* awaitState((state) => state.status !== "running" && state.status !== "starting"),
      );
      expect(last).not.toMatchObject({ recovery: true });
      expect((yield* service.keptCopies(threadId)).filter((copy) => copy.recovery)).toEqual([]);
      // Declared, but never sent: an agent's words, or Blender's own.
      expect(
        hookCommands().filter(
          (command) => !["quit", "diskChanged", "panesHidden"].includes(command.type),
        ),
      ).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "refuses a user profile whose hook names {plugin}, which T3 writes only for its own",
    () =>
      Effect.gen(function* () {
        const { service, launches } = yield* fakecad("hook-plugin", {}, NAMES_T3_PLUGIN);
        const failed = yield* service
          .open({ threadId, relativePath: "drawing.fcad" }, { profile: NAMES_T3_PLUGIN })
          .pipe(Effect.flip);
        expect(failed.reason).toBe("hookPluginUnwritten");
        expect(launches).toThrow();
      }).pipe(Effect.scoped),
  );
  it.effect("a quit names its kind and a deadline, and the hook's word ends it", () =>
    Effect.gen(function* () {
      const { service, openRunning, awaitState, awaitStatus, hookCommands, closes, ended } =
        yield* fakecad("hook-quit", { hook: {} }, HOOK_QUITS);
      yield* openRunning;
      yield* awaitState((state) => state.status === "running" && !state.dirty);
      const before = yield* Clock.currentTimeMillis;
      yield* service.quit({ threadId, save: false });
      expect(yield* awaitStatus("stopped")).toEqual({ status: "stopped" });
      const [quit] = hookCommands();
      expect(quit).toMatchObject({ type: "quit", kind: "close" });
      expect(quit).not.toHaveProperty("save");
      expect(quit?.["deadline"]).toBeGreaterThan(before);
      // Asked through its hook, never by a close request to its window.
      expect(closes()).toBe(0);
      expect(ended()).toBe("quit:close");
    }).pipe(Effect.scoped),
  );

  it.effect("Save and quit is one quit of that kind, with a deadline too", () =>
    Effect.gen(function* () {
      const { dir, service, openRunning, awaitState, awaitStatus, hookCommands, ended } =
        yield* fakecad("hook-save-quit", { dirty: true, hook: {} }, HOOK_QUITS);
      yield* openRunning;
      yield* awaitState((state) => state.status === "running" && state.dirty);
      yield* service.quit({ threadId, save: true });
      expect(yield* awaitStatus("stopped")).toEqual({ status: "stopped" });
      expect(NodeFS.readFileSync(NodePath.join(dir, "drawing.fcad"), "utf8")).toBe(
        "drawing\nsaved\n",
      );
      expect(hookCommands().map((command) => [command.type, command["kind"]])).toEqual([
        ["quit", "saveAndQuit"],
      ]);
      expect(typeof hookCommands()[0]?.["deadline"]).toBe("number");
      expect(ended()).toBe("quit:saveAndQuit");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "a Save and quit its hook takes and never finishes is not confirmed, and it runs on",
    () =>
      Effect.gen(function* () {
        const { service, openRunning, awaitState, ended } = yield* fakecad(
          "hook-save-stalls",
          { dirty: true, hook: { quit: "stalls" } },
          HOOK_QUITS,
          { timings: { hookAnswer: Duration.millis(500) } },
        );
        yield* openRunning;
        yield* awaitState((state) => state.status === "running" && state.dirty);
        const failed = yield* service.quit({ threadId, save: true }).pipe(Effect.flip);
        expect(failed.reason).toBe("saveNotConfirmed");
        expect(ended()).toBeNull();
      }).pipe(Effect.scoped),
  );

  it.effect("a quit its hook takes and never finishes is still in progress, and it runs on", () =>
    Effect.gen(function* () {
      const { service, openRunning, awaitState, ended } = yield* fakecad(
        "hook-quit-stalls",
        { hook: { quit: "stalls" } },
        HOOK_QUITS,
        { timings: { hookAnswer: Duration.millis(500) } },
      );
      yield* openRunning;
      yield* awaitState((state) => state.status === "running" && !state.dirty);
      const failed = yield* service.quit({ threadId, save: false }).pipe(Effect.flip);
      expect(failed.reason).toBe("quitInProgress");
      expect(ended()).toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("a discard its hook never confirms leaves it open, however often it is asked", () =>
    Effect.gen(function* () {
      const { service, openRunning, awaitState, ended } = yield* fakecad(
        "hook-discard-silent",
        { dirty: true, hook: { quit: "silent" } },
        HOOK_QUITS,
        { timings: { hookAnswer: Duration.millis(500) } },
      );
      yield* openRunning;
      yield* awaitState((state) => state.status === "running" && state.dirty);
      const discard = service
        .quit({
          threadId,
          save: false,
          discard: true,
          openFile: { kind: "workspace", relativePath: "drawing.fcad" },
        })
        .pipe(Effect.flip);
      expect((yield* discard).reason).toBe("discardUnconfirmed");
      expect((yield* discard).reason).toBe("discardUnconfirmed");
      expect(ended()).toBeNull();
      expect((yield* firstState(service)).status).toBe("running");
    }).pipe(Effect.scoped),
  );

  it.effect("a Save and quit that saved and never exits is in progress, and it runs on", () =>
    Effect.gen(function* () {
      const { service, openRunning, awaitState, ended } = yield* fakecad(
        "hook-saved-stalls",
        { dirty: true, hook: { quit: "savesThenStalls" } },
        HOOK_QUITS,
        { timings: { hookAnswer: Duration.millis(500) } },
      );
      yield* openRunning;
      yield* awaitState((state) => state.status === "running" && state.dirty);
      const failed = yield* service.quit({ threadId, save: true }).pipe(Effect.flip);
      expect(failed.reason).toBe("quitInProgress");
      expect(ended()).toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("a quit joining a close its hook took and never finished is in progress too", () =>
    Effect.gen(function* () {
      const { dir, service, openRunning, awaitState, ended } = yield* fakecad(
        "hook-join-stalls",
        { dirty: true, hook: { quit: "stalls" } },
        HOOK_QUITS,
        { timings: { hookAnswer: Duration.millis(500) } },
      );
      yield* openRunning;
      yield* awaitState((state) => state.status === "running" && state.dirty);
      yield* service.closeOnSettle({ threadId });
      yield* fileAppears(dir, NodePath.join(dir, "hook.log"));
      const failed = yield* service.quit({ threadId, save: false }).pipe(Effect.flip);
      expect(failed.reason).toBe("quitInProgress");
      expect(ended()).toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("a discard its hook never took isn't confirmed by a close it did take", () =>
    Effect.gen(function* () {
      const { dir, service, openRunning, awaitState, ended } = yield* fakecad(
        "hook-discard-close",
        { dirty: true, hook: { quit: "acceptsCloseOnly" } },
        HOOK_QUITS,
        { timings: { hookAnswer: Duration.millis(500) } },
      );
      yield* openRunning;
      yield* awaitState((state) => state.status === "running" && state.dirty);
      yield* service.closeOnSettle({ threadId });
      yield* fileAppears(dir, NodePath.join(dir, "hook.log"));
      const failed = yield* service
        .quit({
          threadId,
          save: false,
          discard: true,
          openFile: { kind: "workspace", relativePath: "drawing.fcad" },
        })
        .pipe(Effect.flip);
      expect(failed.reason).toBe("discardUnconfirmed");
      expect(ended()).toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("a program left open after its hook went away mid-quit is unknown again", () =>
    Effect.gen(function* () {
      const { service, openRunning, awaitState, ended } = yield* fakecad(
        "hook-drops-quit",
        { hook: { quit: "drops", held: true } },
        HOOK_QUITS,
        { timings: { hookAnswer: Duration.millis(500) } },
      );
      yield* openRunning;
      yield* awaitState((state) => state.status === "running" && !state.dirty);
      const failed = yield* service.quit({ threadId, save: false }).pipe(Effect.flip);
      expect(failed.reason).toBe("quitUnanswered");
      const fallen = yield* awaitState(
        (state) => state.status === "running" && state.unsavedUnknown === true,
      );
      // Nor does its word on what holds a close stand.
      expect(fallen).not.toHaveProperty("quitHeld");
      expect(ended()).toBeNull();
    }).pipe(Effect.scoped),
  );
});

liveShared("A program whose hook reloads", (it) => {
  const recoveryOfDrawing = (dir: string) =>
    recoveryOf(
      NodePath.join(dir, "userdata", "hosted-programs", "blender"),
      "fakecad|workspace:drawing.fcad",
    );

  it.effect(
    "checks its revision after a change on disk, and keeps its staged work as its own",
    () =>
      Effect.gen(function* () {
        const { dir, openRunning, awaitState, hookCommands } = yield* fakecad(
          "hook-reload",
          { hook: {} },
          HOOK_RELOADS,
        );
        yield* openRunning;
        yield* awaitState((state) => state.status === "running" && !state.dirty);
        NodeFS.appendFileSync(NodePath.join(dir, "drawing.fcad"), "changed elsewhere\n");
        const kept = yield* awaitState(
          (state) => state.status === "running" && "reloadKept" in state,
        );
        expect(kept).toMatchObject({ reloadKept: { key: "fakecad|workspace:drawing.fcad" } });
        expect(recoveryOfDrawing(dir)).toMatchObject({
          record: { profile: "fakecad", recovery: true, reloaded: true },
          contents: "unsaved work",
        });
        expect(hookCommands()[0]).toMatchObject({
          type: "diskChanged",
          path: NodePath.join(NodeFS.realpathSync(dir), "drawing.fcad"),
          revision: expect.stringMatching(/^\d+:\d+:\d+:\d+:\d+$/),
        });
      }).pipe(Effect.scoped),
  );

  it.effect(
    "takes no save from a hook that can't save, and no answer to a quit it never sent",
    () =>
      Effect.gen(function* () {
        const { dir, service, openRunning, awaitState } = yield* fakecad(
          "hook-unasked",
          { hook: { unasked: true } },
          HOOK_RELOADS,
        );
        yield* openRunning;
        yield* awaitState((state) => state.status === "running" && !state.dirty);
        NodeFS.appendFileSync(NodePath.join(dir, "drawing.fcad"), "changed elsewhere\n");
        yield* awaitState((state) => state.status === "running" && state.dirty);
        // Its copy still stands: no save retired it.
        expect(yield* service.keptCopies(threadId)).toHaveLength(1);
        expect(recoveryOfDrawing(dir)?.contents).toBe("unsaved work");
      }).pipe(Effect.scoped),
  );

  it.effect("keeps no displaced work from a restore that wasn't asked to replace any", () =>
    Effect.gen(function* () {
      const { dir, service, openRunning, awaitState } = yield* fakecad(
        "hook-restore",
        { hook: {} },
        HOOK_RELOADS,
      );
      yield* openRunning;
      yield* awaitState((state) => state.status === "running" && !state.dirty);
      NodeFS.appendFileSync(NodePath.join(dir, "drawing.fcad"), "changed elsewhere\n");
      yield* awaitState((state) => state.status === "running" && state.dirty);
      yield* service.reopen({ threadId, key: "fakecad|workspace:drawing.fcad", restore: true });
      expect(yield* firstState(service)).not.toHaveProperty("reloadKept");
      expect(recoveryOfDrawing(dir)?.contents).toBe("unsaved work");
      // Nor at the end of the run, which finds what the restore staged.
      yield* service.quit({ threadId, save: false });
      yield* awaitState((state) => state.status !== "running" && state.status !== "starting");
      expect(recoveryOfDrawing(dir)?.contents).toBe("unsaved work");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps work its hook staged for a reload at the end of the run, named apart from its note",
    () =>
      Effect.gen(function* () {
        const { dir, service, openRunning, awaitState } = yield* fakecad(
          "hook-stage-json",
          { hook: { stageExt: ".json", stageOnly: true } },
          HOOK_JSON,
        );
        yield* openRunning;
        yield* awaitState((state) => state.status === "running" && !state.dirty);
        NodeFS.appendFileSync(NodePath.join(dir, "drawing.fcad"), "changed elsewhere\n");
        yield* awaitState((state) => state.status === "running" && "quitHeld" in state);
        yield* service.quit({ threadId, save: false });
        yield* awaitState((state) => state.status !== "running" && state.status !== "starting");
        expect(recoveryOfDrawing(dir)).toMatchObject({
          record: { profile: "fakecad", recovery: true, reloaded: true },
          contents: "unsaved work",
        });
      }).pipe(Effect.scoped),
  );

  it.effect("takes no save answered after T3 stopped waiting for it", () =>
    Effect.gen(function* () {
      const { dir, service, openRunning, awaitState, closes } = yield* fakecad(
        "hook-late-save",
        { hook: { save: "late" } },
        HOOK_SAVES_RELOADS,
        { timings: { hookAnswer: Duration.millis(500) } },
      );
      yield* openRunning;
      yield* awaitState((state) => state.status === "running" && !state.dirty);
      NodeFS.appendFileSync(NodePath.join(dir, "drawing.fcad"), "changed elsewhere\n");
      yield* awaitState((state) => state.status === "running" && "reloadKept" in state);
      // The kept copy is the scene again, so a real save of it would retire it.
      yield* service.reopen({ threadId, key: "fakecad|workspace:drawing.fcad", restore: true });
      const failed = yield* service.quit({ threadId, save: true }).pipe(Effect.flip);
      expect(failed.reason).toBe("saveNotConfirmed");
      yield* awaitState((state) => state.status === "running" && "quitHeld" in state);
      expect((yield* service.keptCopies(threadId)).filter((copy) => copy.recovery)).toHaveLength(1);
      expect(closes()).toBe(0);
    }).pipe(Effect.scoped),
  );

  // A copy kept by a reload, then restored so the scene holds its work: what a real save or
  // discard of the scene would retire.
  const keptAndRestored = (
    dir: string,
    service: HostedProgram.HostedProgram["Service"],
    awaitState: (
      until: (state: HostedBlenderThreadState) => boolean,
    ) => Effect.Effect<HostedBlenderThreadState>,
  ) =>
    Effect.gen(function* () {
      yield* awaitState((state) => state.status === "running" && !state.dirty);
      NodeFS.appendFileSync(NodePath.join(dir, "drawing.fcad"), "changed elsewhere\n");
      yield* awaitState((state) => state.status === "running" && "reloadKept" in state);
      yield* service.reopen({ threadId, key: "fakecad|workspace:drawing.fcad", restore: true });
    });
  const recoveries = (service: HostedProgram.HostedProgram["Service"]) =>
    service
      .keptCopies(threadId)
      .pipe(Effect.map((copies) => copies.filter((copy) => copy.recovery)));

  it.effect("a discard its hook takes only after T3 gave up on it is no discard", () =>
    Effect.gen(function* () {
      const { dir, service, openRunning, awaitState, ended } = yield* fakecad(
        "hook-late-discard",
        { hook: { quit: "lateAccept" } },
        HOOK_QUITS,
        { timings: { hookAnswer: Duration.millis(500) } },
      );
      yield* openRunning;
      yield* keptAndRestored(dir, service, awaitState);
      const failed = yield* service
        .quit({
          threadId,
          save: false,
          discard: true,
          openFile: { kind: "workspace", relativePath: "drawing.fcad" },
        })
        .pipe(Effect.flip);
      expect(failed.reason).toBe("discardUnconfirmed");
      yield* awaitState((state) => state.status !== "running" && state.status !== "starting");
      expect(ended()).toBe("late:discard");
      expect(yield* recoveries(service)).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("a Save and quit its hook saves only after T3 gave up on it is no confirmed save", () =>
    Effect.gen(function* () {
      const { dir, service, openRunning, awaitState, ended } = yield* fakecad(
        "hook-late-save-quit",
        { hook: { quit: "lateSaved" } },
        HOOK_QUITS,
        { timings: { hookAnswer: Duration.millis(500) } },
      );
      yield* openRunning;
      yield* keptAndRestored(dir, service, awaitState);
      const failed = yield* service.quit({ threadId, save: true }).pipe(Effect.flip);
      expect(failed.reason).toBe("saveNotConfirmed");
      // Read, and not taken for a confirmed save of the run.
      yield* awaitState((state) => state.status === "running" && "quitHeld" in state);
      const stateDir = NodeFS.readFileSync(NodePath.join(dir, "state-dir"), "utf8");
      expect(
        JSON.parse(NodeFS.readFileSync(NodePath.join(stateDir, "run.json"), "utf8")),
      ).toMatchObject({
        saved: false,
      });
      yield* awaitState((state) => state.status !== "running" && state.status !== "starting");
      expect(ended()).toBe("late:saveAndQuit");
      expect(yield* recoveries(service)).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("a restore its hook answers only after T3 gave up on it keeps nothing it names", () =>
    Effect.gen(function* () {
      const { dir, service, openRunning, awaitState } = yield* fakecad(
        "hook-late-restore",
        { hook: { restore: "late" } },
        HOOK_RELOADS,
        { timings: { hookAnswer: Duration.millis(500) } },
      );
      yield* openRunning;
      yield* awaitState((state) => state.status === "running" && !state.dirty);
      NodeFS.appendFileSync(NodePath.join(dir, "drawing.fcad"), "changed elsewhere\n");
      yield* awaitState((state) => state.status === "running" && "reloadKept" in state);
      const failed = yield* service
        .reopen({
          threadId,
          key: "fakecad|workspace:drawing.fcad",
          restore: true,
          replaceUnsaved: true,
        })
        .pipe(Effect.flip);
      expect(failed.reason).toBe("noReply");
      yield* awaitState((state) => state.status === "running" && "quitHeld" in state);
      expect(recoveryOfDrawing(dir)?.contents).toBe("unsaved work");
    }).pipe(Effect.scoped),
  );
});

liveShared("A program whose hook only restores", (it) => {
  it.effect("a crashed card says where its kept copy is, since Reopen can't restore it", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir("hook-restores-card");
      const real = NodeFS.realpathSync(dir);
      const launchDir = NodePath.join(
        dir,
        "userdata",
        "hosted-programs",
        "fakecad",
        "launches",
        "left",
      );
      NodeFS.mkdirSync(NodePath.join(launchDir, "tmp"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(dir, "drawing.fcad"), "drawing\n");
      NodeFS.writeFileSync(
        NodePath.join(launchDir, "launch.json"),
        JSON.stringify({
          threadId,
          relativePath: "drawing.fcad",
          role: "working",
          workspaceRoot: real,
          profile: "fakecad",
        }),
      );
      NodeFS.writeFileSync(
        NodePath.join(launchDir, "tmp", "drawing_1_autosave.fcad"),
        "autosaved work",
      );
      const restores: HostedProgramProfile = {
        ...HOOK_RESTORES,
        recovery: { files: [{ name: "{stem}_#_autosave.fcad" }], note: "FakeCAD autosaves." },
      };
      const bin = fakeTools(dir);
      const service = yield* serviceFor(
        layerFor({
          env: { PATH: bin },
          helper: NodePath.join(bin, "helper"),
          workspaceRoot: dir,
          baseDir: dir,
        }).pipe(
          Layer.provide(Layer.succeed(AgentProfiles, fixedProfiles([BLENDER_PROFILE, restores]))),
        ),
      );
      const state = yield* service
        .threadState(threadId)
        .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
      const [crashed] = othersOf(state);
      assert(crashed?.status === "crashed");
      const [copy] = crashed.copies;
      expect(copy?.recovery).toBe(true);
      assert(copy?.copyPath !== undefined, "the card names where the copy is");
      expect(NodeFS.readFileSync(copy.copyPath, "utf8")).toBe("autosaved work");
    }).pipe(Effect.scoped, onTestClock),
  );

  it.effect(
    "records that its launch stages a restore's work, for its end and salvage to keep",
    () =>
      Effect.gen(function* () {
        const { dir, openRunning, launchRecord } = yield* fakecad(
          "hook-restores",
          { hook: {} },
          HOOK_RESTORES,
        );
        yield* openRunning;
        yield* fileAppears(dir, NodePath.join(dir, "launch-record.json"));
        expect(launchRecord()).toMatchObject({ profile: "fakecad", stagedExtensions: [".fcad"] });
      }).pipe(Effect.scoped),
  );
});

liveShared("A program whose hook says nothing yet", (it) => {
  it.effect(
    "keeps the autosave of edits its title showed after a save, once its hook is gone",
    () =>
      Effect.gen(function* () {
        const { openRunning, awaitState, answer } = yield* fakecad(
          "hook-saved-then-edited",
          { dirty: true, hook: {} },
          HOOK_MARKED,
        );
        yield* openRunning;
        yield* awaitState((state) => state.status === "running" && state.dirty);
        answer("save-in-program");
        yield* awaitState((state) => state.status === "running" && !state.dirty);
        // The hook goes as the title shows a new edit: the save no longer has the last word.
        answer("edit-and-drop");
        yield* awaitState((state) => state.status === "running" && state.dirty);
        answer("crash");
        const ended = yield* awaitState(
          (state) => state.status !== "running" && state.status !== "starting",
        );
        expect(card(ended)).toEqual({
          status: "crashed",
          relativePath: "drawing.fcad",
          recovery: true,
        });
      }).pipe(Effect.scoped),
  );

  it.effect("forgets what its hook said holds a close once the hook goes away", () =>
    Effect.gen(function* () {
      const { openRunning, awaitState } = yield* fakecad(
        "hook-drops-held",
        { hook: { drop: true, held: true } },
        HOOKED,
      );
      yield* openRunning;
      yield* awaitState((state) => state.status === "running" && "quitHeld" in state);
      const fallen = yield* awaitState(
        (state) => state.status === "running" && state.unsavedUnknown === true,
      );
      expect(fallen).not.toHaveProperty("quitHeld");
    }).pipe(Effect.scoped),
  );

  it.effect("is unknown, never clean, until its hook's first state", () =>
    Effect.gen(function* () {
      const { openRunning } = yield* fakecad("hook-no-state", { hook: { state: "never" } }, HOOKED);
      expect(yield* openRunning).toMatchObject({ dirty: false, unsavedUnknown: true });
    }).pipe(Effect.scoped),
  );

  it.effect("is unknown again once its hook's connection is gone", () =>
    Effect.gen(function* () {
      const { openRunning, awaitState } = yield* fakecad(
        "hook-drops",
        { hook: { drop: true } },
        HOOKED,
      );
      yield* openRunning;
      yield* awaitState(
        (state) => state.status === "running" && !("unsavedUnknown" in state) && !state.dirty,
      );
      yield* awaitState((state) => state.status === "running" && state.unsavedUnknown === true);
    }).pipe(Effect.scoped),
  );
});

/** FakeCAD opening a working copy by default, as Blender's profile does. */
const FAKECAD_COPIES: HostedProgramProfile = {
  ...FAKECAD,
  project: { ...FAKECAD.project, defaultOpen: "workingCopy" },
};
/** FakeCAD opening a folder project, as Ableton opens a set. */
const FAKECAD_FOLDER: HostedProgramProfile = {
  ...FAKECAD,
  launch: { ...FAKECAD.launch, command: ["fakecad", "{folder}"] },
  project: { kind: "folder", extensions: [], defaultOpen: "direct" },
};
/** FakeCAD with no project: it starts empty. */
const FAKECAD_EMPTY: HostedProgramProfile = {
  ...FAKECAD,
  launch: { ...FAKECAD.launch, command: ["fakecad"] },
  project: { kind: "none", extensions: [], defaultOpen: "direct" },
};

const isRunning = (state: HostedBlenderThreadState) => state.status === "running";
/** Running, and its title has said it is saved. */
const knownClean = (state: HostedBlenderThreadState) =>
  state.status === "running" && !state.dirty && state.unsavedUnknown === undefined;

/** The working copy the thread's state names as its copy-back target, or none. */
/** The copy the thread's state names as `profile`'s copy-back target. */
const copyIn = (state: HostedBlenderThreadState, profile = "fakecad") =>
  "copyTargets" in state
    ? state.copyTargets?.find((target) => target.profile === profile)?.copy
    : undefined;

const copyTargetOf = (
  service: HostedProgram.HostedProgram["Service"],
  id: ThreadId,
  profile = "fakecad",
) =>
  service.threadState(id).pipe(
    Stream.runHead,
    Effect.map(Option.getOrThrow),
    Effect.map((state) => copyIn(state, profile) ?? "none"),
  );

const firstStateOf = (service: HostedProgram.HostedProgram["Service"], id: ThreadId) =>
  service
    .threadState(id)
    .pipe(Stream.runHead, Effect.map(Option.getOrThrow), Effect.map(shownProgram));

/** What every launch folder says it is for, as the next start's salvage reads it. */
const launchRecords = (dir: string) => {
  const programs = NodePath.join(dir, "userdata", "hosted-programs");
  return NodeFS.readdirSync(programs).flatMap((program) => {
    const launches = NodePath.join(programs, program, "launches");
    return (NodeFS.existsSync(launches) ? NodeFS.readdirSync(launches) : []).flatMap((launch) => {
      const record = NodePath.join(launches, launch, "launch.json");
      return NodeFS.existsSync(record)
        ? [JSON.parse(NodeFS.readFileSync(record, "utf8")) as { readonly threadId: string }]
        : [];
    });
  });
};

/** A thread's states as they come, for a second thread beside the fixture's own. */
const statesOf = Effect.fn(function* (
  service: HostedProgram.HostedProgram["Service"],
  id: ThreadId,
) {
  const states = yield* Queue.unbounded<HostedBlenderThreadState>();
  yield* service.threadState(id).pipe(
    Stream.runForEach((state) => Queue.offer(states, shownProgram(state))),
    Effect.forkScoped,
  );
  return (until: (state: HostedBlenderThreadState) => boolean) =>
    Queue.take(states).pipe(Effect.repeat({ until }));
});

liveShared("Open modes and working copies for any program", (it) => {
  it.effect("a working copy is owner-only on a host whose ACL calls won't load", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir("copy-no-acl");
      const master = NodePath.join(dir, "drawing.fcad");
      const copy = NodePath.join(dir, "drawing.wip.fcad");
      NodeFS.writeFileSync(master, "drawing", { mode: 0o644 });
      // musl and other hosts without glibc's libc.so.6.
      using _noLibc = vi.spyOn(aclLoader, "load").mockImplementation(() => {
        throw new Error("libc.so.6: cannot open shared object file");
      });
      expect(yield* createWorkingCopy(master, copy)).toBe(true);
      expect(NodeFS.readFileSync(copy, "utf8")).toBe("drawing");
      expect(NodeFS.statSync(copy).mode & 0o7777).toBe(0o600);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  const copyName = workingCopyName("drawing.fcad", threadId, FAKECAD);

  it.effect("every open follows the profile's default unless it says otherwise", () =>
    Effect.gen(function* () {
      const copies = yield* fakecad("mode-default-copy", {}, FAKECAD_COPIES);
      yield* copies.service.open(
        { threadId, relativePath: "drawing.fcad" },
        { profile: FAKECAD_COPIES },
      );
      expect(yield* copies.awaitState(isRunning)).toMatchObject({ relativePath: copyName });
      expect(NodeFS.readFileSync(NodePath.join(copies.dir, copyName), "utf8")).toBe("drawing\n");
      expect(copies.launches()[0]?.program.at(-1)).toBe(
        NodePath.join(NodeFS.realpathSync(copies.dir), copyName),
      );
      // The master it came from is the thread's, for its copies menu.
      expect(yield* firstMaster(copies.service, threadId, "fakecad")).toMatchObject({
        status: "notOpen",
        relativePath: "drawing.fcad",
      });
      // Asked again, the copy already open is the answer: nothing new starts or is copied.
      yield* copies.service.open(
        { threadId, relativePath: "drawing.fcad" },
        { profile: FAKECAD_COPIES },
      );
      expect(copies.launches()).toHaveLength(1);

      const direct = yield* fakecad("mode-default-direct", {});
      yield* direct.service.open({ threadId, relativePath: "drawing.fcad" }, { profile: FAKECAD });
      expect(yield* direct.awaitState(isRunning)).toMatchObject({ relativePath: "drawing.fcad" });
      expect(NodeFS.existsSync(NodePath.join(direct.dir, copyName))).toBe(false);

      // The person's open follows the default too; `workingCopy: false` opens the file itself.
      const person = yield* fakecad("mode-default-person", {}, FAKECAD_COPIES);
      yield* person.openRunning;
      expect(yield* firstState(person.service)).toMatchObject({ relativePath: copyName });
      const own = yield* fakecad("mode-default-own", {}, FAKECAD_COPIES);
      yield* own.service.open(
        { threadId, relativePath: "drawing.fcad", workingCopy: false },
        { profile: FAKECAD_COPIES },
      );
      expect(yield* own.awaitState(isRunning)).toMatchObject({ relativePath: "drawing.fcad" });
      expect(NodeFS.existsSync(NodePath.join(own.dir, copyName))).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("direct opens of one file share one program across threads, counted once", () =>
    Effect.gen(function* () {
      const { service, awaitState, launches, ended, closes } = yield* fakecad("mode-shared", {
        close: "exits",
      });
      const awaitOther = yield* statesOf(service, otherThreadId);
      yield* service.open({ threadId, relativePath: "drawing.fcad" }, { profile: FAKECAD });
      yield* awaitState(isRunning);
      yield* service.open(
        { threadId: otherThreadId, relativePath: "drawing.fcad" },
        { profile: FAKECAD },
      );
      expect(yield* awaitOther(isRunning)).toMatchObject({ relativePath: "drawing.fcad" });
      expect(launches()).toHaveLength(1);
      const running = yield* service.runningPrograms.pipe(
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(running).toHaveLength(1);
      // The thread that opened it settles: the other keeps it, and nothing is closed.
      yield* service.closeOnSettle({ threadId });
      yield* awaitState((state) => state.status === "stopped");
      expect(closes()).toBe(0);
      const kept = yield* service
        .threadState(otherThreadId)
        .pipe(Stream.runHead, Effect.map(Option.getOrThrow), Effect.map(shownProgram));
      expect(kept).toMatchObject({ status: "running", relativePath: "drawing.fcad" });
      // The last thread settles: it closes, clean.
      yield* service.closeOnSettle({ threadId: otherThreadId });
      yield* awaitOther((state) => state.status === "stopped");
      expect(ended()).toBe("closed");
    }).pipe(Effect.scoped),
  );

  it.effect("a folder project opens the real folder, working on the original", () =>
    Effect.gen(function* () {
      const { dir, service, awaitState, launches } = yield* fakecad(
        "mode-folder",
        {},
        FAKECAD_FOLDER,
      );
      NodeFS.mkdirSync(NodePath.join(dir, "set"));
      NodeFS.writeFileSync(NodePath.join(dir, "set", "media.wav"), "audio\n");
      yield* service.open({ threadId, relativePath: "set" }, { profile: FAKECAD_FOLDER });
      expect(yield* awaitState(isRunning)).toMatchObject({
        relativePath: "set",
        workingOnOriginal: true,
      });
      expect(launches()[0]?.program).toEqual([
        NodePath.join(dir, "bin", "fakecad"),
        NodePath.join(NodeFS.realpathSync(dir), "set"),
      ]);
      // A folder is never copied, whoever asks.
      const refused = yield* service
        .open({ threadId, relativePath: "set", workingCopy: true }, { profile: FAKECAD_FOLDER })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("workingCopyUnsupported");
      expect(NodeFS.readdirSync(dir).filter((name) => name.startsWith("set."))).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "a file profile with no extensions opens any file, and a folder one the workspace",
    () =>
      Effect.gen(function* () {
        const ANY_FILE: HostedProgramProfile = {
          ...FAKECAD,
          project: { kind: "file", extensions: [], defaultOpen: "direct" },
        };
        const anyFile = yield* fakecad("mode-any-file", {}, ANY_FILE);
        NodeFS.writeFileSync(NodePath.join(anyFile.dir, "notes.txt"), "notes\n");
        yield* anyFile.service.open({ threadId, relativePath: "notes.txt" }, { profile: ANY_FILE });
        expect(yield* anyFile.awaitState(isRunning)).toMatchObject({ relativePath: "notes.txt" });

        const workspace = yield* fakecad("mode-folder-workspace", {}, FAKECAD_FOLDER);
        yield* workspace.service.open({ threadId, relativePath: "." }, { profile: FAKECAD_FOLDER });
        yield* workspace.awaitState(isRunning);
        expect(workspace.launches()[0]?.program.at(-1)).toBe(NodeFS.realpathSync(workspace.dir));
      }).pipe(Effect.scoped),
  );

  it.effect("a profile with no project starts empty", () =>
    Effect.gen(function* () {
      const { dir, service, awaitState, launches } = yield* fakecad(
        "mode-empty",
        {},
        FAKECAD_EMPTY,
      );
      yield* service.open({ threadId }, { profile: FAKECAD_EMPTY });
      expect(yield* awaitState(isRunning)).toMatchObject({
        relativePath: "FakeCAD",
        openFile: { kind: "untitled" },
      });
      expect(launches()[0]?.program).toEqual([NodePath.join(dir, "bin", "fakecad")]);
    }).pipe(Effect.scoped),
  );

  it.effect("a profile with no project reopens empty from its card, keeping the card's copy", () =>
    Effect.gen(function* () {
      const autosaving: HostedProgramProfile = {
        ...FAKECAD_EMPTY,
        recovery: {
          files: [{ name: "{stem}.autosave", untitled: "Unnamed.autosave" }],
          note: "FakeCAD autosaves.",
        },
      };
      const { dir, service, awaitState, answer } = yield* fakecad(
        "mode-empty-reopen",
        { dirty: true },
        autosaving,
      );
      yield* service.open({ threadId }, { profile: autosaving });
      yield* awaitState(isRunning);
      const launches = NodePath.join(dir, "userdata", "hosted-programs", "fakecad", "launches");
      const tmp = NodePath.join(launches, NodeFS.readdirSync(launches)[0]!, "tmp");
      NodeFS.mkdirSync(tmp, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(tmp, "Unnamed.autosave"), "untitled work");
      answer("crash");
      const crashed = yield* awaitState((state) => state.status === "crashed");
      assert(crashed.status === "crashed");
      const [copy] = crashed.copies;
      expect(copy).toMatchObject({ file: { kind: "untitled" }, recovery: true, startsEmpty: true });
      // Open would replace the copy at its end; Reopen starts it empty beside the copy.
      const refused = yield* service.open({ threadId }, { profile: autosaving }).pipe(Effect.flip);
      expect(refused.reason).toBe("recoveryPending");
      yield* service.reopen(
        { threadId, key: copy!.key, restore: false, profile: "fakecad" },
        { profile: autosaving },
      );
      yield* awaitState(isRunning);
      const [kept] = yield* service.keptCopies(threadId);
      expect(kept?.key).toBe(copy!.key);
      expect(NodeFS.readFileSync(kept!.copyPath!, "utf8")).toBe("untitled work");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "copy-back copies the whole file over an unchanged master, keeping who may read it, and asks once it changed",
    () =>
      Effect.gen(function* () {
        const { dir, service, awaitState } = yield* fakecad("copy-back", { hook: {} }, HOOKED);
        // A private master stays private, with its group and, where the drive keeps them, the
        // ACL that shares it.
        NodeFS.chmodSync(NodePath.join(dir, "drawing.fcad"), 0o600);
        const group = (process.getgroups?.() ?? []).find((gid) => gid !== process.getegid?.());
        if (group !== undefined) NodeFS.chownSync(NodePath.join(dir, "drawing.fcad"), -1, group);
        const aclOf = (file: string) =>
          NodeChildProcess.execFileSync("getfacl", ["-p", "--omit-header", "--skip-base", file], {
            encoding: "utf8",
          });
        const acl = (() => {
          try {
            NodeChildProcess.execFileSync("setfacl", [
              "-m",
              "u:nobody:r",
              NodePath.join(dir, "drawing.fcad"),
            ]);
            return aclOf(NodePath.join(dir, "drawing.fcad"));
          } catch {
            return null;
          }
        })();
        yield* service.open(
          { threadId, relativePath: "drawing.fcad", workingCopy: true },
          { profile: HOOKED },
        );
        yield* awaitState(knownClean);
        const master = NodePath.join(dir, "drawing.fcad");
        const copy = NodePath.join(dir, copyName);
        const read = (file: string) => NodeFS.readFileSync(file, "utf8");
        const modeOf = (file: string) => NodeFS.statSync(file).mode & 0o7777;
        // The new copy is shared exactly as its master: the ACL's mask never becomes group access.
        expect({ mode: modeOf(copy), acl: acl === null ? null : aclOf(copy) }).toEqual({
          mode: acl === null ? 0o600 : 0o640,
          acl,
        });
        if (group !== undefined) expect(NodeFS.statSync(copy).gid).toBe(group);
        NodeFS.writeFileSync(copy, "mine\n");
        expect(
          yield* service.copyBack({
            profile: "fakecad",
            threadId: threadId,
            copy: yield* copyTargetOf(service, threadId),
          }),
        ).toEqual({ status: "copied" });
        expect(read(master)).toBe("mine\n");
        expect(modeOf(master)).toBe(acl === null ? 0o600 : 0o640);
        if (group !== undefined) expect(NodeFS.statSync(master).gid).toBe(group);
        if (acl !== null) expect(aclOf(master)).toBe(acl);
        // The person changed the master since, and shared it: T3 asks rather than overwrite it.
        NodeFS.writeFileSync(master, "theirs\n");
        NodeFS.chmodSync(master, 0o664);
        NodeFS.writeFileSync(copy, "mine again\n");
        const asked = yield* service.copyBack({
          profile: "fakecad",
          threadId: threadId,
          copy: yield* copyTargetOf(service, threadId),
        });
        assert(asked.status === "masterChanged");
        expect(read(master)).toBe("theirs\n");
        // Changed again after asking: the answer was about another version, so it asks again.
        NodeFS.writeFileSync(master, "theirs, later\n");
        const again = yield* service.copyBack({
          profile: "fakecad",
          threadId,
          masterRevision: asked.masterRevision,
          copy: asked.copy,
        });
        assert(again.status === "masterChanged");
        expect(read(master)).toBe("theirs, later\n");
        // Answered for the version there now, it copies.
        expect(
          yield* service.copyBack({
            profile: "fakecad",
            threadId,
            masterRevision: again.masterRevision,
            copy: again.copy,
          }),
        ).toEqual({
          status: "copied",
        });
        expect(read(master)).toBe("mine again\n");
        expect(modeOf(master)).toBe(0o664);
        // From then on the master is the copy's again: no question.
        NodeFS.writeFileSync(copy, "third\n");
        expect(
          yield* service.copyBack({
            profile: "fakecad",
            threadId: threadId,
            copy: yield* copyTargetOf(service, threadId),
          }),
        ).toEqual({ status: "copied" });
        expect(read(master)).toBe("third\n");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "copy-back that can't give the master's owner to what replaces it leaves the master",
    () =>
      Effect.gen(function* () {
        const { dir, service, awaitState } = yield* fakecad(
          "copy-back-owner",
          { hook: {} },
          HOOKED,
          {
            fileSystem: (base) => ({
              ...base,
              chown: (path) => Effect.fail(systemError("chown", path, "EPERM")),
            }),
          },
        );
        yield* service.open(
          { threadId, relativePath: "drawing.fcad", workingCopy: true },
          { profile: HOOKED },
        );
        yield* awaitState(knownClean);
        const master = NodePath.join(dir, "drawing.fcad");
        // Its new copy couldn't take the master's access either, so it is its owner's alone.
        expect(NodeFS.statSync(NodePath.join(dir, copyName)).mode & 0o7777).toBe(0o600);
        const before = NodeFS.statSync(master);
        NodeFS.writeFileSync(NodePath.join(dir, copyName), "mine\n");
        const refused = yield* service
          .copyBack({ profile: "fakecad", threadId, copy: yield* copyTargetOf(service, threadId) })
          .pipe(Effect.flip);
        expect(refused.reason).toBe("masterAccessNotKept");
        const after = NodeFS.statSync(master);
        expect(NodeFS.readFileSync(master, "utf8")).toBe("drawing\n");
        expect([after.ino, after.uid, after.gid, after.mode]).toEqual([
          before.ino,
          before.uid,
          before.gid,
          before.mode,
        ]);
        expect(NodeFS.readdirSync(dir).filter((name) => name.startsWith(".t3-copy-back-"))).toEqual(
          [],
        );
      }).pipe(Effect.scoped),
  );

  it.effect("programs sharing an extension each get their own copy, and never take another's", () =>
    Effect.gen(function* () {
      const OTHERCAD: HostedProgramProfile = { ...FAKECAD, id: "othercad", name: "OtherCAD" };
      // The thread goes on working, so a program's quit leaves its copy in the project.
      const { dir, service, awaitState } = yield* fakecad("copies-per-program", {}, FAKECAD, {
        threadSettled: false,
      });
      const read = (name: string) => NodeFS.readFileSync(NodePath.join(dir, name), "utf8");
      yield* service.open(
        { threadId, relativePath: "drawing.fcad", workingCopy: true },
        { profile: FAKECAD },
      );
      yield* awaitState(knownClean);
      const fakecadCopy = workingCopyName("drawing.fcad", threadId, FAKECAD);
      NodeFS.writeFileSync(NodePath.join(dir, fakecadCopy), "FakeCAD's saved work\n");
      yield* service.quit({ threadId, save: false }, { profile: "fakecad" });
      yield* awaitState((state) => state.status !== "running");
      yield* service.open(
        { threadId, relativePath: "drawing.fcad", workingCopy: true },
        { profile: OTHERCAD },
      );
      const othercadCopy = workingCopyName("drawing.fcad", threadId, OTHERCAD);
      expect(othercadCopy).not.toBe(fakecadCopy);
      expect(read(othercadCopy)).toBe("drawing\n");
      expect(read(fakecadCopy)).toBe("FakeCAD's saved work\n");
      // Two profiles naming their copies alike: the second never opens the first's.
      const SAME_NAME: HostedProgramProfile = {
        ...OTHERCAD,
        id: "samename",
        project: { ...FAKECAD.project, workingCopyName: "{stem}.wip-{tag}.fcad" },
      };
      const FIRST: HostedProgramProfile = { ...SAME_NAME, id: "firstname" };
      yield* service.quit({ threadId, save: false }, { profile: "othercad" });
      yield* awaitState((state) => state.status !== "running");
      yield* service.open(
        { threadId, relativePath: "drawing.fcad", workingCopy: true },
        { profile: FIRST },
      );
      yield* service.quit({ threadId, save: false }, { profile: "firstname" });
      yield* awaitState((state) => state.status !== "running");
      const refused = yield* service
        .open({ threadId, relativePath: "drawing.fcad", workingCopy: true }, { profile: SAME_NAME })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("copyNotSeparate");
    }).pipe(Effect.scoped),
  );

  it.effect("copy-back trusts a hooked program only on its hook's current word", () =>
    Effect.gen(function* () {
      const copyBackIn = (fixture: Effect.Success<ReturnType<typeof fakecad>>) =>
        Effect.gen(function* () {
          return yield* fixture.service
            .copyBack({
              profile: "fakecad",
              threadId,
              copy: yield* copyTargetOf(fixture.service, threadId),
            })
            .pipe(Effect.flip);
        });
      const openCopy = (fixture: Effect.Success<ReturnType<typeof fakecad>>) =>
        fixture.service.open(
          { threadId, relativePath: "drawing.fcad", workingCopy: true },
          { profile: HOOK_MARKED },
        );
      // Its hook hasn't said anything yet: a clean title is no word on the copy.
      const silent = yield* fakecad(
        "copy-back-hook-silent",
        { hook: { state: "never" } },
        HOOK_MARKED,
      );
      yield* openCopy(silent);
      yield* silent.awaitState(knownClean);
      expect((yield* copyBackIn(silent)).reason).toBe("copyUnsavedUnknown");
      expect(NodeFS.readFileSync(NodePath.join(silent.dir, "drawing.fcad"), "utf8")).toBe(
        "drawing\n",
      );
      // Its hook said unsaved, then went away: the clean title that takes over says nothing.
      const dropped = yield* fakecad(
        "copy-back-hook-dropped",
        { hook: { reportsDirty: true, drop: true } },
        HOOK_MARKED,
      );
      yield* openCopy(dropped);
      yield* dropped.awaitState((state) => state.status === "running" && state.dirty);
      yield* dropped.awaitState(knownClean);
      expect((yield* copyBackIn(dropped)).reason).toBe("copyUnsavedUnknown");
      expect(NodeFS.readFileSync(NodePath.join(dropped.dir, "drawing.fcad"), "utf8")).toBe(
        "drawing\n",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("copy-back from a program without a hook waits until that program is closed", () =>
    Effect.gen(function* () {
      const { dir, service, awaitState } = yield* fakecad("copy-back-closed-first", {}, FAKECAD, {
        threadSettled: false,
      });
      yield* service.open(
        { threadId, relativePath: "drawing.fcad", workingCopy: true },
        { profile: FAKECAD },
      );
      yield* awaitState(knownClean);
      const master = NodePath.join(dir, "drawing.fcad");
      NodeFS.writeFileSync(NodePath.join(dir, copyName), "mine\n");
      const copyBack = Effect.gen(function* () {
        return yield* service.copyBack({
          profile: "fakecad",
          threadId,
          copy: yield* copyTargetOf(service, threadId),
        });
      });
      // Running, even clean, it may have anything open: T3 can't tell.
      const refused = yield* copyBack.pipe(Effect.flip);
      expect(refused).toMatchObject({ reason: "programOpen", program: "FakeCAD" });
      expect(NodeFS.readFileSync(master, "utf8")).toBe("drawing\n");
      yield* service.quit({ threadId, save: false }, { profile: "fakecad" });
      yield* awaitState((state) => state.status !== "running");
      expect(yield* copyBack).toEqual({ status: "copied" });
      expect(NodeFS.readFileSync(master, "utf8")).toBe("mine\n");
    }).pipe(Effect.scoped),
  );

  it.effect("copy-back waits for unsaved work in the copy, and for a master open elsewhere", () =>
    Effect.gen(function* () {
      const unsaved = yield* fakecad("copy-back-unsaved", { dirty: true, hook: {} }, HOOKED);
      yield* unsaved.service.open(
        { threadId, relativePath: "drawing.fcad", workingCopy: true },
        { profile: HOOKED },
      );
      yield* unsaved.awaitState((state) => state.status === "running" && state.dirty);
      const refused = yield* unsaved.service
        .copyBack({
          profile: "fakecad",
          threadId: threadId,
          copy: yield* copyTargetOf(unsaved.service, threadId),
        })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("copyUnsaved");

      const { dir, service, awaitState, launches } = yield* fakecad(
        "master-open",
        { hook: {} },
        HOOKED,
      );
      // With no working copy there is nothing to copy back.
      const none = yield* service
        .copyBack({
          profile: "fakecad",
          threadId: threadId,
          copy: yield* copyTargetOf(service, threadId),
        })
        .pipe(Effect.flip);
      expect(none.reason).toBe("noWorkingCopy");
      yield* service.open(
        { threadId, relativePath: "drawing.fcad", workingCopy: true },
        { profile: HOOKED },
      );
      yield* awaitState(knownClean);
      // The working copy's master opens in its own program, FakeCAD here.
      yield* service.reopenMaster(threadId, "fakecad");
      yield* service.masterState(threadId, "fakecad").pipe(
        Stream.filter((state) => state.status === "running"),
        Stream.runHead,
      );
      const real = NodeFS.realpathSync(dir);
      expect(
        launches().map((launch) => launch.program.find((arg) => arg.endsWith(".fcad"))),
      ).toEqual([NodePath.join(real, copyName), NodePath.join(real, "drawing.fcad")]);
      const busy = yield* service
        .copyBack({
          profile: "fakecad",
          threadId: threadId,
          copy: yield* copyTargetOf(service, threadId),
        })
        .pipe(Effect.flip);
      expect(busy.reason).toBe("masterOpen");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "a finished thread's working copy of any program is held, and goes back on reopen",
    () =>
      Effect.gen(function* () {
        const { dir, service, awaitState } = yield* fakecad("held-any", { close: "exits" });
        yield* service.open(
          { threadId, relativePath: "drawing.fcad", workingCopy: true },
          { profile: FAKECAD },
        );
        yield* awaitState(isRunning);
        yield* service.closeOnSettle({ threadId });
        const real = NodeFS.realpathSync(dir);
        const held = yield* service.heldCopies.pipe(
          Stream.filter((list) => list.length > 0),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(held).toMatchObject([
          {
            threadId,
            master: NodePath.join(real, "drawing.fcad"),
            path: NodePath.join(real, copyName),
          },
        ]);
        expect(NodeFS.existsSync(NodePath.join(dir, copyName))).toBe(false);
        const shown = yield* awaitState(
          (state) => "copies" in state && state.copies[0].held === true,
        );
        assert("copies" in shown);
        yield* service.reopen({ threadId, key: shown.copies[0].key, restore: false });
        expect(yield* awaitState(isRunning)).toMatchObject({ relativePath: copyName });
        expect(NodeFS.readFileSync(NodePath.join(dir, copyName), "utf8")).toBe("drawing\n");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "a held copy of another program is recorded in its own folder, never where an older build sweeps Blender's",
    () =>
      Effect.gen(function* () {
        const { dir, layer, service, awaitState } = yield* fakecad("held-own-root", {
          close: "exits",
        });
        yield* service.open(
          { threadId, relativePath: "drawing.fcad", workingCopy: true },
          { profile: FAKECAD },
        );
        yield* awaitState(isRunning);
        yield* service.closeOnSettle({ threadId });
        yield* service.heldCopies.pipe(
          Stream.filter((list) => list.length > 0),
          Stream.runHead,
        );
        const blenders = NodePath.join(dir, "userdata", "hosted-blender", "working-copies");
        const own = NodePath.join(dir, "userdata", "hosted-programs", "fakecad", "working-copies");
        expect(NodeFS.existsSync(blenders) ? NodeFS.readdirSync(blenders) : []).toEqual([]);
        const [id] = NodeFS.readdirSync(own);
        assert(id !== undefined);
        // One an earlier build wrote among Blender's is read and changed where it is.
        NodeFS.mkdirSync(blenders, { recursive: true });
        NodeFS.renameSync(NodePath.join(own, id), NodePath.join(blenders, id));
        const later = yield* serviceFor(layer);
        const [held] = yield* later.heldCopies.pipe(
          Stream.filter((list) => list.length > 0),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        yield* later.keepHeld([{ id: held!.id, heldAt: held!.heldAt }]);
        expect(
          JSON.parse(NodeFS.readFileSync(NodePath.join(blenders, id, "record.json"), "utf8")),
        ).toMatchObject({ profile: "fakecad", kept: true });
        expect(NodeFS.existsSync(NodePath.join(own, id))).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect("a held copy's cleanup takes only backups named from the copy, never its master", () =>
    Effect.gen(function* () {
      // As a profile saved before T3 checked its backups may still name them.
      const STORED: HostedProgramProfile = {
        ...FAKECAD,
        project: { ...FAKECAD.project, backups: ["drawing.fcad", "{name}", "{name}.bak"] },
      };
      const { dir, service, awaitState } = yield* fakecad(
        "held-backups",
        { close: "exits" },
        STORED,
      );
      yield* service.open(
        { threadId, relativePath: "drawing.fcad", workingCopy: true },
        { profile: STORED },
      );
      yield* awaitState(isRunning);
      NodeFS.writeFileSync(NodePath.join(dir, `${copyName}.bak`), "backup");
      yield* service.closeOnSettle({ threadId });
      yield* service.heldCopies.pipe(
        Stream.filter((list) => list.length > 0),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(NodeFS.readFileSync(NodePath.join(dir, "drawing.fcad"), "utf8")).toBe("drawing\n");
      expect(NodeFS.existsSync(NodePath.join(dir, `${copyName}.bak`))).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("copy-back never follows a copy that has become a link", () =>
    Effect.gen(function* () {
      const { dir, service, awaitState } = yield* fakecad("copy-back-link", {}, FAKECAD, {
        threadSettled: false,
      });
      yield* service.open(
        { threadId, relativePath: "drawing.fcad", workingCopy: true },
        { profile: FAKECAD },
      );
      yield* awaitState(knownClean);
      yield* service.quit({ threadId, save: false }, { profile: "fakecad" });
      yield* awaitState((state) => state.status !== "running");
      const copy = NodePath.join(dir, copyName);
      NodeFS.writeFileSync(NodePath.join(dir, "elsewhere.fcad"), "someone else's\n");
      NodeFS.rmSync(copy);
      NodeFS.symlinkSync(NodePath.join(dir, "elsewhere.fcad"), copy);
      const refused = yield* service
        .copyBack({ profile: "fakecad", threadId, copy: yield* copyTargetOf(service, threadId) })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("copyNotSeparate");
      expect(NodeFS.readFileSync(NodePath.join(dir, "drawing.fcad"), "utf8")).toBe("drawing\n");
    }).pipe(Effect.scoped),
  );

  it.effect("a copy name reaching out of the master's folder writes nothing there", () =>
    Effect.gen(function* () {
      // As a profile saved before T3 took only a plain name may still hold it.
      const ESCAPING: HostedProgramProfile = {
        ...FAKECAD,
        project: {
          ...FAKECAD.project,
          workingCopyName: "{stem}.wip-{tag}/../../escaped-{tag}.fcad",
        },
      };
      const { dir, service } = yield* fakecad("copy-escapes", {}, ESCAPING);
      const outside = NodePath.join(NodePath.dirname(dir), `escaped-${threadTag(threadId)}.fcad`);
      yield* Effect.addFinalizer(() => Effect.sync(() => NodeFS.rmSync(outside, { force: true })));
      const refused = yield* service
        .open({ threadId, relativePath: "drawing.fcad", workingCopy: true }, { profile: ESCAPING })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("notInWorkspace");
      expect(NodeFS.existsSync(outside)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("masters alike but for their extension each get their own copy", () =>
    Effect.gen(function* () {
      const TWO_KINDS: HostedProgramProfile = {
        ...FAKECAD,
        project: { ...FAKECAD.project, extensions: [".fcad", ".fcd"] },
      };
      const otherCopy = `drawing.wip-${threadTag(threadId)}-fakecad.fcd`;
      const { dir, service, awaitState } = yield* fakecad("copy-extension", {}, TWO_KINDS, {
        threadSettled: false,
      });
      NodeFS.writeFileSync(NodePath.join(dir, "drawing.fcd"), "other kind\n");
      const openCopy = (relativePath: string) =>
        service.open({ threadId, relativePath, workingCopy: true }, { profile: TWO_KINDS });
      yield* openCopy("drawing.fcad");
      expect(yield* awaitState(isRunning)).toMatchObject({ relativePath: copyName });
      yield* service.quit({ threadId, save: false }, { profile: "fakecad" });
      yield* awaitState((state) => state.status !== "running");
      yield* openCopy("drawing.fcd");
      expect(yield* awaitState(isRunning)).toMatchObject({ relativePath: otherCopy });
      expect(NodeFS.readFileSync(NodePath.join(dir, otherCopy), "utf8")).toBe("other kind\n");
      expect(NodeFS.readFileSync(NodePath.join(dir, copyName), "utf8")).toBe("drawing\n");

      // A copy this version recorded under the first extension is still the one that opens.
      const earlier = yield* fakecad("copy-extension-earlier", {}, TWO_KINDS);
      const real = NodeFS.realpathSync(earlier.dir);
      NodeFS.writeFileSync(NodePath.join(earlier.dir, "drawing.fcd"), "other kind\n");
      yield* earlier.service.makeWorkingCopy({
        threadId,
        master: NodePath.join(real, "drawing.fcd"),
        path: NodePath.join(real, copyName),
        relativePath: copyName,
        profile: TWO_KINDS,
      });
      NodeFS.writeFileSync(NodePath.join(earlier.dir, copyName), "earlier work\n");
      yield* earlier.service.open(
        { threadId, relativePath: "drawing.fcd", workingCopy: true },
        { profile: TWO_KINDS },
      );
      expect(yield* earlier.awaitState(isRunning)).toMatchObject({ relativePath: copyName });
      expect(NodeFS.existsSync(NodePath.join(earlier.dir, otherCopy))).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("Blender's plain open makes a working copy, with its master known", () =>
    Effect.gen(function* () {
      const { dir, service, awaitStatus } = yield* standIn("person-copy", "");
      yield* service.open({ threadId, relativePath: "cube.blend" });
      const blenderCopy = workingCopyName("cube.blend", threadId);
      expect(yield* awaitStatus("starting")).toMatchObject({ relativePath: blenderCopy });
      expect(NodeFS.existsSync(NodePath.join(dir, blenderCopy))).toBe(true);
      expect(yield* firstMaster(service, threadId)).toMatchObject({ relativePath: "cube.blend" });
    }).pipe(Effect.scoped),
  );

  it.effect("two working copies of one master copy back one at a time: the second is asked", () =>
    Effect.gen(function* () {
      const { dir, service, awaitState } = yield* fakecad("copy-back-race", { hook: {} }, HOOKED);
      const awaitOther = yield* statesOf(service, otherThreadId);
      for (const id of [threadId, otherThreadId]) {
        yield* service.open(
          { threadId: id, relativePath: "drawing.fcad", workingCopy: true },
          { profile: HOOKED },
        );
      }
      yield* awaitState(knownClean);
      yield* awaitOther(knownClean);
      NodeFS.writeFileSync(NodePath.join(dir, copyName), "first\n");
      NodeFS.writeFileSync(
        NodePath.join(dir, workingCopyName("drawing.fcad", otherThreadId, FAKECAD)),
        "second\n",
      );
      const answers = yield* Effect.all(
        [
          service.copyBack({
            profile: "fakecad",
            threadId: threadId,
            copy: yield* copyTargetOf(service, threadId),
          }),
          service.copyBack({
            profile: "fakecad",
            threadId: otherThreadId,
            copy: yield* copyTargetOf(service, otherThreadId),
          }),
        ],
        { concurrency: "unbounded" },
      );
      expect(answers.map((answer) => answer.status).toSorted()).toEqual([
        "copied",
        "masterChanged",
      ]);
      expect(NodeFS.readFileSync(NodePath.join(dir, "drawing.fcad"), "utf8")).toBe(
        answers[0].status === "copied" ? "first\n" : "second\n",
      );
    }).pipe(Effect.scoped),
  );

  it.effect(
    "a copy-back saves the whole copy over an unchanged master and merges only into one that changed, keeping the master's last version",
    () =>
      Effect.gen(function* () {
        const { dir, service, awaitState, launches } = yield* fakecad(
          "copy-back-merge",
          { hook: {} },
          HOOKED,
        );
        yield* service.open(
          { threadId, relativePath: "drawing.fcad", workingCopy: true },
          { profile: HOOKED },
        );
        yield* awaitState(knownClean);
        // Only the working copy's program runs: a copy-back starts none.
        const programsBefore = launches().length;
        const master = NodePath.join(NodeFS.realpathSync(dir), "drawing.fcad");
        const copy = NodePath.join(dir, copyName);
        const read = (file: string) => NodeFS.readFileSync(file, "utf8");
        const merges: Array<string> = [];
        // A stand-in for Blender's merge: the master and the copy, read as it runs.
        const merging = (said: string, meanwhile = () => {}) => ({
          backup: "previous" as const,
          merge: (input: {
            readonly master: string;
            readonly copy: string;
            readonly out: string;
          }) =>
            Effect.sync(() => {
              merges.push(said);
              const text = `${read(input.master).trim()}+${read(input.copy).trim()}\n`;
              meanwhile();
              NodeFS.writeFileSync(input.out, text);
              return said;
            }),
        });
        // Nobody wrote the master since the copy was made: the copy replaces it whole, unmerged.
        NodeFS.writeFileSync(copy, "edited\n");
        expect(
          yield* service.copyBack({ profile: "fakecad", threadId }, merging("unchanged")),
        ).toEqual({ status: "copied", backup: `${master}1` });
        expect(read(master)).toBe("edited\n");
        expect(read(`${master}1`)).toBe("drawing\n");
        // Still the revision it was last copied back over: whole again.
        NodeFS.writeFileSync(copy, "edited twice\n");
        expect(
          yield* service.copyBack({ profile: "fakecad", threadId }, merging("still unchanged")),
        ).toEqual({ status: "copied", backup: `${master}1` });
        expect(read(master)).toBe("edited twice\n");
        expect(read(`${master}1`)).toBe("edited\n");
        expect(merges).toEqual([]);

        // Another thread wrote the master since: asked first, and nothing merges unasked.
        NodeFS.writeFileSync(master, "theirs\n");
        NodeFS.writeFileSync(copy, "mine\n");
        const changed = yield* service.copyBack(
          { profile: "fakecad", threadId },
          merging("unasked"),
        );
        assert(changed.status === "masterChanged");
        expect(merges).toEqual([]);
        expect(read(master)).toBe("theirs\n");
        // Agreed, only the merge reaches the master.
        expect(
          yield* service.copyBack(
            { profile: "fakecad", threadId, masterRevision: changed.masterRevision },
            merging("merged"),
          ),
        ).toEqual({ status: "copied", merged: "merged", backup: `${master}1` });
        expect(read(master)).toBe("theirs+mine\n");
        expect(read(`${master}1`)).toBe("theirs\n");
        // The copy no longer mirrors that master, so the next copy-back merges again, unasked,
        // never putting the copy whole over the other thread's work.
        NodeFS.writeFileSync(copy, "more\n");
        expect(yield* service.copyBack({ profile: "fakecad", threadId }, merging("again"))).toEqual(
          { status: "copied", merged: "again", backup: `${master}1` },
        );
        expect(read(master)).toBe("theirs+mine+more\n");
        expect(read(`${master}1`)).toBe("theirs+mine\n");

        // Saved while the merge ran, the master is never replaced: the person is asked first.
        NodeFS.writeFileSync(master, "theirs again\n");
        const before = yield* service.copyBack(
          { profile: "fakecad", threadId },
          merging("unasked"),
        );
        assert(before.status === "masterChanged");
        const asked = yield* service.copyBack(
          { profile: "fakecad", threadId, masterRevision: before.masterRevision },
          merging("late", () => NodeFS.writeFileSync(master, "saved meanwhile\n")),
        );
        assert(asked.status === "masterChanged");
        expect(merges).toEqual(["merged", "again", "late"]);
        expect(read(master)).toBe("saved meanwhile\n");
        expect(read(`${master}1`)).toBe("theirs+mine\n");
        expect(NodeFS.readdirSync(dir).filter((name) => name.startsWith(".t3-copy-back-"))).toEqual(
          [],
        );

        // The whole copy over the master, once agreed, keeps the old master under its time,
        // never over a backup already there: one made this second, or the next.
        const now = yield* Clock.currentTimeMillis;
        const earlier = [0, 1, 2].map((ahead) => {
          const iso = DateTime.formatIso(DateTime.makeUnsafe(now + ahead * 1000));
          const name = `drawing.backup-${iso.slice(0, 10)}-${iso.slice(11, 19).replaceAll(":", "")}Z.fcad`;
          NodeFS.writeFileSync(NodePath.join(dir, name), "an earlier backup\n");
          return NodePath.join(dir, name);
        });
        const whole = yield* service.copyBack(
          { profile: "fakecad", threadId, masterRevision: asked.masterRevision },
          { backup: "timestamped" },
        );
        assert(whole.status === "copied" && whole.backup !== undefined);
        expect(read(master)).toBe("more\n");
        expect(NodePath.basename(whole.backup)).toMatch(
          /^drawing\.backup-\d{4}-\d\d-\d\d-\d{6}Z(-\d+)?\.fcad$/,
        );
        expect(read(whole.backup)).toBe("saved meanwhile\n");
        expect(earlier.map(read)).toEqual(earlier.map(() => "an earlier backup\n"));
        // Saved whole, the copy mirrors the master again: whole from then on.
        NodeFS.writeFileSync(copy, "last\n");
        expect(
          yield* service.copyBack({ profile: "fakecad", threadId }, merging("mirrors again")),
        ).toEqual({ status: "copied", backup: `${master}1` });
        expect(read(master)).toBe("last\n");
        expect(merges).toEqual(["merged", "again", "late"]);
        expect(launches()).toHaveLength(programsBefore);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "a copy-back over a record an older build wrote after a merge merges again, never saving the copy whole",
    () =>
      Effect.gen(function* () {
        const { dir, layer } = yield* fakecad("copy-back-older-record", { hook: {} }, HOOKED);
        const master = NodePath.join(NodeFS.realpathSync(dir), "drawing.fcad");
        const copy = NodePath.join(NodeFS.realpathSync(dir), copyName);
        const read = (file: string) => NodeFS.readFileSync(file, "utf8");
        // As an older build left it after an agreed merge: the master has the other thread's work,
        // the copy only this thread's, and the merged master recorded as last copied back over.
        NodeFS.writeFileSync(master, "theirs+mine\n");
        NodeFS.writeFileSync(copy, "mine\n");
        const id = NodeCrypto.createHash("sha256").update(`${threadId}\n${copy}`).digest("hex");
        const records = NodePath.join(
          dir,
          "userdata",
          "hosted-programs",
          "fakecad",
          "working-copies",
        );
        NodeFS.mkdirSync(NodePath.join(records, id), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(records, id, "record.json"),
          JSON.stringify({
            profile: "fakecad",
            threadId,
            master,
            path: copy,
            relativePath: copyName,
            state: "live",
            copiedFrom: yield* readFileRevision(master),
          }),
        );
        const service = yield* serviceFor(layer);
        const awaitState = yield* statesOf(service, threadId);
        yield* service.open(
          { threadId, relativePath: "drawing.fcad", workingCopy: true },
          { profile: HOOKED },
        );
        yield* awaitState(knownClean);
        const merges: Array<string> = [];
        expect(
          yield* service.copyBack(
            { profile: "fakecad", threadId },
            {
              backup: "previous",
              merge: (input) =>
                Effect.sync(() => {
                  merges.push("merged");
                  NodeFS.writeFileSync(
                    input.out,
                    `${read(input.master).trim()}+${read(input.copy).trim()}\n`,
                  );
                  return "merged";
                }),
            },
          ),
        ).toEqual({ status: "copied", merged: "merged", backup: `${master}1` });
        expect(merges).toEqual(["merged"]);
        expect(read(master)).toBe("theirs+mine+mine\n");
      }).pipe(Effect.scoped),
  );

  it.effect("a shared program's quit by one thread leaves it to the others", () =>
    Effect.gen(function* () {
      const { service, awaitState, closes, ended } = yield* fakecad("shared-quit", {
        close: "exits",
      });
      const awaitOther = yield* statesOf(service, otherThreadId);
      yield* service.open({ threadId, relativePath: "drawing.fcad" }, { profile: FAKECAD });
      yield* awaitState(isRunning);
      yield* service.open(
        { threadId: otherThreadId, relativePath: "drawing.fcad" },
        { profile: FAKECAD },
      );
      yield* awaitOther(isRunning);
      // Quit without saving, then Discard: each only takes that thread out.
      yield* service.quit({ threadId: otherThreadId, save: false });
      yield* awaitOther((state) => state.status === "stopped");
      yield* service.open(
        { threadId: otherThreadId, relativePath: "drawing.fcad" },
        { profile: FAKECAD },
      );
      yield* awaitOther(isRunning);
      yield* service.quit({ threadId, save: false, discard: true });
      yield* awaitState((state) => state.status === "stopped");
      expect(closes()).toBe(0);
      expect(yield* firstStateOf(service, otherThreadId)).toMatchObject({ status: "running" });
      // The last thread's quit closes it.
      yield* service.quit({ threadId: otherThreadId, save: false });
      yield* awaitOther((state) => state.status === "stopped");
      expect(ended()).toBe("closed");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "a shared program passes with its records, named under its next owner's root, and a crash after keeps them there",
    () =>
      Effect.gen(function* () {
        // The other thread's worktree is a folder inside this thread's: each names the file from
        // its own root.
        const { dir, layer, service, answer, launches } = yield* fakecad(
          "shared-handoff",
          { close: "exits", dirty: true },
          FAKECAD,
          { otherWorkspaceFolder: "sub" },
        );
        const sub = NodePath.join(dir, "sub");
        NodeFS.mkdirSync(sub);
        NodeFS.writeFileSync(NodePath.join(sub, "drawing.fcad"), "drawing\n");
        const launchesDir = NodePath.join(
          dir,
          "userdata",
          "hosted-programs",
          "fakecad",
          "launches",
        );
        const left = NodePath.join(dir, "left-launch");
        const awaitThis = yield* statesOf(service, threadId);
        const awaitOther = yield* statesOf(service, otherThreadId);
        yield* service.open({ threadId, relativePath: "sub/drawing.fcad" }, { profile: FAKECAD });
        yield* awaitThis(isRunning);
        yield* service.open(
          { threadId: otherThreadId, relativePath: "drawing.fcad" },
          { profile: FAKECAD },
        );
        yield* awaitOther(isRunning);
        // The thread that opened it is deleted: the program is the other's from now on.
        yield* service.forgetThread({ threadId });
        yield* awaitThis((state) => state.status === "stopped");
        expect(launchRecords(dir)).toMatchObject([
          { threadId: otherThreadId, relativePath: "drawing.fcad", workspaceRoot: sub },
        ]);
        // T3 dies here, leaving the launch folder for the next start's salvage.
        const launchName = NodeFS.readdirSync(launchesDir)[0]!;
        NodeFS.cpSync(NodePath.join(launchesDir, launchName), left, { recursive: true });
        answer("crash");
        expect(card(yield* awaitOther((state) => state.status === "crashed"))).toEqual({
          status: "crashed",
          relativePath: "drawing.fcad",
          recovery: false,
        });
        // Salvaged after a restart, the card names the file from its owner's root, and opens it.
        NodeFS.rmSync(NodePath.join(dir, "userdata", "hosted-programs", "blender", "recovery"), {
          recursive: true,
          force: true,
        });
        NodeFS.cpSync(left, NodePath.join(launchesDir, launchName), { recursive: true });
        const restarted = yield* serviceFor(layer);
        const awaitRestarted = yield* statesOf(restarted, otherThreadId);
        const crashed = yield* awaitRestarted((state) => state.status === "crashed");
        expect(card(crashed)).toEqual({
          status: "crashed",
          relativePath: "drawing.fcad",
          recovery: false,
        });
        assert(crashed.status === "crashed");
        yield* restarted.reopen(
          {
            threadId: otherThreadId,
            key: crashed.copies[0]!.key,
            restore: false,
            profile: "fakecad",
          },
          { profile: FAKECAD },
        );
        yield* awaitRestarted(isRunning);
        expect(launches().at(-1)?.program.slice(1)).toEqual([
          NodeFS.realpathSync(NodePath.join(sub, "drawing.fcad")),
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect("deleting the last thread of a shared program closes it as a settle does", () =>
    Effect.gen(function* () {
      const { dir, service, awaitState, ended, answer } = yield* fakecad("shared-deleted", {
        close: "prompts",
        dirty: true,
        // Past the quit deadline a delete of a thread's own copy has, on the program's clock.
        markAfter: 23,
      });
      yield* service.open({ threadId, relativePath: "drawing.fcad" }, { profile: FAKECAD });
      yield* awaitState(isRunning);
      yield* service.forgetThread({ threadId });
      // Its own prompt asks the person about the real file, and nothing stops it meanwhile.
      yield* awaitState(waiting);
      yield* fileAppears(dir, NodePath.join(dir, "marked"));
      expect(ended()).toBeNull();
      answer("discard");
      yield* awaitState((state) => state.status !== "running");
      expect(ended()).toBe("answered");
    }).pipe(Effect.scoped),
  );

  it.effect("a copy-named link to the master never opens as the copy", () =>
    Effect.gen(function* () {
      for (const link of ["symlink", "hard link"] as const) {
        const { dir, service } = yield* fakecad(`copy-link-${link}`, {}, FAKECAD_COPIES);
        const master = NodePath.join(dir, "drawing.fcad");
        const named = NodePath.join(dir, copyName);
        if (link === "symlink") NodeFS.symlinkSync(master, named);
        else NodeFS.linkSync(master, named);
        const refused = yield* service
          .open({ threadId, relativePath: copyName }, { profile: FAKECAD_COPIES })
          .pipe(Effect.flip);
        expect({ link, reason: refused.reason }).toEqual({ link, reason: "copyNotSeparate" });
        expect(NodeFS.existsSync(NodePath.join(dir, "launches.log"))).toBe(false);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("master open and copy-back follow the working copy the thread opened last", () =>
    Effect.gen(function* () {
      // An active thread: quitting its program leaves its copy in the project.
      const { dir, service, awaitState } = yield* fakecad(
        "copy-back-bound",
        { close: "exits", hook: {} },
        HOOKED,
        { threadSettled: false },
      );
      NodeFS.writeFileSync(NodePath.join(dir, "other.fcad"), "other\n");
      // The thread chose drawing.fcad as its master, then quit that master program.
      yield* service.openMaster({ threadId, relativePath: "drawing.fcad" }, { profile: HOOKED });
      yield* service.masterState(threadId, "fakecad").pipe(
        Stream.filter((state) => state.status === "running"),
        Stream.runHead,
      );
      yield* service.quit({ threadId, role: "master", save: false });
      yield* service.masterState(threadId, "fakecad").pipe(
        Stream.filter((state) => state.status !== "running" && state.status !== "starting"),
        Stream.runHead,
      );
      // It opens a working copy of other.fcad: that is the master now, on the Master side too.
      yield* service.open(
        { threadId, relativePath: "other.fcad", workingCopy: true },
        { profile: HOOKED },
      );
      yield* awaitState(knownClean);
      expect(yield* firstMaster(service, threadId, "fakecad")).toMatchObject({
        relativePath: "other.fcad",
      });
      const otherCopy = workingCopyName("other.fcad", threadId, FAKECAD);
      NodeFS.writeFileSync(NodePath.join(dir, otherCopy), "edited\n");
      // Its master changed meanwhile: the question names it and this copy.
      NodeFS.writeFileSync(NodePath.join(dir, "other.fcad"), "changed\n");
      const asked = yield* service.copyBack({
        profile: "fakecad",
        threadId: threadId,
        copy: yield* copyTargetOf(service, threadId),
      });
      assert(asked.status === "masterChanged");
      expect(asked.master).toBe("other.fcad");
      // Another copy than the thread's is never taken, answer or not.
      const elsewhere = yield* service
        .copyBack({
          profile: "fakecad",
          threadId,
          masterRevision: asked.masterRevision,
          copy: "another copy",
        })
        .pipe(Effect.flip);
      expect(elsewhere.reason).toBe("copyNotCurrent");
      // Quit, the thread's copy is still the one copy-back takes.
      yield* service.quit({ threadId, save: false });
      yield* awaitState((state) => state.status !== "running");
      expect(
        yield* service.copyBack({
          profile: "fakecad",
          threadId,
          masterRevision: asked.masterRevision,
          copy: asked.copy,
        }),
      ).toEqual({ status: "copied" });
      expect(NodeFS.readFileSync(NodePath.join(dir, "other.fcad"), "utf8")).toBe("edited\n");
      expect(NodeFS.readFileSync(NodePath.join(dir, "drawing.fcad"), "utf8")).toBe("drawing\n");
    }).pipe(Effect.scoped),
  );

  it.effect("direct opens share whatever the profile's default", () =>
    Effect.gen(function* () {
      const { service, awaitState, launches } = yield* fakecad("shared-direct", {}, FAKECAD_COPIES);
      const awaitOther = yield* statesOf(service, otherThreadId);
      for (const id of [threadId, otherThreadId]) {
        yield* service.open(
          { threadId: id, relativePath: "drawing.fcad", workingCopy: false },
          { profile: FAKECAD_COPIES },
        );
      }
      yield* awaitState(isRunning);
      expect(yield* awaitOther(isRunning)).toMatchObject({ relativePath: "drawing.fcad" });
      expect(launches()).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("copy-back waits for a hooked program's first word on its file", () =>
    Effect.gen(function* () {
      const { dir, service, awaitStatus } = yield* standIn("copy-back-early", "late-control");
      yield* service.open({ threadId, relativePath: "cube.blend" });
      yield* awaitStatus("starting");
      const refused = yield* service
        .copyBack({
          profile: "blender",
          threadId: threadId,
          copy: yield* copyTargetOf(service, threadId, "blender"),
        })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("copyUnsavedUnknown");
      expect(NodeFS.readFileSync(NodePath.join(dir, "cube.blend"), "utf8")).toBe("");
    }).pipe(Effect.scoped),
  );

  it.effect("a save landing as copy-back finishes is never taken for the copy's", () =>
    Effect.gen(function* () {
      let master = "";
      const { dir, service, awaitState } = yield* fakecad(
        "copy-back-late-save",
        { hook: {} },
        HOOKED,
        {
          fileSystem: (base) => ({
            ...base,
            rename: (from, to) =>
              base.rename(from, to).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    if (to === master && from.includes(".t3-copy-back-")) {
                      NodeFS.appendFileSync(master, "saved elsewhere\n");
                    }
                  }),
                ),
              ),
          }),
        },
      );
      master = NodePath.join(NodeFS.realpathSync(dir), "drawing.fcad");
      yield* service.open(
        { threadId, relativePath: "drawing.fcad", workingCopy: true },
        { profile: HOOKED },
      );
      yield* awaitState(knownClean);
      NodeFS.writeFileSync(NodePath.join(dir, copyName), "mine\n");
      expect(
        yield* service.copyBack({
          profile: "fakecad",
          threadId: threadId,
          copy: yield* copyTargetOf(service, threadId),
        }),
      ).toEqual({ status: "copied" });
      // What landed after T3's rename isn't the copy's: the next copy-back asks first.
      expect(
        (yield* service.copyBack({
          profile: "fakecad",
          threadId: threadId,
          copy: yield* copyTargetOf(service, threadId),
        })).status,
      ).toBe("masterChanged");
      expect(NodeFS.readFileSync(master, "utf8")).toBe("mine\nsaved elsewhere\n");
    }).pipe(Effect.scoped),
  );

  it.effect("a held copy opened by its own name goes back and opens", () =>
    Effect.gen(function* () {
      const { dir, service, awaitState } = yield* fakecad(
        "held-by-name",
        { close: "exits" },
        FAKECAD_COPIES,
      );
      yield* service.open({ threadId, relativePath: "drawing.fcad" }, { profile: FAKECAD_COPIES });
      yield* awaitState(knownClean);
      yield* service.closeOnSettle({ threadId });
      yield* service.heldCopies.pipe(
        Stream.filter((list) => list.length > 0),
        Stream.runHead,
      );
      expect(NodeFS.existsSync(NodePath.join(dir, copyName))).toBe(false);
      yield* service.open({ threadId, relativePath: copyName }, { profile: FAKECAD_COPIES });
      expect(yield* awaitState(isRunning)).toMatchObject({ relativePath: copyName });
      expect(yield* firstMaster(service, threadId, "fakecad")).toMatchObject({
        relativePath: "drawing.fcad",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("a recorded copy replaced by a link to its master never opens, by any open", () =>
    Effect.gen(function* () {
      const { dir, service, awaitState } = yield* fakecad(
        "copy-link-direct",
        { close: "exits" },
        FAKECAD,
        { threadSettled: false },
      );
      yield* service.open(
        { threadId, relativePath: "drawing.fcad", workingCopy: true },
        { profile: FAKECAD },
      );
      yield* awaitState(knownClean);
      yield* service.quit({ threadId, save: false });
      yield* awaitState((state) => state.status !== "running");
      NodeFS.rmSync(NodePath.join(dir, copyName));
      NodeFS.symlinkSync(NodePath.join(dir, "drawing.fcad"), NodePath.join(dir, copyName));
      const direct = yield* service
        .open({ threadId, relativePath: copyName, workingCopy: false }, { profile: FAKECAD })
        .pipe(Effect.flip);
      expect(direct.reason).toBe("copyNotSeparate");
    }).pipe(Effect.scoped),
  );

  it.effect("a refused open leaves the thread's copy-back target as it was", () =>
    Effect.gen(function* () {
      const { dir, service, awaitState } = yield* fakecad("target-kept", {});
      NodeFS.writeFileSync(NodePath.join(dir, "other.fcad"), "other\n");
      yield* service.open(
        { threadId, relativePath: "drawing.fcad", workingCopy: true },
        { profile: FAKECAD },
      );
      yield* awaitState(knownClean);
      const first = yield* copyTargetOf(service, threadId);
      // Its program has a file open already: the copy of other.fcad isn't opened, nor chosen.
      const refused = yield* service
        .open({ threadId, relativePath: "other.fcad", workingCopy: true }, { profile: FAKECAD })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("otherFileOpen");
      expect(yield* copyTargetOf(service, threadId)).toBe(first);
      expect(yield* firstStateOf(service, threadId)).toMatchObject({
        copyTargets: [
          { copy: first, master: "drawing.fcad", profile: "fakecad", relativePath: copyName },
        ],
      });
      // Named by its program, so clients never show it as Blender's.
      expect(yield* firstMaster(service, threadId, "fakecad")).toMatchObject({
        relativePath: "drawing.fcad",
        profile: "fakecad",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("a master with unsaved work keeps its thread from taking another copy", () =>
    Effect.gen(function* () {
      const { dir, service, awaitState, launches } = yield* fakecad(
        "target-master-unsaved",
        { dirty: true, hook: {} },
        HOOKED,
        { threadSettled: false },
      );
      NodeFS.writeFileSync(NodePath.join(dir, "other.fcad"), "other\n");
      yield* service.open(
        { threadId, relativePath: "drawing.fcad", workingCopy: true },
        { profile: HOOKED },
      );
      yield* awaitState(isRunning);
      const first = yield* copyTargetOf(service, threadId);
      yield* service.quit({ threadId, save: false, discard: true });
      yield* awaitState((state) => state.status !== "running");
      // Its master open in a master program with unsaved work, which only this thread uses.
      yield* service.openMaster({ threadId, relativePath: "drawing.fcad" }, { profile: HOOKED });
      yield* service.masterState(threadId, "fakecad").pipe(
        Stream.filter((state) => state.status === "running" && state.dirty),
        Stream.runHead,
      );
      const refused = yield* service
        .open({ threadId, relativePath: "other.fcad", workingCopy: true }, { profile: HOOKED })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("masterUnsaved");
      expect(yield* copyTargetOf(service, threadId)).toBe(first);
      expect(launches()).toHaveLength(2);
      // Copy-back still means the thread's first copy, whose master is open, so it waits.
      const still = yield* service
        .copyBack({ profile: "fakecad", threadId, copy: first })
        .pipe(Effect.flip);
      expect(still.reason).toBe("masterOpen");
    }).pipe(Effect.scoped),
  );

  it.effect("an answer about the thread's earlier copy never copies its later one", () =>
    Effect.gen(function* () {
      const { dir, service, awaitState } = yield* fakecad(
        "target-moved-on",
        { close: "exits", hook: {} },
        HOOKED,
        { threadSettled: false },
      );
      NodeFS.writeFileSync(NodePath.join(dir, "other.fcad"), "other\n");
      yield* service.open(
        { threadId, relativePath: "drawing.fcad", workingCopy: true },
        { profile: HOOKED },
      );
      yield* awaitState(knownClean);
      NodeFS.writeFileSync(NodePath.join(dir, "drawing.fcad"), "changed\n");
      const asked = yield* service.copyBack({
        profile: "fakecad",
        threadId,
        copy: yield* copyTargetOf(service, threadId),
      });
      assert(asked.status === "masterChanged");
      yield* service.quit({ threadId, save: false });
      yield* awaitState((state) => state.status !== "running");
      yield* service.open(
        { threadId, relativePath: "other.fcad", workingCopy: true },
        { profile: HOOKED },
      );
      yield* awaitState(knownClean);
      const late = yield* service
        .copyBack({
          profile: "fakecad",
          threadId,
          copy: asked.copy,
          masterRevision: asked.masterRevision,
        })
        .pipe(Effect.flip);
      expect(late.reason).toBe("copyNotCurrent");
      expect(NodeFS.readFileSync(NodePath.join(dir, "drawing.fcad"), "utf8")).toBe("changed\n");
    }).pipe(Effect.scoped),
  );

  it.effect("a save of the copy while it is staged leaves the master as it was", () =>
    Effect.gen(function* () {
      let copy = "";
      const { dir, service, awaitState } = yield* fakecad(
        "copy-back-saved-meanwhile",
        { hook: {} },
        HOOKED,
        {
          // The copy is saved once copy-back has opened it, as its staging folder is made.
          fileSystem: (base) => ({
            ...base,
            makeTempDirectoryScoped: (options) =>
              base.makeTempDirectoryScoped(options).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    if (options?.prefix === ".t3-copy-back-" && copy !== "") {
                      NodeFS.appendFileSync(copy, "saved meanwhile\n");
                    }
                  }),
                ),
              ),
          }),
        },
      );
      copy = NodePath.join(NodeFS.realpathSync(dir), copyName);
      yield* service.open(
        { threadId, relativePath: "drawing.fcad", workingCopy: true },
        { profile: HOOKED },
      );
      yield* awaitState(knownClean);
      NodeFS.writeFileSync(copy, "mine\n");
      const refused = yield* service
        .copyBack({ profile: "fakecad", threadId, copy: yield* copyTargetOf(service, threadId) })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("copyChanged");
      expect(NodeFS.readFileSync(NodePath.join(dir, "drawing.fcad"), "utf8")).toBe("drawing\n");
    }).pipe(Effect.scoped),
  );

  it.effect("another program never opens a program's copy as its master", () =>
    Effect.gen(function* () {
      const OTHERCAD: HostedProgramProfile = { ...FAKECAD, id: "othercad", name: "OtherCAD" };
      const { service, awaitState, launches } = yield* fakecad(
        "copy-as-master-other-program",
        {},
        FAKECAD,
        { threadSettled: false },
      );
      yield* service.open(
        { threadId, relativePath: "drawing.fcad", workingCopy: true },
        { profile: FAKECAD },
      );
      yield* awaitState(knownClean);
      const target = yield* copyTargetOf(service, threadId);
      yield* service.quit({ threadId, save: false }, { profile: "fakecad" });
      yield* awaitState((state) => state.status !== "running");
      const copyName = workingCopyName("drawing.fcad", threadId, FAKECAD);
      const refused = yield* service
        .openMaster({ threadId, relativePath: copyName }, { profile: OTHERCAD })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("copyNotSeparate");
      expect(launches()).toHaveLength(1);
      expect(yield* copyTargetOf(service, threadId)).toBe(target);
      expect(yield* firstMaster(service, threadId, "othercad")).toEqual({ status: "none" });
    }).pipe(Effect.scoped),
  );

  it.effect("a program naming its copies alike never puts back another program's held copy", () =>
    Effect.gen(function* () {
      const FIRST: HostedProgramProfile = {
        ...FAKECAD,
        id: "firstname",
        name: "FirstCAD",
        project: { ...FAKECAD.project, workingCopyName: "{stem}.wip-{tag}.fcad" },
      };
      const SAME_NAME: HostedProgramProfile = { ...FIRST, id: "samename", name: "SameCAD" };
      // The thread settles as each program ends, so FirstCAD's copy is held.
      const { dir, service } = yield* fakecad("held-same-name", { close: "exits" }, FIRST);
      yield* service.open(
        { threadId, relativePath: "drawing.fcad", workingCopy: true },
        { profile: FIRST },
      );
      yield* service.quit({ threadId, save: false }, { profile: "firstname" });
      const heldNow = () =>
        service.heldCopies.pipe(
          Stream.filter((list) => list.length === 1),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
      const [held] = yield* heldNow();
      const copyFile = NodePath.join(NodeFS.realpathSync(dir), "drawing.wip-dblender.fcad");
      expect(held?.path).toBe(copyFile);
      const refused = yield* service
        .open({ threadId, relativePath: "drawing.fcad", workingCopy: true }, { profile: SAME_NAME })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("copyNotSeparate");
      // Still held, as it was: nothing went back into the project.
      expect(yield* service.heldCopies.pipe(Stream.runHead, Effect.map(Option.getOrThrow))).toEqual(
        [held],
      );
      expect(NodeFS.existsSync(copyFile)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "a held copy of a program T3 no longer knows stays held, never put back as Blender's",
    () =>
      Effect.gen(function* () {
        const { dir, layer } = yield* fakecad("held-unknown-profile", { close: "exits" });
        yield* Effect.gen(function* () {
          const first = yield* serviceFor(layer);
          yield* first.open(
            { threadId, relativePath: "drawing.fcad", workingCopy: true },
            { profile: FAKECAD },
          );
          yield* first.threadState(threadId).pipe(
            Stream.map((state) => programEntry(state, "fakecad")),
            Stream.filter(isRunning),
            Stream.runHead,
          );
          yield* first.closeOnSettle({ threadId });
          yield* first.heldCopies.pipe(
            Stream.filter((list) => list.length > 0),
            Stream.runHead,
          );
        }).pipe(Effect.scoped);
        // After a restart that hasn't seen FakeCAD, its rules are unknown: never Blender's.
        const service = yield* serviceFor(layer);
        const copy = NodePath.join(NodeFS.realpathSync(dir), copyName);
        const refused = yield* service.putBackHeld({ threadId, path: copy }).pipe(Effect.flip);
        expect(refused.reason).toBe("profileDeleted");
        expect(NodeFS.existsSync(copy)).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect("another program never opens a program's copy directly, nor takes it as its own", () =>
    Effect.gen(function* () {
      const OTHERCAD: HostedProgramProfile = { ...FAKECAD, id: "othercad", name: "OtherCAD" };
      const { service, awaitState } = yield* fakecad("copy-direct-other-program", {}, FAKECAD, {
        threadSettled: false,
      });
      yield* service.open(
        { threadId, relativePath: "drawing.fcad", workingCopy: true },
        { profile: FAKECAD },
      );
      yield* awaitState(knownClean);
      const target = yield* copyTargetOf(service, threadId);
      yield* service.quit({ threadId, save: false }, { profile: "fakecad" });
      yield* awaitState((state) => state.status !== "running");
      const copyName = workingCopyName("drawing.fcad", threadId, FAKECAD);
      const refused = yield* service
        .open({ threadId, relativePath: copyName, workingCopy: false }, { profile: OTHERCAD })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("copyNotSeparate");
      // FakeCAD's copy-back target and master stay as they were; OtherCAD has neither.
      expect(yield* copyTargetOf(service, threadId)).toBe(target);
      expect(yield* copyTargetOf(service, threadId, "othercad")).toBe("none");
      expect(yield* firstMaster(service, threadId, "fakecad")).toMatchObject({
        relativePath: "drawing.fcad",
      });
      expect(yield* firstMaster(service, threadId, "othercad")).toEqual({ status: "none" });
    }).pipe(Effect.scoped),
  );

  it.effect("two programs' copies of one master leave either free to open that master", () =>
    Effect.gen(function* () {
      const OTHERCAD: HostedProgramProfile = { ...FAKECAD, id: "othercad", name: "OtherCAD" };
      const { service } = yield* fakecad("master-two-copies", {}, FAKECAD, {
        threadSettled: false,
      });
      const entry = (profile: string) => (until: (state: HostedBlenderThreadState) => boolean) =>
        service.threadState(threadId).pipe(
          Stream.map((state) => programEntry(state, profile)),
          Stream.filter(until),
          Stream.runHead,
        );
      for (const profile of [FAKECAD, OTHERCAD]) {
        yield* service.open(
          { threadId, relativePath: "drawing.fcad", workingCopy: true },
          { profile },
        );
        yield* entry(profile.id)(knownClean);
        yield* service.quit({ threadId, save: false }, { profile: profile.id });
        yield* entry(profile.id)((state) => state.status !== "running");
      }
      // Both remember drawing.fcad as their master; neither runs it, so either may open it.
      yield* service.openMaster({ threadId, relativePath: "drawing.fcad" }, { profile: OTHERCAD });
      expect(yield* firstMaster(service, threadId, "othercad")).toMatchObject({
        relativePath: "drawing.fcad",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("another program switching masters leaves a master of the same file running", () =>
    Effect.gen(function* () {
      const OTHERCAD: HostedProgramProfile = { ...FAKECAD, id: "othercad", name: "OtherCAD" };
      const { dir, service } = yield* fakecad(
        "master-same-file-programs",
        { close: "exits" },
        FAKECAD,
        { threadSettled: false },
      );
      NodeFS.writeFileSync(NodePath.join(dir, "other.fcad"), "other\n");
      const othercad = (until: (state: HostedBlenderThreadState) => boolean) =>
        service.threadState(threadId).pipe(
          Stream.map((state) => programEntry(state, "othercad")),
          Stream.filter(until),
          Stream.runHead,
        );
      // FakeCAD's master is drawing.fcad, open and clean.
      yield* service.openMaster({ threadId, relativePath: "drawing.fcad" }, { profile: FAKECAD });
      yield* service.masterState(threadId, "fakecad").pipe(
        Stream.filter(
          (state) =>
            state.status === "running" && !state.dirty && state.unsavedUnknown === undefined,
        ),
        Stream.runHead,
      );
      // OtherCAD takes a working copy of the same file, then switches to another master.
      yield* service.open(
        { threadId, relativePath: "drawing.fcad", workingCopy: true },
        { profile: OTHERCAD },
      );
      yield* othercad(knownClean);
      yield* service.quit({ threadId, save: false }, { profile: "othercad" });
      yield* othercad((state) => state.status !== "running");
      yield* service.open(
        { threadId, relativePath: "other.fcad", workingCopy: true },
        { profile: OTHERCAD },
      );
      expect(yield* firstMaster(service, threadId, "othercad")).toMatchObject({
        relativePath: "other.fcad",
      });
      expect(yield* firstMaster(service, threadId, "fakecad")).toMatchObject({
        status: "running",
        relativePath: "drawing.fcad",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("a master's copy of another file belongs to its own program's master alone", () =>
    Effect.gen(function* () {
      const OTHERCAD: HostedProgramProfile = { ...FAKECAD, id: "othercad", name: "OtherCAD" };
      const { dir, layer } = yield* fakecad("master-copy-per-program", {});
      const real = NodeFS.realpathSync(dir);
      const otherFile = NodePath.join(real, "elsewhere.fcad");
      // FakeCAD's master program had another file open when it crashed.
      const key = `fakecad|outside:${otherFile}`;
      const copy = NodePath.join(
        dir,
        "userdata",
        "hosted-programs",
        "blender",
        "recovery",
        Buffer.from("t3:master").toString("base64url"),
        NodeCrypto.createHash("sha256").update(key).digest("hex"),
      );
      NodeFS.mkdirSync(copy, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(copy, "session.blend"), "unsaved work\n");
      NodeFS.writeFileSync(
        NodePath.join(copy, "record.json"),
        JSON.stringify({
          profile: "fakecad",
          threadId: "t3:master",
          file: { kind: "outside", path: otherFile },
          master: NodePath.join(real, "drawing.fcad"),
          kind: "crashed",
          recovery: true,
          keptAt: 1,
        }),
      );
      const service = yield* serviceFor(layer);
      // OtherCAD knows the same master path; FakeCAD's copy is never its.
      yield* service.knowMaster({ threadId, relativePath: "drawing.fcad" }, { profile: OTHERCAD });
      expect(yield* firstMaster(service, threadId, "othercad")).toMatchObject({
        status: "notOpen",
      });
      yield* service.dismiss({ threadId, key, role: "master", profile: "othercad" });
      expect(NodeFS.existsSync(NodePath.join(copy, "record.json"))).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("discards a master's copy while another program's master of that file runs", () =>
    Effect.gen(function* () {
      const OTHERCAD: HostedProgramProfile = { ...FAKECAD, id: "othercad", name: "OtherCAD" };
      const { dir, layer } = yield* fakecad("master-discard-other-program", {});
      const drawing = NodePath.join(NodeFS.realpathSync(dir), "drawing.fcad");
      // OtherCAD's master program crashed on drawing.fcad, leaving its copy.
      const key = `othercad|outside:${drawing}`;
      const copy = NodePath.join(
        dir,
        "userdata",
        "hosted-programs",
        "blender",
        "recovery",
        Buffer.from("t3:master").toString("base64url"),
        NodeCrypto.createHash("sha256").update(key).digest("hex"),
      );
      NodeFS.mkdirSync(copy, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(copy, "session.blend"), "unsaved work\n");
      NodeFS.writeFileSync(
        NodePath.join(copy, "record.json"),
        JSON.stringify({
          profile: "othercad",
          threadId: "t3:master",
          file: { kind: "outside", path: drawing },
          kind: "crashed",
          recovery: true,
          keptAt: 1,
        }),
      );
      const service = yield* serviceFor(layer);
      // Another thread has drawing.fcad open as FakeCAD's master.
      yield* service.openMaster(
        { threadId: otherThreadId, relativePath: "drawing.fcad" },
        { profile: FAKECAD },
      );
      yield* service.masterState(otherThreadId, "fakecad").pipe(
        Stream.filter((state) => state.status === "running"),
        Stream.runHead,
      );
      yield* service.knowMaster({ threadId, relativePath: "drawing.fcad" }, { profile: OTHERCAD });
      expect(yield* firstMaster(service, threadId, "othercad")).toMatchObject({
        status: "crashed",
      });
      // FakeCAD's running master is not OtherCAD's: the person's Discard goes ahead.
      yield* service.dismiss({ threadId, key, role: "master", profile: "othercad" });
      expect(NodeFS.existsSync(NodePath.join(copy, "record.json"))).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("a master without a hook can't restore its kept changes either, and says where", () =>
    Effect.gen(function* () {
      const { dir, layer } = yield* fakecad("restore-master-hookless", {});
      const master = NodePath.join(NodeFS.realpathSync(dir), "drawing.fcad");
      const key = `fakecad|outside:${master}`;
      const copy = NodePath.join(
        dir,
        "userdata",
        "hosted-programs",
        "blender",
        "recovery",
        Buffer.from("t3:master").toString("base64url"),
        NodeCrypto.createHash("sha256").update(key).digest("hex"),
      );
      NodeFS.mkdirSync(copy, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(copy, "session.blend"), "unsaved work\n");
      NodeFS.writeFileSync(
        NodePath.join(copy, "record.json"),
        JSON.stringify({
          profile: "fakecad",
          threadId: "t3:master",
          file: { kind: "outside", path: master },
          kind: "crashed",
          recovery: true,
          keptAt: 1,
        }),
      );
      const service = yield* serviceFor(layer);
      yield* service.knowMaster({ threadId, relativePath: "drawing.fcad" }, { profile: FAKECAD });
      const refused = yield* service
        .reopen({ threadId, role: "master", key, restore: true })
        .pipe(Effect.flip);
      expect(refused).toMatchObject({
        reason: "restoreUnavailable",
        copyPath: NodePath.join(copy, "session.blend"),
      });
    }).pipe(Effect.scoped),
  );

  it.effect("a direct open joins only while the program's title still names the file", () =>
    Effect.gen(function* () {
      const { service, awaitState, answer, launches } = yield* fakecad("shared-retitled", {});
      yield* service.open({ threadId, relativePath: "drawing.fcad" }, { profile: FAKECAD });
      yield* awaitState(knownClean);
      // It shows something else now, as after File > Open: T3 can't see drawing.fcad there.
      answer("retitle");
      yield* awaitState((state) => state.status === "running" && state.unsavedUnknown === true);
      const refused = yield* service
        .open({ threadId: otherThreadId, relativePath: "drawing.fcad" }, { profile: FAKECAD })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("openInAnotherThread");
      expect(launches()).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("Reopen of a recorded copy that is gone says so, as for any file", () =>
    Effect.gen(function* () {
      const { dir, service, awaitState } = yield* fakecad(
        "copy-gone-reopen",
        { close: "exits" },
        UNMARKED,
        { threadSettled: false },
      );
      const copy = workingCopyName("drawing.fcad", threadId, UNMARKED);
      yield* service.open(
        { threadId, relativePath: "drawing.fcad", workingCopy: true },
        { profile: UNMARKED },
      );
      yield* awaitState(isRunning);
      yield* service.quit({ threadId, save: false });
      const closed = yield* awaitState((state) => state.status === "closed");
      assert("copies" in closed);
      NodeFS.rmSync(NodePath.join(dir, copy));
      const gone = yield* service
        .reopen({ threadId, key: closed.copies[0].key, restore: false }, { profile: UNMARKED })
        .pipe(Effect.flip);
      expect(gone.reason).toBe("fileNotFound");
      const shown = yield* awaitState(
        (state) => "copies" in state && state.copies[0].missing === true,
      );
      expect(shown.status).toBe("closed");
    }).pipe(Effect.scoped),
  );

  it.effect("copy-back never replaces a master once its thread has taken another copy", () =>
    Effect.gen(function* () {
      const staging = yield* Deferred.make<void>();
      const movedOn = yield* Deferred.make<void>();
      // The thread's target as copy-back's rename replaces the master, once it does.
      let targetNow: Effect.Effect<string> = Effect.succeed("none");
      const atRename: Array<string> = [];
      const { dir, service, awaitState } = yield* fakecad(
        "copy-back-target-moved",
        { close: "exits" },
        FAKECAD,
        {
          threadSettled: false,
          fileSystem: (base) => ({
            ...base,
            // Staging, it gives the thread a while to move on to another copy before going on.
            makeTempDirectoryScoped: (options) =>
              options?.prefix === ".t3-copy-back-"
                ? base.makeTempDirectoryScoped(options).pipe(
                    Effect.tap(() => Deferred.succeed(staging, undefined)),
                    Effect.tap(() =>
                      Deferred.await(movedOn).pipe(Effect.timeoutOption(Duration.seconds(3))),
                    ),
                  )
                : base.makeTempDirectoryScoped(options),
            rename: (from, to) =>
              base
                .rename(from, to)
                .pipe(
                  Effect.tap(() =>
                    from.includes(".t3-copy-back-")
                      ? targetNow.pipe(
                          Effect.tap((target) => Effect.sync(() => atRename.push(target))),
                        )
                      : Effect.void,
                  ),
                ),
          }),
        },
      );
      targetNow = copyTargetOf(service, threadId);
      NodeFS.writeFileSync(NodePath.join(dir, "other.fcad"), "other\n");
      yield* service.open(
        { threadId, relativePath: "drawing.fcad", workingCopy: true },
        { profile: FAKECAD },
      );
      yield* awaitState(knownClean);
      const first = yield* copyTargetOf(service, threadId);
      yield* service.quit({ threadId, save: false });
      yield* awaitState((state) => state.status !== "running");
      NodeFS.writeFileSync(NodePath.join(dir, copyName), "first copy\n");
      yield* service.threadState(threadId).pipe(
        Stream.map(shownProgram),
        Stream.filter((state) => copyIn(state) !== first),
        Stream.runHead,
        Effect.andThen(Deferred.succeed(movedOn, undefined)),
        Effect.forkScoped,
      );
      const copying = yield* service
        .copyBack({ profile: "fakecad", threadId, copy: first })
        .pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(staging);
      // The thread takes the copy of other.fcad while the first one's copy-back is staged.
      const opening = yield* service
        .open({ threadId, relativePath: "other.fcad", workingCopy: true }, { profile: FAKECAD })
        .pipe(Effect.forkScoped);
      const answer = yield* Fiber.join(copying);
      // Replaced, if at all, only while the first copy was still the thread's target.
      const replaced = Exit.isSuccess(answer) && answer.value.status === "copied";
      expect(atRename).toEqual(replaced ? [first] : []);
      yield* Fiber.join(opening);
      expect(yield* copyTargetOf(service, threadId)).not.toBe(first);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "a program whose title names no file yet is still loading its own, and is joined on it",
    () =>
      Effect.gen(function* () {
        const { service, awaitState, answer, launches } = yield* fakecad(
          "shared-loading",
          { loading: true },
          SETTLING,
        );
        yield* service.open({ threadId, relativePath: "drawing.fcad" }, { profile: SETTLING });
        yield* awaitState((state) => state.status === "running");
        yield* service.open(
          { threadId: otherThreadId, relativePath: "drawing.fcad" },
          { profile: SETTLING },
        );
        expect(launches()).toHaveLength(1);
        answer("loaded");
        yield* awaitState(knownClean);
      }).pipe(Effect.scoped),
  );

  it.effect("a title naming another document ends the join grace, settled or not", () =>
    Effect.gen(function* () {
      const { service, awaitState, launches } = yield* fakecad(
        "shared-other-doc",
        { loading: true, loadingTitle: "elsewhere" },
        SETTLING,
      );
      yield* service.open({ threadId, relativePath: "drawing.fcad" }, { profile: SETTLING });
      yield* awaitState((state) => state.status === "running");
      const refused = yield* service
        .open({ threadId: otherThreadId, relativePath: "drawing.fcad" }, { profile: SETTLING })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("openInAnotherThread");
      expect(launches()).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("a launch file that never loads is no join once its title has settled on another", () =>
    Effect.gen(function* () {
      const profile: HostedProgramProfile = {
        ...FAKECAD,
        window: { ...FAKECAD.window, titleSettleMs: 200 },
      };
      const { service, awaitState, launches } = yield* fakecad(
        "shared-never-loads",
        { loading: true },
        profile,
      );
      yield* service.open({ threadId, relativePath: "drawing.fcad" }, { profile });
      // Settled on `Unnamed`: its title has spoken, and names another document.
      yield* awaitState(knownClean);
      const refused = yield* service
        .open({ threadId: otherThreadId, relativePath: "drawing.fcad" }, { profile })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("openInAnotherThread");
      expect(launches()).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("a save by shortcut never waits on a title that has nothing to settle", () =>
    Effect.gen(function* () {
      const { service, awaitState } = yield* fakecad("save-no-settle", {
        close: "exits",
        dirty: true,
        save: "marker",
      });
      yield* service.open({ threadId, relativePath: "drawing.fcad" }, { profile: FAKECAD });
      yield* awaitState((state) => state.status === "running" && state.dirty);
      const started = yield* Clock.currentTimeMillis;
      yield* service.quit({ threadId, save: true }, { profile: "fakecad" });
      // Well inside the save's own confirmation window, which a wait for a settle would use up.
      expect((yield* Clock.currentTimeMillis) - started).toBeLessThan(1500);
    }).pipe(Effect.scoped),
  );

  it.effect("a save while the title never settles is not confirmed, and sends no keys", () =>
    Effect.gen(function* () {
      const { service, awaitState, commands } = yield* fakecad(
        "save-never-settles",
        { loading: true },
        SETTLING,
      );
      yield* service.open({ threadId, relativePath: "drawing.fcad" }, { profile: SETTLING });
      yield* awaitState((state) => state.status === "running");
      const refused = yield* service
        .quit({ threadId, save: true }, { profile: "fakecad" })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("saveNotConfirmed");
      expect(commands().filter((command) => command.type === "key")).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "unsaved is unknown while its title settles, and a save waits for it rather than reading the load's end",
    () =>
      Effect.gen(function* () {
        const { service, awaitState, answer, commands } = yield* fakecad(
          "settling-save",
          { loading: true },
          SETTLING,
        );
        yield* service.open({ threadId, relativePath: "drawing.fcad" }, { profile: SETTLING });
        expect(
          yield* awaitState((state) => state.status === "running" && state.unsavedUnknown === true),
        ).toMatchObject({ dirty: false });
        const quitting = yield* service
          .quit({ threadId, save: true }, { profile: "fakecad" })
          .pipe(Effect.forkScoped);
        answer("loaded");
        yield* Fiber.join(quitting);
        // Loaded clean, there was nothing to save: no Ctrl+S ever went out.
        expect(commands().filter((command) => command.type === "key")).toEqual([]);
        yield* awaitState((state) => state.status === "stopped");
      }).pipe(Effect.scoped),
  );

  it.effect("a title naming another document that starts with the file's name is no join", () =>
    Effect.gen(function* () {
      const { service, awaitState, answer, launches } = yield* fakecad("shared-renamed", {});
      yield* service.open({ threadId, relativePath: "drawing.fcad" }, { profile: FAKECAD });
      yield* awaitState(knownClean);
      // Saved as drawing-v2 and edited: its title starts with drawing, but names another document.
      answer("rename");
      yield* awaitState((state) => state.status === "running" && state.dirty);
      const refused = yield* service
        .open({ threadId: otherThreadId, relativePath: "drawing.fcad" }, { profile: FAKECAD })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("openInAnotherThread");
      expect(launches()).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("a copy whose kept changes wait leaves the thread's master as it was", () =>
    Effect.gen(function* () {
      const { dir, layer, ended } = yield* fakecad("copy-recovery-pending", { close: "exits" });
      NodeFS.writeFileSync(NodePath.join(dir, "other.fcad"), "other\n");
      const otherCopy = workingCopyName("other.fcad", threadId, FAKECAD);
      const key = `fakecad|workspace:${otherCopy}`;
      const kept = NodePath.join(
        dir,
        "userdata",
        "hosted-programs",
        "blender",
        "recovery",
        Buffer.from(threadId).toString("base64url"),
        NodeCrypto.createHash("sha256").update(key).digest("hex"),
      );
      NodeFS.mkdirSync(kept, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(kept, "session.blend"), "kept\n");
      NodeFS.writeFileSync(
        NodePath.join(kept, "record.json"),
        JSON.stringify({
          profile: "fakecad",
          threadId,
          file: { kind: "workspace", relativePath: otherCopy },
          kind: "crashed",
          recovery: true,
          keptAt: 1,
        }),
      );
      const service = yield* serviceFor(layer);
      yield* service.openMaster({ threadId, relativePath: "drawing.fcad" }, { profile: FAKECAD });
      yield* service.masterState(threadId, "fakecad").pipe(
        Stream.filter(
          (state) =>
            state.status === "running" && !state.dirty && state.unsavedUnknown === undefined,
        ),
        Stream.runHead,
      );
      const refused = yield* service
        .open({ threadId, relativePath: "other.fcad", workingCopy: true }, { profile: FAKECAD })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("recoveryPending");
      expect(yield* firstMaster(service, threadId, "fakecad")).toMatchObject({
        status: "running",
        relativePath: "drawing.fcad",
      });
      expect(ended()).toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("a master chosen while the old one closes is never overwritten by the copy", () =>
    Effect.gen(function* () {
      const { dir, service, closes } = yield* fakecad("copy-master-raced", {
        close: "slow-exit",
      });
      NodeFS.writeFileSync(NodePath.join(dir, "other.fcad"), "other\n");
      NodeFS.writeFileSync(NodePath.join(dir, "third.fcad"), "third\n");
      yield* service.openMaster({ threadId, relativePath: "drawing.fcad" }, { profile: FAKECAD });
      yield* service.masterState(threadId, "fakecad").pipe(
        Stream.filter(
          (state) =>
            state.status === "running" && !state.dirty && state.unsavedUnknown === undefined,
        ),
        Stream.runHead,
      );
      const opening = yield* service
        .open({ threadId, relativePath: "other.fcad", workingCopy: true }, { profile: FAKECAD })
        .pipe(Effect.flip, Effect.forkScoped);
      // The old master is asked to close, which it holds a moment: the person opens another.
      yield* fileAppears(dir, NodePath.join(dir, "commands.log"), () => closes() > 0);
      yield* service.openMaster({ threadId, relativePath: "third.fcad" }, { profile: FAKECAD });
      const refused = yield* Fiber.join(opening);
      expect(refused.reason).toBe("otherFileOpen");
      expect(yield* firstMaster(service, threadId, "fakecad")).toMatchObject({
        relativePath: "third.fcad",
      });
      expect(yield* copyTargetOf(service, threadId)).toBe("none");
      // The copy it started for nothing is closed again.
      yield* service.threadState(threadId).pipe(
        Stream.map(shownProgram),
        Stream.filter((state) => state.status === "stopped"),
        Stream.runHead,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("a program with no hook can't restore kept changes, and says where they are", () =>
    Effect.gen(function* () {
      const { dir, layer } = yield* fakecad("restore-hookless", {});
      const key = "fakecad|workspace:drawing.fcad";
      const copy = NodePath.join(
        dir,
        "userdata",
        "hosted-programs",
        "blender",
        "recovery",
        Buffer.from(threadId).toString("base64url"),
        NodeCrypto.createHash("sha256").update(key).digest("hex"),
      );
      NodeFS.mkdirSync(copy, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(copy, "session.blend"), "unsaved work\n");
      NodeFS.writeFileSync(
        NodePath.join(copy, "record.json"),
        JSON.stringify({
          profile: "fakecad",
          threadId,
          file: { kind: "workspace", relativePath: "drawing.fcad" },
          kind: "crashed",
          recovery: true,
          keptAt: 1,
        }),
      );
      const service = yield* serviceFor(layer);
      const refused = yield* service
        .reopen({ threadId, key, restore: true }, { profile: FAKECAD })
        .pipe(Effect.flip);
      expect(refused).toMatchObject({
        reason: "restoreUnavailable",
        copyPath: NodePath.join(copy, "session.blend"),
      });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "reopens a kept copy after a restart in its own profile, found by id, or not at all",
    () =>
      Effect.gen(function* () {
        const { dir, layer } = yield* fakecad("reopen-by-id", {});
        const key = "fakecad|workspace:drawing.fcad";
        const copy = NodePath.join(
          dir,
          "userdata",
          "hosted-programs",
          "blender",
          "recovery",
          Buffer.from(threadId).toString("base64url"),
          NodeCrypto.createHash("sha256").update(key).digest("hex"),
        );
        NodeFS.mkdirSync(copy, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(copy, "session.blend"), "unsaved work\n");
        NodeFS.writeFileSync(
          NodePath.join(copy, "record.json"),
          JSON.stringify({
            profile: "fakecad",
            threadId,
            file: { kind: "workspace", relativePath: "drawing.fcad" },
            kind: "crashed",
            recovery: true,
            keptAt: 1,
          }),
        );
        // The server after a restart, which has launched nothing of FakeCAD's yet.
        const service = yield* serviceFor(layer);
        // The person's profiles as Settings holds them, with FakeCAD's or once it was deleted.
        // Each profile it looks up, as the service reads them.
        const asked: Array<string> = [];
        const profilesWith = (present: boolean) =>
          Layer.effect(
            HostedProgramProfiles.HostedProgramProfiles,
            Effect.map(HostedProgramProfiles.HostedProgramProfiles, (real) =>
              HostedProgramProfiles.HostedProgramProfiles.of({
                ...real,
                get: (id) => Effect.sync(() => asked.push(id)).pipe(Effect.andThen(real.get(id))),
              }),
            ),
          ).pipe(
            Layer.provide(HostedProgramProfiles.layer),
            Layer.provide(
              ServerSettings.ServerSettingsService.layerTest(
                present ? { hostedPrograms: { profiles: { [FAKECAD.id]: FAKECAD } } } : {},
              ),
            ),
            Layer.provide(Layer.succeed(ShippedProfiles, [BLENDER_PROFILE])),
          );
        const deleted = yield* service
          .reopen({ threadId, key, restore: false })
          .pipe(Effect.flip, Effect.provide(profilesWith(false)));
        expect(deleted.reason).toBe("profileDeleted");
        expect(asked, "looked up by the copy's own profile id").toEqual(["fakecad"]);
        expect((yield* service.keptCopies(threadId))[0]?.key, "its copy is kept").toBe(key);
        yield* service
          .reopen({ threadId, key, restore: false })
          .pipe(Effect.provide(profilesWith(true)));
        expect((yield* service.programs(threadId)).map((program) => program.profile.id)).toEqual([
          "fakecad",
        ]);
      }).pipe(Effect.scoped),
  );
});

/** A stand-in launcher where the TouchDesigner-Linux installer puts it, and a project to open. */
const installTouchDesigner = (dir: string) => {
  const bin = NodePath.join(dir, "home", ".local", "bin");
  NodeFS.mkdirSync(bin, { recursive: true });
  const launcher = NodePath.join(bin, "touchdesigner");
  NodeFS.writeFileSync(launcher, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  NodeFS.writeFileSync(NodePath.join(dir, "set.toe"), "set\n");
  return launcher;
};

liveShared("TouchDesigner's profile", (it) => {
  it.effect(
    "opens a .toe directly through the installer's launcher off PATH, on X11 with audio",
    () =>
      Effect.gen(function* () {
        const { dir, service, awaitState, launches } = yield* fakecad(
          "td-launch",
          { titles: "touchdesigner", dirty: true },
          TOUCHDESIGNER_PROFILE,
        );
        NodeFS.writeFileSync(NodePath.join(dir, "set.toe"), "set\n");
        const missing = yield* service
          .open({ threadId, relativePath: "set.toe" }, { profile: TOUCHDESIGNER_PROFILE })
          .pipe(Effect.flip);
        expect(missing.reason).toBe("programNotFound");
        const launcher = installTouchDesigner(dir);
        yield* service.open(
          { threadId, relativePath: "set.toe" },
          { profile: TOUCHDESIGNER_PROFILE },
        );
        // The `*` after its title's project says it is unsaved.
        yield* awaitState((state) => state.status === "running" && state.dirty);
        const [launch] = launches();
        expect(launch?.program).toEqual([
          launcher,
          "--no-patch",
          NodePath.join(NodeFS.realpathSync(dir), "set.toe"),
        ]);
        expect(launch?.helper).toEqual(
          expect.arrayContaining([
            "--window-title",
            ".toe",
            "--fullscreen",
            "after-appear",
            "--display",
            "x11",
            "--audio",
          ]),
        );
        expect(launch?.helper).not.toContain("--app-id");
        expect(launch?.helper).not.toContain("--hide-first-window");
        // Its own variable reaches the program alone, through the helper, never labwc or the
        // helper itself; the launcher picks the Wine runner and the person's prefix.
        expect(launch?.helper).toEqual(
          expect.arrayContaining(["--env", "TOUCH_NO_UPDATE_CHECK=1"]),
        );
        expect(launch?.env).not.toHaveProperty("TOUCH_NO_UPDATE_CHECK");
        expect(launch?.env).not.toHaveProperty("WINEPREFIX");
      }).pipe(Effect.scoped),
  );

  it.effect("joins only while its title's path is the file, not one of that name elsewhere", () =>
    Effect.gen(function* () {
      const { dir, service, awaitState, answer, launches } = yield* fakecad(
        "td-join-path",
        { titles: "touchdesigner" },
        TOUCHDESIGNER_PROFILE,
      );
      installTouchDesigner(dir);
      const open = (id: ThreadId) =>
        service.open({ threadId: id, relativePath: "set.toe" }, { profile: TOUCHDESIGNER_PROFILE });
      yield* open(threadId);
      yield* awaitState(
        (state) => state.status === "running" && state.unsavedUnknown === undefined,
      );
      answer("save-as-elsewhere");
      yield* awaitState((state) => state.status === "running" && state.dirty);
      const refused = yield* open(otherThreadId).pipe(Effect.flip);
      expect(refused.reason).toBe("openInAnotherThread");
      expect(launches()).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("runs the launcher a person points it at before the one it finds", () =>
    Effect.gen(function* () {
      const tempRoot = yield* tempDir("td-override-root");
      const custom = NodePath.join(tempRoot, "TouchDesigner", "TouchDesigner.sh");
      NodeFS.mkdirSync(NodePath.dirname(custom));
      NodeFS.writeFileSync(custom, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      const pointed: HostedProgramProfile = { ...TOUCHDESIGNER_PROFILE, find: [custom] };
      const { dir, service, awaitState, launches } = yield* fakecad(
        "td-override",
        { titles: "touchdesigner" },
        pointed,
      );
      installTouchDesigner(dir);
      yield* service.open({ threadId, relativePath: "set.toe" }, { profile: pointed });
      yield* awaitState(isRunning);
      expect(launches()[0]?.program[0]).toBe(custom);
    }).pipe(Effect.scoped),
  );
});

/** KWrite as a profile with no hook: its title marks an unsaved file with `*`. */
const KWRITE = {
  schemaVersion: 1,
  id: "kwrite",
  name: "KWrite",
  origin: "user",
  find: ["kwrite"],
  launch: { command: ["kwrite", "{file}"], display: "wayland", audio: false, sessionBus: "user" },
  window: {
    titleMatch: "KWrite",
    fullscreen: "afterAppear",
    hideFirstWindow: false,
    unsavedTitleMarker: "*",
  },
  project: { kind: "file", extensions: [".txt"], defaultOpen: "direct" },
  recovery: { files: [], note: "KWrite keeps no autosave T3 can find." },
  quit: { saveShortcut: "Ctrl+S" },
} satisfies HostedProgramProfile;

describe.skipIf(!canHostBlender || !onPath("kwrite"))("a real program without a hook", () => {
  it.live(
    "a real KWrite launch whose window matched and that answered a close marks its profile tested",
    () =>
      Effect.gen(function* () {
        const dir = yield* tempDir("real-kwrite-tested");
        const workspace = NodePath.join(dir, "work");
        NodeFS.mkdirSync(workspace, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(workspace, "note.txt"), "hello\n");
        const xdg = Object.fromEntries(
          ["CONFIG", "DATA", "CACHE", "STATE"].map((kind) => {
            const folder = NodePath.join(dir, kind.toLowerCase());
            NodeFS.mkdirSync(folder);
            return [`XDG_${kind}_HOME`, folder];
          }),
        );
        // T3's own tested marks, over a person's KWrite profile as settings hold it.
        const marks = yield* Layer.build(
          ProgramTestMarks.layer.pipe(
            Layer.provideMerge(HostedProgramProfiles.layer),
            Layer.provideMerge(
              ServerSettings.ServerSettingsService.layerTest({
                hostedPrograms: { profiles: { kwrite: KWRITE } },
              }),
            ),
            Layer.provide(ServerConfig.layerTest(workspace, dir)),
            Layer.provideMerge(NodeServices.layer),
          ),
        );
        const tested = yield* Deferred.make<void>();
        const service = yield* serviceFor(
          layerFor({
            env: {
              PATH: hostEnvironment.PATH,
              XDG_RUNTIME_DIR: hostEnvironment.XDG_RUNTIME_DIR,
              ...xdg,
            },
            helper: helperBuild,
            workspaceRoot: workspace,
            baseDir: dir,
            programTested: (test) =>
              Context.get(marks, ProgramTestMarks.ProgramTestMarks)
                .mark(test)
                .pipe(Effect.andThen(Deferred.succeed(tested, undefined)), Effect.asVoid),
          }),
        );
        const states = yield* Queue.unbounded<HostedBlenderThreadState>();
        yield* service.threadState(threadId).pipe(
          Stream.map(shownProgram),
          Stream.runForEach((state) => Queue.offer(states, state)),
          Effect.forkScoped,
        );
        yield* service.open({ threadId, relativePath: "note.txt" }, { profile: KWRITE });
        yield* Queue.take(states).pipe(
          Effect.repeat({ until: (state) => state.status === "running" }),
        );
        const frame = yield* service.screenshot({ threadId, profile: KWRITE.id });
        // A clean KWrite closes as its ✕ asks: the close is answered.
        yield* service.quit({ threadId, save: false });
        yield* Deferred.await(tested);
        const profile = yield* Context.get(marks, HostedProgramProfiles.HostedProgramProfiles)
          .get(KWRITE.id)
          .pipe(Effect.provideContext(marks));
        expect(profile?.tested).toMatchObject({ threadId, screenshot: true });
        const kept = yield* Context.get(marks, ProgramTestMarks.ProgramTestMarks)
          .screenshot(KWRITE.id)
          .pipe(Effect.provideContext(marks));
        expect(kept.screenshot?.data).toBe(Buffer.from(frame.png).toString("base64"));
        // Kept for the person who runs this proof: T3's own copy of what the test showed.
        const proof = hostEnvironment.T3_TESTED_PROOF_PNG;
        if (proof !== undefined) NodeFS.writeFileSync(proof, frame.png);
      }).pipe(Effect.scoped, Effect.provide(support)),
  );

  /** A real KWrite's service over a workspace holding note.txt, its settings in the test's folder. */
  const realKWrite = Effect.fn(function* (prefix: string) {
    const dir = yield* tempDir(prefix);
    const workspace = NodePath.join(dir, "work");
    NodeFS.mkdirSync(workspace, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(workspace, "note.txt"), "hello\n");
    const xdg = Object.fromEntries(
      ["CONFIG", "DATA", "CACHE", "STATE"].map((kind) => {
        const folder = NodePath.join(dir, kind.toLowerCase());
        NodeFS.mkdirSync(folder);
        return [`XDG_${kind}_HOME`, folder];
      }),
    );
    const service = yield* serviceFor(
      layerFor({
        env: {
          PATH: hostEnvironment.PATH,
          XDG_RUNTIME_DIR: hostEnvironment.XDG_RUNTIME_DIR,
          // The person's own bus, which a private one must never hand on.
          ...(hostEnvironment.DBUS_SESSION_BUS_ADDRESS === undefined
            ? {}
            : { DBUS_SESSION_BUS_ADDRESS: hostEnvironment.DBUS_SESSION_BUS_ADDRESS }),
          ...xdg,
        },
        helper: helperBuild,
        workspaceRoot: workspace,
        baseDir: dir,
        // The thread goes on working, so a quit leaves its copy in the project.
        threadSettled: false,
      }),
    );
    const states = yield* Queue.unbounded<HostedBlenderThreadState>();
    yield* service.threadState(threadId).pipe(
      Stream.map(shownProgram),
      Stream.runForEach((state) => Queue.offer(states, state)),
      Effect.forkScoped,
    );
    const awaitState = (until: (state: HostedBlenderThreadState) => boolean) =>
      Queue.take(states).pipe(Effect.repeat({ until }));
    /** Kept for whoever runs this proof: a frame of the run, under `T3_REAL_RUN_FRAMES`. */
    const keepFrame = (name: string, png: Uint8Array) => {
      const frames = hostEnvironment.T3_REAL_RUN_FRAMES;
      if (frames !== undefined) NodeFS.writeFileSync(NodePath.join(frames, `${name}.png`), png);
    };
    return { dir, workspace, service, awaitState, keepFrame };
  });

  it.live("a real KWrite asking for a private session bus gets its own, for its lifetime", () =>
    Effect.gen(function* () {
      const { dir, service, awaitState, keepFrame } = yield* realKWrite("real-kwrite-bus");
      // KWrite started through a launcher that records the bus it was given.
      const seen = NodePath.join(dir, "bus");
      const launcher = NodePath.join(dir, "kwrite-launcher");
      NodeFS.writeFileSync(
        launcher,
        `#!/bin/sh\nprintf '%s\\n' "$DBUS_SESSION_BUS_ADDRESS" > "$BUS_SEEN"\nexec kwrite "$@"\n`,
        { mode: 0o755 },
      );
      const PRIVATE: HostedProgramProfile = {
        ...KWRITE,
        find: [launcher],
        launch: { ...KWRITE.launch, env: { BUS_SEEN: seen }, sessionBus: "private" },
      };
      yield* service.open({ threadId, relativePath: "note.txt" }, { profile: PRIVATE });
      yield* awaitState(
        (state) => state.status === "running" && state.unsavedUnknown === undefined,
      );
      const address = NodeFS.readFileSync(seen, "utf8").trim();
      expect(address).toMatch(/^unix:path=/);
      expect(address).not.toBe(hostEnvironment.DBUS_SESSION_BUS_ADDRESS ?? "");
      const listNames = () =>
        NodeChildProcess.spawnSync("dbus-send", [
          `--bus=${address}`,
          "--print-reply",
          "--dest=org.freedesktop.DBus",
          "/org/freedesktop/DBus",
          "org.freedesktop.DBus.ListNames",
        ]).status;
      // KWrite is on it, and no one else's program is.
      expect(listNames()).toBe(0);
      keepFrame(
        "private-bus-running",
        (yield* service.screenshot({ threadId, profile: "kwrite" })).png,
      );
      yield* service.quit({ threadId, save: false }, { profile: "kwrite" });
      yield* awaitState((state) => state.status === "stopped");
      // Gone with the program.
      expect(listNames()).not.toBe(0);
    }).pipe(Effect.scoped, Effect.provide(support)),
  );

  it.live(
    "a real KWrite's copy-back never follows a link, and an escaping copy name writes nothing",
    () =>
      Effect.gen(function* () {
        const { dir, workspace, service, awaitState, keepFrame } =
          yield* realKWrite("real-kwrite-copies");
        const COPIES: HostedProgramProfile = {
          ...KWRITE,
          project: { ...KWRITE.project, defaultOpen: "workingCopy" },
        };
        const copy = NodePath.join(workspace, workingCopyName("note.txt", threadId, COPIES));
        const master = NodePath.join(workspace, "note.txt");
        yield* service.open({ threadId, relativePath: "note.txt" }, { profile: COPIES });
        yield* awaitState(
          (state) => state.status === "running" && state.unsavedUnknown === undefined,
        );
        keepFrame(
          "working-copy-running",
          (yield* service.screenshot({ threadId, profile: "kwrite" })).png,
        );
        yield* service.quit({ threadId, save: false }, { profile: "kwrite" });
        yield* awaitState((state) => state.status === "stopped");
        const target = yield* copyTargetOf(service, threadId, "kwrite");
        // The copy has become a link to another file: copy-back refuses, the master stays.
        NodeFS.writeFileSync(NodePath.join(workspace, "elsewhere.txt"), "someone else's\n");
        NodeFS.rmSync(copy);
        NodeFS.symlinkSync(NodePath.join(workspace, "elsewhere.txt"), copy);
        const refused = yield* service
          .copyBack({ profile: "kwrite", threadId, copy: target })
          .pipe(Effect.flip);
        expect(refused.reason).toBe("copyNotSeparate");
        expect(NodeFS.readFileSync(master, "utf8")).toBe("hello\n");
        // A file of its own there again copies back.
        NodeFS.rmSync(copy);
        NodeFS.writeFileSync(copy, "edited\n");
        expect(yield* service.copyBack({ profile: "kwrite", threadId, copy: target })).toEqual({
          status: "copied",
        });
        expect(NodeFS.readFileSync(master, "utf8")).toBe("edited\n");
        // A stored profile naming its copy outside the master's folder is refused before any write.
        const ESCAPING: HostedProgramProfile = {
          ...COPIES,
          id: "kwrite-escaping",
          project: {
            ...COPIES.project,
            workingCopyName: "{stem}.wip-{tag}/../../escaped-{tag}.txt",
          },
        };
        const refusedName = yield* service
          .open({ threadId, relativePath: "note.txt" }, { profile: ESCAPING })
          .pipe(Effect.flip);
        expect(refusedName.reason).toBe("notInWorkspace");
        expect(NodeFS.readdirSync(dir).filter((name) => name.startsWith("escaped-"))).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(support)),
  );

  it.live(
    "KWrite stays open at its own prompt when its thread settles, then saves and closes",
    () =>
      Effect.gen(function* () {
        const dir = yield* tempDir("real-kwrite");
        const workspace = NodePath.join(dir, "work");
        NodeFS.mkdirSync(workspace, { recursive: true });
        const note = NodePath.join(workspace, "note.txt");
        NodeFS.writeFileSync(note, "hello\n");
        // KWrite's own settings and session stay in the test's folder.
        const xdg = Object.fromEntries(
          ["CONFIG", "DATA", "CACHE", "STATE"].map((kind) => {
            const folder = NodePath.join(dir, kind.toLowerCase());
            NodeFS.mkdirSync(folder);
            return [`XDG_${kind}_HOME`, folder];
          }),
        );
        const service = yield* serviceFor(
          layerFor({
            env: {
              PATH: hostEnvironment.PATH,
              XDG_RUNTIME_DIR: hostEnvironment.XDG_RUNTIME_DIR,
              ...xdg,
            },
            helper: helperBuild,
            workspaceRoot: workspace,
            baseDir: dir,
          }),
        );
        const states = yield* Queue.unbounded<HostedBlenderThreadState>();
        yield* service.threadState(threadId).pipe(
          Stream.map(shownProgram),
          Stream.runForEach((state) => Queue.offer(states, state)),
          Effect.forkScoped,
        );
        const awaitState = (until: (state: HostedBlenderThreadState) => boolean) =>
          Queue.take(states).pipe(Effect.repeat({ until }));
        yield* service.open({ threadId, relativePath: "note.txt" }, { profile: KWRITE });
        // Unknown until its title is read, then clean by it.
        yield* awaitState(
          (state) =>
            state.status === "running" && !state.dirty && state.unsavedUnknown === undefined,
        );
        const viewer = yield* attach(service, true);
        yield* viewer.input({ type: "takeControl", takeOver: false });
        yield* controller(viewer);
        const press = (code: number) =>
          viewer
            .input({ type: "key", code, pressed: true })
            .pipe(Effect.andThen(viewer.input({ type: "key", code, pressed: false })));
        // Typed in the pane, the title says it is unsaved.
        yield* press(45);
        yield* awaitState((state) => state.status === "running" && state.dirty);
        // Settled: asked to close as its ✕ would, it shows its own prompt and stays open.
        yield* service.closeOnSettle({ threadId });
        expect(yield* awaitState(waiting)).toMatchObject({
          dirty: true,
          waitingAtPrompt: { program: "KWrite" },
        });
        // The person cancels it in the pane.
        yield* press(1);
        yield* awaitState((state) => state.status === "running" && !waiting(state));
        // Save and quit through its shortcut: saved, confirmed by its title, then closed.
        yield* service.quit({ threadId, save: true });
        expect(card(yield* awaitState((state) => state.status === "stopped"))).toEqual({
          status: "stopped",
        });
        expect(NodeFS.readFileSync(note, "utf8")).toBe("xhello\n");
      }).pipe(Effect.scoped, Effect.provide(support)),
  );

  it.live(
    "Blender and KWrite run in one thread, and a pane switching between them starts each on a keyframe",
    () =>
      Effect.gen(function* () {
        const dir = yield* tempDir("real-two");
        const workspace = NodePath.join(dir, "work");
        NodeFS.mkdirSync(workspace, { recursive: true });
        NodeChildProcess.execFileSync("blender", [
          "--background",
          "--factory-startup",
          "--python-expr",
          `import bpy\nbpy.ops.wm.save_as_mainfile(filepath=${JSON.stringify(NodePath.join(workspace, "cube.blend"))})`,
        ]);
        NodeFS.writeFileSync(NodePath.join(workspace, "note.txt"), "hello\n");
        // Both programs' settings stay in the test's folder.
        const xdg = Object.fromEntries(
          ["CONFIG", "DATA", "CACHE", "STATE"].map((kind) => {
            const folder = NodePath.join(dir, kind.toLowerCase());
            NodeFS.mkdirSync(folder);
            return [`XDG_${kind}_HOME`, folder];
          }),
        );
        const service = yield* serviceFor(
          layerFor({
            env: {
              PATH: hostEnvironment.PATH,
              XDG_RUNTIME_DIR: hostEnvironment.XDG_RUNTIME_DIR,
              ...xdg,
            },
            helper: helperBuild,
            workspaceRoot: workspace,
            baseDir: dir,
          }),
        );
        const states = yield* Queue.unbounded<HostedBlenderThreadState>();
        yield* service.threadState(threadId).pipe(
          Stream.map(shownProgram),
          Stream.runForEach((state) => Queue.offer(states, state)),
          Effect.forkScoped,
        );
        const awaitState = (until: (state: HostedBlenderThreadState) => boolean) =>
          Queue.take(states).pipe(Effect.repeat({ until }));
        yield* service.open({ threadId, relativePath: "cube.blend", workingCopy: false });
        yield* service.open({ threadId, relativePath: "note.txt" }, { profile: KWRITE });
        const both = yield* awaitState(bothRunning);
        expect(runningPrograms(both).map((program) => program.program)).toEqual([
          "blender",
          "kwrite",
        ]);
        // Each switch ends one program's viewer, which pauses it and lets its encoder go, and
        // starts the other's, whose helper starts a new encoder on a keyframe.
        for (const program of ["blender", "kwrite", "blender", "kwrite"]) {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const viewer = yield* attachTo(service, program);
              const first = yield* nextFrame(viewer).pipe(Effect.timeout("30 seconds"));
              expect(isKey(first), `${program} starts on a keyframe`).toBe(true);
            }),
          );
        }
        yield* service.quit({ threadId, save: false }, { profile: "kwrite" });
        yield* service.quit({ threadId, save: false }, { profile: "blender" });
        yield* awaitState((state) => runningPrograms(state).length === 0);
      }).pipe(Effect.scoped, Effect.provide(support)),
  );

  it.live(
    "an agent drives KWrite through screenshots and input alone, and its status follows",
    () =>
      Effect.gen(function* () {
        const dir = yield* tempDir("real-kwrite-agent");
        const workspace = NodePath.join(dir, "work");
        NodeFS.mkdirSync(workspace, { recursive: true });
        const note = NodePath.join(workspace, "note.txt");
        NodeFS.writeFileSync(note, "hello\n");
        const xdg = Object.fromEntries(
          ["CONFIG", "DATA", "CACHE", "STATE"].map((kind) => {
            const folder = NodePath.join(dir, kind.toLowerCase());
            NodeFS.mkdirSync(folder);
            return [`XDG_${kind}_HOME`, folder];
          }),
        );
        const service = yield* serviceFor(
          layerFor({
            env: {
              PATH: hostEnvironment.PATH,
              XDG_RUNTIME_DIR: hostEnvironment.XDG_RUNTIME_DIR,
              ...xdg,
            },
            helper: helperBuild,
            workspaceRoot: workspace,
            baseDir: dir,
          }),
        );
        const states = yield* Queue.unbounded<HostedBlenderThreadState>();
        yield* service.threadState(threadId).pipe(
          Stream.map(shownProgram),
          Stream.runForEach((state) => Queue.offer(states, state)),
          Effect.forkScoped,
        );
        const awaitState = (until: (state: HostedBlenderThreadState) => boolean) =>
          Queue.take(states).pipe(Effect.repeat({ until }));
        yield* service.open({ threadId, relativePath: "note.txt" }, { profile: KWRITE });
        yield* awaitState(
          (state) =>
            state.status === "running" && !state.dirty && state.unsavedUnknown === undefined,
        );
        const target = { threadId, profile: "kwrite" } as const;
        const unsaved = Effect.map(service.programs(threadId), ([program]) => program?.unsaved);
        expect(yield* unsaved).toBe("no");
        const before = yield* service.screenshot(target);
        const shown = decodePng(
          `data:image/png;base64,${Buffer.from(before.png).toString("base64")}`,
        );
        expect([shown.width, shown.height]).toEqual([before.width, before.height]);
        // Nobody watches: typing still lands, and the frame it answers shows it.
        const typed = yield* service.input({ ...target, actions: [{ type: "type", text: "Hi!" }] });
        yield* awaitState((state) => state.status === "running" && state.dirty);
        expect(yield* unsaved).toBe("yes");
        expect(Buffer.from(typed.png).equals(Buffer.from(before.png))).toBe(false);
        yield* service.input({ ...target, actions: [{ type: "key", keys: "Ctrl+S" }] });
        yield* awaitState((state) => state.status === "running" && !state.dirty);
        expect(yield* unsaved).toBe("no");
        expect(NodeFS.readFileSync(note, "utf8")).toBe("Hi!hello\n");
        yield* service.quit({ threadId, save: false });
        yield* awaitState((state) => state.status === "stopped");
      }).pipe(Effect.scoped, Effect.provide(support)),
  );

  it.live(
    "a profile's own variables reach KWrite alone, and its temp variables its private folder",
    () =>
      Effect.gen(function* () {
        const dir = yield* tempDir("real-kwrite-env");
        const workspace = NodePath.join(dir, "work");
        NodeFS.mkdirSync(workspace, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(workspace, "note.txt"), "hello\n");
        const xdg = Object.fromEntries(
          ["CONFIG", "DATA", "CACHE", "STATE"].map((kind) => {
            const folder = NodePath.join(dir, kind.toLowerCase());
            NodeFS.mkdirSync(folder);
            return [`XDG_${kind}_HOME`, folder];
          }),
        );
        const service = yield* serviceFor(
          layerFor({
            env: {
              PATH: hostEnvironment.PATH,
              XDG_RUNTIME_DIR: hostEnvironment.XDG_RUNTIME_DIR,
              ...xdg,
            },
            helper: helperBuild,
            workspaceRoot: workspace,
            baseDir: dir,
          }),
        );
        const states = yield* Queue.unbounded<HostedBlenderThreadState>();
        yield* service.threadState(threadId).pipe(
          Stream.map(shownProgram),
          Stream.runForEach((state) => Queue.offer(states, state)),
          Effect.forkScoped,
        );
        const awaitState = (until: (state: HostedBlenderThreadState) => boolean) =>
          Queue.take(states).pipe(Effect.repeat({ until }));
        const profile = {
          ...KWRITE,
          launch: {
            ...KWRITE.launch,
            env: { T3_TEST_PROFILE_VAR: "from-profile-{instanceId}", TMPDIR: "/not/its/tmp" },
            tempDirEnv: ["T3_TEST_PROFILE_TEMP"],
          },
        } satisfies HostedProgramProfile;
        yield* service.open({ threadId, relativePath: "note.txt" }, { profile });
        yield* awaitState((state) => state.status === "running");
        const [program] = yield* service.programs(threadId);
        const instanceId = program!.instanceId;
        // Every process of this launch: the helper, labwc and KWrite, by the id T3 gave it.
        const environOf = (pid: string) => {
          try {
            return new Map(
              NodeFS.readFileSync(`/proc/${pid}/environ`, "utf8")
                .split("\0")
                .filter((entry) => entry.includes("="))
                .map((entry) => [
                  entry.slice(0, entry.indexOf("=")),
                  entry.slice(entry.indexOf("=") + 1),
                ]),
            );
          } catch {
            return new Map<string, string>();
          }
        };
        const launched = NodeFS.readdirSync("/proc")
          .filter((pid) => /^\d+$/.test(pid))
          .map((pid) => ({
            pid,
            comm: (() => {
              try {
                return NodeFS.readFileSync(`/proc/${pid}/comm`, "utf8").trim();
              } catch {
                return "";
              }
            })(),
            env: environOf(pid),
          }))
          .filter(({ env }) => env.get("T3_PROGRAM_INSTANCE_ID") === instanceId);
        const kwrite = launched.find(({ comm }) => comm === "kwrite");
        expect(kwrite, launched.map(({ comm }) => comm).join(", ")).toBeDefined();
        expect(kwrite!.env.get("T3_TEST_PROFILE_VAR")).toBe(`from-profile-${instanceId}`);
        // The helper's own private TMPDIR for this launch, which a profile never replaces, and
        // the thread's own temp folder for the program, kept across its launches.
        const tmpdir = kwrite!.env.get("TMPDIR");
        expect(tmpdir).not.toBe("/not/its/tmp");
        expect(tmpdir).toMatch(/\/launches\/[^/]+\/tmp$/);
        expect(NodeFS.statSync(tmpdir!).isDirectory()).toBe(true);
        const temp = kwrite!.env.get("T3_TEST_PROFILE_TEMP");
        expect(temp).toBe(
          NodePath.join(
            dir,
            "userdata",
            "hosted-programs",
            "kwrite",
            "temp",
            Buffer.from(threadId).toString("base64url"),
          ),
        );
        expect(NodeFS.statSync(temp!).isDirectory()).toBe(true);
        // Blender's settings copy is Blender's alone.
        expect(kwrite!.env.has("BLENDER_USER_RESOURCES")).toBe(false);
        // Never the helper's or labwc's.
        for (const other of launched.filter(({ comm }) => comm !== "kwrite")) {
          expect(other.env.has("T3_TEST_PROFILE_VAR"), other.comm).toBe(false);
        }
        yield* service.quit({ threadId, save: false });
        yield* awaitState((state) => state.status === "stopped");
        // Closed clean, it has nothing to recover from.
        expect(NodeFS.existsSync(temp!)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(support)),
  );
});

/**
 * A real FreeCAD with every XDG folder in the test's own, so the person's FreeCAD settings and
 * folders are never touched. Its workspace holds `part.FCStd`, a box.
 */
const realFreecad = Effect.fn(function* (
  prefix: string,
  host: Pick<Host, "programTested" | "threadSettled"> = {},
) {
  const dir = yield* tempDir(prefix);
  const workspace = NodePath.join(dir, "work");
  NodeFS.mkdirSync(workspace, { recursive: true });
  const xdg = Object.fromEntries(
    ["CONFIG", "DATA", "CACHE", "STATE"].map((kind) => {
      const folder = NodePath.join(dir, kind.toLowerCase());
      NodeFS.mkdirSync(folder);
      return [`XDG_${kind}_HOME`, folder];
    }),
  );
  const part = NodePath.join(workspace, "part.FCStd");
  const seedTemp = NodePath.join(dir, "seed-tmp");
  NodeFS.mkdirSync(seedTemp);
  /** Runs FreeCAD's console on `script` with the test's folders; returns what it printed. */
  const console = (script: string) => {
    const file = NodePath.join(dir, "script.py");
    NodeFS.writeFileSync(file, script);
    return NodeChildProcess.execFileSync("freecadcmd", [file], {
      cwd: dir,
      env: { ...process.env, ...xdg, TMPDIR: seedTemp, FREECAD_USER_TEMP: seedTemp },
      encoding: "utf8",
    });
  };
  // Autosaves every minute rather than every 15, so a recovery file appears within the test.
  console(
    [
      "import FreeCAD as App",
      'App.ParamGet("User parameter:BaseApp/Preferences/Document").SetInt("AutoSaveTimeout", 1)',
      "App.saveParameter()",
      'doc = App.newDocument("part")',
      'doc.addObject("Part::Box", "Box")',
      "doc.recompute()",
      `doc.saveAs(${JSON.stringify(part)})`,
    ].join("\n"),
  );
  const layer = layerFor({
    env: { PATH: hostEnvironment.PATH, XDG_RUNTIME_DIR: hostEnvironment.XDG_RUNTIME_DIR, ...xdg },
    helper: helperBuild,
    workspaceRoot: workspace,
    baseDir: dir,
    ...host,
  });
  const service = yield* serviceFor(layer);
  /** How `of` shows the thread's FreeCAD, from now on. */
  const watch = Effect.fn(function* (of: HostedProgram.HostedProgram["Service"]) {
    const states = yield* Queue.unbounded<HostedBlenderThreadState>();
    yield* of.threadState(threadId).pipe(
      Stream.map((state) => programEntry(state, "freecad")),
      Stream.runForEach((state) => Queue.offer(states, state)),
      Effect.forkScoped,
    );
    return (until: (state: HostedBlenderThreadState) => boolean) =>
      Queue.take(states).pipe(Effect.repeat({ until }));
  });
  const awaitState = yield* watch(service);
  const target = { threadId, profile: "freecad" } as const;
  /** Every file under `root`, by its path from there. */
  const filesUnder = (root: string): ReadonlyArray<string> =>
    NodeFS.existsSync(root)
      ? NodeFS.readdirSync(root, { recursive: true, encoding: "utf8" }).filter((name) =>
          NodeFS.statSync(NodePath.join(root, name)).isFile(),
        )
      : [];
  return {
    dir,
    xdg,
    part,
    layer,
    service,
    watch,
    target,
    awaitState,
    console,
    filesUnder,
    /** The thread's own temp folder for FreeCAD, where its lock and recovery files go. */
    threadTemp: () =>
      NodePath.join(
        dir,
        "userdata",
        "hosted-programs",
        "freecad",
        "temp",
        Buffer.from(threadId).toString("base64url"),
      ),
    /** The FreeCAD this test started on `temp`: the only one whose environment names it. */
    freecadPid: (temp: string) => {
      const [pid] = NodeFS.readdirSync("/proc").filter((entry) => {
        if (!/^\d+$/.test(entry)) return false;
        try {
          return (
            NodeFS.readFileSync(`/proc/${entry}/comm`, "utf8").trim() === "freecad" &&
            NodeFS.readFileSync(`/proc/${entry}/environ`, "utf8")
              .split("\0")
              .includes(`FREECAD_USER_TEMP=${temp}`)
          );
        } catch {
          return false;
        }
      });
      assert.isDefined(pid);
      return Number(pid);
    },
    /** The private temp folder of each launch T3 has made. */
    launchTemps: () => {
      const programs = NodePath.join(dir, "userdata", "hosted-programs");
      return (NodeFS.existsSync(programs) ? NodeFS.readdirSync(programs) : []).flatMap(
        (program) => {
          const launches = NodePath.join(programs, program, "launches");
          return (NodeFS.existsSync(launches) ? NodeFS.readdirSync(launches) : []).map((launch) =>
            NodePath.join(launches, launch, "tmp"),
          );
        },
      );
    },
    /** Its frame now, also written to `T3_PROGRAM_PROOF_DIR` when that is set, for a PR. */
    frame: (name: string) =>
      service.screenshot(target).pipe(
        Effect.tap((frame) =>
          Effect.sync(() => {
            const proof = hostEnvironment["T3_PROGRAM_PROOF_DIR"];
            if (proof !== undefined)
              NodeFS.writeFileSync(NodePath.join(proof, `${name}.png`), frame.png);
          }),
        ),
      ),
  };
});

/** Once `ready()` holds, checked at first and on every change anywhere under `root`. */
const appearsUnder = (root: string, ready: () => boolean) =>
  Effect.promise(
    () =>
      new Promise<void>((resolve) => {
        const check = () => {
          if (!ready()) return;
          watcher.close();
          resolve();
        };
        const watcher = NodeFS.watch(root, { recursive: true }, check);
        check();
      }),
  );

describe.skipIf(!canHostBlender || !onPath("freecad") || !onPath("freecadcmd"))(
  "a real FreeCAD",
  () => {
    /**
     * Opened on the part and loaded: its title settled clean. Keys or a close sent while it still
     * loads (its title showing `*`) land nowhere.
     */
    const openLoaded = Effect.fn(function* (
      freecad: Effect.Success<ReturnType<typeof realFreecad>>,
    ) {
      yield* freecad.service.open(
        { threadId, relativePath: "part.FCStd" },
        { profile: FREECAD_PROFILE },
      );
      yield* freecad.awaitState(knownClean);
    });

    /** Loaded, then its box deleted: its title says unsaved. */
    const openAndEdit = Effect.fn(function* (
      freecad: Effect.Success<ReturnType<typeof realFreecad>>,
    ) {
      yield* openLoaded(freecad);
      // Select All and Delete in its 3D view, which has the keyboard once loaded. A click there
      // would pick a face, whose tools panel takes the keyboard instead.
      yield* freecad.service
        .input({
          ...freecad.target,
          actions: [
            { type: "key", keys: "Ctrl+A" },
            { type: "key", keys: "Delete" },
          ],
        })
        .pipe(
          Effect.andThen(
            freecad
              .awaitState((state) => state.status === "running" && state.dirty)
              .pipe(Effect.timeout("4 seconds")),
          ),
          Effect.retry({ times: 4 }),
        );
    });

    it.live(
      "a launch whose window matched and that closed cleanly marks FreeCAD's profile tested",
      () =>
        Effect.gen(function* () {
          // T3's own tested marks, over the shipped profiles as settings hold them.
          const marks = yield* Layer.build(
            ProgramTestMarks.layer.pipe(
              Layer.provideMerge(HostedProgramProfiles.layer),
              Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest()),
              Layer.provide(
                ServerConfig.layerTest(process.cwd(), { prefix: "t3-freecad-tested-" }),
              ),
              Layer.provideMerge(NodeServices.layer),
            ),
          );
          const tested = yield* Deferred.make<void>();
          const freecad = yield* realFreecad("real-freecad-tested", {
            programTested: (test) =>
              Context.get(marks, ProgramTestMarks.ProgramTestMarks)
                .mark(test)
                .pipe(Effect.andThen(Deferred.succeed(tested, undefined)), Effect.asVoid),
          });
          yield* openLoaded(freecad);
          const frame = yield* freecad.service.screenshot(freecad.target);
          yield* freecad.service.quit({ threadId, save: false }, { profile: "freecad" });
          yield* Deferred.await(tested);
          const resolved = yield* Context.get(marks, HostedProgramProfiles.HostedProgramProfiles)
            .get("freecad")
            .pipe(Effect.provideContext(marks));
          expect(resolved?.tested).toMatchObject({ threadId, screenshot: true });
          const proof = hostEnvironment.T3_TESTED_PROOF_PNG;
          if (proof !== undefined) NodeFS.writeFileSync(proof, frame.png);
        }).pipe(Effect.scoped, Effect.provide(support)),
    );

    it.live(
      "shows unsaved from its title, its own prompt when closed, and saves on a quit with save",
      () =>
        Effect.gen(function* () {
          const freecad = yield* realFreecad("real-freecad");
          const { service, target, awaitState } = freecad;
          yield* openAndEdit(freecad);
          const [program] = yield* service.programs(threadId);
          expect(program?.unsaved).toBe("yes");
          yield* freecad.frame("freecad-02-unsaved");

          // Closed as its ✕ would, it asks in the stream; cancelled there, it stays open.
          yield* service.closeOnSettle({ threadId });
          expect(yield* awaitState(waiting)).toMatchObject({
            dirty: true,
            waitingAtPrompt: { program: "FreeCAD" },
          });
          yield* freecad.frame("freecad-03-close-prompt");
          yield* service.input({ ...target, actions: [{ type: "key", keys: "Escape" }] });
          yield* awaitState((state) => state.status === "running" && !waiting(state));

          // Quit with save: Ctrl+S, confirmed, then closed; the box is gone from the file.
          const before = NodeFS.statSync(freecad.part).mtimeMs;
          yield* service.quit({ threadId, save: true }, { profile: "freecad" });
          expect(card(yield* awaitState((state) => state.status === "stopped"))).toEqual({
            status: "stopped",
          });
          expect(NodeFS.statSync(freecad.part).mtimeMs).toBeGreaterThan(before);
          expect(
            freecad.console(
              [
                "import FreeCAD as App",
                `doc = App.openDocument(${JSON.stringify(freecad.part)})`,
                'print("OBJECTS", len(doc.Objects))',
              ].join("\n"),
            ),
          ).toContain("OBJECTS 0");
        }).pipe(Effect.scoped, Effect.provide(support)),
    );

    it.live(
      "keeps its autosave in the thread's own folder, never in its usual ones, and offers it after a crash",
      () =>
        Effect.gen(function* () {
          const freecad = yield* realFreecad("real-freecad-recovery");
          yield* openAndEdit(freecad);
          const temp = freecad.threadTemp();
          const recovery = () =>
            freecad.filesUnder(temp).filter((name) => name.endsWith("fc_recovery_file.fcstd"));
          // Its autosave, a minute after the edit at the most.
          yield* appearsUnder(temp, () => recovery().length > 0);
          yield* freecad.frame("freecad-04-autosaved");
          expect(recovery()).toEqual([
            expect.stringMatching(/^FreeCAD_Doc_[^/]+\/fc_recovery_file\.fcstd$/),
          ]);
          expect(freecad.filesUnder(temp)).toEqual(
            expect.arrayContaining([expect.stringMatching(/^FreeCAD_\d+\.lock$/)]),
          );
          for (const folder of Object.values(freecad.xdg)) {
            expect(
              freecad
                .filesUnder(folder)
                .filter((name) => /FreeCAD_Doc_|fc_recovery_file|\.lock$/.test(name)),
              folder,
            ).toEqual([]);
          }
          // Killed: the thread's folder stays, and the card says FreeCAD offers its recovery.
          process.kill(freecad.freecadPid(temp), "SIGKILL");
          const crashed = yield* freecad.awaitState((state) => state.status === "crashed");
          assert(crashed.status === "crashed");
          const [copy] = crashed.copies;
          expect(copy).toMatchObject({ programRecovery: true });
          expect(recovery()).toHaveLength(1);
          // Reopened from its card, FreeCAD finds its files and asks about them in the pane.
          yield* freecad.service.reopen(
            { threadId, key: copy.key, restore: false, profile: "freecad" },
            { profile: FREECAD_PROFILE },
          );
          yield* freecad.awaitState(knownClean);
          yield* freecad.frame("freecad-05-recovery-offered");
        }).pipe(Effect.scoped, Effect.provide(support)),
    );

    it.live(
      "a Reopen whose launcher exits 0 before any window keeps FreeCAD's recovery, which the next Reopen offers",
      () =>
        Effect.gen(function* () {
          const freecad = yield* realFreecad("real-freecad-failed-reopen");
          yield* openAndEdit(freecad);
          const temp = freecad.threadTemp();
          const recovery = () =>
            freecad.filesUnder(temp).filter((name) => name.endsWith("fc_recovery_file.fcstd"));
          yield* appearsUnder(temp, () => recovery().length > 0);
          process.kill(freecad.freecadPid(temp), "SIGKILL");
          const crashed = yield* freecad.awaitState((state) => state.status === "crashed");
          assert(crashed.status === "crashed");
          const [copy] = crashed.copies;
          const input = { threadId, key: copy.key, restore: false, profile: "freecad" } as const;
          // Its launcher exits 0 before any window: the start fails, and the card keeps its folder.
          yield* freecad.service
            .reopen(input, { profile: FREECAD_PROFILE, program: "/usr/bin/true" })
            .pipe(Effect.ignore);
          yield* freecad.awaitState((state) => state.status === "starting");
          const after = yield* freecad.awaitState((state) => state.status === "crashed");
          assert(after.status === "crashed");
          expect(after.copies[0]).toMatchObject({ key: copy.key, programRecovery: true });
          expect(recovery()).toHaveLength(1);
          yield* freecad.service.reopen(input, { profile: FREECAD_PROFILE });
          yield* freecad.awaitState(knownClean);
          yield* freecad.frame("freecad-193-01-recovery-after-failed-reopen");
        }).pipe(Effect.scoped, Effect.provide(support)),
    );

    it.live(
      "a person's working copy, edited and saved, copies back over the part, asking first once the part changed",
      () =>
        Effect.gen(function* () {
          // The thread goes on working, so quitting FreeCAD leaves its copy in the project.
          const freecad = yield* realFreecad("real-freecad-copy-back", {
            threadSettled: false,
          });
          const { service, target, awaitState } = freecad;
          const objects = () =>
            freecad.console(
              [
                "import FreeCAD as App",
                `doc = App.openDocument(${JSON.stringify(freecad.part)})`,
                'print("OBJECTS", " ".join(o.Name for o in doc.Objects))',
              ].join("\n"),
            );
          // Shared through its group and an ACL entry: whoever could read it still can after copy-back.
          const group = (process.getgroups?.() ?? []).find((gid) => gid !== process.getegid?.());
          if (group !== undefined) NodeFS.chownSync(freecad.part, -1, group);
          NodeFS.chmodSync(freecad.part, 0o640);
          NodeChildProcess.execFileSync("setfacl", ["-m", "u:nobody:r", freecad.part]);
          const access = (file = freecad.part) => ({
            uid: NodeFS.statSync(file).uid,
            gid: NodeFS.statSync(file).gid,
            mode: NodeFS.statSync(file).mode & 0o7777,
            acl: NodeChildProcess.execFileSync("getfacl", ["-p", "--omit-header", file], {
              encoding: "utf8",
            }),
          });
          const shared = access();
          expect(shared.acl).toContain("user:nobody:r--");
          yield* service.open(
            { threadId, relativePath: "part.FCStd", workingCopy: true },
            { profile: FREECAD_PROFILE },
          );
          const copyName = workingCopyName("part.FCStd", threadId, FREECAD_PROFILE);
          const opened = yield* awaitState(knownClean);
          expect(opened).toMatchObject({
            relativePath: copyName,
            copyTargets: [{ master: "part.FCStd", profile: "freecad", relativePath: copyName }],
          });
          const copy = copyIn(opened, "freecad");
          assert(copy !== undefined);
          // The new copy is shared exactly as the part: the ACL's mask never becomes group access.
          expect(access(NodePath.join(NodePath.dirname(freecad.part), copyName))).toEqual(shared);
          yield* freecad.frame("freecad-copy-01-working-copy");

          // Its box deleted in the copy, then saved there with FreeCAD's own Ctrl+S.
          yield* service
            .input({
              ...target,
              actions: [
                { type: "key", keys: "Ctrl+A" },
                { type: "key", keys: "Delete" },
              ],
            })
            .pipe(
              Effect.andThen(
                awaitState((state) => state.status === "running" && state.dirty).pipe(
                  Effect.timeout("4 seconds"),
                ),
              ),
              Effect.retry({ times: 4 }),
            );
          yield* service.input({ ...target, actions: [{ type: "key", keys: "Ctrl+S" }] });
          yield* awaitState(knownClean);
          yield* freecad.frame("freecad-copy-02-saved");
          expect(objects()).toContain("OBJECTS Box");

          // Running, FreeCAD may have anything open (another tab, the part itself): copy-back
          // waits until it is closed.
          const waits = yield* service
            .copyBack({ threadId, profile: "freecad", copy })
            .pipe(Effect.flip);
          expect(waits).toMatchObject({ reason: "programOpen", program: "FreeCAD" });
          expect(objects()).toContain("OBJECTS Box");
          yield* freecad.frame("freecad-copy-03-copy-back-waits");
          yield* service.quit({ threadId, save: false }, { profile: "freecad" });
          yield* awaitState((state) => state.status !== "running" && state.status !== "starting");
          expect(yield* service.copyBack({ threadId, profile: "freecad", copy })).toEqual({
            status: "copied",
          });
          expect(objects()).toMatch(/OBJECTS\s*$/m);
          expect(access()).toEqual(shared);
          const proof = hostEnvironment["T3_PROGRAM_PROOF_DIR"];
          if (proof !== undefined) {
            NodeFS.writeFileSync(
              NodePath.join(proof, "freecad-copy-back-access.json"),
              JSON.stringify({ group, before: shared, after: access() }, null, 2),
            );
          }

          // The part changed meanwhile: copy-back asks, and replaces it only once agreed.
          freecad.console(
            [
              "import FreeCAD as App",
              `doc = App.openDocument(${JSON.stringify(freecad.part)})`,
              'doc.addObject("Part::Cylinder", "Cylinder")',
              "doc.recompute()",
              "doc.save()",
            ].join("\n"),
          );
          const asked = yield* service.copyBack({ threadId, profile: "freecad", copy });
          assert(asked.status === "masterChanged");
          expect(asked).toMatchObject({ copy, master: "part.FCStd" });
          expect(objects()).toContain("OBJECTS Cylinder");
          expect(
            yield* service.copyBack({
              threadId,
              profile: "freecad",
              copy,
              masterRevision: asked.masterRevision,
            }),
          ).toEqual({ status: "copied" });
          expect(objects()).toMatch(/OBJECTS\s*$/m);
        }).pipe(Effect.scoped, Effect.provide(support)),
    );

    it.live("another thread opening the same file joins the FreeCAD its title names", () =>
      Effect.gen(function* () {
        const freecad = yield* realFreecad("real-freecad-join");
        const { service } = freecad;
        yield* openLoaded(freecad);
        yield* service.open(
          { threadId: otherThreadId, relativePath: "part.FCStd" },
          { profile: FREECAD_PROFILE },
        );
        const [first] = yield* service.programs(threadId);
        const [joined] = yield* service.programs(otherThreadId);
        expect(joined?.instanceId).toBe(first?.instanceId);
        expect(freecad.launchTemps()).toHaveLength(1);
        yield* service.quit({ threadId, save: false }, { profile: "freecad" });
        yield* service.quit({ threadId: otherThreadId, save: false }, { profile: "freecad" });
      }).pipe(Effect.scoped, Effect.provide(support)),
    );
  },
);

/**
 * TouchDesigner shares the person's own Wine prefix, where its licence lives, so it runs only
 * when asked for: on a copy of the project `T3_REAL_TOUCHDESIGNER_SAMPLE` names, such as one of
 * its own samples. Frames go to `T3_REAL_TOUCHDESIGNER_FRAMES` when set, for a person to see.
 */
const touchDesignerSample = process.env.T3_REAL_TOUCHDESIGNER_SAMPLE ?? "";
const touchDesignerFrames = process.env.T3_REAL_TOUCHDESIGNER_FRAMES;

/** Every point of a frame in one of `colours`, exactly. */
const pointsOf = (frame: HostedProgram.ProgramFrame, colours: ReadonlyArray<string>) => {
  const png = decodePng(`data:image/png;base64,${Buffer.from(frame.png).toString("base64")}`);
  const points: Array<{ readonly x: number; readonly y: number }> = [];
  for (let y = 0; y < png.height; y += 1) {
    for (let x = 0; x < png.width; x += 1) {
      if (colours.includes(png.pixel(x, y).join(","))) points.push({ x, y });
    }
  }
  return points;
};
/**
 * How many black rows or columns a frame has at each edge: what the program left unfilled.
 * Sampled every 4 pixels; near-black counts as black.
 */
const blackEdgesOf = (frame: HostedProgram.ProgramFrame) => {
  const png = decodePng(`data:image/png;base64,${Buffer.from(frame.png).toString("base64")}`);
  const black = (x: number, y: number) => png.pixel(x, y).reduce((sum, value) => sum + value) < 15;
  const row = (y: number) =>
    Array.from({ length: Math.ceil(png.width / 4) }, (_, i) => i * 4).every((x) => black(x, y));
  const column = (x: number) =>
    Array.from({ length: Math.ceil(png.height / 4) }, (_, i) => i * 4).every((y) => black(x, y));
  const run = (count: number, isBlack: (i: number) => boolean) => {
    let i = 0;
    while (i < count && isBlack(i)) i += 1;
    return i;
  };
  return {
    top: run(png.height, row),
    bottom: run(png.height, (i) => row(png.height - 1 - i)),
    left: run(png.width, column),
    right: run(png.width, (i) => column(png.width - 1 - i)),
  };
};
/**
 * Wine takes a caption's height off TouchDesigner's captioned window made fullscreen and leaves
 * that strip at the bottom black; no compositor state (fullscreen, maximized, undecorated) changes it.
 */
const WINE_CAPTION_STRIP = 22;
/** The program fills the frame: nothing black at an edge beyond Wine's own strip. */
const fills = (frame: HostedProgram.ProgramFrame) => {
  const edges = blackEdgesOf(frame);
  return (
    edges.top <= 1 && edges.left <= 1 && edges.right <= 1 && edges.bottom <= WINE_CAPTION_STRIP
  );
};

/** Every process `pid` started, and theirs, from `/proc`. */
const descendantsOf = (pid: number): ReadonlyArray<number> => {
  const tasks = NodePath.join("/proc", String(pid), "task");
  const children = (NodeFS.existsSync(tasks) ? NodeFS.readdirSync(tasks) : []).flatMap((task) => {
    const file = NodePath.join(tasks, task, "children");
    return NodeFS.existsSync(file)
      ? NodeFS.readFileSync(file, "utf8").split(" ").filter(Boolean).map(Number)
      : [];
  });
  return children.flatMap((child) => [child, ...descendantsOf(child)]);
};

const centreOf = (points: ReadonlyArray<{ readonly x: number; readonly y: number }>) => ({
  x: Math.round(points.reduce((sum, point) => sum + point.x, 0) / points.length),
  y: Math.round(points.reduce((sum, point) => sum + point.y, 0) / points.length),
});
/** TouchDesigner's OP Create CHOP tab, plain and under the pointer, then chosen. */
const CHOP_TAB = ["56,84,38", "75,102,60"];
const CHOP_TAB_CHOSEN = ["106,182,55", "119,186,74"];
/** How often a real program's frames are asked again for what they should show. */
const framePoll = Schedule.spaced("250 millis").pipe(
  Schedule.upTo({ duration: Duration.minutes(1) }),
);
/** The title bar labwc draws on TouchDesigner's save prompt. */
const PROMPT_TITLE = ["225,222,219"];

const realTouchDesigner =
  touchDesignerSample.endsWith(".toe") &&
  NodeFS.existsSync(touchDesignerSample) &&
  HostProcess.Platform.defaultValue() === "linux" &&
  NodeFS.existsSync(helperBuild) &&
  onPath("labwc");

describe.skipIf(!realTouchDesigner)("a real TouchDesigner", () => {
  it.live(
    "opens a .toe filling the pane, follows resizes, takes input, and closes at its own prompt",
    () =>
      Effect.gen(function* () {
        const dir = yield* tempDir("real-touchdesigner");
        const workspace = NodePath.join(dir, "work");
        NodeFS.mkdirSync(workspace, { recursive: true });
        NodeFS.copyFileSync(touchDesignerSample, NodePath.join(workspace, "set.toe"));
        const frames = touchDesignerFrames ?? NodePath.join(dir, "frames");
        NodeFS.mkdirSync(frames, { recursive: true });
        const service = yield* serviceFor(
          layerFor({
            env: {
              PATH: hostEnvironment.PATH,
              HOME: hostEnvironment.HOME,
              USER: hostEnvironment.USER,
              LANG: hostEnvironment.LANG,
              XDG_RUNTIME_DIR: hostEnvironment.XDG_RUNTIME_DIR,
            },
            helper: helperBuild,
            workspaceRoot: workspace,
            baseDir: dir,
          }),
        );
        const states = yield* Queue.unbounded<HostedBlenderThreadState>();
        yield* service.threadState(threadId).pipe(
          Stream.map((state) => programEntry(state, "touchdesigner")),
          Stream.runForEach((state) => Queue.offer(states, state)),
          Effect.forkScoped,
        );
        const awaitState = (until: (state: HostedBlenderThreadState) => boolean) =>
          Queue.take(states).pipe(Effect.repeat({ until }));
        const target = { threadId, profile: "touchdesigner" } as const;
        let shots = 0;
        const keep = (name: string, frame: HostedProgram.ProgramFrame) => {
          shots += 1;
          NodeFS.writeFileSync(
            NodePath.join(frames, `${String(shots).padStart(2, "0")}-${name}.png`),
            frame.png,
          );
          return frame;
        };
        const act = (name: string, actions: ReadonlyArray<HostedProgramInputAction>) =>
          Effect.map(service.input({ ...target, actions }), (f) => keep(name, f));

        /** A new frame once one shows what `shows` looks for, asked again until one does. */
        const shotOnce = (name: string, shows: (frame: HostedProgram.ProgramFrame) => boolean) =>
          service.screenshot(target).pipe(
            Effect.filterOrFail(shows, () => "notShownYet" as const),
            Effect.retry({ schedule: framePoll }),
            Effect.map((frame) => keep(name, frame)),
          );

        yield* service.open(
          { threadId, relativePath: "set.toe" },
          { profile: TOUCHDESIGNER_PROFILE },
        );
        // Running once its main window is up and its title read.
        yield* awaitState(
          (state) => state.status === "running" && state.unsavedUnknown === undefined,
        );
        // Filled once it has drawn at the display's size: a frame from before it settles may not be.
        const opened = yield* shotOnce(
          "open",
          (frame) => frame.width === 1280 && frame.height === 720 && fills(frame),
        );
        expect(blackEdgesOf(opened)).toMatchObject({ top: 0, left: 0, right: 0 });

        const viewer = yield* attachTo(service, "touchdesigner", true, true);
        yield* viewer.input({ type: "takeControl", takeOver: false });
        for (const [width, height] of [
          [1100, 760],
          [1600, 900],
        ] as const) {
          yield* viewer.resize(width, height);
          const resized = yield* shotOnce(
            `resized-${width}x${height}`,
            (frame) => frame.width === width && frame.height === height && fills(frame),
          );
          expect(blackEdgesOf(resized).bottom).toBeLessThanOrEqual(WINE_CAPTION_STRIP);
        }
        const network = { x: 800, y: 450 };
        // An Audio Oscillator CHOP through OP Create, as a person makes one: Tab over the
        // network, the CHOP tab (found by its colour: the dialog opens where it likes), its name.
        yield* act("network", [{ type: "click", ...network }]);
        yield* act("op-create", [{ type: "key", keys: "Tab" }]);
        const dialog = yield* shotOnce(
          "op-create-shown",
          (frame) => pointsOf(frame, [...CHOP_TAB, ...CHOP_TAB_CHOSEN]).length > 0,
        );
        const tab = pointsOf(dialog, CHOP_TAB);
        if (tab.length > 0) yield* act("chop", [{ type: "click", ...centreOf(tab) }]);
        yield* act("typed", [
          { type: "type", text: "audio oscillator" },
          { type: "key", keys: "Enter" },
        ]);
        yield* act("placed", [{ type: "click", ...network }]);
        // Its title's `*` says the project is unsaved now.
        yield* awaitState((state) => state.status === "running" && state.dirty);
        yield* act("deselected", [{ type: "key", keys: "Escape" }]);

        // Sound reaches the person's own PipeWire: its sockets are what the program was given.
        // Read from this instance's own TouchDesigner, under its helper, never another's.
        const launches = NodePath.join(
          dir,
          "userdata",
          "hosted-programs",
          "touchdesigner",
          "launches",
        );
        const [launch] = NodeFS.readdirSync(launches);
        const { helperPid } = JSON.parse(
          NodeFS.readFileSync(NodePath.join(launches, launch!, "launch.json"), "utf8"),
        ) as { readonly helperPid: number };
        const program = descendantsOf(helperPid).find((pid) =>
          NodeFS.readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("TouchDesigner.exe"),
        );
        assert(program !== undefined, "its TouchDesigner runs under its own helper");
        const programEnv = NodeFS.readFileSync(`/proc/${program}/environ`, "utf8").split("\0");
        const runtime = hostEnvironment.XDG_RUNTIME_DIR;
        expect(programEnv).toContain(`PULSE_SERVER=unix:${runtime}/pulse/native`);
        expect(programEnv).toContain(`PIPEWIRE_REMOTE=${runtime}/pipewire-0`);

        /**
         * Closed as its ✕ would: its own save prompt shows in the stream and it stays open. A
         * busy TouchDesigner (playing sound) may show it after T3's answer window, which T3
         * then reads as waiting there all the same. Answers where its prompt's buttons are.
         */
        const closeToPrompt = (name: string) =>
          Effect.gen(function* () {
            yield* service.quit({ threadId, save: false }, { profile: "touchdesigner" }).pipe(
              Effect.catchIf(
                (error) => error.reason === "quitUnanswered",
                () => Effect.void,
              ),
            );
            expect(yield* awaitState(waiting), "it waits at its own prompt").toMatchObject({
              waitingAtPrompt: { program: "TouchDesigner" },
            });
            const title = pointsOf(
              yield* shotOnce(name, (frame) => pointsOf(frame, PROMPT_TITLE).length > 0),
              PROMPT_TITLE,
            );
            const corner = {
              x: Math.min(...title.map((point) => point.x)),
              y: Math.min(...title.map((point) => point.y)),
            };
            return {
              quit: { x: corner.x + 166, y: corner.y + 113 },
              cancel: { x: corner.x + 244, y: corner.y + 113 },
            };
          });
        const first = yield* closeToPrompt("close-prompt");
        // Cancel in the stream: it stays open, no longer waiting.
        yield* act("prompt-cancelled", [{ type: "click", ...first.cancel }]);
        yield* awaitState((state) => state.status === "running" && !waiting(state));
        // Asked again, the person chooses Quit: it ends as they chose, nothing saved.
        const again = yield* closeToPrompt("close-prompt-again");
        yield* service
          .input({ ...target, actions: [{ type: "click", ...again.quit }] })
          .pipe(Effect.ignore);
        const ended = yield* awaitState(
          (state) => state.status !== "running" && state.status !== "starting",
        );
        expect(ended.status).toBe("closed");
      }).pipe(Effect.scoped, Effect.provide(support)),
  );
});

/**
 * One thread running Blender (the stand-in) and FakeCAD at once: one helper stand-in serves both,
 * by the program it launches. FakeCAD's files are under `fakecad/`.
 */
const twoPrograms = Effect.fn(function* (
  prefix: string,
  behaviour: Parameters<typeof fakecad>[1] = {},
  /** The Blender stand-in's scenario, and its matrix for `matrix`. */
  blender: { readonly scenario?: string; readonly matrix?: Partial<Cell> } = {},
  /** Writes what T3's state should hold before the service starts. */
  seed: (dir: string) => void = () => {},
  host: Pick<Host, "threadSettled"> = {},
) {
  const dir = yield* tempDir(prefix);
  const bin = fakeTools(dir);
  const fakecadDir = NodePath.join(dir, "fakecad");
  NodeFS.mkdirSync(fakecadDir);
  NodeFS.writeFileSync(NodePath.join(bin, "standin-helper.py"), STANDIN_HELPER);
  NodeFS.writeFileSync(NodePath.join(bin, "fakecad-helper.py"), FAKECAD_HELPER);
  NodeFS.writeFileSync(
    NodePath.join(bin, "helper"),
    [
      "#!/bin/sh",
      'case " $* " in',
      `  *"${NodePath.join(bin, "fakecad")} "*) STANDIN_COMMANDS="${NodePath.join(fakecadDir, "commands.log")}" exec ${python} "${NodePath.join(bin, "fakecad-helper.py")}" "$@";;`,
      `  *) exec ${python} "${NodePath.join(bin, "standin-helper.py")}" "$@";;`,
      "esac",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  NodeFS.writeFileSync(NodePath.join(bin, "fakecad"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const runtime = NodePath.join(dir, "run");
  NodeFS.mkdirSync(runtime);
  NodeFS.writeFileSync(NodePath.join(dir, "cube.blend"), "");
  NodeFS.writeFileSync(NodePath.join(dir, "drawing.fcad"), "drawing\n");
  NodeFS.writeFileSync(NodePath.join(dir, "other.fcad"), "other\n");
  seed(dir);
  const blenderCommands = NodePath.join(dir, "commands.log");
  if (blender.matrix !== undefined) {
    NodeFS.writeFileSync(NodePath.join(dir, "matrix.json"), JSON.stringify(blender.matrix));
  }
  const layer = layerFor({
    env: {
      PATH: bin,
      XDG_RUNTIME_DIR: runtime,
      STANDIN_SCENARIO: blender.scenario ?? "",
      STANDIN_MARKER: NodePath.join(dir, "helper-quit"),
      STANDIN_SAVES: NodePath.join(dir, "saves.log"),
      STANDIN_INPUT: NodePath.join(dir, "input.log"),
      STANDIN_COMMANDS: blenderCommands,
      STANDIN_LAUNCHES: NodePath.join(dir, "launches.log"),
      STANDIN_PID: NodePath.join(dir, "helper.pid"),
      STANDIN_BIND: NodePath.join(dir, "bind"),
      STANDIN_MATRIX: NodePath.join(dir, "matrix.json"),
      STANDIN_PROGRAM: JSON.stringify(behaviour),
    },
    helper: NodePath.join(bin, "helper"),
    workspaceRoot: dir,
    baseDir: dir,
    hooklessTimings: {
      start: Duration.seconds(90),
      answer: Duration.millis(400),
      windowless: Duration.millis(400),
      saveConfirm: Duration.seconds(2),
      hookAnswer: Duration.seconds(5),
    },
    settings: { hostedPrograms: { programs: { [FAKECAD.id]: { allowAgents: true } } } },
    ...host,
  });
  // The agent tools' service beside it, as the MCP server builds it.
  const built = yield* Layer.build(
    ProgramAgents.layer.pipe(
      Layer.provideMerge(ProgramMcpProxy.layer),
      Layer.provideMerge(HostedProgramProfiles.layer),
      Layer.provideMerge(layer),
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.succeed(ShippedProfiles, [BLENDER_PROFILE, FAKECAD]),
          Layer.succeed(AgentProfiles, fixedProfiles([BLENDER_PROFILE, FAKECAD])),
          // Programs are found where the stand-in's PATH has them, as the service runs them.
          Layer.succeed(SpawnExecutableResolution, (command) => {
            const found = NodePath.join(bin, command);
            return NodeFS.existsSync(found) ? found : undefined;
          }),
        ),
      ),
    ),
  );
  const service = Context.get(built, HostedProgram.HostedProgram);
  const programs = Context.get(built, ProgramAgents.ProgramAgents);
  const states = yield* Queue.unbounded<HostedBlenderThreadState>();
  yield* service.threadState(threadId).pipe(
    Stream.runForEach((state) => Queue.offer(states, state)),
    Effect.forkScoped,
  );
  const awaitState = (until: (state: HostedBlenderThreadState) => boolean) =>
    Queue.take(states).pipe(Effect.repeat({ until }));
  const readCommands = (log: string) =>
    NodeFS.existsSync(log)
      ? NodeFS.readFileSync(log, "utf8")
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line) as { readonly type: string })
      : [];
  const streamCommands = (program: "blender" | "fakecad") =>
    readCommands(
      program === "blender" ? blenderCommands : NodePath.join(fakecadDir, "commands.log"),
    ).filter((command) => ["pause", "resume", "keyframe"].includes(command.type));
  const capture = (program: "blender" | "fakecad") =>
    streamCommands(program)
      .filter((command) => command.type !== "keyframe")
      .at(-1)?.type;
  return {
    dir,
    service,
    programs,
    awaitState,
    openBlender: service.open({ threadId, relativePath: "cube.blend", workingCopy: false }),
    openFakecad: (relativePath = "drawing.fcad", profile: HostedProgramProfile = FAKECAD) =>
      service.open(
        { threadId, ...(profile.project.kind === "none" ? {} : { relativePath }) },
        { profile },
      ),
    /** Every stream command each program's helper got: pause, resume and keyframe among them. */
    streamCommands,
    /** The last pause or resume each program's helper got. */
    capture,
    /** Every command Blender's helper got, in order. */
    blenderCommands: () => readCommands(blenderCommands),
    /** Every command FakeCAD's helper got, in order. */
    fakecadCommands: () => readCommands(NodePath.join(fakecadDir, "commands.log")),
    /** Once `program`'s helper has logged `type` as its last pause or resume. */
    untilCapture: (program: "blender" | "fakecad", type: "pause" | "resume") =>
      fileAppears(program === "blender" ? dir : fakecadDir, "", () => capture(program) === type),
    /** Crashes the Blender stand-in, by the pid it wrote at spawn. */
    crashBlender: () =>
      process.kill(
        Number(NodeFS.readFileSync(NodePath.join(dir, "helper.pid"), "utf8")),
        "SIGUSR1",
      ),
    /** Answers FakeCAD's prompt, or makes it crash. */
    answer: (given: "discard" | "cancel" | "crash") =>
      NodeFS.writeFileSync(NodePath.join(fakecadDir, "answer"), given),
    fakecadEnded: () =>
      NodeFS.existsSync(NodePath.join(fakecadDir, "ended"))
        ? NodeFS.readFileSync(NodePath.join(fakecadDir, "ended"), "utf8")
        : null,
  };
});

/** The thread's programs other than Blender. */
const othersOf = (state: HostedBlenderThreadState) =>
  state.status === "unavailable" ? [] : (state.others ?? []);

/** The programs a thread's state says run: Blender, the state itself, then the others. */
const runningPrograms = (state: HostedBlenderThreadState) => {
  if (state.status === "unavailable") return [];
  return [
    ...(state.status === "running" || state.status === "starting"
      ? [{ program: "blender", status: state.status, relativePath: state.relativePath }]
      : []),
    ...(state.others ?? []).flatMap((other) =>
      other.status === "running" || other.status === "starting"
        ? [{ program: other.program.id, status: other.status, relativePath: other.relativePath }]
        : [],
    ),
  ];
};

const bothRunning = (state: HostedBlenderThreadState) =>
  runningPrograms(state).filter((program) => program.status === "running").length === 2;

const attachTo = (
  service: HostedProgram.HostedProgram["Service"],
  profile: string,
  visible = true,
  canOperate = false,
) =>
  service.attachViewer(threadId, { canOperate, profile, visible }).pipe(
    Effect.map((attached) => {
      assert.strictEqual(attached._tag, "attached");
      return (attached as Extract<typeof attached, { _tag: "attached" }>).viewer;
    }),
  );

liveShared("Several programs in one thread", (it) => {
  it.effect("lists every master the thread runs, and Blender's tools reach Blender's", () =>
    Effect.gen(function* () {
      const { service } = yield* twoPrograms("several-running-masters");
      const running = (profile?: HostedProgramProfileId) =>
        service.masterState(threadId, profile).pipe(
          Stream.filter((state) => state.status === "running"),
          Stream.runHead,
        );
      // FakeCAD's master first, so a lookup taking the first master would find it.
      yield* service.openMaster({ threadId, relativePath: "drawing.fcad" }, { profile: FAKECAD });
      yield* running("fakecad");
      yield* service.openMaster({ threadId, relativePath: "cube.blend" });
      yield* running();
      expect(
        (yield* service.programs(threadId))
          .filter((program) => program.role === "master")
          .map((program) => program.profile.id)
          .toSorted(),
      ).toEqual(["blender", "fakecad"]);
      // Blender's agent tools reach Blender's master, not FakeCAD's, which listens for none.
      const listener = yield* service.agentListener(threadId, { wait: false, role: "master" });
      expect(listener?.state).toBe("starting");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "reopening Blender's master starts Blender's, leaving another program's running master",
    () =>
      Effect.gen(function* () {
        let key = "";
        const { service } = yield* twoPrograms("several-masters", {}, {}, (dir) => {
          key = `outside:${NodePath.join(NodeFS.realpathSync(dir), "cube.blend")}`;
          const copy = NodePath.join(
            dir,
            "userdata",
            "hosted-programs",
            "blender",
            "recovery",
            Buffer.from("t3:master").toString("base64url"),
            NodeCrypto.createHash("sha256").update(key).digest("hex"),
          );
          NodeFS.mkdirSync(copy, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(copy, "record.json"),
            JSON.stringify({
              threadId: "t3:master",
              file: { kind: "outside", path: key.slice("outside:".length) },
              kind: "closed",
              recovery: false,
              keptAt: 1,
            }),
          );
        });
        yield* service.openMaster({ threadId, relativePath: "drawing.fcad" }, { profile: FAKECAD });
        yield* service.masterState(threadId, "fakecad").pipe(
          Stream.filter((state) => state.status === "running"),
          Stream.runHead,
        );
        yield* service.knowMaster({ threadId, relativePath: "cube.blend" });
        expect(yield* firstMaster(service, threadId)).toMatchObject({ status: "closed" });
        yield* service.reopen({ threadId, role: "master", key, restore: false });
        expect((yield* firstMaster(service, threadId)).status).toMatch(/^(starting|running)$/);
        expect(yield* firstMaster(service, threadId, "fakecad")).toMatchObject({
          status: "running",
        });
      }).pipe(Effect.scoped),
  );

  it.effect(
    "a working copy in each program keeps each program's copy-back and master, and a request names its own",
    () =>
      Effect.gen(function* () {
        const { dir, service, awaitState } = yield* twoPrograms("several-copies");
        yield* service.open(
          { threadId, relativePath: "drawing.fcad", workingCopy: true },
          { profile: FAKECAD },
        );
        yield* service.open({ threadId, relativePath: "cube.blend", workingCopy: true });
        const both = yield* awaitState(
          (state) =>
            bothRunning(state) &&
            othersOf(state).some((other) => other.status === "running" && !other.dirty) &&
            "copyTargets" in state &&
            state.copyTargets?.length === 2,
        );
        const targets = "copyTargets" in both ? (both.copyTargets ?? []) : [];
        expect(targets.map((target) => [target.profile, target.master])).toEqual([
          ["fakecad", "drawing.fcad"],
          ["blender", "cube.blend"],
        ]);
        // Blender's copy took Blender's master; FakeCAD's stays its own.
        expect(yield* firstMaster(service, threadId)).toMatchObject({
          relativePath: "cube.blend",
          profile: "blender",
        });
        expect(yield* firstMaster(service, threadId, "fakecad")).toMatchObject({
          relativePath: "drawing.fcad",
          profile: "fakecad",
        });
        const fakecadCopy = targets[0]?.copy;
        assert(fakecadCopy !== undefined);
        const master = NodePath.join(dir, "drawing.fcad");
        NodeFS.writeFileSync(
          NodePath.join(dir, workingCopyName("drawing.fcad", threadId, FAKECAD)),
          "mine\n",
        );
        // Named as Blender's, or naming no program, FakeCAD's copy is never copied back.
        for (const profile of ["blender", undefined] as const) {
          const refused = yield* service
            .copyBack({ threadId, copy: fakecadCopy, ...(profile ? { profile } : {}) })
            .pipe(Effect.flip);
          expect(refused.reason).toBe("copyNotCurrent");
        }
        expect(NodeFS.readFileSync(master, "utf8")).toBe("drawing\n");
        // FakeCAD has no hook: its copy goes back once it is closed.
        yield* service.quit({ threadId, save: false }, { profile: "fakecad" });
        yield* awaitState((state) => othersOf(state).length === 0);
        expect(
          yield* service.copyBack({ threadId, profile: "fakecad", copy: fakecadCopy }),
        ).toEqual({ status: "copied" });
        expect(NodeFS.readFileSync(master, "utf8")).toBe("mine\n");
      }).pipe(Effect.scoped),
  );

  it.effect("runs one program of each profile at once, each with its own state", () =>
    Effect.gen(function* () {
      const { service, awaitState, openBlender, openFakecad } = yield* twoPrograms("several");
      yield* openBlender;
      yield* openFakecad();
      const shown = yield* awaitState(bothRunning);
      // Blender's state is the thread's own, as before; FakeCAD is one of its others.
      expect(runningPrograms(shown)).toEqual([
        { program: "blender", status: "running", relativePath: "cube.blend" },
        { program: "fakecad", status: "running", relativePath: "drawing.fcad" },
      ]);
      expect(shown.status === "running" && shown.others?.[0]?.program).toEqual({
        id: "fakecad",
        name: "FakeCAD",
      });
      // One instance of each profile: another FakeCAD file is refused, the same one is no-op.
      const refused = yield* openFakecad("other.fcad").pipe(Effect.flip);
      expect(refused.reason).toBe("otherFileOpen");
      yield* openFakecad();
      // Quitting one program leaves the other running.
      yield* service.quit({ threadId, save: false }, { profile: "fakecad" });
      const left = yield* awaitState((state) => runningPrograms(state).length === 1);
      expect(runningPrograms(left)).toEqual([
        { program: "blender", status: "running", relativePath: "cube.blend" },
      ]);
      expect(left.status === "running" && left.others).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect("the thread's own state is always Blender's, so older clients never see another", () =>
    Effect.gen(function* () {
      const { service, awaitState, openBlender, openFakecad } = yield* twoPrograms("several-first");
      yield* openFakecad();
      yield* openBlender;
      yield* awaitState(bothRunning);
      yield* service.quit({ threadId, save: false }, { profile: "blender" });
      const left = yield* awaitState((state) => runningPrograms(state).length === 1);
      // Blender's card stays the thread's own state; FakeCAD is still among the others.
      expect(left.status).toBe("closed");
      expect(runningPrograms(left)).toEqual([
        { program: "fakecad", status: "running", relativePath: "drawing.fcad" },
      ]);
      // Blender's viewers, as the old route's are, never get FakeCAD's frames.
      const attached = yield* service.attachViewer(threadId, {
        canOperate: false,
        profile: "blender",
      });
      expect(attached._tag).toBe("stopped");
    }).pipe(Effect.scoped),
  );

  it.effect("Blender crashing beside FakeCAD leaves its own card, which reopens", () =>
    Effect.gen(function* () {
      const { service, awaitState, openBlender, openFakecad, crashBlender } =
        yield* twoPrograms("several-crash");
      yield* openBlender;
      yield* openFakecad();
      yield* awaitState(bothRunning);
      crashBlender();
      const crashed = yield* awaitState((state) => state.status === "crashed");
      expect(card(crashed)).toMatchObject({ status: "crashed", relativePath: "cube.blend" });
      // FakeCAD runs on beside it.
      expect(runningPrograms(crashed)).toEqual([
        { program: "fakecad", status: "running", relativePath: "drawing.fcad" },
      ]);
      assert.strictEqual(crashed.status, "crashed");
      if (crashed.status !== "crashed") return;
      yield* service.reopen({ threadId, key: crashed.copies[0].key, restore: false });
      yield* awaitState(bothRunning);
    }).pipe(Effect.scoped),
  );

  it.effect("two programs crashing on untitled documents each keep their own card and copy", () =>
    Effect.gen(function* () {
      const { service, awaitState, openBlender, openFakecad, crashBlender, answer } =
        yield* twoPrograms(
          "several-untitled",
          { dirty: true },
          { scenario: "matrix", matrix: { end: "untitled", dirty: true } },
        );
      yield* openBlender;
      yield* openFakecad("", FAKECAD_EMPTY);
      // Blender has moved on to an untitled scene; FakeCAD started with nothing open.
      yield* awaitState(
        (state) =>
          bothRunning(state) && state.status === "running" && state.openFile?.kind === "untitled",
      );
      crashBlender();
      answer("crash");
      const both = yield* awaitState(
        (state) =>
          state.status === "crashed" && othersOf(state).some((other) => other.status === "crashed"),
      );
      assert.strictEqual(both.status, "crashed");
      if (both.status !== "crashed") return;
      const fakecad = othersOf(both)[0];
      assert.strictEqual(fakecad?.status, "crashed");
      if (fakecad?.status !== "crashed") return;
      // Each keeps its own card: Blender's with its autosave, FakeCAD's of its own untitled.
      expect(both.copies.map((copy) => [copy.file, copy.recovery])).toEqual([
        [{ kind: "untitled" }, true],
      ]);
      expect(fakecad.copies.map((copy) => copy.file)).toEqual([{ kind: "untitled" }]);
      expect(fakecad.copies[0].key).not.toBe(both.copies[0].key);
      // Discarding FakeCAD's leaves Blender's, and a key named for the other program does nothing.
      yield* service.dismiss({ threadId, key: both.copies[0].key, profile: "fakecad" });
      yield* service.dismiss({ threadId, key: fakecad.copies[0].key, profile: "fakecad" });
      const left = yield* awaitState((state) => othersOf(state).length === 0);
      expect(card(left)).toMatchObject({ status: "crashed", untitled: true, recovery: true });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "FakeCAD crashing beside Blender leaves its card among the others, which discards",
    () =>
      Effect.gen(function* () {
        const { service, awaitState, openBlender, openFakecad, answer } = yield* twoPrograms(
          "several-other-crash",
          { dirty: true },
        );
        yield* openBlender;
        yield* openFakecad();
        yield* awaitState(bothRunning);
        answer("crash");
        const crashed = yield* awaitState((state) =>
          othersOf(state).some((other) => other.status === "crashed"),
        );
        expect(crashed.status).toBe("running");
        const fakecad = othersOf(crashed)[0];
        assert.strictEqual(fakecad?.status, "crashed");
        if (fakecad?.status !== "crashed") return;
        expect(fakecad.program.id).toBe("fakecad");
        expect(fakecad.copies[0].file).toEqual({ kind: "workspace", relativePath: "drawing.fcad" });
        // Discard goes by the copy, FakeCAD's, while Blender still runs.
        yield* service.dismiss({ threadId, key: fakecad.copies[0].key, profile: "fakecad" });
        const left = yield* awaitState((state) => othersOf(state).length === 0);
        expect(left.status).toBe("running");
      }).pipe(Effect.scoped),
  );

  it.effect("lists each program with its own row, and older clients' lists only Blender's", () =>
    Effect.gen(function* () {
      const { service, awaitState, openBlender, openFakecad } =
        yield* twoPrograms("several-running");
      yield* openBlender;
      yield* openFakecad();
      yield* awaitState(bothRunning);
      const rows = (list: HostedBlenderRunningList) =>
        list.map((row) => [row.program?.id ?? "blender", row.relativePath]);
      const every = yield* service.runningPrograms.pipe(
        Stream.filter((list) => list.length === 2),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(rows(every)).toEqual([
        ["blender", "cube.blend"],
        ["fakecad", "drawing.fcad"],
      ]);
      const blenderOnly = yield* runningOf(service.runningPrograms, "blender").pipe(
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(rows(blenderOnly)).toEqual([["blender", "cube.blend"]]);
    }).pipe(Effect.scoped),
  );

  it.effect("an agent's screenshot and input reach FakeCAD while Blender runs too", () =>
    Effect.gen(function* () {
      const { service, awaitState, openBlender, openFakecad, fakecadCommands, blenderCommands } =
        yield* twoPrograms("several-agent-input");
      yield* openBlender;
      yield* openFakecad();
      yield* awaitState(bothRunning);
      const target = { threadId, profile: "fakecad" } as const;
      const frame = yield* service.screenshot(target);
      expect([frame.width, frame.height]).toEqual([1280, 720]);
      const before = blenderCommands().length;
      yield* service.input({ ...target, actions: [{ type: "key", keys: "Ctrl+S" }] });
      // FakeCAD got the keys; Blender got none.
      expect(
        blenderCommands()
          .slice(before)
          .filter((command) => command.type === "key"),
      ).toEqual([]);
      expect(fakecadCommands().filter((command) => command.type === "key").length).toBeGreaterThan(
        0,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("a Full-access agent starts only its own thread's unconfirmed profiles", () =>
    Effect.gen(function* () {
      const { context, service, programs, allowAgents } = yield* fakecad(
        "agent-own-unconfirmed",
        {},
        FAKECAD,
        { runtimeMode: "full-access", threadSettled: false },
      );
      const profiles = Context.get(context, HostedProgramProfiles.HostedProgramProfiles);
      const { origin: _origin, ...draft } = FAKECAD;
      yield* profiles.agentSave({ ...draft, id: "theirs", name: "Theirs" }, otherThreadId);
      // Its MCP is never registered while unconfirmed, so it drives the program without one.
      const { origin: _mcpOrigin, ...withMcp } = FAKECAD_MCP;
      yield* profiles.agentSave({ ...withMcp, id: "mine", name: "Mine" }, threadId);
      yield* allowAgents("theirs", true);
      yield* allowAgents("mine", true);
      const open = (profile: string) =>
        programs.open({ threadId, session: "session-1", profile, path: "drawing.fcad" });
      const refused = yield* open("theirs").pipe(Effect.flip);
      expect(refused.reason).toContain("No one has confirmed");
      expect(yield* open("mine")).toMatchObject({ profile: "mine" });
      const call = { threadId, session: "session-1", profile: "mine" } as const;
      yield* service.threadState(threadId).pipe(
        Stream.map((state) => programEntry(state, "mine")),
        Stream.filter(isRunning),
        Stream.runHead,
      );
      const status = yield* programs.status(call);
      expect(status.programs.find((program) => program.profile === "mine")).toMatchObject({
        agentAccess: true,
      });
      const frame = yield* programs.input({ ...call, actions: [{ type: "key", keys: "Ctrl+S" }] });
      expect(frame).toBeDefined();
    }).pipe(Effect.scoped),
  );

  it.effect(
    "program_open answers with the program it opened, not Blender beside it, and only Blender opens a master",
    () =>
      Effect.gen(function* () {
        // Active: its agent is at work.
        const { dir, service, programs, awaitState, openBlender } = yield* twoPrograms(
          "several-agent-open",
          {},
          {},
          () => {},
          { threadSettled: false },
        );
        yield* openBlender;
        yield* awaitState((state) => state.status === "running");
        const opened = yield* programs.open({
          threadId,
          session: "session-1",
          profile: "fakecad",
          path: "drawing.fcad",
        });
        expect(opened).toMatchObject({
          profile: "fakecad",
          opened: "direct",
          file: NodePath.join(NodeFS.realpathSync(dir), "drawing.fcad"),
        });
        // No pane shows another program's master, nor quits it: an agent can't open one.
        NodeFS.writeFileSync(NodePath.join(dir, "other.fcad"), "other\n");
        const refused = yield* programs
          .masterOpen({ threadId, session: "session-1", profile: "fakecad", path: "other.fcad" })
          .pipe(Effect.flip);
        expect(refused.reason).toContain("Only Blender opens a master");
        const master = yield* service.masterState(threadId, "fakecad").pipe(Stream.runHead);
        expect(Option.getOrUndefined(master)?.status ?? "none").not.toMatch(/starting|running/);
      }).pipe(Effect.scoped),
  );

  it.effect("settling the thread closes every program it runs", () =>
    Effect.gen(function* () {
      const { service, awaitState, openBlender, openFakecad, fakecadEnded } = yield* twoPrograms(
        "several-settle",
        { close: "exits" },
      );
      yield* openBlender;
      yield* openFakecad();
      yield* awaitState(bothRunning);
      yield* service.closeOnSettle({ threadId });
      yield* awaitState((state) => runningPrograms(state).length === 0);
      expect(fakecadEnded()).toBe("closed");
    }).pipe(Effect.scoped),
  );

  // The performance case for several programs (16_performance-regressions.md): a pane switching
  // between two programs streams only the one it shows, and each switch costs one keyframe. The
  // mini-player shows the other beside it: each program a viewer shows captures on its own.
  it.effect(
    "streams only the programs viewers show, one keyframe per switch, each paused on its own",
    () =>
      Effect.gen(function* () {
        const {
          dir,
          service,
          awaitState,
          openBlender,
          openFakecad,
          streamCommands,
          capture,
          untilCapture,
          blenderCommands,
        } = yield* twoPrograms("several-switch");
        yield* openBlender;
        yield* openFakecad();
        yield* awaitState(bothRunning);
        // Nobody watches yet: the helpers start paused, and neither was resumed.
        expect([capture("blender"), capture("fakecad")]).toEqual([undefined, undefined]);
        const last = capture;
        const keyframes = { blender: 0, fakecad: 0 };
        const frames = { blender: 0, fakecad: 0 };
        // The rail switches programs four times; the pane holds one viewer, of the shown one.
        for (const program of ["blender", "fakecad", "blender", "fakecad"] as const) {
          const before = {
            blender: streamCommands("blender").length,
            fakecad: streamCommands("fakecad").length,
          };
          yield* Effect.scoped(
            Effect.gen(function* () {
              const viewer = yield* attachTo(service, program);
              const first = yield* nextFrame(viewer);
              expect(isKey(first), `${program} starts on a keyframe`).toBe(true);
              frames[program] += 1;
              yield* viewer.ack;
              // Only the shown program captures.
              const hidden = program === "blender" ? "fakecad" : "blender";
              expect(last(program)).toBe("resume");
              expect(last(hidden)).not.toBe("resume");
              expect(yield* hasFrame(viewer)).toBe(false);
            }),
          );
          // Left: it pauses again.
          yield* untilCapture(program, "pause");
          const added = (name: "blender" | "fakecad") => streamCommands(name).slice(before[name]);
          keyframes.blender += added("blender").filter((c) => c.type === "keyframe").length;
          keyframes.fakecad += added("fakecad").filter((c) => c.type === "keyframe").length;
          expect(
            added(program === "blender" ? "fakecad" : "blender"),
            "the hidden program is never asked for anything",
          ).toEqual([]);
        }
        expect({ keyframes, frames }).toEqual({
          keyframes: { blender: 2, fakecad: 2 },
          frames: { blender: 2, fakecad: 2 },
        });
        // The pane shows Blender and the mini-player FakeCAD: both capture at once.
        const pane = yield* attachTo(service, "blender", true, true);
        const mini = yield* attachTo(service, "fakecad");
        expect(isKey(yield* nextFrame(pane))).toBe(true);
        expect(isKey(yield* nextFrame(mini))).toBe(true);
        expect([last("blender"), last("fakecad")]).toEqual(["resume", "resume"]);
        // The mini-player's tab goes to the background: only its program pauses. A key sent after
        // marks where Blender's helper has every command sent before it.
        yield* pane.input({ type: "takeControl", takeOver: false });
        yield* controller(pane).pipe(Effect.repeat({ until: (c) => c === "you" }));
        yield* mini.setVisible(false);
        yield* untilCapture("fakecad", "pause");
        yield* pane.input({ type: "key", code: 30, pressed: true });
        yield* fileAppears(dir, "", () =>
          blenderCommands().some((command) => command.type === "key"),
        );
        expect(last("blender")).toBe("resume");
      }).pipe(Effect.scoped),
  );

  it.effect("a viewer leaving pauses its program before it lets go of what it held", () =>
    Effect.gen(function* () {
      const { dir, service, awaitState, openBlender, openFakecad, untilCapture, blenderCommands } =
        yield* twoPrograms("several-leave");
      yield* openBlender;
      yield* openFakecad();
      yield* awaitState(bothRunning);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const viewer = yield* attachTo(service, "blender", true, true);
          yield* viewer.input({ type: "takeControl", takeOver: false });
          yield* controller(viewer).pipe(Effect.repeat({ until: (c) => c === "you" }));
          // Holds a key as the pane switches away.
          yield* viewer.input({ type: "key", code: 30, pressed: true });
          yield* untilCapture("blender", "resume");
        }),
      );
      const steps = () =>
        blenderCommands().flatMap((command) =>
          command.type === "pause"
            ? ["pause"]
            : "pressed" in command && command.type === "key" && command.pressed === false
              ? ["released"]
              : [],
        );
      yield* fileAppears(dir, "", () => steps().includes("released"));
      // The switch's next program can take the encoder at once: Blender let it go first.
      expect(steps().slice(-2)).toEqual(["pause", "released"]);
    }).pipe(Effect.scoped),
  );

  it.effect("says software encode once the hardware encoder refuses a session", () =>
    Effect.gen(function* () {
      const { service, awaitState, openBlender, openFakecad } = yield* twoPrograms(
        "several-software",
        { refusedOnResume: true },
      );
      yield* openBlender;
      yield* openFakecad();
      yield* awaitState(bothRunning);
      const viewer = yield* attachTo(service, "fakecad");
      const stats = yield* nextMessage(viewer, "stats").pipe(
        Effect.repeat({ until: (message) => message.softwareEncode === true }),
      );
      expect(stats).toMatchObject({ encoder: "x264enc", softwareEncode: true });
      const shown = yield* awaitState((state) => {
        const other = state.status === "running" ? state.others?.[0] : undefined;
        return other?.status === "running" && other.softwareEncode === true;
      });
      // Only the program whose encoder refused says so.
      expect(shown.status === "running" && shown.softwareEncode).toBeFalsy();
    }).pipe(Effect.scoped),
  );
});

liveShared("An agent's screenshots and input", (it) => {
  const target = { threadId, profile: "fakecad" } as const;
  // What reaches the program as input, without the capture and pacing commands.
  const INPUT = new Set(["pointerPosition", "pointerButton", "pointerAxis", "key", "keymap"]);
  const frameFiles = (dir: string) => {
    const log = NodePath.join(dir, "frames.log");
    return NodeFS.existsSync(log) ? NodeFS.readFileSync(log, "utf8").trim().split("\n") : [];
  };

  it.effect(
    "captures a new frame of the display on every screenshot, and leaves no file behind",
    () =>
      Effect.gen(function* () {
        const { dir, service, openRunning } = yield* fakecad("agent-screenshot", {
          frame: [1280, 720],
        });
        yield* openRunning;
        const first = yield* service.screenshot(target);
        const second = yield* service.screenshot(target);
        expect(first).toMatchObject({ width: 1280, height: 720 });
        expect(Array.from(first.png.subarray(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
        expect(second).toMatchObject({ width: 1280, height: 720 });
        // Two captures, each to its own file, both gone once read.
        const files = frameFiles(dir);
        expect(files).toHaveLength(2);
        expect(new Set(files).size).toBe(2);
        for (const file of files) expect(NodeFS.existsSync(file)).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect("refuses a profile the thread isn't running, and a capture the helper can't make", () =>
    Effect.gen(function* () {
      const { service, openRunning } = yield* fakecad("agent-screenshot-refused", {
        capture: "fails",
      });
      yield* openRunning;
      const other = yield* service.screenshot({ threadId, profile: "blender" }).pipe(Effect.flip);
      expect(other.reason).toBe("notRunning");
      // Refused until T3 stops trying: the window never filled the display.
      const failed = yield* service.screenshot(target).pipe(Effect.flip);
      expect(failed.reason).toBe("displayNotReady");
    }).pipe(Effect.scoped),
  );

  it.effect("tries a capture again while the program's window is still filling the display", () =>
    Effect.gen(function* () {
      const { dir, service, openRunning } = yield* fakecad("agent-screenshot-retry", {
        capture: "failsFirst",
      });
      yield* openRunning;
      expect(yield* service.screenshot(target)).toMatchObject({ width: 1280, height: 720 });
      expect(frameFiles(dir)).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "clicks, drags, scrolls, types and presses combos in the screenshot's pixels, then captures",
    () =>
      Effect.gen(function* () {
        // The display is 1280x720; the agent's screenshot reports half that.
        const { service, openRunning, commands } = yield* fakecad("agent-input", {
          frame: [640, 360],
        });
        yield* openRunning;
        yield* service.screenshot(target);
        const frame = yield* service.input({
          ...target,
          actions: [
            { type: "doubleClick", x: 10, y: 20 },
            { type: "drag", from: { x: 0, y: 0 }, to: { x: 8, y: 4 }, button: "right" },
            { type: "scroll", x: 5, y: 5, dy: 2 },
            { type: "type", text: "Hi!" },
            { type: "key", keys: "Ctrl+Shift+Z" },
          ],
        });
        expect(frame).toMatchObject({ width: 640, height: 360 });
        const sent = commands().filter((command) => INPUT.has(command.type));
        // Points doubled into display pixels.
        expect(sent.slice(0, 5)).toEqual([
          { type: "pointerPosition", x: 20, y: 40 },
          { type: "pointerButton", button: 272, pressed: true },
          { type: "pointerButton", button: 272, pressed: false },
          { type: "pointerButton", button: 272, pressed: true },
          { type: "pointerButton", button: 272, pressed: false },
        ]);
        const drag = sent.slice(5, 16);
        expect(drag[0]).toEqual({ type: "pointerPosition", x: 0, y: 0 });
        expect(drag[1]).toEqual({ type: "pointerButton", button: 273, pressed: true });
        expect(drag[9]).toEqual({ type: "pointerPosition", x: 16, y: 8 });
        expect(drag[10]).toEqual({ type: "pointerButton", button: 273, pressed: false });
        expect(sent.slice(16, 18)).toEqual([
          { type: "pointerPosition", x: 10, y: 10 },
          { type: "pointerAxis", axis: "vertical", source: "wheel", value: 30, discrete: 2 },
        ]);
        const keys = sent
          .slice(18)
          .map((command) => `${command.pressed === true ? "+" : "-"}${command.code}`);
        // Shift+H, i, Shift+1, then Ctrl+Shift+Z held in order and let go in reverse.
        expect(keys).toEqual([
          "+42",
          "+35",
          "-35",
          "-42",
          "+23",
          "-23",
          "+42",
          "+2",
          "-2",
          "-42",
          "+29",
          "+42",
          "+44",
          "-44",
          "-42",
          "-29",
        ]);
        // The frame it answers is captured after everything it sent.
        expect(commands().at(-1)?.type).toBe("captureFrame");
      }).pipe(Effect.scoped),
  );

  it.effect("sends nothing when a character can't be typed", () =>
    Effect.gen(function* () {
      const { service, openRunning, commands } = yield* fakecad("agent-input-refused", {});
      yield* openRunning;
      const error = yield* service
        .input({
          ...target,
          actions: [
            { type: "click", x: 1, y: 1 },
            { type: "type", text: "né" },
          ],
        })
        .pipe(Effect.flip);
      expect(error).toMatchObject({ reason: "inputUnsupported", key: "é" });
      expect(commands().filter((command) => INPUT.has(command.type))).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "locks viewers out while its input runs, letting go of what they held, then hands back",
    () =>
      Effect.gen(function* () {
        const { service, openRunning, awaitState, commands } = yield* fakecad(
          "agent-input-lock",
          {},
        );
        yield* openRunning;
        const operator = yield* attach(service, true);
        const other = yield* attach(service, true);
        expect(yield* controller(operator)).toBe("unclaimed");
        expect(yield* controller(other)).toBe("unclaimed");
        yield* operator.input({ type: "takeControl", takeOver: false });
        expect(yield* controller(operator)).toBe("you");
        expect(yield* controller(other)).toBe("another-viewer");
        yield* operator.input({ type: "key", code: 30, pressed: true });
        const running = yield* service
          .input({ ...target, actions: [{ type: "click", x: 3, y: 4 }] })
          .pipe(Effect.forkScoped);
        yield* awaitState((state) => state.status === "running" && state.agentActing === true);
        // Nothing a viewer sends reaches the program meanwhile, and nobody can take over.
        yield* operator.input({ type: "key", code: 31, pressed: true });
        yield* other.input({ type: "takeControl", takeOver: true });
        expect(yield* controller(other)).toBe("another-viewer");
        yield* Fiber.join(running);
        yield* awaitState((state) => state.status === "running" && state.agentActing !== true);
        const sent = commands()
          .filter((command) => INPUT.has(command.type))
          .map(({ type, code, pressed, button }) => ({ type, code, pressed, button }));
        expect(sent).toEqual([
          { type: "key", code: 30, pressed: true, button: undefined },
          // Let go as the agent's call started, before its click.
          { type: "key", code: 30, pressed: false, button: undefined },
          { type: "pointerPosition", code: undefined, pressed: undefined, button: undefined },
          { type: "pointerButton", code: undefined, pressed: true, button: 272 },
          { type: "pointerButton", code: undefined, pressed: false, button: 272 },
        ]);
        // Handed back: control can move again.
        yield* other.input({ type: "takeControl", takeOver: true });
        expect(yield* controller(other)).toBe("you");
      }).pipe(Effect.scoped),
  );

  it.effect("types on a US layout whatever layout a viewer set, and puts theirs back", () =>
    Effect.gen(function* () {
      const { service, openRunning, commands } = yield* fakecad("agent-input-layout", {});
      yield* openRunning;
      const viewer = yield* attach(service, true);
      expect(yield* controller(viewer)).toBe("unclaimed");
      yield* viewer.input({ type: "takeControl", takeOver: false });
      expect(yield* controller(viewer)).toBe("you");
      yield* viewer.input({ type: "keymap", layout: "de", variant: "nodeadkeys" });
      yield* service.input({ ...target, actions: [{ type: "type", text: "y" }] });
      const keymaps = commands().filter((command) => command.type === "keymap");
      expect(keymaps).toEqual([
        { type: "keymap", layout: "de", variant: "nodeadkeys" },
        { type: "keymap", layout: "us", variant: "" },
        { type: "keymap", layout: "de", variant: "nodeadkeys" },
      ]);
    }).pipe(Effect.scoped),
  );
});

liveShared("What an agent's status says of a program", (it) => {
  it.effect("names its profile, file, folder, unsaved state, prompt and instance id", () =>
    Effect.gen(function* () {
      const { dir, service, openRunning, awaitState, launches, answer } = yield* fakecad(
        "agent-status",
        { dirty: true, close: "prompts" },
      );
      yield* openRunning;
      yield* awaitState((state) => state.status === "running" && state.dirty);
      const [program] = yield* service.programs(threadId);
      const real = NodeFS.realpathSync(dir);
      expect(program).toMatchObject({
        role: "working",
        status: "running",
        file: NodePath.join(real, "drawing.fcad"),
        folder: real,
        unsaved: "yes",
        waitingAtPrompt: false,
        port: null,
      });
      expect(program?.profile.id).toBe("fakecad");
      // The program was given the same id.
      expect(launches()[0]).toMatchObject({ instanceId: program?.instanceId, profile: "fakecad" });
      yield* service.closeOnSettle({ threadId });
      yield* awaitState(waiting);
      expect((yield* service.programs(threadId))[0]?.waitingAtPrompt).toBe(true);
      answer("discard");
      yield* awaitState((state) => state.status === "closed");
      expect(yield* service.programs(threadId)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("says unknown when nothing tells T3 whether the file is saved", () =>
    Effect.gen(function* () {
      const { service, openRunning } = yield* fakecad("agent-status-unknown", {}, UNMARKED);
      yield* openRunning;
      expect((yield* service.programs(threadId))[0]?.unsaved).toBe("unknown");
    }).pipe(Effect.scoped),
  );
});

liveShared("An agent's program tools", (it) => {
  const call = { threadId, session: "session-1", profile: "fakecad" } as const;
  const keymaps = (
    commands: () => ReadonlyArray<{ readonly type: string; readonly [key: string]: unknown }>,
  ) => commands().filter((command) => command.type === "keymap");

  it.effect("show a program whose agents are off by name only, and refuse to drive it", () =>
    Effect.gen(function* () {
      const { programs, openRunning, allowAgents } = yield* fakecad("agent-tools-off", {});
      yield* openRunning;
      const [shown] = (yield* programs.status(call)).programs;
      expect(shown).toMatchObject({ profile: "fakecad", agentAccess: true });
      expect(shown).toHaveProperty("instanceId");
      yield* allowAgents("fakecad", false);
      expect((yield* programs.status(call)).programs).toEqual([
        {
          profile: "fakecad",
          role: "working",
          status: "running",
          agentAccess: false,
          agentAccessHelp:
            'The user switched off "Allow agents" for FakeCAD in Settings › Hosted programs.',
        },
      ]);
      const refused = yield* programs.screenshot(call).pipe(Effect.flip);
      expect(refused.reason).toContain('"Allow agents" for FakeCAD');
    }).pipe(Effect.scoped),
  );

  it.effect("name the profile of a copy a program left", () =>
    Effect.gen(function* () {
      const { dir, programs, openRunning, awaitStatus, answer } = yield* fakecad(
        "agent-tools-kept",
        {},
      );
      yield* openRunning;
      answer("crash");
      yield* awaitStatus("crashed");
      expect((yield* programs.status(call)).programs).toEqual([
        {
          profile: "fakecad",
          role: "working",
          status: "crashed",
          file: NodePath.join(dir, "drawing.fcad"),
          recovery: false,
        },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("quit only the program the agent named", () =>
    Effect.gen(function* () {
      const { service, programs, openRunning, awaitStatus, ended } = yield* fakecad(
        "agent-tools-quit",
        { close: "exits" },
      );
      yield* openRunning;
      const wrong = yield* programs
        .quit({ ...call, profile: "blender", save: false })
        .pipe(Effect.flip);
      expect(wrong.reason).toContain("No Blender is open in this thread");
      expect(yield* service.programs(threadId)).toHaveLength(1);
      expect(ended()).toBeNull();
      expect(yield* programs.quit({ ...call, save: false })).toEqual({});
      yield* awaitStatus("stopped");
      expect(ended()).toBe("closed");
    }).pipe(Effect.scoped),
  );

  it.effect("take overlapping input calls in turn, putting the viewer's layout back once", () =>
    Effect.gen(function* () {
      const { service, openRunning, commands } = yield* fakecad("agent-tools-turns", {});
      yield* openRunning;
      const viewer = yield* attach(service, true);
      expect(yield* controller(viewer)).toBe("unclaimed");
      yield* viewer.input({ type: "takeControl", takeOver: false });
      expect(yield* controller(viewer)).toBe("you");
      yield* viewer.input({ type: "keymap", layout: "de", variant: "" });
      const target = { threadId, profile: "fakecad" } as const;
      yield* Effect.all(
        [
          service.input<never>({ ...target, actions: [{ type: "type", text: "ab" }] }),
          service.input<never>({ ...target, actions: [{ type: "type", text: "cd" }] }),
        ],
        { concurrency: 2 },
      );
      expect(keymaps(commands).map((command) => command.layout)).toEqual([
        "de",
        "us",
        "de",
        "us",
        "de",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("switch a US Dvorak viewer to plain US for typing too", () =>
    Effect.gen(function* () {
      const { service, openRunning, commands } = yield* fakecad("agent-tools-dvorak", {});
      yield* openRunning;
      const viewer = yield* attach(service, true);
      expect(yield* controller(viewer)).toBe("unclaimed");
      yield* viewer.input({ type: "takeControl", takeOver: false });
      expect(yield* controller(viewer)).toBe("you");
      yield* viewer.input({ type: "keymap", layout: "us", variant: "dvorak" });
      yield* service.input({
        threadId,
        profile: "fakecad",
        actions: [{ type: "type", text: "y" }],
      });
      expect(keymaps(commands)).toEqual([
        { type: "keymap", layout: "us", variant: "dvorak" },
        { type: "keymap", layout: "us", variant: "" },
        { type: "keymap", layout: "us", variant: "dvorak" },
      ]);
    }).pipe(Effect.scoped),
  );
});

/**
 * Budgets as told: whether a person's open fits, an agent's open admitted at once or when the
 * test says, and each program tracked with what it reports.
 */
const fakeBudgets = Effect.fn(function* (options: {
  readonly short?: ProgramBudgets.ProgramShortfall;
  readonly admitAtOnce?: boolean;
  /** Holds a reservation once made, until opened. */
  readonly reserveGate?: Deferred.Deferred<void>;
}) {
  const admitGate = yield* Deferred.make<"admitted" | "cancelled">();
  const tracked: Array<ProgramBudgets.TrackedProgram> = [];
  const admitted: Array<string> = [];
  const waitingTexts = new Map<string, string>();
  const cancelled: Array<string> = [];
  const reserved: Array<string> = [];
  const unreserved: Array<string> = [];
  /** What each reserved or admitted open is listed as in the queue. */
  const labels: Array<string> = [];
  const files: Array<string | null> = [];
  let short = options.short;
  const waitingSeen = yield* Deferred.make<string>();
  const reservedSeen = yield* Deferred.make<void>();
  const service = ProgramBudgets.ProgramBudgets.of({
    budgetOf: () => Effect.succeed({ memoryBytes: 1024 ** 3, gpuMemoryBytes: 0, measured: false }),
    reserve: (input) =>
      Effect.sync(() => {
        reserved.push(input.id);
        labels.push(input.program);
        files.push(input.file);
        return short;
      }).pipe(
        Effect.tap(() => Deferred.succeed(reservedSeen, undefined)),
        Effect.tap(() =>
          options.reserveGate === undefined ? Effect.void : Deferred.await(options.reserveGate),
        ),
      ),
    unreserve: (id) =>
      Effect.sync(() => {
        unreserved.push(id);
      }),
    admit: (input, onWaiting) =>
      Effect.gen(function* () {
        admitted.push(input.id);
        labels.push(input.program);
        files.push(input.file);
        if (options.admitAtOnce === true) return "admitted" as const;
        const text = "waiting for memory: thread-9 (Blender (city.blend)) holds 30.0 GB";
        waitingTexts.set(input.id, text);
        yield* onWaiting(text);
        yield* Deferred.succeed(waitingSeen, input.id);
        return yield* Deferred.await(admitGate).pipe(
          Effect.ensuring(Effect.sync(() => waitingTexts.delete(input.id))),
        );
      }),
    waiting: (id) => waitingTexts.get(id),
    cancel: (id) =>
      Effect.sync(() => {
        cancelled.push(id);
        return true;
      }),
    track: (program) =>
      Effect.gen(function* () {
        tracked.push(program);
        yield* program.onSample({ memoryBytes: 300 * 1024 ** 2, gpuMemoryBytes: 64 * 1024 ** 2 });
      }),
    report: (profiles) =>
      Effect.succeed({
        budgets: true,
        gpus: [],
        profiles: profiles.map((profile) => ({
          profile: profile.id,
          memoryBytes: 1024 ** 3,
          gpuMemoryBytes: 0,
          measured: false,
        })),
      }),
    uses: Effect.succeed([]),
  });
  return {
    service,
    tracked,
    admitted,
    cancelled,
    reserved,
    unreserved,
    labels,
    /** The file each open was checked for. */
    files,
    /** Memory frees up: a person's open fits from now on. */
    roomy: () => {
      short = undefined;
    },
    /** Told once a reservation is made. */
    reservedSeen: Deferred.await(reservedSeen),
    /** Told the id of the first open that waits. */
    waitingSeen: Deferred.await(waitingSeen),
    admit: Deferred.succeed(admitGate, "admitted" as const),
  };
});

const SHORT: ProgramBudgets.ProgramShortfall = {
  short: "memory",
  holders: [
    { kind: "program", name: "Blender (city.blend)", holder: "thread-9", bytes: 30 * 1024 ** 3 },
  ],
};
const budgetCall = { threadId, session: "session-1", profile: "fakecad", path: "drawing.fcad" };
const WAIT = { callBudget: Duration.seconds(30), recheck: Duration.seconds(10) };

liveShared("Memory budgets", (it) => {
  it.effect("asks the person before an open that doesn't fit, and opens when told to anyway", () =>
    Effect.gen(function* () {
      const budgets = yield* fakeBudgets({ short: SHORT });
      const { service, awaitState, dir } = yield* fakecad("budget-person", {}, FAKECAD, {
        budgets: budgets.service,
      });
      const refused = yield* service
        .open({ threadId, relativePath: "drawing.fcad" }, { profile: FAKECAD })
        .pipe(Effect.provideService(HostedProgram.MemoryCheck, "ask"), Effect.flip);
      expect(refused).toMatchObject({
        reason: "notEnoughMemory",
        memoryShort: "memory",
        memoryHolders: SHORT.holders,
      });
      expect(budgets.tracked).toEqual([]);
      // Refused before any copy is made: nothing of the file changed on disk.
      const refusedCopy = yield* service
        .open({ threadId, relativePath: "drawing.fcad", workingCopy: true }, { profile: FAKECAD })
        .pipe(Effect.provideService(HostedProgram.MemoryCheck, "ask"), Effect.flip);
      expect(refusedCopy).toMatchObject({ reason: "notEnoughMemory" });
      expect(budgets.labels).toEqual([
        "FakeCAD (drawing.fcad)",
        "FakeCAD (drawing.fcad, working copy)",
      ]);
      expect(NodeFS.readdirSync(dir).filter((name) => name.endsWith(".fcad"))).toEqual([
        "drawing.fcad",
      ]);

      // "Open anyway?": the person's yes skips the check.
      yield* service
        .open({ threadId, relativePath: "drawing.fcad" }, { profile: FAKECAD })
        .pipe(Effect.provideService(HostedProgram.MemoryCheck, "skip"));
      yield* awaitState((state) => state.status === "running");
      const [tracked] = budgets.tracked;
      expect(tracked?.program).toBe("FakeCAD (drawing.fcad)");
      expect(tracked?.holders()).toEqual([threadId]);
      // Counted by its whole process tree, from the helper down.
      expect(tracked?.root()).toEqual(expect.any(Number));
      const running = yield* service.runningPrograms.pipe(
        Stream.filter((list) => list.some((entry) => entry.gpuMemoryBytes !== undefined)),
        Stream.runHead,
      );
      expect(Option.getOrThrow(running)[0]).toMatchObject({
        program: { id: "fakecad" },
        memoryBytes: 300 * 1024 ** 2,
        gpuMemoryBytes: 64 * 1024 ** 2,
      });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "a person's open that fits is reserved as it is checked, and its program holds it",
    () =>
      Effect.gen(function* () {
        const budgets = yield* fakeBudgets({});
        const { service, awaitState } = yield* fakecad("budget-reserve", {}, FAKECAD, {
          budgets: budgets.service,
        });
        yield* service
          .open({ threadId, relativePath: "drawing.fcad" }, { profile: FAKECAD })
          .pipe(Effect.provideService(HostedProgram.MemoryCheck, "ask"));
        yield* awaitState((state) => state.status === "running");
        // One reservation, taken over by the program's hold under the same id: no gap, no twice.
        expect(budgets.reserved).toHaveLength(1);
        expect(budgets.tracked.map((program) => program.id)).toEqual(budgets.reserved);
        // Checked for the file its program's peaks are learned under.
        expect(budgets.files).toEqual(budgets.tracked.map((program) => program.file));
      }).pipe(Effect.scoped),
  );

  it.effect("Move into T3 is never asked about memory", () =>
    Effect.gen(function* () {
      const budgets = yield* fakeBudgets({ short: SHORT });
      const { service } = yield* fakecad("budget-move", {}, FAKECAD, {
        budgets: budgets.service,
      });
      const moved = yield* service
        .open({ threadId, relativePath: "drawing.fcad", desktop: "move" }, { profile: FAKECAD })
        .pipe(Effect.provideService(HostedProgram.MemoryCheck, "ask"), Effect.flip);
      // No desktop Blender has it here, so the Move stops; never on memory.
      expect(moved.reason).not.toBe("notEnoughMemory");
      expect(budgets.reserved).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("an open let through to join a running program never starts one", () =>
    Effect.gen(function* () {
      const budgets = yield* fakeBudgets({});
      const { service, dir } = yield* fakecad("budget-join-guard", {}, FAKECAD, {
        budgets: budgets.service,
      });
      const refused = yield* service
        .open({ threadId, relativePath: "drawing.fcad" }, { profile: FAKECAD })
        .pipe(Effect.provideService(HostedProgram.MemoryCheck, "join"), Effect.flip);
      expect(refused.reason).toBe("needsAdmission");
      expect(NodeFS.existsSync(NodePath.join(dir, "launches.log"))).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("a thread that settles takes its opens waiting for memory with it", () =>
    Effect.gen(function* () {
      const budgets = yield* fakeBudgets({});
      const { service, programs, dir, settle } = yield* fakecad("budget-settle", {}, FAKECAD, {
        threadSettled: false,
        budgets: budgets.service,
        waitTimings: WAIT,
      });
      yield* programs.open(budgetCall).pipe(Effect.forkScoped);
      yield* budgets.waitingSeen;
      yield* settle;
      yield* service.closeOnSettle({ threadId });
      yield* TestClock.adjust("1 millis");
      expect(budgets.cancelled).toEqual(budgets.admitted);
      expect((yield* programs.status({ threadId, session: "session-1" })).programs).toEqual([]);
      yield* budgets.admit;
      yield* TestClock.adjust("1 millis");
      expect(NodeFS.existsSync(NodePath.join(dir, "launches.log"))).toBe(false);
    }).pipe(Effect.scoped, onTestClock),
  );

  it.effect("a person's open interrupted once its memory is reserved leaves no reservation", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const budgets = yield* fakeBudgets({ reserveGate: gate });
      const { service, dir } = yield* fakecad("budget-interrupt", {}, FAKECAD, {
        budgets: budgets.service,
      });
      const opening = yield* service
        .open({ threadId, relativePath: "drawing.fcad" }, { profile: FAKECAD })
        .pipe(Effect.provideService(HostedProgram.MemoryCheck, "ask"), Effect.forkScoped);
      yield* budgets.reservedSeen;
      // Interrupted right after the reservation is written, before any launch takes it over.
      const interrupting = yield* Fiber.interrupt(opening).pipe(Effect.forkScoped);
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(interrupting);
      expect(budgets.unreserved).toEqual(budgets.reserved);
      expect(budgets.tracked).toEqual([]);
      expect(NodeFS.existsSync(NodePath.join(dir, "launches.log"))).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("a person's open of a program it already runs reserves nothing", () =>
    Effect.gen(function* () {
      const budgets = yield* fakeBudgets({});
      const { service, awaitState } = yield* fakecad("budget-reuse", {}, FAKECAD, {
        budgets: budgets.service,
      });
      yield* service
        .open({ threadId, relativePath: "drawing.fcad" }, { profile: FAKECAD })
        .pipe(Effect.provideService(HostedProgram.MemoryCheck, "ask"));
      yield* awaitState((state) => state.status === "running");
      expect(budgets.reserved).toHaveLength(1);
      // Open again: the launch confirms nothing new starts, so nothing is asked or reserved.
      yield* service
        .open({ threadId, relativePath: "drawing.fcad" }, { profile: FAKECAD })
        .pipe(Effect.provideService(HostedProgram.MemoryCheck, "ask"));
      expect(budgets.reserved).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("a program that quits while a person's open expected to reuse it is reserved for", () =>
    Effect.gen(function* () {
      const budgets = yield* fakeBudgets({});
      let armed = false;
      const reached = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const { service, awaitState, awaitStatus } = yield* fakecad(
        "budget-reuse-gone",
        { close: "exits" },
        FAKECAD,
        {
          budgets: budgets.service,
          beforeThreadLookup: () =>
            armed
              ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(release)))
              : Effect.void,
        },
      );
      const ask = Effect.provideService(HostedProgram.MemoryCheck, "ask");
      yield* service
        .open({ threadId, relativePath: "drawing.fcad" }, { profile: FAKECAD })
        .pipe(ask);
      yield* awaitState((state) => state.status === "running");
      // Opened again while it runs: expected to reuse it, so nothing is reserved yet.
      armed = true;
      const again = yield* service
        .open({ threadId, relativePath: "drawing.fcad" }, { profile: FAKECAD })
        .pipe(ask, Effect.forkScoped);
      yield* Deferred.await(reached);
      armed = false;
      // It quits while that open prepares: the launch refuses to start one unreserved, and the
      // open starts it again on memory reserved first.
      yield* service.quit({ threadId, save: false });
      yield* awaitStatus("stopped");
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(again);
      yield* awaitState((state) => state.status === "running");
      expect(budgets.reserved).toHaveLength(2);
      expect(budgets.tracked.map((program) => program.id)).toEqual(budgets.reserved);
    }).pipe(Effect.scoped),
  );

  it.effect("an agent's open admitted before its thread settled never starts after", () =>
    Effect.gen(function* () {
      // Admitted and still preparing when its thread settles: listed as waiting until then, and
      // nothing starts or holds memory after.
      const budgets = yield* fakeBudgets({});
      // The first thread lookup once armed waits for the test.
      let armed = false;
      const reached = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const preparing = yield* fakecad("budget-preparing", {}, FAKECAD, {
        threadSettled: false,
        budgets: budgets.service,
        waitTimings: WAIT,
        beforeThreadLookup: () => {
          if (!armed) return Effect.void;
          armed = false;
          return Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(release)));
        },
      });
      const opening = yield* preparing.programs.open(budgetCall).pipe(Effect.forkScoped);
      yield* budgets.waitingSeen;
      armed = true;
      yield* budgets.admit;
      yield* Deferred.await(reached);
      expect(
        (yield* preparing.programs.status({ threadId, session: "session-1" })).programs,
      ).toMatchObject([{ status: "waiting" }]);
      yield* preparing.settle;
      yield* preparing.service.closeOnSettle({ threadId });
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.await(opening);
      expect(NodeFS.existsSync(NodePath.join(preparing.dir, "launches.log"))).toBe(false);
      expect(budgets.tracked).toEqual([]);
      expect(
        (yield* preparing.programs.status({ threadId, session: "session-1" })).programs,
      ).toEqual([]);

      // Admitted before its thread settled, and only then opening: it never starts.
      const { service, dir } = yield* fakecad("budget-ended", {});
      const since = yield* service.endedMark;
      yield* service.closeOnSettle({ threadId });
      const refused = yield* service
        .open({ threadId, relativePath: "drawing.fcad" }, { profile: FAKECAD })
        .pipe(Effect.provideService(HostedProgram.AgentOpenSince, since), Effect.flip);
      expect(refused.reason).toBe("threadEnded");
      expect(NodeFS.existsSync(NodePath.join(dir, "launches.log"))).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("with no Blender, an agent's open admitted from the memory queue opens", () =>
    Effect.gen(function* () {
      const budgets = yield* fakeBudgets({ admitAtOnce: true });
      const { programs, awaitState } = yield* fakecad("budget-no-blender", {}, FAKECAD, {
        budgets: budgets.service,
        noBlenderMcp: true,
        threadSettled: false,
      });
      expect(yield* programs.open(budgetCall)).toMatchObject({
        profile: "fakecad",
        opened: "direct",
      });
      yield* awaitState((state) => state.status === "running");
    }).pipe(Effect.scoped),
  );

  it.effect("an agent's admitted open holds its admitted place, so it counts once", () =>
    Effect.gen(function* () {
      const budgets = yield* fakeBudgets({ admitAtOnce: true });
      const { programs, awaitState } = yield* fakecad("budget-agent", {}, FAKECAD, {
        threadSettled: false,
        budgets: budgets.service,
      });
      expect(yield* programs.open(budgetCall)).toMatchObject({
        profile: "fakecad",
        opened: "direct",
      });
      yield* awaitState((state) => state.status === "running");
      // The program's own hold takes over the place its open was admitted under.
      expect(budgets.tracked.map((program) => program.id)).toEqual(budgets.admitted);
      expect(budgets.files).toEqual(budgets.tracked.map((program) => program.file));
      const status = yield* programs.status({ threadId, session: "session-1" });
      expect(status.programs).toMatchObject([
        {
          profile: "fakecad",
          status: "running",
          memoryBytes: 300 * 1024 ** 2,
          gpuMemoryBytes: 64 * 1024 ** 2,
        },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "an agent's open past its call's budget says who holds the memory; quit cancels it",
    () =>
      Effect.gen(function* () {
        const budgets = yield* fakeBudgets({});
        const { programs } = yield* fakecad("budget-wait", {}, FAKECAD, {
          threadSettled: false,
          budgets: budgets.service,
          waitTimings: WAIT,
        });
        const opening = yield* programs
          .open({ ...budgetCall, workingCopy: true })
          .pipe(Effect.forkScoped);
        yield* budgets.waitingSeen;
        expect(budgets.labels).toEqual(["FakeCAD (drawing.fcad, working copy)"]);
        expect((yield* programs.status({ threadId, session: "session-1" })).programs).toEqual([
          {
            profile: "fakecad",
            role: "working",
            status: "waiting",
            waiting: "waiting for memory: thread-9 (Blender (city.blend)) holds 30.0 GB",
          },
        ]);
        yield* TestClock.adjust(WAIT.callBudget);
        expect(yield* Fiber.join(opening)).toMatchObject({
          profile: "fakecad",
          opened: "workingCopy",
          status: "waiting",
          waiting: "waiting for memory: thread-9 (Blender (city.blend)) holds 30.0 GB",
        });
        expect(
          yield* programs.quit({
            threadId,
            session: "session-1",
            profile: FAKECAD.id,
            save: false,
          }),
        ).toEqual({});
        expect(budgets.cancelled).toEqual(budgets.admitted);
        expect((yield* programs.status({ threadId, session: "session-1" })).programs).toEqual([]);
        yield* budgets.admit;
        expect(budgets.tracked).toEqual([]);
      }).pipe(Effect.scoped, onTestClock),
  );

  it.effect("an admitted open checks again: with Allow agents off meanwhile, nothing opens", () =>
    Effect.gen(function* () {
      const budgets = yield* fakeBudgets({});
      const { programs, allowAgents, dir } = yield* fakecad("budget-revoked", {}, FAKECAD, {
        threadSettled: false,
        budgets: budgets.service,
        waitTimings: WAIT,
      });
      const opening = yield* programs.open(budgetCall).pipe(Effect.forkScoped);
      yield* budgets.waitingSeen;
      yield* TestClock.adjust(WAIT.callBudget);
      expect(yield* Fiber.join(opening)).toMatchObject({ status: "waiting" });
      yield* allowAgents(FAKECAD.id, false);
      yield* budgets.admit;
      yield* TestClock.adjust("1 millis");
      expect(budgets.tracked).toEqual([]);
      expect(NodeFS.existsSync(NodePath.join(dir, "launches.log"))).toBe(false);
      yield* allowAgents(FAKECAD.id, true);
      expect((yield* programs.status({ threadId, session: "session-1" })).programs).toEqual([]);
    }).pipe(Effect.scoped, onTestClock),
  );

  it.effect("a wait goes once its profile would run another program, so a retry queues fresh", () =>
    Effect.gen(function* () {
      const budgets = yield* fakeBudgets({});
      const { programs, moveProgram, dir } = yield* fakecad("budget-moved", {}, FAKECAD, {
        threadSettled: false,
        budgets: budgets.service,
        waitTimings: WAIT,
      });
      yield* programs.open(budgetCall).pipe(Effect.forkScoped);
      yield* budgets.waitingSeen;
      moveProgram();
      yield* TestClock.adjust(WAIT.recheck);
      yield* TestClock.adjust("1 millis");
      expect((yield* programs.status({ threadId, session: "session-1" })).programs).toEqual([]);
      yield* budgets.admit;
      yield* TestClock.adjust("1 millis");
      expect(budgets.tracked).toEqual([]);
      expect(NodeFS.existsSync(NodePath.join(dir, "launches.log"))).toBe(false);
    }).pipe(Effect.scoped, onTestClock),
  );

  it.effect("a wait goes when the session that asked ends, and nothing opens for it", () =>
    Effect.gen(function* () {
      const budgets = yield* fakeBudgets({});
      const { programs, endSession, dir } = yield* fakecad("budget-session", {}, FAKECAD, {
        threadSettled: false,
        budgets: budgets.service,
        waitTimings: WAIT,
      });
      yield* programs.open(budgetCall).pipe(Effect.forkScoped);
      yield* budgets.waitingSeen;
      yield* endSession;
      yield* TestClock.adjust(WAIT.recheck);
      yield* TestClock.adjust("1 millis");
      expect((yield* programs.status({ threadId, session: "session-1" })).programs).toEqual([]);
      yield* budgets.admit;
      yield* TestClock.adjust("1 millis");
      expect(budgets.tracked).toEqual([]);
      expect(NodeFS.existsSync(NodePath.join(dir, "launches.log"))).toBe(false);
    }).pipe(Effect.scoped, onTestClock),
  );

  it.effect("an open of a file another thread's program has open joins it, at no cost", () =>
    Effect.gen(function* () {
      const { service, awaitState } = yield* fakecad("budget-join", {});
      const target = { profile: FAKECAD, role: "working", relativePath: "drawing.fcad" } as const;
      expect(yield* service.joinsRunning({ threadId: otherThreadId, ...target })).toBe(false);
      yield* service.open({ threadId, relativePath: "drawing.fcad" }, { profile: FAKECAD });
      yield* awaitState((state) => state.status === "running");
      expect(yield* service.joinsRunning({ threadId: otherThreadId, ...target })).toBe(true);
      expect(
        yield* service.joinsRunning({ threadId: otherThreadId, ...target, role: "master" }),
      ).toBe(false);
    }).pipe(Effect.scoped),
  );
});

/** FakeCAD with a registered MCP: its agent drives it only through a live grant. */
const FAKECAD_MCP: HostedProgramProfile = {
  ...FAKECAD,
  mcp: { command: ["fakecad-mcp"], readOnlyTools: [], portStaysOpenWarning: false },
};

liveShared("An agent's program tools, round two", (it) => {
  const call = { threadId, session: "session-1", profile: "fakecad" } as const;
  const INPUT = new Set(["pointerPosition", "pointerButton", "pointerAxis", "key", "keymap"]);

  it.effect("Blender's own tools see and quit only Blender, never another program", () =>
    Effect.gen(function* () {
      const { service, context, openRunning, awaitStatus, answer, ended } = yield* fakecad(
        "agent-r2-aliases",
        { dirty: true },
      );
      yield* openRunning;
      const statuses = blenderStatuses(threadId, null).pipe(Effect.provideContext(context));
      expect(yield* statuses).toEqual([]);
      const quit = yield* service
        .quit({ threadId, save: false }, { profile: "blender" })
        .pipe(Effect.flip);
      expect(quit.reason).toBe("notRunning");
      expect(ended()).toBeNull();
      // What it left is FakeCAD's, which Blender's status doesn't list either.
      answer("crash");
      yield* awaitStatus("crashed");
      expect(yield* statuses).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("never drive a program with a registered MCP without the agent's live grant", () =>
    Effect.gen(function* () {
      const { programs, openRunning, commands } = yield* fakecad("agent-r2-grant", {}, FAKECAD_MCP);
      yield* openRunning;
      const refused = yield* programs
        .input({ ...call, actions: [{ type: "click", x: 1, y: 1 }] })
        .pipe(Effect.flip);
      expect(refused.reason).toContain("access");
      expect(commands().filter((command) => INPUT.has(command.type))).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("check again, once its turn comes, that a waiting input call may still act", () =>
    Effect.gen(function* () {
      const { programs, openRunning, awaitState, allowChecks, allowAgents, commands } =
        yield* fakecad("agent-r2-recheck", {});
      yield* openRunning;
      const first = yield* programs
        .input({ ...call, actions: [{ type: "drag", from: { x: 0, y: 0 }, to: { x: 9, y: 9 } }] })
        .pipe(Effect.forkScoped);
      yield* awaitState((state) => state.status === "running" && state.agentActing === true);
      yield* Queue.clear(allowChecks);
      const second = yield* programs
        .input({ ...call, actions: [{ type: "type", text: "b" }] })
        .pipe(Effect.flip, Effect.forkScoped);
      // The second call has been let through once, and now waits its turn.
      expect(yield* Queue.take(allowChecks)).toBe("fakecad");
      yield* allowAgents("fakecad", false);
      yield* Fiber.join(first);
      expect((yield* Fiber.join(second)).reason).toContain('"Allow agents" for FakeCAD');
      expect(commands().some((command) => command.code === 48)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("let go of what an interrupted call held before the viewer gets control back", () =>
    Effect.gen(function* () {
      const { dir, service, openRunning, commands } = yield* fakecad("agent-r2-interrupt", {});
      yield* openRunning;
      const viewer = yield* attach(service, true);
      expect(yield* controller(viewer)).toBe("unclaimed");
      const dragging = yield* service
        .input({
          threadId,
          profile: "fakecad",
          actions: [{ type: "drag", from: { x: 0, y: 0 }, to: { x: 99, y: 99 }, button: "right" }],
        })
        .pipe(Effect.forkScoped);
      const pressed = () =>
        commands().some((command) => command.type === "pointerButton" && command.pressed === true);
      yield* fileAppears(dir, NodePath.join(dir, "commands.log"), pressed);
      yield* Fiber.interrupt(dragging);
      yield* viewer.input({ type: "takeControl", takeOver: false });
      expect(yield* controller(viewer)).toBe("you");
      yield* viewer.input({ type: "key", code: 32, pressed: true });
      yield* fileAppears(dir, NodePath.join(dir, "commands.log"), () =>
        commands().some((command) => command.code === 32),
      );
      const buttons = commands().flatMap((command, index) =>
        command.type === "pointerButton" ? [{ index, pressed: command.pressed }] : [],
      );
      const viewerKey = commands().findIndex((command) => command.code === 32);
      expect(buttons.map((button) => button.pressed)).toEqual([true, false]);
      expect(buttons[1]!.index).toBeLessThan(viewerKey);
    }).pipe(Effect.scoped),
  );

  it.effect("refuse a working copy of a folder project instead of opening the original", () =>
    Effect.gen(function* () {
      const { dir, programs, launches } = yield* fakecad("agent-r2-folder", {}, FAKECAD_FOLDER, {
        threadSettled: false,
      });
      NodeFS.mkdirSync(NodePath.join(dir, "set"));
      const refused = yield* programs
        .open({ ...call, path: "set", workingCopy: true })
        .pipe(Effect.flip);
      expect(refused.reason).toContain("makes no working copy");
      expect(NodeFS.existsSync(NodePath.join(dir, "launches.log")) ? launches() : []).toEqual([]);
    }).pipe(Effect.scoped),
  );
});

/** FakeCAD opening `.blend` files, as a person's own profile may: never Blender for all that. */
const FAKECAD_BLEND: HostedProgramProfile = {
  ...FAKECAD,
  project: { ...FAKECAD.project, extensions: [".blend"] },
};

liveShared("An agent's program tools, round three", (it) => {
  it.effect("an agent's Blender master open never joins another program's master of the file", () =>
    Effect.gen(function* () {
      const { dir, service, context } = yield* fakecad("agent-r3-master", {}, FAKECAD_BLEND);
      NodeFS.writeFileSync(NodePath.join(dir, "scene.blend"), "not really Blender\n");
      yield* service.openMaster(
        { threadId, relativePath: "scene.blend" },
        { profile: FAKECAD_BLEND },
      );
      const refused = yield* openAgentMaster({
        threadId,
        path: "scene.blend",
        agentSession: "session-1",
      }).pipe(Effect.provideContext(context), Effect.flip);
      expect(refused.reason).toContain("another program");
    }).pipe(Effect.scoped),
  );

  it.effect("keep an agent's key held until its release has been written", () =>
    Effect.gen(function* () {
      const presses = new AgentPresses();
      const written: Array<string> = [];
      const write = (command: HelperCommand) =>
        Effect.sync(() => {
          written.push(`${command.type}:${"pressed" in command ? command.pressed : ""}`);
        });
      yield* presses.send({ type: "key", code: 30, pressed: true }, write);
      // The release's write never finishes: the call is cut short while the helper writes it.
      const stuck = yield* presses
        .send({ type: "key", code: 30, pressed: false }, () => Effect.never)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Fiber.interrupt(stuck);
      yield* presses.releaseAll(write);
      expect(written).toEqual(["key:true", "key:false"]);
    }),
  );

  it.effect("say no agent access to a program with a registered MCP while T3 grants it none", () =>
    Effect.gen(function* () {
      const { programs, openRunning } = yield* fakecad("agent-r3-access", {}, FAKECAD_MCP);
      yield* openRunning;
      const call = { threadId, session: "session-1", profile: "fakecad" } as const;
      const [shown] = (yield* programs.status(call)).programs;
      const refused = yield* programs
        .input({ ...call, actions: [{ type: "click", x: 1, y: 1 }] })
        .pipe(Effect.flip);
      expect(shown).toMatchObject({ agentAccess: false, agentAccessHelp: refused.reason });
    }).pipe(Effect.scoped),
  );

  it.effect("give a close waiting behind an agent's input its whole answer window", () =>
    Effect.gen(function* () {
      const { service, openRunning, awaitState, ended } = yield* fakecad("agent-r3-close", {
        close: "exits",
      });
      yield* openRunning;
      const drag = { type: "drag", from: { x: 0, y: 0 }, to: { x: 50, y: 50 } } as const;
      // Longer than the 400 ms answer window: five drags, then the settle and a frame.
      const dragging = yield* service
        .input({ threadId, profile: "fakecad", actions: [drag, drag, drag, drag, drag] })
        .pipe(Effect.forkScoped);
      yield* awaitState((state) => state.status === "running" && state.agentActing === true);
      yield* service.quit({ threadId, save: false });
      yield* Fiber.join(dragging).pipe(Effect.ignore);
      yield* awaitState((state) => state.status === "stopped");
      expect(ended()).toBe("closed");
    }).pipe(Effect.scoped),
  );
});
