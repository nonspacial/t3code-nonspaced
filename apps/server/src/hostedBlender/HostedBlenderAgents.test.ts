// @effect-diagnostics nodeBuiltinImport:off -- the fake MCP is a script file the capture runs.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  type HostedProgramProfile,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type { HostedBlenderMcpLaunch } from "@t3tools/provider-core/server/mcpSession";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as HostedBlenderAgents from "./HostedBlenderAgents.ts";
import * as HostedBlenderSetup from "./HostedBlenderSetup.ts";
import { BLENDER_PROFILE } from "./blenderProfile.ts";
import { FAKE_PROGRAM_MCP_SOURCE, FAKECAD_WITH_MCP } from "./fixtures/fakeProgramMcp.ts";
import { AgentProfiles, layerAgentProfiles } from "./profileRoute.ts";

const threadId = ThreadId.make("thread-hosted-blender-agents");

const READY: HostedBlenderSetup.HostedBlenderReadiness = {
  status: "ok",
  helper: "/opt/t3/hidden-display",
  blender: "/usr/bin/blender",
  blenderMcp: "/home/user/.local/bin/blender-mcp",
  blenderMcpCapture: null,
};

/** Test settings whose writes reach `subscribeChanges`, which `layerTest` never streams. */
const changingSettings = (initial: {
  readonly hostedBlenderEnabled: boolean;
  readonly hostedBlenderAllowAgents: boolean;
}) =>
  Layer.effect(
    ServerSettings.ServerSettingsService,
    Effect.gen(function* () {
      const base = yield* ServerSettings.ServerSettingsService;
      const changes = yield* PubSub.unbounded<Effect.Success<typeof base.getSettings>>();
      let current = applyServerSettingsPatch(yield* base.getSettings, initial);
      return {
        ...base,
        getSettings: Effect.sync(() => current),
        updateSettings: (patch) =>
          Effect.gen(function* () {
            current = applyServerSettingsPatch(current, patch);
            yield* PubSub.publish(changes, current);
            return current;
          }),
        subscribeChanges: Effect.map(PubSub.subscribe(changes), Stream.fromSubscription),
      };
    }),
  ).pipe(Layer.provide(ServerSettings.ServerSettingsService.layerTest()));

