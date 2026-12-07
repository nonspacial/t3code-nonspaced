import { it as effectIt } from "@effect/vitest";
import type { HostedBlenderThreadState, ServerConfig } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { describe, expect, it } from "vite-plus/test";

import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type * as RpcSession from "../rpc/session.ts";
import {
  blenderHosting,
  blenderHostingPatch,
  blenderTimelineShown,
  chatHostedBlenderThread,
  hostedBlenderLane,
  hostedBlenderStreamPath,
  otherPrograms,
  programOfThread,
  hostedProgramSetupAvailable,
  servesHostedProgramsNow,
  setupResultKey,
} from "./hostedProgramEnvironment.ts";

const kept = {
  key: "workspace:part.FCStd",
  kind: "crashed",
  file: { kind: "workspace", relativePath: "part.FCStd" },
  recovery: false,
} as const;

describe("hostedProgramSetupAvailable", () => {
  it("offers setup threads only from a host that serves hosted programs and has them on", () => {
    const host = (enabled: boolean, serves = true) => ({
      environment: { capabilities: { hostedPrograms: serves } },
      settings: { hostedPrograms: { enabled } },
    });
    expect(hostedProgramSetupAvailable(host(true))).toBe(true);
    // Off, a setup thread's agent would have no program tools to save or test a profile with.
    expect(hostedProgramSetupAvailable(host(false))).toBe(false);
    expect(hostedProgramSetupAvailable(host(true, false))).toBe(false);
    expect(hostedProgramSetupAvailable(undefined)).toBe(false);
  });
});

describe("setupResultKey", () => {
  const checked = (checkedAt: number) => ({
    result: {
      status: "checked" as const,
      ready: true,
      checks: [{ item: "blenderMcp" as const, status: "ok" as const, found: "/bin/blender-mcp" }],
      distro: "Arch Linux",
      packageManager: "pacman" as const,
      capture: "wlr-screencopy" as const,
      commands: [],
      checkedAt,
    },
    checking: false,
    installThreadId: null,
  });

  it("changes when a check finishes, so the profiles' MCP is read again, and not while one runs", () => {
    const before = setupResultKey(checked(1));
    expect(setupResultKey({ ...checked(1), checking: true })).toBe(before);
    expect(setupResultKey(checked(2))).not.toBe(before);
    expect(setupResultKey({ result: null, checking: false, installThreadId: null })).not.toBe(
      before,
    );
  });
});

describe("chatHostedBlenderThread", () => {
  it("P2: watches no thread's Blender until the environment has Hosted Blender on", () => {
    const thread = { environmentId: "environment-1", threadId: "thread-1" };
    expect(chatHostedBlenderThread(null, thread)).toBeNull();
    expect(
      chatHostedBlenderThread({ settings: { hostedBlenderEnabled: false } }, thread),
    ).toBeNull();
    expect(chatHostedBlenderThread({ settings: { hostedBlenderEnabled: true } }, thread)).toBe(
      thread,
    );
  });
});

const OLDER = { environment: { capabilities: {} } };
const NEWER = { environment: { capabilities: { hostedPrograms: true } } };
const hostedPrograms = (enabled: boolean, timeline: boolean) => ({
  enabled,
  programs: {},
  extensions: { blender: { timeline } },
});

