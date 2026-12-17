// oxlint-disable effecttsgo/node-builtin-import -- the stand-in servers are written and read synchronously, and the official-server cases skip where Blender Lab is not installed.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  type HostedBlenderThreadState,
  type HostedProgramProfile,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type { HostedBlenderMcpLaunch } from "@t3tools/provider-core/server/mcpSession";
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { makeHostedProgramHost } from "../../testkit/HostedProgramHarness.ts";
import { FAKE_PROGRAM_MCP_SOURCE, FAKECAD_WITH_MCP } from "./fixtures/fakeProgramMcp.ts";
import { discoveryEnvironment, openBlenderMcp } from "./blenderMcpStdio.ts";
import type * as HostedBlenderAgents from "./HostedBlenderAgents.ts";
import * as HostedProgramProfiles from "./HostedProgramProfiles.ts";
import type * as ProgramMcpProxy from "./ProgramMcpProxy.ts";

/**
 * A stand-in for Blender Lab's `blmcp`, as `uv tool install` lays it out: newline-delimited
 * JSON-RPC over stdio, logging each start, call and cancel to `log` beside it. With `hold` beside
 * it, it answers `initialize` only once that file is gone; with `broken`, it exits at once.
 */
const FAKE_BLMCP = String.raw`import json, os, sys, time
HERE = os.path.dirname(os.path.abspath(__file__))
def log(line):
    with open(os.path.join(HERE, "log"), "a") as out:
        out.write(line + "\n")
def send(message):
    sys.stdout.write(json.dumps(message, separators=(",", ":")) + "\n")
    sys.stdout.flush()
def text(id, value, **extra):
    send({"jsonrpc": "2.0", "id": id, "result": {"content": [{"type": "text", "text": value}], **extra}})
def main():
    if os.path.exists(os.path.join(HERE, "broken")):
        return 1
    env = os.environ
    log("start %d host=%s port=%s blender=%s t3=%s" % (os.getpid(), env.get("BLENDER_MCP_HOST"),
        env.get("BLENDER_MCP_PORT", "none"), env.get("BLENDER_PATH"), env.get("T3CODE_SECRET", "none")))
    pending = [None]
    for line in sys.stdin:
        handle(json.loads(line), pending)
    return 0
def handle(message, pending):
    if message.get("id") == "server-1" and "error" in message and pending[0] is not None:
        text(pending[0], "refused %d" % message["error"]["code"])
        pending[0] = None
        return
    method = message.get("method")
    if method == "initialize":
        asked = message["params"]["protocolVersion"]
        while os.path.exists(os.path.join(HERE, "hold")):
            time.sleep(0.02)
        return send({"jsonrpc": "2.0", "id": message["id"], "result": {
            "protocolVersion": asked if asked in ("2025-06-18", "2025-11-25") else "2025-11-25",
            "capabilities": {"prompts": {"listChanged": False}, "tools": {"listChanged": False}},
            "serverInfo": {"name": "blender-mcp", "version": "1.30.0"},
            "instructions": "Fake Blender — “inspect” first.\nLine two."}})
    if method == "tools/list":
        return send({"jsonrpc": "2.0", "id": message["id"], "result": {"tools": [
            {"name": "get_objects_summary", "description": "\nSummary.\n",
             "inputSchema": {"type": "object", "properties": {}}}]}})
    if method == "prompts/list":
        return send({"jsonrpc": "2.0", "id": message["id"], "result": {"prompts": []}})
    if method == "notifications/cancelled":
        return log("cancelled %s" % message["params"]["requestId"])
    if method != "tools/call":
        return
    name = message["params"]["name"]
    args = message["params"].get("arguments", {})
    meta = message["params"].get("_meta", {})
    port = os.environ.get("BLENDER_MCP_PORT")
    log("call " + name)
    if name in ("echo", "execute_blender_code", "get_objects_summary"):
        return text(message["id"], json.dumps(args, separators=(",", ":")))
    if name == "screenshot":
        return send({"jsonrpc": "2.0", "id": message["id"], "result": {"content": [
            {"type": "image", "data": "iVBORw0KGgo=", "mimeType": "image/png"},
            {"type": "text", "text": "1920x1080"}]}})
    if name == "render":
        send({"jsonrpc": "2.0", "method": "notifications/progress",
              "params": {"progressToken": meta["progressToken"], "progress": 1, "total": 2}})
        send({"jsonrpc": "2.0", "method": "notifications/message", "params": {"level": "info", "data": "unrouted"}})
        return text(message["id"], "rendered")
    if name == "named":
        # A scene's own text that happens to name the port.
        return text(message["id"], "Object named port %s, near localhost:%s." % (port, port))
    if name == "unreachable":
        # Blender Lab's own wording when nothing listens on its port.
        return text(message["id"], "Error executing tool unreachable: Cannot connect to Blender at localhost:%s. Ensure Blender is running with the MCP addon enabled and the server started." % port, isError=True)
    if name == "invalid":
        return send({"jsonrpc": "2.0", "id": message["id"], "error": {"code": -32602, "message": "Unknown tool: invalid"}})
    if name == "ask":
        # A request to the client, which T3 refuses for it; the answer comes once that refusal does.
        send({"jsonrpc": "2.0", "id": "server-1", "method": "roots/list"})
        pending[0] = message["id"]
        return
    if name == "crash":
        sys.stdout.flush()
        os._exit(3)
    # "wait" says it started, and is never answered.
    if name == "wait":
        send({"jsonrpc": "2.0", "method": "notifications/progress",
              "params": {"progressToken": meta["progressToken"], "progress": 0}})
`;

const python = NodeChildProcess.execFileSync("sh", ["-c", "command -v python3"], {
  encoding: "utf8",
}).trim();