const layerFor = (input: {
  readonly enabled?: boolean;
  readonly allowAgents?: boolean;
  readonly readiness?: HostedBlenderSetup.HostedBlenderReadiness;
  /** What setup reports after its first readiness, as checks run. */
  readonly readinessChanges?: Queue.Queue<HostedBlenderSetup.HostedBlenderReadiness>;
  /** A check is running as the layer starts; `progressChanges` says what follows. */
  readonly checking?: boolean;
  readonly progressChanges?: Queue.Queue<HostedBlenderSetup.HostedBlenderSetupProgress>;
  readonly checks?: Array<"check">;
  readonly checked?: Deferred.Deferred<void>;
  /** What the loopback probe answers, in turn, instead of real free ports. */
  readonly probes?: Array<number>;
  readonly profiles?: ReadonlyArray<HostedProgramProfile>;
  readonly environment?: Record<string, string>;
}) =>
  HostedBlenderAgents.layerFollowSetup.pipe(
    Layer.provideMerge(HostedBlenderAgents.layer),
    Layer.provideMerge(layerAgentProfiles(input.profiles ?? [BLENDER_PROFILE])),
    Layer.provideMerge(
      input.environment === undefined
        ? Layer.empty
        : Layer.succeed(HostProcess.Environment, input.environment),
    ),
    Layer.provideMerge(
      Layer.mergeAll(
        changingSettings({
          hostedBlenderEnabled: input.enabled ?? true,
          hostedBlenderAllowAgents: input.allowAgents ?? true,
        }),
        Layer.succeed(
          HostedBlenderSetup.HostedBlenderSetup,
          HostedBlenderSetup.HostedBlenderSetup.of({
            state: Stream.never,
            check: Effect.void,
            ensureChecked: Effect.sync(() => {
              input.checks?.push("check");
            }).pipe(
              Effect.andThen(
                input.checked === undefined
                  ? Effect.void
                  : Deferred.succeed(input.checked, undefined),
              ),
            ),
            ensureCheckedForOpen: Effect.void,
            installWithAgent: Effect.die("not used"),
            readiness: Stream.never,
            progress: Stream.concat(
              Stream.succeed({
                readiness: input.readiness ?? READY,
                checking: input.checking ?? false,
              }),
              input.progressChanges !== undefined
                ? Stream.fromQueue(input.progressChanges)
                : input.readinessChanges === undefined
                  ? Stream.never
                  : Stream.fromQueue(input.readinessChanges).pipe(
                      Stream.map((readiness) => ({ readiness, checking: false })),
                    ),
            ),
          }),
        ),
        McpProviderSessions.layer,
        input.probes === undefined
          ? NetService.layer
          : Layer.mock(NetService.NetService)({
              reserveLoopbackPort: () => Effect.sync(() => input.probes!.shift() ?? 0),
            }),
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-hosted-blender-agents-" }),
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
  );

const startSession = Effect.fnUntraced(function* (launch: HostedBlenderMcpLaunch | undefined) {
  yield* (yield* McpProviderSessions.McpProviderSessions).set({
    environmentId: EnvironmentId.make("environment-hosted-blender"),
    threadId,
    providerSessionId: "provider-session-hosted-blender",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    endpoint: "http://127.0.0.1:43123/mcp",
    authorizationHeader: "Bearer secret",
    browserToolsAvailable: true,
    ...(launch === undefined ? {} : { hostedBlender: launch }),
  });
});

describe("HostedBlenderAgents.sessionLaunch", () => {
  it.effect("gives every session the official MCP with the thread's own ports", () =>
    Effect.gen(function* () {
      const agents = yield* HostedBlenderAgents.HostedBlenderAgents;
      const forClaude = yield* agents.sessionLaunch(threadId);
      assert.isDefined(forClaude);
      assert.equal(forClaude.command, READY.status === "ok" ? READY.blenderMcp : "");
      assert.equal(forClaude.blenderPath, "/usr/bin/blender");
      assert.notEqual(forClaude.masterPort, 9876);
      // The ports belong to the thread, so a later session reuses them.
      const forCodex = yield* agents.sessionLaunch(threadId);
      assert.deepEqual(forCodex, forClaude);
      const other = yield* agents.sessionLaunch(ThreadId.make("thread-other"));
      assert.notEqual(other?.masterPort, forClaude.masterPort);
    }).pipe(Effect.provide(layerFor({}))),
  );

  it.effect(
    "gives the program tools with hosted programs on, with no Blender and no profile allowing agents",
    () =>
      Effect.gen(function* () {
        const agents = yield* HostedBlenderAgents.HostedBlenderAgents;
        assert.isTrue(yield* agents.hostedProgramsEnabled);
        assert.isUndefined(yield* agents.sessionLaunch(threadId), "Blender's MCP needs its setup");
        assert.deepEqual(yield* agents.programMcps, [], "FakeCAD's switch is off");
      }).pipe(
        Effect.provide(
          layerFor({
            allowAgents: false,
            readiness: { ...READY, blenderMcp: null } as HostedBlenderSetup.HostedBlenderReadiness,
            profiles: [BLENDER_PROFILE, FAKECAD_WITH_MCP],
          }),
        ),
      ),
  );

  it.effect("gives no program tools while hosted programs are off", () =>
    Effect.gen(function* () {
      const agents = yield* HostedBlenderAgents.HostedBlenderAgents;
      assert.isFalse(yield* agents.hostedProgramsEnabled);
    }).pipe(Effect.provide(layerFor({ enabled: false }))),
  );

  it.effect("registers another profile's MCP as its own Allow agents says", () =>
    Effect.gen(function* () {
      const agents = yield* HostedBlenderAgents.HostedBlenderAgents;
      const settings = yield* ServerSettings.ServerSettingsService;
      assert.deepEqual(yield* agents.programMcps, [], "agents not allowed for any but Blender");
      yield* settings.updateSettings({
        hostedPrograms: { programs: { fakecad: { allowAgents: true } } },
      });
      assert.deepEqual(yield* agents.programMcps, [
        { profile: "fakecad", readOnlyTools: ["inspect"] },
      ]);
      assert.isUndefined(yield* agents.sessionLaunch(threadId), "Blender's own switch stays off");
    }).pipe(
      Effect.provide(
        layerFor({
          allowAgents: false,
          profiles: [
            BLENDER_PROFILE,
            FAKECAD_WITH_MCP,
            // An agent's profile nobody confirmed registers nothing, whatever its switch.
            { ...FAKECAD_WITH_MCP, id: "unconfirmed", origin: "agent" },
          ],
        }),
      ),
    ),
  );

  it.effect.each([
    { name: "Hosted Blender is off", enabled: false, allowAgents: true },
    { name: "agents are not allowed", enabled: true, allowAgents: false },
    {
      name: "setup found no official Blender MCP",
      readiness: { ...READY, blenderMcp: null } as HostedBlenderSetup.HostedBlenderReadiness,
    },
  ])("gives nothing when $name", ({ enabled, allowAgents, readiness }) =>
    Effect.gen(function* () {
      const agents = yield* HostedBlenderAgents.HostedBlenderAgents;
      assert.isUndefined(yield* agents.sessionLaunch(threadId));
    }).pipe(
      Effect.provide(
        layerFor({
          ...(enabled === undefined ? {} : { enabled }),
          ...(allowAgents === undefined ? {} : { allowAgents }),
          ...(readiness === undefined ? {} : { readiness }),
        }),
      ),
    ),
  );

  it.effect(
    "waits briefly for a setup check under way at its start, then decides on its answer",
    () => {
      const unchecked: HostedBlenderSetup.HostedBlenderReadiness = {
        status: "notSetUp",
        missing: ["check"],
      };
      const missing: HostedBlenderSetup.HostedBlenderReadiness = {
        status: "notSetUp",
        missing: ["blender"],
      };
      return Effect.gen(function* () {
        const changes = yield* Queue.unbounded<HostedBlenderSetup.HostedBlenderSetupProgress>();
        yield* Effect.gen(function* () {
          const agents = yield* HostedBlenderAgents.HostedBlenderAgents;
          const launch = (id: string) =>
            agents.sessionLaunch(ThreadId.make(id)).pipe(Effect.forkChild);
          // The check finds Blender missing: nothing, once it says so.
          const notReady = yield* launch("thread-not-ready");
          yield* TestClock.adjust("1 second");
          assert.isUndefined(notReady.pollUnsafe());
          yield* Queue.offer(changes, { readiness: missing, checking: false });
          assert.isUndefined(yield* Fiber.join(notReady));
          // A check that outlasts the wait: decided as it stands.
          yield* Queue.offer(changes, { readiness: unchecked, checking: true });
          const outlasted = yield* launch("thread-outlasted");
          yield* TestClock.adjust("15 seconds");
          assert.isUndefined(yield* Fiber.join(outlasted));
          // The check finds it ready: the session gets Blender.
          const ready = yield* launch("thread-ready");
          yield* TestClock.adjust("1 second");
          assert.isUndefined(ready.pollUnsafe());
          yield* Queue.offer(changes, { readiness: READY, checking: false });
          assert.strictEqual((yield* Fiber.join(ready))?.command, READY.blenderMcp);
        }).pipe(
          Effect.provide(
            layerFor({ readiness: unchecked, checking: true, progressChanges: changes }),
          ),
        );
      });
    },
  );
});

describe("HostedBlenderAgents.listenerPort", () => {
  it.effect("opens the Blender Lab listener only for a thread whose agent session uses it", () =>
    Effect.gen(function* () {
      const agents = yield* HostedBlenderAgents.HostedBlenderAgents;
      assert.isNull(yield* agents.listenerPort(threadId));
      assert.isNull(yield* agents.masterListenerPort(threadId));

      const launch = yield* agents.sessionLaunch(threadId);
      yield* startSession(launch);
      // Each launch gets a port of its own, which no session's config names.
      const first = yield* agents.listenerPort(threadId);
      const second = yield* agents.listenerPort(threadId);
      assert.isNotNull(first);
      assert.notEqual(first, second);
      assert.notInclude([first, second], launch?.masterPort);
      assert.equal(yield* agents.masterListenerPort(threadId), launch?.masterPort);
    }).pipe(Effect.provide(layerFor({}))),
  );

  it.effect("keeps the listener off once agents are no longer allowed", () =>
    Effect.gen(function* () {
      const agents = yield* HostedBlenderAgents.HostedBlenderAgents;
      assert.isNull(yield* agents.currentSession(threadId), "no session holds it yet");
      yield* startSession(yield* agents.sessionLaunch(threadId));
      assert.equal(
        yield* agents.currentSession(threadId),
        "provider-session-hosted-blender",
        "the session holding the thread's Blender MCP, while agents are allowed",
      );
      yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
        hostedBlenderAllowAgents: false,
      });
      assert.isNull(yield* agents.listenerPort(threadId));
      assert.isNull(yield* agents.masterListenerPort(threadId));
      assert.isNull(yield* agents.currentSession(threadId), "no holder once agents aren't allowed");
    }).pipe(Effect.provide(layerFor({}))),
  );

  it.effect("never hands a port out twice, even when the probe repeats one", () =>
    Effect.gen(function* () {
      const agents = yield* HostedBlenderAgents.HostedBlenderAgents;
      const first = yield* agents.sessionLaunch(threadId);
      const second = yield* agents.sessionLaunch(ThreadId.make("thread-second"));
      assert.deepEqual([first?.masterPort, second?.masterPort], [41000, 41001]);

      // The probe keeps offering the threads' ports, idle since their sessions took them.
      const privatePort = yield* agents.reservePrivatePort;
      assert.notInclude(
        [first?.masterPort, second?.masterPort],
        privatePort,
        "a thread's port is never handed out as a master's private one",
      );
      assert.equal(privatePort, 41002);
    }).pipe(Effect.provide(layerFor({ probes: [41000, 41000, 41001, 41000, 41001, 41002] }))),
  );
});

