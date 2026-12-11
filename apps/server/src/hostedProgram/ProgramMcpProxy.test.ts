// oxlint-disable effecttsgo/node-builtin-import -- Skips the official-server cases where Blender Lab is not installed.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  type HostedProgramProfile,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { BLENDER_PROFILE } from "./blenderProfile.ts";
import { FAKE_PROGRAM_MCP_SOURCE, FAKECAD_WITH_MCP } from "./fixtures/fakeProgramMcp.ts";
import { AgentProfiles, layerAgentProfiles } from "./profileRoute.ts";
import { discoveryValues, programMcpSpawn, resolveProgramMcp } from "./programMcp.ts";
import {
  type BlenderMcpCapture,
  captureBlenderMcp,
  captureMcp,
  discoveryEnvironment,
  openBlenderMcp,
} from "./blenderMcpStdio.ts";
import * as HostedProgram from "./HostedProgram.ts";
import * as HostedBlenderAgents from "./HostedBlenderAgents.ts";
import * as ProgramAgentSettings from "./ProgramAgentSettings.ts";
import * as ProgramMcpProxy from "./ProgramMcpProxy.ts";

/**
 * A stand-in for Blender Lab's `blender-mcp`: newline-delimited JSON-RPC over stdio, logging each
 * start, call and cancel it receives to `log`.
 */
const FAKE_SERVER = `
const fs = require("node:fs");
const log = (line) => fs.appendFileSync(process.env.FAKE_LOG, line + "\\n");
log("start " + process.pid + " host=" + process.env.BLENDER_MCP_HOST + " port=" + (process.env.BLENDER_MCP_PORT ?? "none") + " blender=" + process.env.BLENDER_PATH + " t3=" + (process.env.T3CODE_SECRET ?? "none"));
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    handle(JSON.parse(line));
  }
});
process.stdin.on("end", () => process.exit(0));
let pendingAsk;
function handle(message) {
  if (message.id === "server-1" && message.error && pendingAsk !== undefined) {
    send({ jsonrpc: "2.0", id: pendingAsk, result: { content: [{ type: "text", text: "refused " + message.error.code }] } });
    pendingAsk = undefined;
    return;
  }
  if (message.method === "initialize") {
    const asked = message.params.protocolVersion;
    const answer = () => send({ jsonrpc: "2.0", id: message.id, result: {
      protocolVersion: ["2025-06-18", "2025-11-25"].includes(asked) ? asked : "2025-11-25",
      capabilities: { prompts: { listChanged: false }, tools: { listChanged: false } },
      serverInfo: { name: "blender-mcp", version: "1.30.0" },
      instructions: "Fake Blender \\u2014 \\u201cinspect\\u201d first.\\nLine two.",
    } });
    // With "hold" beside its log, it answers only once that file is gone.
    const hold = require("node:path").join(require("node:path").dirname(process.env.FAKE_LOG), "hold");
    if (!fs.existsSync(hold)) return answer();
    const timer = setInterval(() => { if (!fs.existsSync(hold)) { clearInterval(timer); answer(); } }, 20);
    return;
  }
  if (message.method === "tools/list") {
    return send({ jsonrpc: "2.0", id: message.id, result: { tools: [
      { name: "get_objects_summary", description: "\\nSummary.\\n", inputSchema: { type: "object", properties: {} } },
    ] } });
  }
  if (message.method === "prompts/list") return send({ jsonrpc: "2.0", id: message.id, result: { prompts: [] } });
  if (message.method === "notifications/cancelled") return log("cancelled " + message.params.requestId);
  if (message.method !== "tools/call") return;
  const { name, arguments: args } = message.params;
  log("call " + name);
  const text = (value) => send({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: value }] } });
  if (name === "echo" || name === "execute_blender_code" || name === "get_objects_summary") return text(JSON.stringify(args));
  if (name === "screenshot") {
    return send({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }, { type: "text", text: "1920x1080" }] } });
  }
  if (name === "render") {
    send({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: message.params._meta.progressToken, progress: 1, total: 2 } });
    send({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "unrouted" } });
    return text("rendered");
  }
  if (name === "named") return text("Object named port 41000, near localhost:41000.");
  if (name === "unreachable") {
    // Blender Lab's own wording when nothing listens on its port.
    return send({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: "Error executing tool unreachable: Cannot connect to Blender at localhost:" + process.env.BLENDER_MCP_PORT + ". Ensure Blender is running with the MCP addon enabled and the server started." }], isError: true } });
  }
  if (name === "invalid") {
    return send({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "Unknown tool: invalid" } });
  }
  if (name === "ask") {
    // A request to the client, which T3 refuses for it; the answer comes once that refusal does.
    send({ jsonrpc: "2.0", id: "server-1", method: "roots/list" });
    pendingAsk = message.id;
    return;
  }
  if (name === "crash") process.exit(3);
  // "wait" says it started, and is never answered.
  if (name === "wait") {
    send({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: message.params._meta.progressToken, progress: 0 } });
  }
}
`;

const environmentId = EnvironmentId.make("environment-blender-proxy");
const threadA = ThreadId.make("thread-blender-proxy-a");
const threadB = ThreadId.make("thread-blender-proxy-b");
const a = { threadId: threadA, providerSessionId: "session-a" };
const b = { threadId: threadB, providerSessionId: "session-b" };

interface Spawned {
  readonly env: Readonly<Record<string, unknown>>;
  readonly exitCode: Effect.Effect<Exit.Exit<unknown, unknown>>;
}

interface Grant {
  readonly grant: string;
  readonly port: number;
  /** A master relay serves only the session it was opened for. */
  readonly session?: string;
}

const decode = (message: string) => JSON.parse(message) as Record<string, any>;

const PATH = process.env.PATH;