/** Blender Lab's console script and its environment's metadata, which setup reads its build from. */
const installBlenderLab = (dir: string) => {
  const bin = NodePath.join(dir, "blender-lab", "bin");
  const distInfo = NodePath.join(
    dir,
    "blender-lab",
    "lib",
    "python3.12",
    "site-packages",
    "blender_mcp-1.0.3.dist-info",
  );
  NodeFS.mkdirSync(bin, { recursive: true });
  NodeFS.mkdirSync(distInfo, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(distInfo, "METADATA"), "Name: blender-mcp\nVersion: 1.0.3\n");
  NodeFS.writeFileSync(NodePath.join(bin, "blmcp.py"), FAKE_BLMCP);
  const command = NodePath.join(bin, "blender-mcp");
  NodeFS.writeFileSync(
    command,
    `#!${python}\nimport sys\nfrom blmcp import main\nif __name__ == "__main__":\n    sys.exit(main())\n`,
    { mode: 0o755 },
  );
  return { command, folder: bin };
};

const environmentId = EnvironmentId.make("environment-blender-proxy");
const threadA = ThreadId.make("thread-blender-proxy-a");
const threadB = ThreadId.make("thread-blender-proxy-b");
const a = { threadId: threadA, providerSessionId: "session-a" };
const b = { threadId: threadB, providerSessionId: "session-b" };

const PATH = process.env.PATH;

const decode = (message: string) => JSON.parse(message) as Record<string, any>;

const collect = Effect.fnUntraced(function* (reply: ProgramMcpProxy.BlenderMcpReply) {
  if (reply._tag === "Accepted") return [];
  if (reply._tag === "Message") return [decode(reply.message)];
  return Array.from(yield* Stream.runCollect(reply.messages), decode);
});

/** Under a test clock, a program's own waits still run on real time; only the proxy's don't. */
const programTime =
  (testClock: boolean | undefined) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    testClock === true ? TestClock.withLive(effect) : effect;