describe("HostedBlenderAgents.revocations", () => {
  it.effect("revokes every thread when Allow agents is switched off", () =>
    Effect.gen(function* () {
      const agents = yield* HostedBlenderAgents.HostedBlenderAgents;
      // Started at once, so it subscribes before the change below.
      const next = yield* agents.revocations.pipe(
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
        hostedBlenderAllowAgents: false,
      });
      assert.deepEqual(yield* Fiber.join(next), Option.some(null));
    }).pipe(Effect.scoped, Effect.provide(layerFor({}))),
  );

  it.effect("revokes a thread whose session ended", () =>
    Effect.gen(function* () {
      const agents = yield* HostedBlenderAgents.HostedBlenderAgents;
      // Started at once, so it subscribes before the change below.
      const next = yield* agents.revocations.pipe(
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* agents.sessionEnded(threadId, "provider-session-1");
      // Scoped to the credential that ended, so a newer session keeps what it was granted.
      assert.deepEqual(
        yield* Fiber.join(next),
        Option.some({ threadId, session: "provider-session-1" }),
      );
    }).pipe(Effect.scoped, Effect.provide(layerFor({}))),
  );
});

describe("HostedBlenderAgents.routeEnds", () => {
  it.effect("reports every way a thread's agent loses its Blenders, from subscribing on", () =>
    Effect.gen(function* () {
      const agents = yield* HostedBlenderAgents.HostedBlenderAgents;
      const ends = yield* agents.routeEnds;
      const taken = yield* ends.pipe(Stream.take(3), Stream.runCollect, Effect.forkScoped);
      yield* agents.sessionEnded(threadId, "provider-session-1");
      yield* agents.agentAccessEnded(threadId, "master", "relay-1");
      yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
        hostedBlenderAllowAgents: false,
      });
      assert.deepEqual(Array.from(yield* Fiber.join(taken)), [
        { threadId, session: "provider-session-1" },
        { threadId, role: "master", grant: "relay-1" },
        null,
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerFor({}))),
  );
});