const setup = Effect.fnUntraced(function* (options?: { readonly command?: string }) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-blender-proxy-" });
  const log = path.join(dir, "log");
  yield* fileSystem.writeFileString(log, "");
  const script = path.join(dir, "blender-mcp");
  yield* fileSystem.writeFileString(script, `#!${process.execPath}\n${FAKE_SERVER}`);
  yield* fileSystem.chmod(script, 0o755);
  const command = options?.command ?? script;
  // As setup reads it: in a discovery environment, before any session.
  const capture: { value: BlenderMcpCapture | null } = {
    value: yield* captureBlenderMcp({ command, environment: { PATH, FAKE_LOG: log }, tmpDir: dir }),
  };
  yield* fileSystem.writeFileString(log, "");

  const ends = yield* PubSub.unbounded<HostedBlenderAgents.HostedBlenderRouteEnded>();
  const allowed = { value: true };
  const mode: { value: "default" | "plan" | "unreadable" } = { value: "default" };
  const grants = new Map<string, Grant>();
  const spawned: Array<Spawned> = [];
  // Each spawn as it happens, for a test that acts once a server is starting.
  const spawns = yield* Queue.unbounded<Spawned>();
  const real = yield* ChildProcessSpawner.ChildProcessSpawner;
  const recording = ChildProcessSpawner.make((spawnCommand) =>
    real.spawn(spawnCommand).pipe(
      Effect.tap((handle) =>
        Effect.sync(() => {
          const entry = {
            env:
              (spawnCommand._tag === "StandardCommand" ? spawnCommand.options.env : undefined) ??
              {},
            exitCode: Effect.exit(handle.exitCode),
          };
          spawned.push(entry);
          Queue.offerUnsafe(spawns, entry);
        }),
      ),
    ),
  );
  const layerScope = yield* Scope.make();
  const context = yield* Layer.buildWithScope(
    ProgramMcpProxy.layer.pipe(
      Layer.provideMerge(McpProviderSessions.layer),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProgramAgentSettings.ProgramAgentSettings)({}),
          Layer.mock(HostedBlenderAgents.HostedBlenderAgents)({
            agentsAllowed: Effect.sync(() => allowed.value),
            routeEnds: Effect.map(PubSub.subscribe(ends), Stream.fromSubscription),
            blenderMcpCapture: () => Effect.sync(() => capture.value),
          }),
          Layer.mock(HostedProgram.HostedProgram)({
            agentGrant: ({ threadId, role, session }) =>
              Effect.gen(function* () {
                const grant = grants.get(`${threadId}:${role}`);
                return grant !== undefined &&
                  (grant.session === undefined || grant.session === session)
                  ? { _tag: "granted", grant: grant.grant, port: grant.port }
                  : ({
                      _tag: "none",
                      relativePath: role === "working" ? "models/hero.wip-a1.blend" : null,
                      listener: {
                        state: "off",
                        ended: "revoked",
                        openFile: undefined,
                        mcpVersion: null,
                      },
                    } as const);
              }),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () =>
              Effect.gen(function* () {
                return mode.value === "unreadable"
                  ? yield* Effect.fail(new Error("unreadable") as never)
                  : ({ interactionMode: mode.value } as never);
              }),
          }),
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, recording),
          Layer.succeed(HostProcess.Environment, {
            PATH,
            FAKE_LOG: log,
            T3CODE_SECRET: "must not reach blender-mcp",
            // A user's shell may carry Blender Lab's own settings; none of them may steer it.
            BLENDER_MCP_HOST: "elsewhere.example",
            BLENDER_MCP_PORT: "9876",
          }),
        ),
      ),
    ),
    layerScope,
  );
  const proxy = Context.get(context, ProgramMcpProxy.ProgramMcpProxy);
  const sessions = Context.get(context, McpProviderSessions.McpProviderSessions);

  /** A session holding the Blender servers, granted both roles on `port` and `port + 1`. */
  const startSession = Effect.fnUntraced(function* (
    caller: ProgramMcpProxy.BlenderMcpCaller,
    port: number,
  ) {
    yield* sessions.set({
      environmentId,
      threadId: caller.threadId,
      providerSessionId: caller.providerSessionId,
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      endpoint: "http://127.0.0.1:1/mcp",
      authorizationHeader: "Bearer unused",
      browserToolsAvailable: false,
      hostedBlender: { command, blenderPath: "/usr/bin/blender", masterPort: 1, tmpDir: dir },
    });
    grants.set(`${caller.threadId}:working`, { grant: `launch-${port}`, port });
    grants.set(`${caller.threadId}:master`, {
      grant: `relay-${port}`,
      port: port + 1,
      session: caller.providerSessionId,
    });
  });

  let nextId = 1;
  const send = (
    caller: ProgramMcpProxy.BlenderMcpCaller,
    role: HostedBlenderAgents.HostedBlenderRole,
    message: Record<string, unknown>,
    protocolVersion = "2025-06-18",
  ) => proxy.handle({ caller, role, protocolVersion, message: { jsonrpc: "2.0", ...message } });
  const collect = Effect.fnUntraced(function* (reply: ProgramMcpProxy.BlenderMcpReply) {
    if (reply._tag === "Accepted") return [];
    if (reply._tag === "Message") return [decode(reply.message)];
    return Array.from(yield* Stream.runCollect(reply.messages), decode);
  });
  /** Every message the request is answered with, in order. */
  const ask = Effect.fnUntraced(function* (
    caller: ProgramMcpProxy.BlenderMcpCaller,
    role: HostedBlenderAgents.HostedBlenderRole,
    message: Record<string, unknown>,
    protocolVersion?: string,
  ) {
    return yield* collect(yield* send(caller, role, { id: nextId++, ...message }, protocolVersion));
  });
  const callTool = (
    caller: ProgramMcpProxy.BlenderMcpCaller,
    role: HostedBlenderAgents.HostedBlenderRole,
    name: string,
    extra: Record<string, unknown> = {},
  ) =>
    ask(caller, role, {
      method: "tools/call",
      params: { name, arguments: { from: caller.providerSessionId }, ...extra },
    });
  /** A call to "wait", once the server has it: its messages after the first, as they come. */
  const startWait = Effect.fnUntraced(function* (
    caller: ProgramMcpProxy.BlenderMcpCaller,
    callId: string | number,
  ) {
    const reply = yield* send(caller, "working", {
      id: callId,
      method: "tools/call",
      params: { name: "wait", arguments: {}, _meta: { progressToken: `wait-${callId}` } },
    });
    if (reply._tag !== "Stream") return yield* Effect.die("expected a call");
    const messages = yield* Queue.unbounded<Record<string, any>, Cause.Done>();
    const reading = yield* reply.messages.pipe(
      Stream.runForEach((message) => Queue.offer(messages, decode(message))),
      Effect.andThen(Queue.end(messages)),
      Effect.forkChild,
    );
    const started = yield* Queue.take(messages);
    assert.strictEqual(started.method, "notifications/progress");
    return { rest: Queue.collect(messages), reading };
  });
  const logLines = fileSystem
    .readFileString(log)
    .pipe(Effect.map((text) => text.split("\n").filter((line) => line.length > 0)));
  const starts = logLines.pipe(
    Effect.map((lines) => lines.filter((line) => line.startsWith("start"))),
  );
  const calls = logLines.pipe(
    Effect.map((lines) => lines.filter((line) => line.startsWith("call"))),
  );

  return {
    script,
    capture,
    ends,
    allowed,
    mode,
    grants,
    hold: path.join(dir, "hold"),
    spawned,
    spawns,
    layerScope,
    startSession,
    send,
    collect,
    ask,
    callTool,
    startWait,
    logLines,
    starts,
    calls,
  };
});

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope | NodeServices.NodeServices>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("ProgramMcpProxy", () => {
  it.live("answers initialize and the lists from setup's capture, starting nothing", () =>
    run(
      Effect.gen(function* () {
        const t = yield* setup();
        yield* t.startSession(a, 41000);
        yield* t.startSession(b, 42000);
        for (const caller of [a, b]) {
          for (const role of ["working", "master"] as const) {
            const [init] = yield* t.ask(caller, role, {
              method: "initialize",
              params: {
                protocolVersion: "2025-06-18",
                capabilities: {},
                clientInfo: { name: "x" },
              },
            });
            assert.strictEqual(init?.result.protocolVersion, "2025-06-18");
            assert.strictEqual(
              init?.result.instructions,
              "Fake Blender — “inspect” first.\nLine two.",
            );
            const [tools] = yield* t.ask(caller, role, { method: "tools/list" });
            assert.deepStrictEqual(
              tools?.result.tools.map((tool: { name: string }) => tool.name),
              ["get_objects_summary"],
            );
            assert.deepStrictEqual((yield* t.ask(caller, role, { method: "prompts/list" }))[0], {
              jsonrpc: "2.0",
              id: tools!.id + 1,
              result: { prompts: [] },
            });
          }
        }
        // A version the server doesn't know gets the answer it gave one it didn't know.
        const [unknown] = yield* t.ask(a, "working", {
          method: "initialize",
          params: { protocolVersion: "2099-01-01", capabilities: {}, clientInfo: { name: "x" } },
        });
        assert.strictEqual(unknown?.result.protocolVersion, "2025-11-25");
        // Neither discovery nor a method the server doesn't offer starts anything.
        const [prompt] = yield* t.ask(a, "working", {
          method: "prompts/get",
          params: { name: "x" },
        });
        assert.strictEqual(prompt?.error.code, -32601);
        assert.deepStrictEqual(t.spawned, []);
      }),
    ),
  );

  it.live(
    "starts one server per session and role on its grant's port, and nothing else steers it",
    () =>
      run(
        Effect.gen(function* () {
          const t = yield* setup();
          yield* t.startSession(a, 41000);
          yield* t.startSession(b, 42000);
          // Concurrent first calls share one server.
          const [[first]] = yield* Effect.all(
            [t.callTool(a, "working", "echo"), t.callTool(a, "working", "echo")],
            { concurrency: "unbounded" },
          );
          assert.deepStrictEqual(first?.result.content, [
            { type: "text", text: '{"from":"session-a"}' },
          ]);
          yield* t.callTool(a, "working", "echo");
          yield* t.callTool(a, "master", "echo");
          yield* t.callTool(b, "working", "echo");
          const starts = yield* t.starts;
          assert.strictEqual(starts.length, 3);
          assert.match(
            starts[0]!,
            /host=localhost port=41000 blender=\/usr\/bin\/blender t3=none$/,
          );
          assert.match(starts[1]!, /host=localhost port=41001 /);
          assert.match(starts[2]!, /host=localhost port=42000 /);

          // A server that crashed is started again on the next call.
          const [crashed] = yield* t.callTool(a, "working", "crash");
          assert.include(crashed?.error.message, "stopped unexpectedly (exit code 3)");
          const [answered] = yield* t.callTool(a, "working", "echo");
          assert.strictEqual(
            answered?.result.content[0].text,
            '{"from":"session-a"}',
            "restarted after a crash",
          );
          assert.strictEqual((yield* t.starts).length, 4);
        }),
      ),
  );

  it.live(
    "routes by the credential's session alone, never by a thread or port the caller names",
    () =>
      run(
        Effect.gen(function* () {
          const t = yield* setup();
          const current = { threadId: threadA, providerSessionId: "session-a-2" };
          yield* t.startSession(current, 41000);
          // An ended session's credential (or another thread's id with it) reaches nothing.
          for (const caller of [
            { threadId: threadA, providerSessionId: "session-a-1" },
            { threadId: threadB, providerSessionId: "session-a-2" },
          ]) {
            const [refused] = yield* t.callTool(caller, "working", "echo");
            assert.strictEqual(
              refused?.error.message,
              "Hosted Blender is not available to this agent session.",
            );
          }
          yield* t.callTool(current, "working", "echo", {
            _meta: { threadId: threadB, port: 42000 },
            BLENDER_MCP_PORT: 42000,
          });
          assert.deepStrictEqual(
            (yield* t.starts).map((line) => /port=(\d+)/.exec(line)?.[1]),
            ["41000"],
          );
        }),
      ),
  );

  it.live("starts nothing without a live grant for the session and role, and says what to do", () =>
    run(
      Effect.gen(function* () {
        const t = yield* setup();
        yield* t.startSession(a, 41000);
        // A working Blender whose grant ended, and a master relay opened for another session.
        t.grants.delete(`${threadA}:working`);
        t.grants.set(`${threadA}:master`, { grant: "relay-old", port: 41001, session: "older" });
        const [working] = yield* t.callTool(a, "working", "echo");
        assert.include(working?.error.message, "blender_quit with save: true");
        const [master] = yield* t.callTool(a, "master", "echo");
        assert.include(master?.error.message, "blender_master_open");
        assert.deepStrictEqual(t.spawned, []);
      }),
    ),
  );

  it.live("replaces the server when setup reads a new build, and stops it when a check fails", () =>
    run(
      Effect.gen(function* () {
        const t = yield* setup();
        yield* t.startSession(a, 41000);
        yield* t.callTool(a, "working", "echo");
        // Reinstalled in place and checked again: the old server is not the one now described.
        NodeFS.appendFileSync(t.script, "\n// a newer build\n");
        t.capture.value = yield* captureBlenderMcp({
          command: t.script,
          environment: { PATH, FAKE_LOG: `${t.hold}.log` },
          tmpDir: NodeOS.tmpdir(),
        });
        const [answered] = yield* t.callTool(a, "working", "echo");
        assert.strictEqual(answered?.result.content[0].text, '{"from":"session-a"}');
        yield* t.spawned[0]!.exitCode;
        assert.strictEqual(t.spawned.length, 2);
        // A check that failed takes the server with it, not just later calls.
        t.capture.value = null;
        const [refused] = yield* t.callTool(a, "working", "echo");
        assert.include(refused?.error.message, "Check again");
        yield* t.spawned[1]!.exitCode;

        // Discovery with no capture asks for Check again, and starts nothing.
        const [missing] = yield* t.ask(a, "working", { method: "tools/list" });
        assert.include(missing?.error.message, "Check again", "discovery with no capture");
        t.capture.value = yield* captureBlenderMcp({
          command: t.script,
          environment: { PATH, FAKE_LOG: `${t.hold}.log` },
          tmpDir: NodeOS.tmpdir(),
        });
        // Upgraded in place since setup read it: the old list would describe another server.
        NodeFS.appendFileSync(t.script, "\n// a newer build again\n");
        const [changed] = yield* t.ask(a, "working", { method: "tools/list" });
        assert.include(changed?.error.message, "changed since T3 Code checked it", "discovery");
        const [call] = yield* t.callTool(a, "working", "echo");
        assert.include(call?.error.message, "changed since T3 Code checked it", "a call");
        assert.strictEqual(t.spawned.length, 2, "discovery and refused calls start nothing");
      }),
    ),
  );

  it.live("refuses Blender's write tools in Plan mode, and when the mode can't be read", () =>
    run(
      Effect.gen(function* () {
        const t = yield* setup();
        yield* t.startSession(a, 41000);
        for (const mode of ["plan", "unreadable"] as const) {
          t.mode.value = mode;
          const [refused] = yield* t.callTool(a, "working", "execute_blender_code");
          assert.include(refused?.error.message, "Plan mode is read-only");
          const [read] = yield* t.callTool(a, "working", "get_objects_summary");
          assert.strictEqual(read?.result.content[0].text, '{"from":"session-a"}');
        }
        assert.deepStrictEqual(yield* t.calls, [
          "call get_objects_summary",
          "call get_objects_summary",
        ]);
        t.mode.value = "default";
        yield* t.callTool(a, "working", "execute_blender_code");
        assert.strictEqual((yield* t.calls).at(-1), "call execute_blender_code");
      }),
    ),
  );

  it.live(
    "passes results, progress, errors and refused server requests through, without the port",
    () =>
      run(
        Effect.gen(function* () {
          const t = yield* setup();
          yield* t.startSession(a, 41000);
          const [image] = yield* t.callTool(a, "working", "screenshot");
          assert.deepStrictEqual(image?.result, {
            content: [
              { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
              { type: "text", text: "1920x1080" },
            ],
          });
          const render = yield* t.callTool(a, "working", "render", {
            _meta: { progressToken: "render-1" },
          });
          assert.deepStrictEqual(
            render.map((message) => message.method ?? "result"),
            ["notifications/progress", "result"],
          );
          assert.deepStrictEqual(render[0]?.params, {
            progressToken: "render-1",
            progress: 1,
            total: 2,
          });
          const [invalid] = yield* t.callTool(a, "working", "invalid");
          assert.deepStrictEqual(invalid?.error, {
            code: -32602,
            message: "Unknown tool: invalid",
          });
          const [asked] = yield* t.callTool(a, "working", "ask");
          assert.strictEqual(asked?.result.content[0].text, "refused -32601");
          // Blender Lab's connection diagnostic is told as what to do, without its address.
          const [unreachable] = yield* t.callTool(a, "working", "unreachable");
          assert.deepStrictEqual(unreachable?.result, {
            content: [
              {
                type: "text",
                text: "Blender Lab's MCP server could not reach this thread's hosted Blender: it isn't listening for you now. Call blender_status to see why and how to get it back.",
              },
            ],
            isError: true,
          });
          // Everything else passes untouched: a scene's own text, the client's id and token.
          const named = yield* t.collect(
            yield* t.send(a, "working", {
              id: "localhost:41000",
              method: "tools/call",
              params: { name: "named", arguments: {}, _meta: { progressToken: "port 41000" } },
            }),
          );
          assert.strictEqual(named[0]?.id, "localhost:41000");
          assert.strictEqual(
            named[0]?.result.content[0].text,
            "Object named port 41000, near localhost:41000.",
          );
          const [message] = yield* t.collect(
            yield* t.send(a, "working", {
              id: "client-string-id",
              method: "tools/call",
              params: { name: "echo", arguments: {} },
            }),
          );
          assert.strictEqual(message?.id, "client-string-id");
        }),
      ),
  );

  it.live("passes a client's cancel on, and cancels a call the client stopped reading", () =>
    run(
      Effect.gen(function* () {
        const t = yield* setup();
        yield* t.startSession(a, 41000);
        const cancelled = yield* t.startWait(a, 70);
        yield* t.send(a, "working", {
          method: "notifications/cancelled",
          params: { requestId: 70, reason: "user interrupted" },
        });
        // Cancelled calls get no answer.
        assert.deepStrictEqual(Array.from(yield* cancelled.rest), []);
        const abandoned = yield* t.startWait(a, 71);
        yield* Fiber.interrupt(abandoned.reading);
        // Ordered after both cancels on the server's stdin.
        yield* t.callTool(a, "working", "echo");
        const cancels = (yield* t.logLines).filter((line) => line.startsWith("cancelled"));
        assert.strictEqual(cancels.length, 2);
      }),
    ),
  );

  it.live("stops the server for the grant that ended, and fails its calls in flight", () =>
    run(
      Effect.gen(function* () {
        const t = yield* setup();
        yield* t.startSession(a, 41000);
        const ends: ReadonlyArray<readonly [HostedBlenderAgents.HostedBlenderRouteEnded, string]> =
          [
            [
              { threadId: threadA, role: "working", grant: "launch-41000" },
              "Your access to this thread's hosted Blender ended",
            ],
            [{ threadId: threadA, session: "session-a" }, "This agent session ended"],
            [{ threadId: threadA }, "This agent session ended"],
            [null, 'switched off "Allow agents to start hosted Blenders"'],
          ];
        for (const [index, [ended, reason]] of ends.entries()) {
          yield* t.callTool(a, "working", "echo");
          const child = t.spawned.at(-1)!;
          const inFlight = yield* t.startWait(a, `wait-${index}`);
          yield* PubSub.publish(t.ends, ended);
          const [failed] = Array.from(yield* inFlight.rest);
          assert.include(failed?.error.message, reason);
          yield* child.exitCode;
        }
        assert.strictEqual(t.spawned.length, 4);
        // Another thread's, role's, session's or launch's ending leaves the server alone: a
        // late listener-off from the launch before this one names that launch.
        yield* t.callTool(a, "working", "echo");
        for (const ended of [
          { threadId: threadB },
          { threadId: threadA, role: "master" as const, grant: "relay-41000" },
          { threadId: threadA, session: "session-older" },
          { threadId: threadA, role: "working" as const, grant: "launch-before" },
        ]) {
          yield* PubSub.publish(t.ends, ended);
        }
        yield* t.callTool(a, "working", "echo");
        assert.strictEqual(t.spawned.length, 5);

        // A session that ends while its server is still starting stops that server too.
        yield* PubSub.publish(t.ends, { threadId: threadA });
        yield* t.spawned.at(-1)!.exitCode;
        yield* Queue.clear(t.spawns);
        NodeFS.writeFileSync(t.hold, "");
        const calling = yield* t.callTool(a, "working", "echo").pipe(Effect.forkChild);
        const starting = yield* Queue.take(t.spawns);
        yield* PubSub.publish(t.ends, { threadId: threadA, session: "session-a" });
        const [ended] = yield* Fiber.join(calling);
        assert.include(ended?.error.message, "This agent session ended", "ended while starting");
        yield* starting.exitCode;
        NodeFS.rmSync(t.hold);
      }),
    ),
  );

  it.live("refuses calls while agents are switched off, starting nothing", () =>
    run(
      Effect.gen(function* () {
        const t = yield* setup();
        yield* t.startSession(a, 41000);
        t.allowed.value = false;
        const [refused] = yield* t.callTool(a, "working", "echo");
        assert.include(refused?.error.message, "Allow agents to start hosted Blenders");
        assert.deepStrictEqual(t.spawned, []);
      }),
    ),
  );

  it.live("stops every server when T3 stops, including one already being stopped", () =>
    run(
      Effect.gen(function* () {
        const t = yield* setup();
        yield* t.startSession(a, 41000);
        yield* t.callTool(a, "working", "echo");
        yield* t.callTool(a, "master", "echo");
        // Its stop is under way in the background as the service closes.
        const inFlight = yield* t.startWait(a, "w");
        yield* PubSub.publish(t.ends, {
          threadId: threadA,
          role: "working",
          grant: "launch-41000",
        });
        yield* inFlight.rest;
        yield* Scope.close(t.layerScope, Exit.void);
        for (const child of t.spawned) yield* child.exitCode;
        assert.strictEqual(t.spawned.length, 2);
      }),
    ),
  );

  it.effect("stops a server nobody has called for the idle period", () =>
    run(
      Effect.gen(function* () {
        const t = yield* setup();
        yield* t.startSession(a, 41000);
        yield* t.callTool(a, "working", "echo");
        yield* TestClock.adjust("9 minutes");
        yield* t.callTool(a, "working", "echo");
        yield* TestClock.adjust("9 minutes");
        assert.strictEqual(t.spawned.length, 1);
        yield* TestClock.adjust("1 minute");
        yield* t.spawned[0]!.exitCode;
        yield* t.callTool(a, "working", "echo");
        assert.strictEqual(t.spawned.length, 2);
      }),
    ),
  );

  const official = `${NodeOS.homedir()}/.local/share/blender-lab-mcp/1.0.3/.venv/bin/blender-mcp`;
  it.live.skipIf(!NodeFS.existsSync(official))(
    "answers byte for byte as the installed official server does",
    () =>
      run(
        Effect.gen(function* () {
          const t = yield* setup({ command: official });
          yield* t.startSession(a, 1);
          const proxied = new Map<string, unknown>();
          for (const method of ["initialize", "tools/list"]) {
            const reply = yield* t.send(a, "working", {
              id: 1,
              method,
              ...(method === "initialize"
                ? {
                    params: {
                      protocolVersion: "2025-11-25",
                      capabilities: {},
                      clientInfo: { name: "t3-code", version: "1" },
                    },
                  }
                : {}),
            });
            if (reply._tag !== "Message") return assert.fail("expected an answer");
            proxied.set(method, reply.message);
          }
          const direct = yield* officialAnswers(official);
          for (const [method, line] of direct) {
            // The official line with the request id the proxy answered, byte for byte.
            assert.strictEqual(
              proxied.get(method),
              line.replace(/^\{"jsonrpc":"2.0","id":\d+,/, '{"jsonrpc":"2.0","id":1,'),
            );
          }
          assert.deepStrictEqual(t.spawned, []);
        }),
      ),
  );

  it.live.skipIf(!NodeFS.existsSync(official))(
    "B13: carries a stale Blender's refusal to the agent word for word",
    () =>
      run(
        Effect.gen(function* () {
          // The control add-on's answer to a call on a file changed on disk and not loaded yet,
          // on Blender Lab's own listener protocol (JSON, NUL-terminated).
          const refusal =
            "The .blend this Blender has open changed on disk and Blender hasn't loaded it yet: the file is still being written; try again in a moment. Nothing was run.";
          const listener = NodeNet.createServer((socket) => {
            let received = "";
            socket.on("data", (chunk) => {
              received += chunk.toString();
              if (received.includes("\0")) {
                socket.end(`${JSON.stringify({ status: "error", message: refusal })}\0`);
              }
            });
          });
          yield* Effect.acquireRelease(
            Effect.promise(
              () => new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve)),
            ),
            () => Effect.sync(() => listener.close()),
          );
          const port = (listener.address() as NodeNet.AddressInfo).port;
          const t = yield* setup({ command: official });
          yield* t.startSession(a, port);
          const [answer] = yield* t.ask(a, "working", {
            method: "tools/call",
            params: { name: "execute_blender_code", arguments: { code: "result = {}" } },
          });
          const text = (answer?.result.content ?? [])
            .map((part: { text?: string }) => part.text ?? "")
            .join("\n");
          assert.include(text, refusal);
        }),
      ),
  );

  it.live.skipIf(!NodeFS.existsSync(official))(
    "gives the discovery server nothing to reach: no Blender listener and no Blender to run",
    () =>
      run(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const tmpDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-discovery-" });
          const env = discoveryEnvironment(
            { PATH, HOME: NodeOS.homedir(), BLENDER_MCP_PORT: "9876" },
            tmpDir,
          );
          assert.deepInclude(env, {
            BLENDER_MCP_HOST: "localhost",
            BLENDER_MCP_PORT: "0",
            BLENDER_PATH: "/dev/null",
          });
          const answers = yield* Queue.unbounded<Record<string, any>>();
          const exited = yield* Deferred.make<void>();
          const scope = yield* Effect.scope;
          const connection = yield* openBlenderMcp({
            command: official,
            env,
            scope,
            onMessage: (message) => Queue.offer(answers, message).pipe(Effect.asVoid),
            onExit: () => Deferred.succeed(exited, undefined),
          });
          yield* connection.send({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "x" } },
          });
          yield* Queue.take(answers);
          yield* connection.send({ jsonrpc: "2.0", method: "notifications/initialized" });
          const blend = `${tmpDir}/scene.blend`;
          yield* fileSystem.writeFileString(blend, "");
          for (const [id, name, args] of [
            [2, "execute_blender_code", { code: "result = {}" }],
            [3, "get_blendfile_summary_path_info_for_cli", { blend_file: blend }],
          ] as const) {
            yield* connection.send({
              jsonrpc: "2.0",
              id,
              method: "tools/call",
              params: { name, arguments: args },
            });
            const answer = yield* Queue.take(answers);
            assert.strictEqual(answer.result.isError, true, JSON.stringify(answer));
          }
        }),
      ),
  );
});