describe("each server generation's Blender", () => {
  it("reads the switch and the Timeline under the keys the server keeps, and watches its route", () => {
    const thread = { environmentId: "environment-1", threadId: "thread-1" };
    // A newer server's own keys decide; the old ones it also sends are for older clients.
    const newer = {
      ...NEWER,
      settings: {
        hostedPrograms: hostedPrograms(true, false),
        hostedBlenderEnabled: false,
        hostedBlenderTimeline: true,
      },
    };
    expect(chatHostedBlenderThread(newer, thread)).toBe(thread);
    expect(blenderTimelineShown(newer)).toBe(false);
    expect(hostedBlenderStreamPath(newer)).toBe("/api/hosted-program-stream/blender");
    // Each of a thread's programs streams under its own profile.
    expect(hostedBlenderStreamPath(newer, "freecad")).toBe("/api/hosted-program-stream/freecad");
    // An older server has only the old keys; the new ones decode to their defaults.
    const older = {
      ...OLDER,
      settings: {
        hostedPrograms: hostedPrograms(false, true),
        hostedBlenderEnabled: true,
        hostedBlenderTimeline: false,
      },
    };
    expect(chatHostedBlenderThread(older, thread)).toBe(thread);
    expect(blenderTimelineShown(older)).toBe(false);
    expect(hostedBlenderStreamPath(older)).toBe("/api/hosted-blender-stream");
    // Before the config is known: the route every server serves, and the strip's default.
    expect(hostedBlenderStreamPath(undefined)).toBe("/api/hosted-blender-stream");
    expect(blenderTimelineShown(undefined)).toBe(true);
  });

  it("reads and writes Blender's switches and MCP path under the keys the server keeps", () => {
    const settings = {
      hostedPrograms: {
        enabled: true,
        programs: { blender: { allowAgents: true, mcpPath: "/opt/blender-mcp" } },
        extensions: { blender: { timeline: false } },
      },
      hostedBlenderEnabled: false,
      hostedBlenderAllowAgents: false,
      hostedBlenderTimeline: true,
      blenderMcpPath: "",
    };
    expect(blenderHosting(settings, true)).toEqual({
      enabled: true,
      allowAgents: true,
      timeline: false,
      mcpPath: "/opt/blender-mcp",
    });
    expect(blenderHosting(settings, false)).toEqual({
      enabled: false,
      allowAgents: false,
      timeline: true,
      mcpPath: "",
    });
    expect(blenderHostingPatch({ enabled: true, allowAgents: false, mcpPath: "x" }, true)).toEqual({
      hostedPrograms: {
        enabled: true,
        programs: { blender: { allowAgents: false, mcpPath: "x" } },
      },
    });
    expect(blenderHostingPatch({ enabled: true, allowAgents: false, mcpPath: "x" }, false)).toEqual(
      {
        hostedBlenderEnabled: true,
        hostedBlenderAllowAgents: false,
        blenderMcpPath: "x",
      },
    );
  });

  const harness = Effect.fn(function* (config: Effect.Effect<ServerConfig, never> | null) {
    const session = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
      config === null
        ? Option.none()
        : Option.some({ initialConfig: config } as unknown as RpcSession.RpcSession),
    );
    return EnvironmentSupervisor.EnvironmentSupervisor.of({
      target: { environmentId: "environment-1", label: "Test environment" },
      session,
    } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  });
  const asked = (config: Effect.Effect<ServerConfig, never> | null) =>
    harness(config).pipe(
      Effect.flatMap((supervisor) =>
        servesHostedProgramsNow.pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        ),
      ),
    );

  effectIt.effect(
    "asks the connected server which names it serves, taking the older ones until it knows",
    () =>
      Effect.gen(function* () {
        expect(yield* asked(Effect.succeed(NEWER as unknown as ServerConfig))).toBe(true);
        expect(yield* asked(Effect.succeed(OLDER as unknown as ServerConfig))).toBe(false);
        expect(yield* asked(null), "not connected").toBe(false);
      }),
  );
});

describe("programOfThread", () => {
  it("finds another program by its profile, and Blender is the state itself", () => {
    const program = { id: "freecad", name: "FreeCAD" };
    const freecad = { status: "crashed", copies: [kept], program } as const;
    const state: HostedBlenderThreadState = {
      status: "running",
      relativePath: "cube.blend",
      dirty: false,
      others: [freecad],
    };
    expect(programOfThread(state, "freecad")).toEqual(freecad);
    expect(programOfThread(state, "krita")).toBeNull();
    expect(otherPrograms({ status: "unavailable" })).toEqual([]);
    expect(otherPrograms(null)).toEqual([]);
  });
});

describe("hostedBlenderLane", () => {
  it("R3: runs a discard beside the thread's lane, so a stuck Save and quit can't hold it", () => {
    const lane = (
      threadId: string,
      input: { readonly save: boolean; readonly discard?: boolean },
    ) => hostedBlenderLane({ environmentId: "environment-1", input: { threadId, ...input } });
    expect(lane("thread-1", { save: false })).toBe(lane("thread-1", { save: true }));
    expect(lane("thread-1", { save: false, discard: true })).not.toBe(
      lane("thread-1", { save: true }),
    );
    expect(lane("thread-2", { save: true })).not.toBe(lane("thread-1", { save: true }));
  });
});