describe("HostedBlenderAgents.routeEnds on setup", () => {
  const capture = (modifiedMs: number) => ({
    command: "/home/user/.local/bin/blender-mcp",
    build: {
      realPath: "/home/user/.local/share/uv/tools/blender-mcp/bin/blender-mcp",
      size: 1,
      modifiedMs,
      version: "1.0.3",
      versionModifiedMs: 1,
    },
    answers: {},
  });
  const readyWith = (modifiedMs: number | null): HostedBlenderSetup.HostedBlenderReadiness => ({
    ...(READY as Extract<HostedBlenderSetup.HostedBlenderReadiness, { status: "ok" }>),
    blenderMcpCapture: modifiedMs === null ? null : capture(modifiedMs),
  });

  it.effect("ends every session's server when setup reads another build, or none", () =>
    Effect.gen(function* () {
      const changes = yield* Queue.unbounded<HostedBlenderSetup.HostedBlenderReadiness>();
      return yield* Effect.gen(function* () {
        const agents = yield* HostedBlenderAgents.HostedBlenderAgents;
        const ends = yield* agents.routeEnds;
        const taken = yield* ends.pipe(Stream.take(2), Stream.runCollect, Effect.forkScoped);
        yield* Queue.offer(changes, readyWith(2));
        yield* Queue.offer(changes, readyWith(null));
        // Each names the build it took back, so a server already on the new one is left alone.
        assert.deepEqual(Array.from(yield* Fiber.join(taken)), [
          { staleBuild: capture(1).build },
          { staleBuild: capture(2).build },
        ]);
      }).pipe(Effect.provide(layerFor({ readiness: readyWith(1), readinessChanges: changes })));
    }).pipe(Effect.scoped),
  );
});