/** The official server's raw stdout lines, as Claude or Codex read them over stdio. */
const officialAnswers = Effect.fnUntraced(function* (command: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const tmpDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-official-" });
  const handle = yield* spawner.spawn(
    ChildProcess.make(command, [], {
      env: discoveryEnvironment({ PATH, HOME: NodeOS.homedir() }, tmpDir),
      extendEnv: false,
      stdin: { stream: "pipe", endOnDone: false },
      stdout: "pipe",
      stderr: "ignore",
    }),
  );
  const lines = yield* Queue.unbounded<string>();
  yield* handle.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((line) => Queue.offer(lines, line)),
    Effect.forkScoped,
  );
  const write = (message: unknown) =>
    Stream.run(Stream.make(new TextEncoder().encode(`${JSON.stringify(message)}\n`)), handle.stdin);
  yield* write({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "t3-code", version: "1" },
    },
  });
  const initialize = yield* Queue.take(lines);
  yield* write({ jsonrpc: "2.0", method: "notifications/initialized" });
  yield* write({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  const tools = yield* Queue.take(lines);
  return new Map([
    ["initialize", initialize],
    ["tools/list", tools],
  ]);
});

interface ProgramGrantEntry {
  readonly grant: string;
  readonly port: number;
  readonly file: string;
}