const setup = Effect.fnUntraced(function* (options?: {
  readonly command?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly testClock?: boolean;
}) {
  const onProgramTime = programTime(options?.testClock);
  const fileSystem = yield* FileSystem.FileSystem;
  const installed =
    options?.command === undefined
      ? installBlenderLab(yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-blender-lab-" }))
      : null;
  const command = options?.command ?? installed!.command;
  const host = yield* makeHostedProgramHost(threadA, {
    // A user's shell may carry Blender Lab's own settings; none of them may steer it.
    env: {
      T3CODE_SECRET: "must not reach blender-mcp",
      BLENDER_MCP_HOST: "elsewhere.example",
      BLENDER_MCP_PORT: "9876",
      ...options?.env,
    },
    blenderMcp: command,
  });
  yield* host.createThread(threadB);
  // Setup reads Blender Lab's answers once, before any session.
  yield* host.setup.check;
  const ready = host.setup.progress.pipe(
    Stream.filter(
      (progress) =>
        !progress.checking &&
        progress.readiness.status === "ok" &&
        progress.readiness.blenderMcpCapture !== null,
    ),
    Stream.runHead,
  );
  yield* ready;
  const log = installed === null ? null : NodePath.join(installed.folder, "log");
  if (log !== null) NodeFS.writeFileSync(log, "");
  const proxy = host.proxy;

  /** The servers the proxy started: Blender Lab's, given a port, not setup's discovery runs. */
  const spawned = () =>
    host.spawned.filter((spawn) => spawn.command === command && spawn.env.BLENDER_MCP_PORT !== "0");

  /** The session's credential for the thread, as a provider session gets it at its start. */
  const startSession = Effect.fnUntraced(function* (caller: ProgramMcpProxy.BlenderMcpCaller) {
    const launch = yield* host.agents.sessionLaunch(caller.threadId);
    assert.isDefined(launch, "setup is ready, so the session gets Blender");
    yield* host.sessions.set({
      environmentId,
      threadId: caller.threadId,
      providerSessionId: caller.providerSessionId,
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      endpoint: "http://127.0.0.1:1/mcp",
      authorizationHeader: "Bearer unused",
      browserToolsAvailable: false,
      hostedBlender: launch,
    });
  });

  /** The thread's working Blender, opened for its agent, and the port its grant names. */
  const openWorking = Effect.fnUntraced(function* (
    caller: ProgramMcpProxy.BlenderMcpCaller,
    relativePath = caller.threadId === threadA ? "cube.blend" : "other.blend",
  ) {
    const listener = yield* onProgramTime(
      host.service
        .open(
          { threadId: caller.threadId, relativePath, workingCopy: false },
          { agentWorkingCopy: true },
        )
        .pipe(Effect.andThen(host.service.agentListener(caller.threadId))),
    );
    assert.strictEqual(listener?.state, "ready");
    const grant = yield* host.service.agentGrant({
      threadId: caller.threadId,
      role: "working",
      session: caller.providerSessionId,
    });
    assert(grant._tag === "granted");
    return grant;
  });

  /** The master the session's agent copies back through, and its relay's grant. */
  const openMaster = Effect.fnUntraced(function* (caller: ProgramMcpProxy.BlenderMcpCaller) {
    yield* host.service.openMaster(
      { threadId: caller.threadId, relativePath: "scene.blend" },
      { agentSession: caller.providerSessionId },
    );
    const listener = yield* host.service.agentListener(caller.threadId, { role: "master" });
    assert.strictEqual(listener?.state, "ready");
    const grant = yield* host.service.agentGrant({
      threadId: caller.threadId,
      role: "master",
      session: caller.providerSessionId,
    });
    assert(grant._tag === "granted");
    return grant;
  });

  /** Quits the thread's working Blender, which ends its grant. */
  const quitWorking = (caller: ProgramMcpProxy.BlenderMcpCaller) =>
    host.service.quit({ threadId: caller.threadId, save: false }).pipe(
      Effect.andThen(
        host.service.threadState(caller.threadId).pipe(
          Stream.filter((state) => state.status !== "running"),
          Stream.runHead,
        ),
      ),
    );

  let nextId = 1;
  const send = (
    caller: ProgramMcpProxy.BlenderMcpCaller,
    role: HostedBlenderAgents.HostedBlenderRole,
    message: Record<string, unknown>,
    protocolVersion = "2025-06-18",
  ) => proxy.handle({ caller, role, protocolVersion, message: { jsonrpc: "2.0", ...message } });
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
  const logLines = () =>
    log === null
      ? []
      : NodeFS.readFileSync(log, "utf8")
          .split("\n")
          .filter((line) => line.length > 0);
  const starts = () => logLines().filter((line) => line.startsWith("start"));
  const calls = () => logLines().filter((line) => line.startsWith("call"));
  const switchAgents = (allowAgents: boolean) =>
    host.settings.updateSettings({ hostedPrograms: { programs: { blender: { allowAgents } } } });

  return {
    host,
    command,
    folder: installed?.folder ?? "",
    ready,
    spawned,
    startSession,
    openWorking,
    openMaster,
    quitWorking,
    switchAgents,
    send,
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
        yield* t.startSession(a);
        yield* t.startSession(b);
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
        assert.deepStrictEqual(t.spawned(), []);
      }),
    ),
  );

  it.live(
    "starts one server per session and role on its grant's port, and nothing else steers it",
    () =>
      run(
        Effect.gen(function* () {
          const t = yield* setup();
          yield* t.startSession(a);
          yield* t.startSession(b);
          const working = yield* t.openWorking(a);
          const master = yield* t.openMaster(a);
          const other = yield* t.openWorking(b);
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
          const starts = t.starts();
          assert.strictEqual(starts.length, 3);
          assert.match(
            starts[0]!,
            new RegExp(`host=localhost port=${working.port} blender=${t.host.blender} t3=none$`),
          );
          assert.match(starts[1]!, new RegExp(`host=localhost port=${master.port} `));
          assert.match(starts[2]!, new RegExp(`host=localhost port=${other.port} `));

          // A server that crashed is started again on the next call.
          const [crashed] = yield* t.callTool(a, "working", "crash");
          assert.include(crashed?.error.message, "stopped unexpectedly (exit code 3)");
          const [answered] = yield* t.callTool(a, "working", "echo");
          assert.strictEqual(
            answered?.result.content[0].text,
            '{"from":"session-a"}',
            "restarted after a crash",
          );
          assert.strictEqual(t.starts().length, 4);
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
          yield* t.startSession(current);
          const grant = yield* t.openWorking(current);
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
            t.starts().map((line) => /port=(\d+)/.exec(line)?.[1]),
            [String(grant.port)],
          );
        }),
      ),
  );

  it.live("starts nothing without a live grant for the session and role, and says what to do", () =>
    run(
      Effect.gen(function* () {
        const t = yield* setup();
        // A master relay opened for the thread's session before this one serves only that one.
        const older = { threadId: threadA, providerSessionId: "session-older" };
        yield* t.startSession(older);
        yield* t.openMaster(older);
        yield* t.startSession(a);
        const [another] = yield* t.callTool(a, "master", "echo");
        assert.include(another?.error.message, "scene.blend");
        assert.deepStrictEqual(t.spawned(), []);
        // The working Blender's access ended when the user switched agents off and on again.
        yield* t.openWorking(a);
        yield* t.switchAgents(false);
        yield* t.host.service
          .agentListener(threadA)
          .pipe(Effect.repeat({ until: (report) => report?.state === "off" }));
        yield* t.switchAgents(true);
        const [working] = yield* t.callTool(a, "working", "echo");
        assert.include(working?.error.message, "cube.blend");
        assert.include(working?.error.message, "blender_quit");
        assert.deepStrictEqual(t.spawned(), []);
      }),
    ),
  );

  it.live("replaces the server when setup reads a new build, and stops it when a check fails", () =>
    run(
      Effect.gen(function* () {
        const t = yield* setup();
        yield* t.startSession(a);
        yield* t.openWorking(a);
        yield* t.callTool(a, "working", "echo");
        // Reinstalled in place and checked again: the old server is not the one now described.
        NodeFS.appendFileSync(t.command, "\n# a newer build\n");
        yield* t.host.setup.check;
        yield* t.ready;
        const [answered] = yield* t.callTool(a, "working", "echo");
        assert.strictEqual(answered?.result.content[0].text, '{"from":"session-a"}');
        yield* t.spawned()[0]!.exit;
        assert.strictEqual(t.spawned().length, 2);
        // A check that failed takes the server with it, not just later calls.
        NodeFS.writeFileSync(NodePath.join(t.folder, "broken"), "");
        NodeFS.appendFileSync(t.command, "\n# a broken build\n");
        yield* t.host.setup.check;
        yield* t.spawned()[1]!.exit;
        const [refused] = yield* t.callTool(a, "working", "echo");
        assert.include(refused?.error.message, "Check again");

        // Discovery with no capture asks for Check again, and starts nothing.
        const [missing] = yield* t.ask(a, "working", { method: "tools/list" });
        assert.include(missing?.error.message, "Check again", "discovery with no capture");
        NodeFS.rmSync(NodePath.join(t.folder, "broken"));
        yield* t.host.setup.check;
        yield* t.ready;
        // Upgraded in place since setup read it: the old list would describe another server.
        NodeFS.appendFileSync(t.command, "\n# a newer build again\n");
        const [changed] = yield* t.ask(a, "working", { method: "tools/list" });
        assert.include(changed?.error.message, "changed since T3 Code checked it", "discovery");
        const [call] = yield* t.callTool(a, "working", "echo");
        assert.include(call?.error.message, "changed since T3 Code checked it", "a call");
        assert.strictEqual(t.spawned().length, 2, "discovery and refused calls start nothing");
      }),
    ),
  );

  it.live("refuses Blender's write tools in Plan mode, and when the mode can't be read", () =>
    run(
      Effect.gen(function* () {
        const t = yield* setup();
        yield* t.startSession(a);
        yield* t.openWorking(a);
        yield* t.host.orchestrator.dispatch({
          type: "thread.interaction-mode.set",
          commandId: CommandId.make("command:proxy:plan"),
          threadId: threadA,
          interactionMode: "plan",
        });
        const [refused] = yield* t.callTool(a, "working", "execute_blender_code");
        assert.include(refused?.error.message, "Plan mode is read-only");
        const [read] = yield* t.callTool(a, "working", "get_objects_summary");
        assert.strictEqual(read?.result.content[0].text, '{"from":"session-a"}');
        // A session for a thread T3 has no record of: its mode can't be read, so it counts as Plan.
        const unknown = { threadId: ThreadId.make("thread-unrecorded"), providerSessionId: "x" };
        yield* t.startSession(unknown);
        const [unreadable] = yield* t.callTool(unknown, "working", "execute_blender_code");
        assert.include(unreadable?.error.message, "Plan mode is read-only");
        // A read-only tool still passes the mode: only the missing Blender refuses it.
        const [unreadableRead] = yield* t.callTool(unknown, "working", "get_objects_summary");
        assert.strictEqual(
          unreadableRead?.error.message,
          "No hosted Blender is open for you in this thread. Call blender_start with the .blend file's path, then call this tool again.",
        );
        assert.deepStrictEqual(t.calls(), ["call get_objects_summary"]);
        yield* t.host.orchestrator.dispatch({
          type: "thread.interaction-mode.set",
          commandId: CommandId.make("command:proxy:default"),
          threadId: threadA,
          interactionMode: "default",
        });
        yield* t.callTool(a, "working", "execute_blender_code");
        assert.strictEqual(t.calls().at(-1), "call execute_blender_code");
      }),
    ),
  );

  it.live(
    "passes results, progress, errors and refused server requests through, without the port",
    () =>
      run(
        Effect.gen(function* () {
          const t = yield* setup();
          yield* t.startSession(a);
          const { port } = yield* t.openWorking(a);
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
          const named = yield* collect(
            yield* t.send(a, "working", {
              id: `localhost:${port}`,
              method: "tools/call",
              params: { name: "named", arguments: {}, _meta: { progressToken: `port ${port}` } },
            }),
          );
          assert.strictEqual(named[0]?.id, `localhost:${port}`);
          assert.strictEqual(
            named[0]?.result.content[0].text,
            `Object named port ${port}, near localhost:${port}.`,
          );
          const [message] = yield* collect(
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
        yield* t.startSession(a);
        yield* t.openWorking(a);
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
        const cancels = t.logLines().filter((line) => line.startsWith("cancelled"));
        assert.strictEqual(cancels.length, 2);
      }),
    ),
  );

  it.live("stops the server for the grant that ended, and fails its calls in flight", () =>
    run(
      Effect.gen(function* () {
        const t = yield* setup();
        yield* t.startSession(a);
        yield* t.startSession(b);
        yield* t.openWorking(b);
        const endings = [
          [t.quitWorking(a), "Your access to this thread's hosted Blender ended"],
          [t.host.agents.sessionEnded(threadA, "session-a"), "This agent session ended"],
          [t.host.agents.sessionEnded(threadA), "This agent session ended"],
          // The switch also takes the Blender's listener back, and which of the two endings
          // reaches the call first is a known race, so either wording is accepted.
          [
            t.switchAgents(false),
            'switched off "Allow agents to start hosted Blenders"|access to this thread\'s hosted Blender ended',
          ],
        ] as const;
        for (const [index, [end, reason]] of endings.entries()) {
          // Each ending is of a running Blender the session reaches: opened again after the quit.
          if (index <= 1) yield* t.openWorking(a);
          yield* t.callTool(a, "working", "echo");
          const child = t.spawned().at(-1)!;
          const inFlight = yield* t.startWait(a, `wait-${index}`);
          yield* end;
          const [failed] = Array.from(yield* inFlight.rest);
          assert.match(failed?.error.message, new RegExp(reason));
          yield* child.exit;
        }
        assert.strictEqual(t.spawned().length, 4);
        // Another thread's, role's, session's or launch's ending leaves the server alone: a
        // late listener-off from the launch before this one names that launch.
        yield* t.switchAgents(true);
        yield* t.quitWorking(a);
        const before = yield* t.openWorking(a);
        yield* t.callTool(a, "working", "echo");
        yield* t.quitWorking(b);
        yield* t.host.agents.sessionEnded(threadB);
        yield* t.host.agents.agentAccessEnded(threadA, "master", `relay-${before.grant}`);
        yield* t.host.agents.sessionEnded(threadA, "session-older");
        yield* t.host.agents.agentAccessEnded(threadA, "working", "launch-before");
        yield* t.callTool(a, "working", "echo");
        assert.strictEqual(t.spawned().length, 5);

        // A session that ends while its server is still starting stops that server too.
        yield* t.host.agents.sessionEnded(threadA);
        yield* t.spawned().at(-1)!.exit;
        yield* Queue.clear(t.host.spawns);
        NodeFS.writeFileSync(NodePath.join(t.folder, "hold"), "");
        const calling = yield* t.callTool(a, "working", "echo").pipe(Effect.forkChild);
        const starting = yield* Queue.take(t.host.spawns).pipe(
          Effect.repeat({ until: (spawn) => spawn.command === t.command }),
        );
        yield* t.host.agents.sessionEnded(threadA, "session-a");
        const [ended] = yield* Fiber.join(calling);
        assert.include(ended?.error.message, "This agent session ended", "ended while starting");
        yield* starting.exit;
        NodeFS.rmSync(NodePath.join(t.folder, "hold"));
      }),
    ),
  );

  it.live("refuses calls while agents are switched off, starting nothing", () =>
    run(
      Effect.gen(function* () {
        const t = yield* setup();
        yield* t.startSession(a);
        yield* t.openWorking(a);
        yield* t.switchAgents(false);
        const [refused] = yield* t.callTool(a, "working", "echo");
        assert.include(refused?.error.message, "Allow agents to start hosted Blenders");
        assert.deepStrictEqual(t.spawned(), []);
      }),
    ),
  );

  it.live("stops every server when T3 stops, including one already being stopped", () =>
    run(
      Effect.gen(function* () {
        const t = yield* setup();
        yield* t.startSession(a);
        yield* t.openWorking(a);
        yield* t.openMaster(a);
        yield* t.callTool(a, "working", "echo");
        yield* t.callTool(a, "master", "echo");
        // Its stop is under way in the background as the service closes.
        const inFlight = yield* t.startWait(a, "w");
        yield* t.quitWorking(a);
        yield* inFlight.rest;
        yield* t.host.shutdown;
        for (const child of t.spawned()) yield* child.exit;
        assert.strictEqual(t.spawned().length, 2);
      }),
    ),
  );

  it.effect("stops a server nobody has called for the idle period", () =>
    run(
      Effect.gen(function* () {
        const t = yield* setup({ testClock: true });
        yield* t.startSession(a);
        yield* t.openWorking(a);
        yield* t.callTool(a, "working", "echo");
        yield* TestClock.adjust("9 minutes");
        yield* t.callTool(a, "working", "echo");
        yield* TestClock.adjust("9 minutes");
        assert.strictEqual(t.spawned().length, 1);
        yield* TestClock.adjust("1 minute");
        yield* t.spawned()[0]!.exit;
        yield* t.callTool(a, "working", "echo");
        assert.strictEqual(t.spawned().length, 2);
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
          yield* t.startSession(a);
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
          assert.deepStrictEqual(t.spawned(), []);
        }),
      ),
  );

  it.live.skipIf(!NodeFS.existsSync(official))(
    "B13: carries a stale Blender's refusal to the agent word for word",
    () =>
      run(
        Effect.gen(function* () {
          // The control add-on's answer to a call on a file changed on disk and not loaded yet,
          // on Blender Lab's own listener protocol, from the hosted Blender's agent listener.
          const refusal =
            "The .blend this Blender has open changed on disk and Blender hasn't loaded it yet: the file is still being written; try again in a moment. Nothing was run.";
          const t = yield* setup({ command: official, env: { STANDIN_REFUSAL: refusal } });
          yield* t.startSession(a);
          yield* t.openWorking(a);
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

type FakecadMcp = NonNullable<HostedProgramProfile["mcp"]>;

/** The fixture's MCP, whose tool calls wait while `gate` is beside its log. */
const heldCalls = (source: string) => {
  const gated = source.replace(
    "function handle(message) {",
    `function handle(message) {
  const gate = require("node:path").join(require("node:path").dirname(process.env.FAKE_MCP_LOG), "gate");
  if (message.method === "tools/call" && fs.existsSync(gate)) {
    const waiting = setInterval(() => { if (!fs.existsSync(gate)) { clearInterval(waiting); handle(message); } }, 20);
    return;
  }`,
  );
  if (gated === source) throw new Error("the fixture's MCP has no handle() to gate");
  return gated;
};

/**
 * FakeCAD's MCP as the fixture has it, answering nothing while `hold` is beside its log, and
 * no tool call while `gate` is.
 */
const HELD_PROGRAM_MCP_SOURCE = String.raw`
{
  const hold = require("node:path").join(require("node:path").dirname(process.env.FAKE_MCP_LOG), "hold");
  while (require("node:fs").existsSync(hold)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
}
${heldCalls(FAKE_PROGRAM_MCP_SOURCE)}`;

/** The proxy serving FakeCAD's registered MCP beside Blender's, over a fake stdio server. */
const programSetup = Effect.fnUntraced(function* (options?: {
  readonly readOnlyTools?: ReadonlyArray<string>;
  readonly testClock?: boolean;
  /** Blender Lab installed and checked by setup too, for Blender's own servers beside it. */
  readonly blenderLab?: boolean;
}) {
  const onProgramTime = programTime(options?.testClock);
  const fileSystem = yield* FileSystem.FileSystem;
  const lab =
    options?.blenderLab === true
      ? installBlenderLab(yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-blender-lab-" }))
      : undefined;
  const mcpDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-program-proxy-" });
  const log = NodePath.join(mcpDir, "log");
  NodeFS.writeFileSync(log, "");
  const script = NodePath.join(mcpDir, "fakecad-mcp");
  NodeFS.writeFileSync(script, `#!${process.execPath}\n${HELD_PROGRAM_MCP_SOURCE}`, {
    mode: 0o755,
  });
  const mcp: FakecadMcp = {
    ...FAKECAD_WITH_MCP.mcp,
    command: [script, ...FAKECAD_WITH_MCP.mcp.command.slice(1)],
    // T3 passes only what any program needs; the profile names the rest.
    env: { ...FAKECAD_WITH_MCP.mcp.env, FAKE_MCP_LOG: log },
    readOnlyTools: options?.readOnlyTools ?? FAKECAD_WITH_MCP.mcp.readOnlyTools,
  };
  const host = yield* makeHostedProgramHost(threadA, {
    allowAgents: lab === undefined ? ["fakecad"] : ["fakecad", "blender"],
    env: { T3CODE_SECRET: "must not reach the MCP" },
    ...(lab === undefined ? {} : { blenderMcp: lab.command }),
  });
  /** Setup's capture of Blender Lab, once a check of the build installed now is in. */
  const blenderLabReady = host.setup.check.pipe(
    Effect.andThen(
      host.setup.progress.pipe(
        Stream.filter(
          (progress) =>
            !progress.checking &&
            progress.readiness.status === "ok" &&
            progress.readiness.blenderMcpCapture !== null,
        ),
        Stream.runHead,
      ),
    ),
  );
  if (lab !== undefined) yield* blenderLabReady;
  yield* host.createThread(threadB);
  /** Once the FakeCAD profile agents see, as Settings' profiles feed them, is `expected`. */
  const agentsSee = (expected: HostedProgramProfile | undefined) =>
    host.agentProfiles.changes.pipe(
      Stream.filter((list) =>
        NodeUtil.isDeepStrictEqual(
          list.find((candidate) => candidate.id === "fakecad"),
          expected,
        ),
      ),
      Stream.runHead,
    );
  const { origin: _shipped, mcp: _mcp, ...draft } = FAKECAD_WITH_MCP;
  /** A person saves FakeCAD's profile with `withMcp`, confirming it as Settings showed it. */
  const saveProfile = (withMcp: FakecadMcp = mcp) =>
    host.asServer(
      Effect.gen(function* () {
        const profile = { ...draft, mcp: withMcp };
        const shown = yield* host.programProfiles.preview({ profile });
        assert.isDefined(shown.program, "the profile finds FakeCAD on this host");
        const saved = yield* host.confirmations.save(profile, {
          revision: shown.revision,
          program: shown.program,
        });
        yield* agentsSee(HostedProgramProfiles.agentProfileOf(saved));
      }),
    );
  /** A person removes the profile. */
  const deleteProfile = host.asServer(
    host.programProfiles.delete("fakecad").pipe(Effect.andThen(agentsSee(undefined))),
  );
  /** An agent's own draft of it, which no person confirmed, so agents see no MCP in it. */
  const agentDraft = host.asServer(
    host.programProfiles
      .agentSave({ ...draft, mcp }, threadA)
      .pipe(Effect.flatMap((saved) => agentsSee(HostedProgramProfiles.agentProfileOf(saved)))),
  );
  yield* saveProfile();
  /** How a person's open runs FakeCAD: its profile as Settings has it, and what they approved. */
  const launch = HostedProgramProfiles.personLaunch(host.programProfiles, "fakecad");
  const proxy = host.proxy;
  /** The servers the proxy started for a launch, not its discovery runs. */
  const spawned = () =>
    host.spawned.filter((spawn) => spawn.command === script && !spawn.args.includes("--port=0"));
  /** Every run of FakeCAD's MCP, discovery included. */
  const runs = () => host.spawned.filter((spawn) => spawn.command === script);
  const startSession = (
    caller: ProgramMcpProxy.BlenderMcpCaller,
    registered = true,
    readOnlyTools: ReadonlyArray<string> = mcp.readOnlyTools,
    hostedBlender?: HostedBlenderMcpLaunch,
  ) =>
    host.sessions.set({
      ...(hostedBlender === undefined ? {} : { hostedBlender }),
      environmentId,
      threadId: caller.threadId,
      providerSessionId: caller.providerSessionId,
      providerInstanceId: ProviderInstanceId.make("kiro"),
      endpoint: "http://127.0.0.1:1/mcp",
      authorizationHeader: "Bearer unused",
      browserToolsAvailable: false,
      ...(registered ? { programMcps: [{ profile: "fakecad", readOnlyTools }] } : {}),
    });
  /** FakeCAD as the thread's state shows it while it runs, and whether the agent is acting. */
  const running = (state: HostedBlenderThreadState) => {
    const other = (state.status === "unavailable" ? [] : (state.others ?? [])).find(
      (candidate) => candidate.program.id === "fakecad" && candidate.status === "running",
    );
    return other === undefined
      ? undefined
      : { agentActing: "agentActing" in other && other.agentActing === true };
  };
  /** FakeCAD's state for the thread once `until` holds of it. */
  const fakecadState = (until: (state: ReturnType<typeof running>) => boolean) =>
    host.service
      .threadState(threadA)
      .pipe(
        Stream.map(running),
        Stream.filter(until),
        Stream.runHead,
        Effect.map(Option.getOrUndefined),
      );
  /** The thread's FakeCAD, opened as the person would, and what its grant gives the MCP. */
  const openFakecad = Effect.fnUntraced(function* (relativePath = "drawing.fcad") {
    // As the open RPC runs it: on the server's fibers, rechecking the profile under the launch.
    yield* onProgramTime(
      host.asServer(
        launch.pipe(
          Effect.flatMap((options) =>
            host.service.open({ threadId: threadA, relativePath }, options),
          ),
          Effect.andThen(fakecadState((state) => state !== undefined)),
        ),
      ),
    );
    const grant = yield* host.service.programGrant({
      threadId: threadA,
      role: "working",
      profile: "fakecad",
      session: a.providerSessionId,
    });
    assert(grant._tag === "granted");
    return grant;
  });
  const quitFakecad = host.service
    .quit({ threadId: threadA, save: false }, { profile: "fakecad" })
    .pipe(Effect.andThen(fakecadState((state) => state === undefined)));
  let nextId = 1;
  const ask = Effect.fnUntraced(function* (
    caller: ProgramMcpProxy.BlenderMcpCaller,
    role: HostedBlenderAgents.HostedBlenderRole,
    message: Record<string, unknown>,
  ) {
    return yield* collect(
      yield* proxy.handle({
        caller,
        profile: "fakecad",
        role,
        protocolVersion: "2025-06-18",
        message: { jsonrpc: "2.0", id: nextId++, ...message },
      }),
    );
  });
  const callTool = (
    caller: ProgramMcpProxy.BlenderMcpCaller,
    role: HostedBlenderAgents.HostedBlenderRole,
    name: string,
  ) =>
    ask(caller, role, { method: "tools/call", params: { name, arguments: {} } }).pipe(
      Effect.map(([answer]) => answer),
    );
  const starts = () =>
    NodeFS.readFileSync(log, "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, any>)
      .filter((entry) => entry.start !== undefined && !entry.argv.includes("--port=0"));
  const send = (caller: ProgramMcpProxy.BlenderMcpCaller, message: Record<string, unknown>) =>
    proxy.handle({
      caller,
      profile: "fakecad",
      role: "working",
      protocolVersion: "2025-06-18",
      message: { jsonrpc: "2.0", ...message },
    });
  const switchAgents = (profileId: "blender" | "fakecad", allowAgents: boolean) =>
    host.settings.updateSettings({
      hostedPrograms: { programs: { [profileId]: { allowAgents } } },
    });
  return {
    host,
    hold: NodePath.join(mcpDir, "hold"),
    gate: NodePath.join(mcpDir, "gate"),
    lab,
    blenderLabReady,
    script,
    mcp,
    saveProfile,
    deleteProfile,
    agentDraft,
    launch,
    spawned,
    runs,
    startSession,
    fakecadState,
    openFakecad,
    quitFakecad,
    ask,
    callTool,
    send,
    starts,
    switchAgents,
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
        assert.deepStrictEqual(t.starts(), []);
        assert.deepStrictEqual(t.spawned(), []);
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
          assert.deepStrictEqual(t.starts(), [], "no grant, no server");

          const grant = yield* t.openFakecad();
          yield* t.host.asServer(
            t.launch.pipe(
              Effect.flatMap((options) =>
                t.host.service.openMaster(
                  { threadId: threadA, relativePath: "master.fcad" },
                  { ...options, agentSession: a.providerSessionId },
                ),
              ),
            ),
          );
          yield* t.host.service.masterState(threadA, "fakecad").pipe(
            Stream.filter((state) => state.status === "running"),
            Stream.runHead,
          );
          const master = yield* t.host.service.programGrant({
            threadId: threadA,
            role: "master",
            profile: "fakecad",
            session: a.providerSessionId,
          });
          assert(master._tag === "granted");
          const working = yield* t.callTool(a, "working", "inspect");
          const file = NodePath.join(t.host.workspace, "drawing.fcad");
          assert.deepStrictEqual(JSON.parse(working?.result.content[0].text), {
            tool: "inspect",
            argv: [
              `--port=${grant.port}`,
              "--file",
              file,
              "--folder",
              t.host.workspace,
              "--instance",
              grant.values.instanceId,
            ],
          });
          const answered = yield* t.callTool(a, "master", "draw");
          assert.include(answered?.result.content[0].text, `--port=${master.port}`);
          yield* t.callTool(a, "working", "draw");
          const starts = t.starts();
          assert.strictEqual(starts.length, 2, "one server per role, reused");
          // Only the profile's own variables, filled; none of T3's.
          assert.deepStrictEqual(
            starts.map((entry) => [entry.secret, entry.token]),
            [
              [null, `for-${grant.values.instanceId}`],
              [null, `for-${master.values.instanceId}`],
            ],
          );

          // The program quit: its grant, and the server serving it, end.
          yield* t.quitFakecad;
          yield* t.spawned()[0]!.exit;
          const after = yield* t.callTool(a, "working", "inspect");
          assert.include(after?.error.message, "No FakeCAD is open for you");
          assert.strictEqual(t.starts().length, 2);
        }),
      ),
  );

  it.live("passes only the tools the profile lists as read-only in Plan mode", () =>
    run(
      Effect.gen(function* () {
        const t = yield* programSetup();
        yield* t.startSession(a);
        yield* t.openFakecad();
        yield* t.host.orchestrator.dispatch({
          type: "thread.interaction-mode.set",
          commandId: CommandId.make("command:proxy:fakecad-plan"),
          threadId: threadA,
          interactionMode: "plan",
        });
        const read = yield* t.callTool(a, "working", "inspect");
        assert.include(read?.result.content[0].text, '"tool":"inspect"');
        const write = yield* t.callTool(a, "working", "draw");
        assert.strictEqual(
          write?.error.message,
          "draw may change FakeCAD, and Plan mode is read-only. inspect still works; ask the user to leave Plan mode first.",
        );
        yield* t.callTool(a, "working", "inspect");
        assert.strictEqual(t.starts().length, 1, "a refused write keeps the server");
      }),
    ),
  );

  it.live(
    "stops its servers when agents are switched off for it, its command changes or the session ends, and Blender's endings leave them",
    () =>
      run(
        Effect.gen(function* () {
          const t = yield* programSetup({ blenderLab: true });
          // The session holds Blender's MCP beside FakeCAD's, with a Blender Lab server running.
          const launch = yield* t.host.agents.sessionLaunch(threadA);
          assert.isDefined(launch);
          yield* t.startSession(a, true, t.mcp.readOnlyTools, launch);
          yield* t.host.service.open(
            { threadId: threadA, relativePath: "cube.blend", workingCopy: false },
            { agentWorkingCopy: true },
          );
          assert.strictEqual((yield* t.host.service.agentListener(threadA))?.state, "ready");
          const blenderServers = () =>
            t.host.spawned.filter(
              (spawn) => spawn.command === t.lab!.command && spawn.env.BLENDER_MCP_PORT !== "0",
            );
          const callBlender = t.host.proxy
            .handle({
              caller: a,
              role: "working",
              protocolVersion: "2025-06-18",
              message: {
                jsonrpc: "2.0",
                id: "blender-call",
                method: "tools/call",
                params: { name: "echo", arguments: {} },
              },
            })
            .pipe(Effect.flatMap(collect));
          yield* t.openFakecad();
          yield* t.callTool(a, "working", "inspect");
          // Blender's endings are Blender's alone: its setup reading a new build, then its switch
          // going off. Each stops Blender's own server, in the same pass that would stop FakeCAD's.
          yield* callBlender;
          NodeFS.appendFileSync(t.lab!.command, "\n# a newer build\n");
          yield* t.blenderLabReady;
          yield* blenderServers()[0]!.exit;
          yield* callBlender;
          yield* t.switchAgents("blender", false);
          yield* blenderServers()[1]!.exit;
          yield* t.callTool(a, "working", "inspect");
          assert.strictEqual(t.starts().length, 1);

          // The ending alone stops the server; what follows readies the next row.
          for (const [end, after] of [
            [
              t.switchAgents("fakecad", false),
              t.callTool(a, "working", "inspect").pipe(
                Effect.tap((off) =>
                  Effect.sync(() =>
                    assert.strictEqual(
                      off?.error.message,
                      'The user switched off "Allow agents" for FakeCAD in Settings › Hosted programs.',
                    ),
                  ),
                ),
                Effect.andThen(t.switchAgents("fakecad", true)),
              ),
            ],
            // A person changes its MCP command's variables.
            [t.saveProfile({ ...t.mcp, env: { ...t.mcp.env, FAKECAD_EXTRA: "1" } }), Effect.void],
            // Removing a profile takes its "Allow agents" with it; the person saves it again and
            // switches it on.
            [
              t.deleteProfile,
              t.saveProfile().pipe(Effect.andThen(t.switchAgents("fakecad", true))),
            ],
            [t.host.agents.sessionEnded(threadA, "session-a"), Effect.void],
          ] as const) {
            yield* t.callTool(a, "working", "inspect");
            const server = t.spawned().at(-1)!;
            yield* end;
            yield* server.exit;
            yield* after;
          }
          assert.strictEqual(t.starts().length, 4);
        }),
      ),
  );

  it.live("serves a profile as the live profiles have it: none once it is removed", () =>
    run(
      Effect.gen(function* () {
        const t = yield* programSetup();
        yield* t.startSession(a);
        yield* t.openFakecad();
        yield* t.deleteProfile;
        const gone = yield* t.callTool(a, "working", "inspect");
        assert.strictEqual(
          gone?.error.message,
          'This host has no hosted program profile "fakecad" with an MCP.',
        );
        assert.deepStrictEqual(t.starts(), []);
        // Added again, confirmed and allowed: served at once, with no restart.
        yield* t.saveProfile();
        yield* t.switchAgents("fakecad", true);
        const back = yield* t.callTool(a, "working", "inspect");
        assert.include(back?.result.content[0].text, '"tool":"inspect"');
        // An unconfirmed profile under that id is not served.
        yield* t.deleteProfile.pipe(Effect.andThen(t.agentDraft));
        const unconfirmed = yield* t.callTool(a, "working", "inspect");
        assert.include(unconfirmed?.error.message, "no hosted program profile");
      }),
    ),
  );

  it.live("starts nothing for a profile that changed while a call read its capture", () =>
    run(
      Effect.gen(function* () {
        const t = yield* programSetup();
        yield* t.startSession(a);
        yield* t.openFakecad();
        // The capture the person's save took is in, so the call below reads a fresh one: the
        // MCP was upgraded in place since.
        yield* t.ask(a, "working", { method: "tools/list" });
        NodeFS.appendFileSync(t.script, "\n// a newer build\n");
        // Its read-only list changes while the call reads that capture: the call sees the
        // change, not what it read.
        NodeFS.writeFileSync(t.hold, "");
        yield* Queue.clear(t.host.spawns);
        const calling = yield* t.callTool(a, "working", "draw").pipe(Effect.forkChild);
        yield* Queue.take(t.host.spawns).pipe(
          Effect.repeat({ until: (spawn) => spawn.command === t.script }),
        );
        yield* t.saveProfile({ ...t.mcp, readOnlyTools: ["inspect", "draw"] });
        NodeFS.rmSync(t.hold);
        const refused = yield* Fiber.join(calling);
        assert.include(refused?.error.message, "changed, or is no longer confirmed");
        assert.deepStrictEqual(t.starts(), []);
      }),
    ),
  );

  it.live("answers no discovery once agents are switched off for the profile", () =>
    run(
      Effect.gen(function* () {
        const t = yield* programSetup();
        yield* t.startSession(a);
        // The capture the person's save took is in; from here on nothing may run it again.
        yield* t.ask(a, "working", { method: "tools/list" });
        const before = t.runs().length;
        yield* t.switchAgents("fakecad", false);
        const [listed] = yield* t.ask(a, "working", { method: "tools/list" });
        assert.strictEqual(
          listed?.error.message,
          'The user switched off "Allow agents" for FakeCAD in Settings › Hosted programs.',
        );
        assert.strictEqual(t.runs().length, before, "no discovery runs for it");
      }),
    ),
  );

  it.live("refuses a tool taken off the read-only list for a session that started with it on", () =>
    run(
      Effect.gen(function* () {
        const t = yield* programSetup();
        yield* t.startSession(a, true, ["inspect", "draw"]);
        yield* t.openFakecad();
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

  it.live("holds the program's agent lock from a call's admission to its answer", () =>
    run(
      Effect.gen(function* () {
        const t = yield* programSetup();
        yield* t.startSession(a);
        yield* t.openFakecad();
        // A write and a read-only tool alike: held while the server has the call, let go once
        // it answers as usual.
        for (const tool of ["draw", "inspect"]) {
          NodeFS.writeFileSync(t.gate, "");
          const calling = yield* t.callTool(a, "working", tool).pipe(Effect.forkChild);
          yield* t.fakecadState((state) => state?.agentActing === true);
          NodeFS.rmSync(t.gate);
          const answer = yield* Fiber.join(calling);
          assert.include(answer?.result.content[0].text, `"tool":"${tool}"`);
          yield* t.fakecadState((state) => state?.agentActing === false);
        }
      }),
    ),
  );

  it.live("keeps the agent lock after a cancel until the server answers the cancelled call", () =>
    run(
      Effect.gen(function* () {
        const t = yield* programSetup();
        yield* t.startSession(a);
        yield* t.openFakecad();
        yield* startHanging(t, "hangAnswersCancel", "c1");
        yield* t.fakecadState((state) => state?.agentActing === true);
        yield* t.send(a, { method: "notifications/cancelled", params: { requestId: "c1" } });
        // The client has its answer; the program is the person's again once the server says
        // the call stopped.
        yield* t.fakecadState((state) => state?.agentActing === false);
        yield* t.callTool(a, "working", "inspect");
        assert.strictEqual(t.spawned().length, 1, "the server keeps running");
      }),
    ),
  );

  it.effect("stops a server that keeps running a cancelled call past the grace", () =>
    run(
      Effect.gen(function* () {
        const t = yield* programSetup({ testClock: true });
        yield* t.startSession(a);
        yield* t.openFakecad();
        yield* startHanging(t, "hang", "c2");
        yield* t.send(a, { method: "notifications/cancelled", params: { requestId: "c2" } });
        yield* TestClock.adjust("29 seconds");
        const still = yield* t.fakecadState(() => true);
        assert.strictEqual(still?.agentActing, true, "still running the tool");
        yield* TestClock.adjust("1 second");
        yield* t.spawned()[0]!.exit;
        yield* t.fakecadState((state) => state?.agentActing === false);
      }),
    ),
  );

  it.live("starts no discovery for a tool call while agents are switched off", () =>
    run(
      Effect.gen(function* () {
        const t = yield* programSetup();
        yield* t.startSession(a);
        yield* t.openFakecad();
        // The capture the person's save took is in; from here on nothing may run it again.
        yield* t.ask(a, "working", { method: "tools/list" });
        const before = t.runs().length;
        yield* t.switchAgents("fakecad", false);
        const refused = yield* t.callTool(a, "working", "inspect");
        assert.include(refused?.error.message, 'switched off "Allow agents" for FakeCAD');
        assert.strictEqual(t.runs().length, before);
      }),
    ),
  );

  it.live("refuses a write made read-only since the session started, until it restarts", () =>
    run(
      Effect.gen(function* () {
        const t = yield* programSetup();
        yield* t.saveProfile({ ...t.mcp, readOnlyTools: ["inspect", "draw"] });
        yield* t.startSession(a, true, ["inspect"]);
        yield* t.openFakecad();
        const refused = yield* t.callTool(a, "working", "draw");
        assert.include(refused?.error.message, "draw became one of FakeCAD's read-only tools");
      }),
    ),
  );
});