describe("HostedBlenderAgents.layerFollowSetup", () => {
  it.effect.each([
    { allowAgents: true, checks: ["check"] },
    { allowAgents: false, checks: [] },
  ])(
    "checks setup after a restart only with agents allowed ($allowAgents)",
    ({ allowAgents, checks: expected }) =>
      Effect.gen(function* () {
        const checked = yield* Deferred.make<void>();
        const checks: Array<"check"> = [];
        yield* Effect.gen(function* () {
          yield* HostedBlenderAgents.HostedBlenderAgents;
          const answered = yield* Deferred.await(checked).pipe(
            Effect.timeoutOption("1 second"),
            Effect.forkChild,
          );
          yield* TestClock.adjust("1 second");
          yield* Fiber.join(answered);
          assert.deepEqual(checks, expected);
        }).pipe(Effect.provide(layerFor({ allowAgents, checks, checked })));
      }),
  );
});

describe("HostedBlenderAgents.programMcpCapture", () => {
  const fakeMcp = (dir: string) => {
    const script = NodePath.join(dir, "fakecad-mcp");
    NodeFS.writeFileSync(script, `#!${process.execPath}\n${FAKE_PROGRAM_MCP_SOURCE}`, {
      mode: 0o755,
    });
    NodeFS.writeFileSync(NodePath.join(dir, "log"), "");
    return script;
  };
  const startsIn = (dir: string) =>
    NodeFS.readFileSync(NodePath.join(dir, "log"), "utf8")
      .split("\n")
      .filter((line) => line.includes('"start"'));

  it.live(
    "captures a profile's MCP once, reuses it, and captures again when its command changes",
    () => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-program-capture-"));
      const script = fakeMcp(dir);
      const profile: HostedProgramProfile = {
        ...FAKECAD_WITH_MCP,
        mcp: {
          ...FAKECAD_WITH_MCP.mcp,
          command: [script, "--port={port}"],
          // T3 passes only what any program needs; the profile names the rest.
          env: { FAKE_MCP_LOG: NodePath.join(dir, "log") },
        },
      };
      return Effect.gen(function* () {
        const agents = yield* HostedBlenderAgents.HostedBlenderAgents;
        // An agent's discovery runs only while agents may use the program.
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          hostedPrograms: { programs: { fakecad: { allowAgents: true } } },
        });
        const settings = yield* ServerSettings.ServerSettingsService;
        const ends = yield* (yield* agents.routeEnds).pipe(
          Stream.toQueue({ capacity: "unbounded" }),
        );
        const first = yield* agents.programMcpCapture(profile);
        const versions = startsIn(dir).length;
        assert.isAbove(versions, 1, "one discovery run per protocol version");
        const listed = first.capture.answers["2025-06-18"]?.["tools/list"]?.result as
          | { readonly tools: ReadonlyArray<unknown> }
          | undefined;
        assert.strictEqual(listed?.tools.length, 2);
        assert.include(startsIn(dir)[0], '"--port=0"', "discovery reaches nothing");
        // The same command: the capture it has.
        assert.strictEqual((yield* agents.programMcpCapture(profile)).key, first.key);
        assert.strictEqual(startsIn(dir).length, versions);

        // A new MCP path for it is a new command: captured again, and servers on the old one end.
        const moved = NodePath.join(dir, "moved-mcp");
        NodeFS.copyFileSync(script, moved);
        NodeFS.chmodSync(moved, 0o755);
        yield* settings.updateSettings({
          hostedPrograms: { programs: { fakecad: { mcpPath: moved } } },
        });
        const second = yield* agents.programMcpCapture(profile);
        assert.notStrictEqual(second.key, first.key);
        assert.strictEqual(second.command.program, moved);
        // Agents are off for FakeCAD here, so the settings change says so first.
        const ended = yield* Queue.take(ends).pipe(
          Effect.repeat({
            until: (end) => end !== null && "profileEnded" in end && end.why === "mcpChanged",
          }),
        );
        assert.deepEqual(ended, { profileEnded: "fakecad", why: "mcpChanged" });

        // Testing or confirming the profile takes it again whatever it had.
        yield* agents.captureProgramMcp(profile);
        assert.strictEqual(startsIn(dir).length, versions * 3);

        const broken: HostedProgramProfile = {
          ...profile,
          id: "broken",
          name: "Broken",
          mcp: { ...profile.mcp!, command: [NodePath.join(dir, "missing")] },
        };
        const refused = yield* agents.programMcpCapture(broken).pipe(Effect.flip);
        assert.include(refused.message, "T3 couldn't read Broken's MCP server");
      }).pipe(
        Effect.provide(
          layerFor({
            profiles: [BLENDER_PROFILE, profile],
            environment: { PATH: process.env.PATH ?? "", FAKE_MCP_LOG: NodePath.join(dir, "log") },
          }),
        ),
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true }))),
      );
    },
  );

  it.live(
    "captures a profile's MCP as it becomes confirmed or its command changes, never an unconfirmed one, and ends its servers when it goes",
    () => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-program-confirm-"));
      const script = fakeMcp(dir);
      const confirmed: HostedProgramProfile = {
        ...FAKECAD_WITH_MCP,
        mcp: {
          ...FAKECAD_WITH_MCP.mcp,
          command: [script, "--port={port}"],
          // T3 passes only what any program needs; the profile names the rest.
          env: { FAKE_MCP_LOG: NodePath.join(dir, "log") },
        },
      };
      const unconfirmed: HostedProgramProfile = { ...confirmed, origin: "user" };
      return Effect.gen(function* () {
        const agents = yield* HostedBlenderAgents.HostedBlenderAgents;
        // An agent's discovery runs only while agents may use the program.
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          hostedPrograms: { programs: { fakecad: { allowAgents: true } } },
        });
        const profiles = yield* AgentProfiles;
        const ends = yield* (yield* agents.routeEnds).pipe(
          Stream.toQueue({ capacity: "unbounded" }),
        );
        const endedFor = (why: string) =>
          Queue.take(ends).pipe(
            Effect.repeat({
              until: (end) => end !== null && "profileEnded" in end && end.why === why,
            }),
          );

        // Never confirmed: its command never runs, not even to be read.
        for (const read of [agents.programMcpCapture, agents.captureProgramMcp]) {
          const refused = yield* read(unconfirmed).pipe(Effect.flip);
          assert.include(refused.message, "the user hasn't confirmed its MCP command");
        }
        assert.deepEqual(startsIn(dir), []);

        // Confirmed now: read once, whether its watch or a first use gets there first.
        yield* profiles.set([BLENDER_PROFILE, confirmed]);
        yield* agents.programMcpCapture(confirmed);
        const versions = startsIn(dir).length;
        assert.isAbove(versions, 1);

        // Its confirmed command changed: servers on the old one end, and the new one is read.
        const changed: HostedProgramProfile = {
          ...confirmed,
          mcp: { ...confirmed.mcp!, command: [script, "--port={port}", "--again"] },
        };
        yield* profiles.set([BLENDER_PROFILE, changed]);
        yield* endedFor("mcpChanged");
        yield* agents.programMcpCapture(changed);
        assert.strictEqual(startsIn(dir).length, versions * 2);

        // A tool taken off the read-only list is a change too: providers approve as sessions start.
        yield* profiles.set([
          BLENDER_PROFILE,
          { ...changed, mcp: { ...changed.mcp!, readOnlyTools: [] } },
        ]);
        yield* endedFor("mcpChanged");

        // A capture still waiting for the old command reads nothing.
        const stale = yield* agents.captureProgramMcp(changed).pipe(Effect.flip);
        assert.include(stale.message, "its MCP command changed while T3 waited to read it");

        // Gone: its servers end.
        yield* profiles.set([BLENDER_PROFILE]);
        yield* endedFor("removed");
      }).pipe(
        Effect.provide(
          layerFor({
            profiles: [BLENDER_PROFILE, unconfirmed],
            environment: { PATH: process.env.PATH ?? "", FAKE_MCP_LOG: NodePath.join(dir, "log") },
          }),
        ),
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true }))),
      );
    },
  );

  it.effect("counts a session as holding a profile's MCP only while its MCP stays confirmed", () =>
    Effect.gen(function* () {
      const agents = yield* HostedBlenderAgents.HostedBlenderAgents;
      const profiles = yield* AgentProfiles;
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({
        hostedPrograms: { programs: { fakecad: { allowAgents: true } } },
      });
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("environment-hosted-blender"),
        threadId,
        providerSessionId: "provider-session-fakecad",
        providerInstanceId: ProviderInstanceId.make("kiro"),
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer secret",
        browserToolsAvailable: true,
        programMcps: [{ profile: "fakecad", readOnlyTools: ["inspect"] }],
      });
      // The thread's credential, with no Blender MCP at all.
      assert.strictEqual(yield* agents.threadMcpSession(threadId), "provider-session-fakecad");
      assert.isUndefined(yield* agents.sessionLaunch(threadId));
      assert.strictEqual(
        yield* agents.programMcpSession(threadId, "fakecad"),
        "provider-session-fakecad",
      );
      // Its confirmation withdrawn, the stored registration holds nothing.
      yield* profiles.set([BLENDER_PROFILE, { ...FAKECAD_WITH_MCP, origin: "user" }]);
      assert.isNull(yield* agents.programMcpSession(threadId, "fakecad"));
      assert.isNull(yield* agents.programMcpRevision("fakecad"));
    }).pipe(
      Effect.provide(
        layerFor({
          allowAgents: false,
          readiness: { ...READY, blenderMcp: null } as HostedBlenderSetup.HostedBlenderReadiness,
          profiles: [BLENDER_PROFILE, FAKECAD_WITH_MCP],
        }),
      ),
    ),
  );

  it.live(
    "runs no agent's discovery once agents are switched off, while confirming still reads it",
    () => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-program-switch-"));
      const script = fakeMcp(dir);
      const profile: HostedProgramProfile = {
        ...FAKECAD_WITH_MCP,
        mcp: {
          ...FAKECAD_WITH_MCP.mcp,
          command: [script, "--port={port}"],
          env: { FAKE_MCP_LOG: NodePath.join(dir, "log") },
        },
      };
      return Effect.gen(function* () {
        const agents = yield* HostedBlenderAgents.HostedBlenderAgents;
        const refused = yield* agents.programMcpCapture(profile).pipe(Effect.flip);
        assert.include(refused.message, 'switched off "Allow agents"');
        assert.deepEqual(startsIn(dir), []);
        yield* agents.captureProgramMcp(profile);
        assert.isAbove(startsIn(dir).length, 0);
      }).pipe(
        Effect.provide(layerFor({ profiles: [BLENDER_PROFILE, profile] })),
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true }))),
      );
    },
  );

  it.effect("ends a profile's MCP servers when agents are switched off for it", () =>
    Effect.gen(function* () {
      const agents = yield* HostedBlenderAgents.HostedBlenderAgents;
      const settings = yield* ServerSettings.ServerSettingsService;
      const ends = yield* (yield* agents.routeEnds).pipe(Stream.toQueue({ capacity: "unbounded" }));
      yield* settings.updateSettings({
        hostedPrograms: { programs: { fakecad: { allowAgents: true } } },
      });
      yield* settings.updateSettings({
        hostedPrograms: { programs: { fakecad: { allowAgents: false } } },
      });
      assert.deepEqual(yield* Queue.take(ends), { profileEnded: "fakecad", why: "agentsOff" });
    }).pipe(Effect.provide(layerFor({ profiles: [BLENDER_PROFILE, FAKECAD_WITH_MCP] }))),
  );
});