/** The proxy serving FakeCAD's registered MCP beside Blender's, over a fake stdio server. */
const programSetup = Effect.fnUntraced(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-program-proxy-" });
  const log = path.join(dir, "log");
  yield* fileSystem.writeFileString(log, "");
  const script = path.join(dir, "fakecad-mcp");
  yield* fileSystem.writeFileString(script, `#!${process.execPath}\n${FAKE_PROGRAM_MCP_SOURCE}`);
  yield* fileSystem.chmod(script, 0o755);
  const profile: HostedProgramProfile = {
    ...FAKECAD_WITH_MCP,
    mcp: {
      ...FAKECAD_WITH_MCP.mcp,
      command: [script, ...FAKECAD_WITH_MCP.mcp.command.slice(1)],
      // T3 passes only what any program needs; the profile names the rest.
      env: { ...FAKECAD_WITH_MCP.mcp.env, FAKE_MCP_LOG: log },
    },
  };
  const environment = { PATH, FAKE_MCP_LOG: log, T3CODE_SECRET: "must not reach the MCP" };
  // As testing or confirming the profile takes it: once per protocol version, reaching nothing.
  const captured = yield* resolveProgramMcp(profile, profile.mcp!, "").pipe(
    Effect.flatMap((resolved) =>
      captureMcp({
        ...programMcpSpawn(resolved.command, environment, discoveryValues(dir), dir),
        build: resolved.build,
      }).pipe(Effect.map((capture) => ({ ...resolved, capture }))),
    ),
  );
  yield* fileSystem.writeFileString(log, "");

  const ends = yield* PubSub.unbounded<HostedBlenderAgents.HostedBlenderRouteEnded>();
  const profiles = Context.get(
    yield* Layer.build(layerAgentProfiles([BLENDER_PROFILE, profile])),
    AgentProfiles,
  );
  const allowed = { value: true };
  const mode: { value: "default" | "plan" } = { value: "default" };
  const grants = new Map<string, ProgramGrantEntry>();
  const captures = { count: 0 };
  // What happens while a request reads the capture, as a profile changing mid-call would.
  const duringCapture: { value: Effect.Effect<void> } = { value: Effect.void };
  const lockLog: Array<string> = [];
  const releases = yield* Queue.unbounded<void>();
  // The person's path for FakeCAD's MCP, which the revision a call arrives with includes.
  const mcpPath = { value: "" };
  const exits: Array<Effect.Effect<Exit.Exit<unknown, unknown>>> = [];
  const real = yield* ChildProcessSpawner.ChildProcessSpawner;
  const recording = ChildProcessSpawner.make((spawnCommand) =>
    real.spawn(spawnCommand).pipe(
      Effect.tap((handle) =>
        Effect.sync(() => {
          exits.push(Effect.exit(handle.exitCode));
        }),
      ),
    ),
  );
  const layerScope = yield* Scope.make();
  const context = yield* Layer.buildWithScope(
    ProgramMcpProxy.layer.pipe(
      Layer.provideMerge(McpProviderSessions.layer),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProgramAgentSettings.ProgramAgentSettings)({
            programAllowsAgents: (id) => Effect.sync(() => id === "fakecad" && allowed.value),
          }),
          Layer.mock(HostedBlenderAgents.HostedBlenderAgents)({
            routeEnds: Effect.map(PubSub.subscribe(ends), Stream.fromSubscription),
            programMcpCapture: () =>
              Effect.suspend(() => {
                captures.count += 1;
                return duringCapture.value.pipe(Effect.as(captured));
              }),
            programMcpRevision: (id) =>
              profiles.current.pipe(
                Effect.map((list) => {
                  const current = list.find((candidate) => candidate.id === id);
                  return current === undefined || current.origin !== "shipped"
                    ? null
                    : JSON.stringify([current.mcp, mcpPath.value]);
                }),
              ),
            programMcpTmpDir: () => Effect.succeed(dir),
          }),
          Layer.mock(HostedProgram.HostedProgram)({
            withProgramAgentLock: (_target, effect) =>
              Effect.sync(() => lockLog.push("held")).pipe(
                Effect.andThen(effect),
                Effect.ensuring(
                  Effect.sync(() => {
                    lockLog.push("released");
                    Queue.offerUnsafe(releases, undefined);
                  }),
                ),
              ),
            programGrant: ({ threadId, role, profile: id }) =>
              Effect.sync(() => {
                const grant = id === "fakecad" ? grants.get(`${threadId}:${role}`) : undefined;
                return grant === undefined
                  ? ({ _tag: "none" } as const)
                  : ({
                      _tag: "granted",
                      grant: grant.grant,
                      port: grant.port,
                      values: {
                        port: grant.port,
                        instanceId: `instance-${grant.grant}`,
                        file: grant.file,
                        folder: NodePath.dirname(grant.file),
                      },
                    } as const);
              }),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () => Effect.sync(() => ({ interactionMode: mode.value }) as never),
          }),
          Layer.succeed(AgentProfiles, profiles),
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, recording),
          Layer.succeed(HostProcess.Environment, environment),
        ),
      ),
    ),
    layerScope,
  );
  const proxy = Context.get(context, ProgramMcpProxy.ProgramMcpProxy);
  const sessions = Context.get(context, McpProviderSessions.McpProviderSessions);
  const startSession = (
    caller: ProgramMcpProxy.BlenderMcpCaller,
    registered = true,
    readOnlyTools: ReadonlyArray<string> = ["inspect"],
  ) =>
    sessions.set({
      environmentId,
      threadId: caller.threadId,
      providerSessionId: caller.providerSessionId,
      providerInstanceId: ProviderInstanceId.make("kiro"),
      endpoint: "http://127.0.0.1:1/mcp",
      authorizationHeader: "Bearer unused",
      browserToolsAvailable: false,
      ...(registered ? { programMcps: [{ profile: "fakecad", readOnlyTools }] } : {}),
    });
  let nextId = 1;
  const ask = Effect.fnUntraced(function* (
    caller: ProgramMcpProxy.BlenderMcpCaller,
    role: HostedBlenderAgents.HostedBlenderRole,
    message: Record<string, unknown>,
  ) {
    const reply = yield* proxy.handle({
      caller,
      profile: "fakecad",
      role,
      protocolVersion: "2025-06-18",
      message: { jsonrpc: "2.0", id: nextId++, ...message },
    });
    if (reply._tag === "Accepted") return [];
    if (reply._tag === "Message") return [decode(reply.message)];
    return Array.from(yield* Stream.runCollect(reply.messages), decode);
  });
  const callTool = (
    caller: ProgramMcpProxy.BlenderMcpCaller,
    role: HostedBlenderAgents.HostedBlenderRole,
    name: string,
  ) =>
    ask(caller, role, { method: "tools/call", params: { name, arguments: {} } }).pipe(
      Effect.map(([answer]) => answer),
    );
  const entries = fileSystem.readFileString(log).pipe(
    Effect.map((text) =>
      text
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, any>),
    ),
  );
  const starts = entries.pipe(
    Effect.map((lines) => lines.filter((entry) => entry.start !== undefined)),
  );
  const send = (caller: ProgramMcpProxy.BlenderMcpCaller, message: Record<string, unknown>) =>
    proxy.handle({
      caller,
      profile: "fakecad",
      role: "working",
      protocolVersion: "2025-06-18",
      message: { jsonrpc: "2.0", ...message },
    });
  return {
    ends,
    send,
    releases,
    mcpPath,
    captures,
    duringCapture,
    lockLog,
    allowed,
    mode,
    grants,
    exits,
    profiles,
    profile,
    startSession,
    ask,
    callTool,
    starts,
  };
});

describe("ProgramMcpProxy, for another profile's registered MCP", () => {
  it.live("answers initialize and its lists from the profile's capture, starting nothing", () =>
    run(
      Effect.gen(function* () {
        const t = yield* programSetup();
        yield* t.startSession(a);
        for (const role of ["working", "master"] as const) {
          const [init] = yield* t.ask(a, role, {
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x" } },
          });
          assert.deepStrictEqual(init?.result.serverInfo, {
            name: "fakecad-mcp",
            version: "0.1.0",
          });
          const [tools] = yield* t.ask(a, role, { method: "tools/list" });
          assert.deepStrictEqual(
            tools?.result.tools.map((tool: { name: string }) => tool.name),
            ["inspect", "draw"],
          );
        }
        assert.deepStrictEqual(yield* t.starts, []);
        assert.deepStrictEqual(t.exits, []);
        // A session that wasn't given FakeCAD's MCP reaches none of it.
        yield* t.startSession(b, false);
        const [refused] = yield* t.ask(b, "working", { method: "tools/list" });
        assert.strictEqual(
          refused?.error.message,
          "FakeCAD's MCP is not available to this agent session.",
        );
      }),
    ),
  );

  it.live(
    "starts it only under a live grant, filled for that instance, and ends it with the grant",
    () =>
      run(
        Effect.gen(function* () {
          const t = yield* programSetup();
          yield* t.startSession(a);
          const refused = yield* t.callTool(a, "working", "inspect");
          assert.strictEqual(
            refused?.error.message,
            'No FakeCAD is open for you in this thread. Call program_open with profile "fakecad", then call this tool again.',
          );
          assert.deepStrictEqual(yield* t.starts, [], "no grant, no server");

          t.grants.set(`${threadA}:working`, {
            grant: "launch-1",
            port: 41000,
            file: "/work/drawing.fcad",
          });
          t.grants.set(`${threadA}:master`, {
            grant: "launch-2",
            port: 41001,
            file: "/work/master.fcad",
          });
          const working = yield* t.callTool(a, "working", "inspect");
          assert.deepStrictEqual(JSON.parse(working?.result.content[0].text), {
            tool: "inspect",
            argv: [
              "--port=41000",
              "--file",
              "/work/drawing.fcad",
              "--folder",
              "/work",
              "--instance",
              "instance-launch-1",
            ],
          });
          const master = yield* t.callTool(a, "master", "draw");
          assert.include(master?.result.content[0].text, "--port=41001");
          yield* t.callTool(a, "working", "draw");
          const starts = yield* t.starts;
          assert.strictEqual(starts.length, 2, "one server per role, reused");
          // Only the profile's own variables, filled; none of T3's.
          assert.deepStrictEqual(
            starts.map((entry) => [entry.secret, entry.token]),
            [
              [null, "for-instance-launch-1"],
              [null, "for-instance-launch-2"],
            ],
          );

          // The program quit: its grant, and the server serving it, end.
          t.grants.delete(`${threadA}:working`);
          yield* PubSub.publish(t.ends, {
            programAccessEnded: { profile: "fakecad", grant: "launch-1" },
          });
          yield* t.exits[0]!;
          const after = yield* t.callTool(a, "working", "inspect");
          assert.include(after?.error.message, "No FakeCAD is open for you");
          assert.strictEqual((yield* t.starts).length, 2);
        }),
      ),
  );

  it.live("passes only the tools the profile lists as read-only in Plan mode", () =>
    run(
      Effect.gen(function* () {
        const t = yield* programSetup();
        yield* t.startSession(a);
        t.grants.set(`${threadA}:working`, { grant: "launch-1", port: 41000, file: "/w/d.fcad" });
        t.mode.value = "plan";
        const read = yield* t.callTool(a, "working", "inspect");
        assert.include(read?.result.content[0].text, '"tool":"inspect"');
        const write = yield* t.callTool(a, "working", "draw");
        assert.strictEqual(
          write?.error.message,
          "draw may change FakeCAD, and Plan mode is read-only. inspect still works; ask the user to leave Plan mode first.",
        );
        yield* t.callTool(a, "working", "inspect");
        assert.strictEqual((yield* t.starts).length, 1, "a refused write keeps the server");
      }),
    ),
  );

  it.live(
    "stops its servers when agents are switched off for it, its command changes or the session ends, and Blender's endings leave them",
    () =>
      run(
        Effect.gen(function* () {
          const t = yield* programSetup();
          yield* t.startSession(a);
          t.grants.set(`${threadA}:working`, { grant: "launch-1", port: 41000, file: "/w/d.fcad" });
          yield* t.callTool(a, "working", "inspect");
          // Blender's switch going off, or its setup's build changing, is Blender's alone.
          yield* PubSub.publish(t.ends, null);
          yield* t.callTool(a, "working", "inspect");
          assert.strictEqual((yield* t.starts).length, 1);

          t.allowed.value = false;
          const off = yield* t.callTool(a, "working", "inspect");
          assert.strictEqual(
            off?.error.message,
            'The user switched off "Allow agents" for FakeCAD in Settings › Hosted programs.',
          );
          yield* t.exits[0]!;
          t.allowed.value = true;

          for (const [index, ended] of [
            { profileEnded: "fakecad", why: "agentsOff" },
            { profileEnded: "fakecad", why: "mcpChanged" },
            { profileEnded: "fakecad", why: "removed" },
            { threadId: threadA, session: "session-a" },
          ].entries()) {
            yield* t.callTool(a, "working", "inspect");
            yield* PubSub.publish(t.ends, ended as HostedBlenderAgents.HostedBlenderRouteEnded);
            yield* t.exits[index + 1]!;
          }
          assert.strictEqual((yield* t.starts).length, 5);
        }),
      ),
  );
  it.live("serves a profile as the live profiles have it: none once it is removed", () =>
    run(
      Effect.gen(function* () {
        const t = yield* programSetup();
        yield* t.startSession(a);
        t.grants.set(`${threadA}:working`, { grant: "launch-1", port: 41000, file: "/w/d.fcad" });
        yield* t.profiles.set([BLENDER_PROFILE]);
        const gone = yield* t.callTool(a, "working", "inspect");
        assert.strictEqual(
          gone?.error.message,
          'This host has no hosted program profile "fakecad" with an MCP.',
        );
        assert.deepStrictEqual(yield* t.starts, []);
        // Added again, and confirmed: served at once, with no restart.
        yield* t.profiles.set([BLENDER_PROFILE, t.profile]);
        const back = yield* t.callTool(a, "working", "inspect");
        assert.include(back?.result.content[0].text, '"tool":"inspect"');
        // An unconfirmed profile under that id is not served.
        yield* t.profiles.set([BLENDER_PROFILE, { ...t.profile, origin: "user" }]);
        const unconfirmed = yield* t.callTool(a, "working", "inspect");
        assert.include(unconfirmed?.error.message, "no hosted program profile");
      }),
    ),
  );
  it.live("holds the program's agent lock from a call's admission to its answer", () =>
    run(
      Effect.gen(function* () {
        const t = yield* programSetup();
        yield* t.startSession(a);
        t.grants.set(`${threadA}:working`, { grant: "launch-1", port: 41000, file: "/w/d.fcad" });
        const answer = yield* t.callTool(a, "working", "draw");
        assert.include(answer?.result.content[0].text, '"tool":"draw"');
        // Read-only tools too: any call to the registered MCP locks the program.
        yield* t.callTool(a, "working", "inspect");
        assert.deepStrictEqual(t.lockLog, ["held", "released", "held", "released"]);
      }),
    ),
  );

  it.live("starts nothing for a profile that changed while a call read its capture", () =>
    run(
      Effect.gen(function* () {
        const t = yield* programSetup();
        yield* t.startSession(a);
        t.grants.set(`${threadA}:working`, { grant: "launch-1", port: 41000, file: "/w/d.fcad" });
        // Its read-only list changes mid-call: the call sees the change, not what it read.
        t.duringCapture.value = t.profiles.set([
          BLENDER_PROFILE,
          { ...t.profile, mcp: { ...t.profile.mcp!, readOnlyTools: ["inspect", "draw"] } },
        ]);
        const refused = yield* t.callTool(a, "working", "draw");
        assert.include(refused?.error.message, "changed, or is no longer confirmed");
        assert.deepStrictEqual(yield* t.starts, []);
      }),
    ),
  );

  it.live("answers no discovery once agents are switched off for the profile", () =>
    run(
      Effect.gen(function* () {
        const t = yield* programSetup();
        yield* t.startSession(a);
        t.allowed.value = false;
        const [listed] = yield* t.ask(a, "working", { method: "tools/list" });
        assert.strictEqual(
          listed?.error.message,
          'The user switched off "Allow agents" for FakeCAD in Settings › Hosted programs.',
        );
        assert.strictEqual(t.captures.count, 0, "no discovery runs for it");
      }),
    ),
  );

  it.live("refuses a tool taken off the read-only list for a session that started with it on", () =>
    run(
      Effect.gen(function* () {
        const t = yield* programSetup();
        yield* t.startSession(a, true, ["inspect", "draw"]);
        t.grants.set(`${threadA}:working`, { grant: "launch-1", port: 41000, file: "/w/d.fcad" });
        const refused = yield* t.callTool(a, "working", "draw");
        assert.include(
          refused?.error.message,
          "draw is no longer one of FakeCAD's read-only tools",
        );
        const read = yield* t.callTool(a, "working", "inspect");
        assert.include(read?.result.content[0].text, '"tool":"inspect"');
      }),
    ),
  );
  /** A call to `tool` that has started in the server, with its messages after the first. */
  const startHanging = Effect.fnUntraced(function* (
    t: Effect.Success<ReturnType<typeof programSetup>>,
    tool: string,
    callId: string,
  ) {
    const reply = yield* t.send(a, {
      id: callId,
      method: "tools/call",
      params: { name: tool, arguments: {}, _meta: { progressToken: callId } },
    });
    if (reply._tag !== "Stream") return yield* Effect.die("expected a call");
    const messages = yield* Queue.unbounded<string, Cause.Done>();
    yield* reply.messages.pipe(
      Stream.runForEach((message) => Queue.offer(messages, message)),
      Effect.andThen(Queue.end(messages)),
      Effect.forkChild,
    );
    assert.strictEqual(decode(yield* Queue.take(messages)).method, "notifications/progress");
  });

  it.effect("keeps the agent lock after a cancel until the server answers the cancelled call", () =>
    run(
      Effect.gen(function* () {
        const t = yield* programSetup();
        yield* t.startSession(a);
        t.grants.set(`${threadA}:working`, { grant: "launch-1", port: 41000, file: "/w/d.fcad" });
        yield* startHanging(t, "hangAnswersCancel", "c1");
        yield* t.send(a, { method: "notifications/cancelled", params: { requestId: "c1" } });
        // The client has its answer; the lock goes only once the server says the call stopped.
        yield* Queue.take(t.releases);
        assert.deepStrictEqual(t.lockLog, ["held", "released"]);
        assert.deepStrictEqual(t.exits.length, 1, "the server keeps running");
      }),
    ),
  );

  it.effect("stops a server that keeps running a cancelled call past the grace", () =>
    run(
      Effect.gen(function* () {
        const t = yield* programSetup();
        yield* t.startSession(a);
        t.grants.set(`${threadA}:working`, { grant: "launch-1", port: 41000, file: "/w/d.fcad" });
        yield* startHanging(t, "hang", "c2");
        yield* t.send(a, { method: "notifications/cancelled", params: { requestId: "c2" } });
        yield* TestClock.adjust("29 seconds");
        assert.deepStrictEqual(t.lockLog, ["held"], "still running the tool");
        yield* TestClock.adjust("1 second");
        yield* Queue.take(t.releases);
        yield* t.exits[0]!;
        assert.deepStrictEqual(t.lockLog, ["held", "released"]);
      }),
    ),
  );

  it.live(
    "admits no call once the person's path for the profile's MCP changed after it arrived",
    () =>
      run(
        Effect.gen(function* () {
          const t = yield* programSetup();
          yield* t.startSession(a);
          t.grants.set(`${threadA}:working`, { grant: "launch-1", port: 41000, file: "/w/d.fcad" });
          t.duringCapture.value = Effect.sync(() => {
            t.mcpPath.value = "/opt/other/fakecad-mcp";
          });
          const refused = yield* t.callTool(a, "working", "inspect");
          assert.include(refused?.error.message, "changed, or is no longer confirmed");
          assert.deepStrictEqual(yield* t.starts, []);
        }),
      ),
  );

  it.live("starts no discovery for a tool call while agents are switched off", () =>
    run(
      Effect.gen(function* () {
        const t = yield* programSetup();
        yield* t.startSession(a);
        t.grants.set(`${threadA}:working`, { grant: "launch-1", port: 41000, file: "/w/d.fcad" });
        t.allowed.value = false;
        const refused = yield* t.callTool(a, "working", "inspect");
        assert.include(refused?.error.message, 'switched off "Allow agents" for FakeCAD');
        assert.strictEqual(t.captures.count, 0);
      }),
    ),
  );

  it.live("refuses a write made read-only since the session started, until it restarts", () =>
    run(
      Effect.gen(function* () {
        const t = yield* programSetup();
        yield* t.profiles.set([
          BLENDER_PROFILE,
          { ...t.profile, mcp: { ...t.profile.mcp!, readOnlyTools: ["inspect", "draw"] } },
        ]);
        yield* t.startSession(a, true, ["inspect"]);
        t.grants.set(`${threadA}:working`, { grant: "launch-1", port: 41000, file: "/w/d.fcad" });
        const refused = yield* t.callTool(a, "working", "draw");
        assert.include(refused?.error.message, "draw became one of FakeCAD's read-only tools");
      }),
    ),
  );
});
