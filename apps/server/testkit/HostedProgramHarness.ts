// oxlint-disable effecttsgo/node-builtin-import -- the stand-in tools are written and read synchronously.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  CommandId,
  type HostedProgramProfileId,
  MessageId,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderTurnId,
  type ThreadId,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import * as HostedBlenderAgents from "../src/hostedProgram/HostedBlenderAgents.ts";
import * as HostedBlenderSetup from "../src/hostedProgram/HostedBlenderSetup.ts";
import * as HostedProgram from "../src/hostedProgram/HostedProgram.ts";
import * as HostedProgramProfileConfirmations from "../src/hostedProgram/HostedProgramProfileConfirmations.ts";
import * as HostedProgramProfiles from "../src/hostedProgram/HostedProgramProfiles.ts";
import * as HostedProgramSetup from "../src/hostedProgram/HostedProgramSetup.ts";
import * as ProgramMcpProxy from "../src/hostedProgram/ProgramMcpProxy.ts";
import { AgentProfiles } from "../src/hostedProgram/profileRoute.ts";
import { CodexProviderCapabilities } from "../src/orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "../src/orchestration-v2/EffectWorker.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProjectService from "../src/project/ProjectService.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import { makeFakeBlenderHost, script, tempDir } from "./HostedBlenderHost.ts";
import { makeHostedProgramServices } from "./HostedProgramServices.ts";
import {
  makeMcpTestBaseLayer,
  makeScriptedProviderAdapter,
  type ScriptedStartedTurn,
} from "./McpToolkitSupport.ts";

/**
 * The display helper: Blender answers the control socket as T3's add-on does (refusing calls under
 * `$STANDIN_REFUSAL`), else one FakeCAD window that hides its cursor during a middle drag. Stdin
 * and markers live in `$STANDIN_DIR`: see `marker`. SIGUSR1 crashes Blender, leaving an autosave.
 */
const STAND_IN_HELPER = String.raw`
import json, os, signal, socket, struct, sys, threading, time
args = sys.argv[1:]
if args[:1] == ["probe"]:
    print(json.dumps({"encoder": "x264enc"}))
    sys.exit(0)
folder = os.environ["STANDIN_DIR"]
if os.path.exists(os.path.join(folder, "fail")):
    os.remove(os.path.join(folder, "fail"))
    sys.exit(1)
own = args[:args.index("--")] if "--" in args else []
tmp = os.path.join(own[own.index("--state-dir") + 1], "tmp") if "--state-dir" in own else folder
os.makedirs(tmp, exist_ok=True)
lock = threading.Lock()
PIXEL = bytes.fromhex(
    "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de"
    "0000000c4944415408d763f8cfc0000003010100c9fe92ef0000000049454e44ae426082")
def packet(kind, data):
    with lock:
        try:
            sys.stdout.buffer.write(struct.pack(">IB", len(data) + 1, kind) + data)
            sys.stdout.buffer.flush()
        except OSError:
            pass
def event(value):
    packet(1, json.dumps(value).encode())
def log(name, line):
    with open(os.path.join(folder, name), "a") as out:
        out.write(line if line.endswith("\n") else line + "\n")
crashed = [False]
def exited():
    # After a crash Blender has said how it went; the helper only goes.
    if not crashed[0]:
        event({"type": "exited", "process": "blender", "code": 0, "signal": None})
    os._exit(0)
blender = "--t3-control" in args
event({"type": "ready", "capture": "extImageCopyCapture", "target": "window",
       "encoder": "x264enc", "width": 1280, "height": 720, "cursorTracking": True})
if blender:
    event({"type": "windowCaptured", "title": "3D Viewport"})
    blend = next(arg for arg in args if arg.endswith(".blend"))
    listener = ["starting" if "--t3-mcp-listen" in args else "off"]
    # As the add-on does, each report names when it loaded the file, so T3 tells its own file from
    # one changed on disk since.
    shown = {"filepath": blend, "dirty": False, "loadedAt": time.time() * 1000}
    marker = os.path.join(folder, "state.json")
    if os.path.exists(marker):
        shown.update(json.load(open(marker)))
        if "agentListener" in shown:
            listener[0] = shown.pop("agentListener")
    # holdGrant: its listener never answers T3's grant, so it stays starting.
    hold_grant = shown.pop("holdGrant", False)
    def listen():
        # Blender Lab's listener on the port T3 gave it, bound before it is reported ready.
        mcp = socket.socket()
        mcp.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        mcp.bind(("127.0.0.1", int(args[args.index("--t3-mcp-port") + 1])))
        mcp.listen(8)
        return mcp
    def refuse_calls(mcp):
        # Answers in JSON, NUL-terminated, refusing every call as the add-on does for a file
        # changed on disk and not loaded yet.
        while True:
            client, _ = mcp.accept()
            received = b""
            while b"\0" not in received:
                chunk = client.recv(4096)
                if not chunk:
                    break
                received += chunk
            client.sendall(json.dumps({"status": "error", "message": os.environ["STANDIN_REFUSAL"]}).encode() + b"\0")
            client.close()
    def control():
        server = socket.socket(socket.AF_UNIX)
        server.bind(args[args.index("--t3-control") + 1])
        server.listen(1)
        connection, _ = server.accept()
        def state():
            connection.sendall((json.dumps({"type": "state", "filepath": shown["filepath"],
                                            "dirty": shown["dirty"], "loadedAt": shown["loadedAt"],
                                            "agentListener": listener[0]}) + "\n").encode())
        connected[0] = connection
        def later():
            # Each report the test asks for once Blender runs, such as another file opened.
            path = os.path.join(folder, "next-state.json")
            while True:
                while not os.path.exists(path):
                    time.sleep(0.05)
                shown.update(json.load(open(path)))
                os.remove(path)
                state()
        threading.Thread(target=later, daemon=True).start()
        state()
        for line in connection.makefile():
            log("control.log", line)
            command = json.loads(line)
            kind = command.get("type")
            if kind == "grantAgentListener" and listener[0] == "starting" and not hold_grant:
                if os.environ.get("STANDIN_REFUSAL"):
                    threading.Thread(target=refuse_calls, args=(listen(),), daemon=True).start()
                listener[0] = "ready"
                state()
            if kind == "stopAgentListener":
                # As the add-on does: access ends, Blender stays open.
                listener[0] = "off"
                state()
            if kind in ("quit", "quitIfClean"):
                connection.sendall((json.dumps({"type": "quitting", "filepath": shown["filepath"],
                                                "dirty": shown["dirty"],
                                                "id": command.get("id")}) + "\n").encode())
                if kind == "quit" and not command.get("save"):
                    open(os.path.join(tmp, "quit.blend"), "w").write("quit copy")
                exited()
    open(os.path.join(folder, "pid-%s" % os.path.basename(blend)), "w").write(str(os.getpid()))
    connected = [None]
    def crash():
        # Blender dies: its autosave of the file it has open stays, as Blender names it, unless
        # it died before its first ("autosaved": false in state).
        stem = os.path.basename(shown["filepath"])[:-len(".blend")] if shown["filepath"] else ""
        if shown.get("autosaved", True):
            open(os.path.join(tmp, ("%s_4242_autosave.blend" % stem) if stem else "4242_autosave.blend"), "w").write("autosave")
        if connected[0] is not None:
            try:
                connected[0].shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
        crashed[0] = True
        event({"type": "exited", "process": "blender", "code": None, "signal": 11})
    signal.signal(signal.SIGUSR1, lambda *_args: threading.Thread(target=crash).start())
    threading.Thread(target=control, daemon=True).start()
else:
    opened = next((arg for arg in args if arg.endswith(".fcad")), "Untitled")
    title = os.path.basename(opened)[:-len(".fcad")] + " - FakeCAD"
    event({"type": "windowCaptured", "title": title})
    event({"type": "windows", "windows": [{"id": 1, "title": title, "appId": "fakecad",
                                           "parent": None, "main": True}]})
opened_file = os.path.basename(blend if blender else opened)
for line in sys.stdin:
    log("commands.log", line)
    log("commands-%s.log" % opened_file, line)
    command = json.loads(line)
    kind = command.get("type")
    if kind == "keyframe":
        # A SEMU header (magic, version, flags, pts) and one byte of "access unit".
        packet(2, struct.pack(">IBBHQ", 0x53454D55, 1, 1, 0, 0) + b"\x00")
    # A middle-drag orbit: the program hides its cursor while the button is down, which tells a
    # viewer the helper has every command sent before it.
    if kind == "pointerButton" and command.get("button") == 274:
        event({"type": "cursorLeave"} if command["pressed"] else {"type": "cursorEnter", "x": 1, "y": 2})
    if kind == "close":
        event({"type": "closing", "id": command.get("id"), "window": 1})
        exited()
    if kind == "captureFrame":
        with open(command["path"], "wb") as out:
            out.write(PIXEL)
        event({"type": "frameCaptured", "path": command["path"], "width": 1, "height": 1})
    if kind == "quit":
        exited()
exited()
`;

/** Blender Lab's server as far as setup's check reads it: its initialize and tools/list answers. */
const BLENDER_LAB = String.raw`import json, sys
def main():
    for line in sys.stdin:
        message = json.loads(line)
        result = None
        if message.get("method") == "initialize":
            result = {"protocolVersion": message["params"]["protocolVersion"], "capabilities": {"tools": {}},
                      "serverInfo": {"name": "blender-mcp", "version": "1.30.0"}}
        elif message.get("method") == "tools/list":
            result = {"tools": [{"name": "get_objects_summary", "inputSchema": {"type": "object"}}]}
        if result is not None:
            print(json.dumps({"jsonrpc": "2.0", "id": message["id"], "result": result}), flush=True)
    return 0
`;

const python = () =>
  NodeChildProcess.execFileSync("sh", ["-c", "command -v python3"], { encoding: "utf8" }).trim();

/**
 * Blender Lab's console script beside its environment's metadata, which setup reads its build
 * from, running `source` as its `blmcp` module; `folder` holds the module.
 */
export const installBlenderLab = (dir: string, source = BLENDER_LAB) => {
  const bin = NodePath.join(dir, "blender-lab", "bin");
  const distInfo = NodePath.join(dir, "blender-lab", "lib", "python3.12", "site-packages");
  NodeFS.mkdirSync(bin, { recursive: true });
  NodeFS.mkdirSync(NodePath.join(distInfo, "blender_mcp-1.0.3.dist-info"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(distInfo, "blender_mcp-1.0.3.dist-info", "METADATA"),
    "Name: blender-mcp\nVersion: 1.0.3\n",
  );
  NodeFS.writeFileSync(NodePath.join(bin, "blmcp.py"), source);
  const command = NodePath.join(bin, "blender-mcp");
  NodeFS.writeFileSync(
    command,
    `#!${python()}\nimport sys\nfrom blmcp import main\nif __name__ == "__main__":\n    sys.exit(main())\n`,
    { mode: 0o755 },
  );
  return { command, folder: bin };
};

export interface HostedProgramHostOptions {
  /** Profiles whose "Allow agents" is on; Blender's by default. */
  readonly allowAgents?: ReadonlyArray<HostedProgramProfileId>;
  /** Blender Lab's `blender-mcp` as setup finds it: its path, or a Blender Lab 1.0.3 installed here. */
  readonly blenderMcp?: string | { readonly install: "blenderLab" };
  /** More of the server's own environment, which reaches every program it starts. */
  readonly env?: Readonly<Record<string, string>>;
  /** Threads' turns run on a scripted Codex once a person writes, as `startTurn` has them do. */
  readonly turns?: boolean;
}

/** A process the host started, as the spawner was asked for it. */
export interface HostSpawn {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, unknown>>;
  readonly exit: Effect.Effect<Exit.Exit<unknown, unknown>>;
}

/**
 * A Linux host where hosted programs are set up, with one project and thread on a temp folder:
 * the server's own hosted program, setup, agents and thread services over SQLite, where only the
 * host's programs are stand-ins (labwc, GStreamer, Blender, FakeCAD and the helper).
 */
export const makeHostedProgramHost = Effect.fn("HostedProgramHarness.makeHostedProgramHost")(
  function* (threadId: ThreadId, options: HostedProgramHostOptions = {}) {
    const dir = yield* tempDir("t3-hosted-host-");
    // Hosted Blender's setup host: Blender 5.0.1, labwc and GStreamer on its PATH, and its own
    // `/etc` and `/dev`, so setup never reads this machine's.
    const { bin, blender, root } = makeFakeBlenderHost(dir);
    const workspace = NodePath.join(dir, "workspace");
    const standIn = NodePath.join(dir, "stand-in");
    for (const folder of [workspace, standIn]) NodeFS.mkdirSync(folder, { recursive: true });
    script(NodePath.join(bin, "fakecad"), "exit 1");
    // The helper runs programs here, so it is this host's own rather than setup's probe-only one.
    const helper = NodePath.join(dir, "stand-in-helper");
    NodeFS.writeFileSync(helper, `#!${python()}\n${STAND_IN_HELPER}`, { mode: 0o755 });
    for (const [name, contents] of [
      ["cube.blend", ""],
      ["other.blend", ""],
      ["scene.blend", ""],
      ["drawing.fcad", "drawing\n"],
      ["master.fcad", "master\n"],
    ] as const) {
      NodeFS.writeFileSync(NodePath.join(workspace, name), contents);
    }
    const environment: Record<string, string> = {
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: dir,
      XDG_RUNTIME_DIR: NodePath.join(dir, "run"),
      T3CODE_HIDDEN_DISPLAY_PATH: helper,
      STANDIN_DIR: standIn,
      ...options.env,
    };
    NodeFS.mkdirSync(NodePath.join(dir, "run"), { mode: 0o700 });
    const allowAgents = options.allowAgents ?? ["blender"];
    const blenderMcp =
      typeof options.blenderMcp === "object" ? installBlenderLab(dir).command : options.blenderMcp;
    const codex = ProviderDriverKind.make("codex");
    const turns: Array<ScriptedStartedTurn> = [];
    const provider =
      options.turns === true
        ? makeScriptedProviderAdapter({
            instanceId: ProviderInstanceId.make("codex"),
            driver: codex,
            model: "gpt-5",
            cwd: workspace,
            capabilities: CodexProviderCapabilities,
            turns,
          })
        : undefined;
    const base = makeMcpTestBaseLayer({
      baseDir: dir,
      prefix: "t3-hosted-host-state-",
      ...(provider === undefined
        ? {}
        : { adapterRegistry: ProviderAdapterRegistry.layerSingle(provider) }),
      settings: {
        blenderPath: blender,
        hostedPrograms: {
          enabled: true,
          programs: Object.fromEntries(
            [...new Set(["blender", ...allowAgents])].map((id) => [
              id,
              {
                allowAgents: allowAgents.includes(id),
                ...(id === "blender" && blenderMcp !== undefined ? { mcpPath: blenderMcp } : {}),
              },
            ]),
          ),
        },
      },
    });
    const spawned: Array<HostSpawn> = [];
    const spawns = yield* Queue.unbounded<HostSpawn>();
    // The machine's own spawner, noting each process as it starts.
    const recording = Layer.effect(
      ChildProcessSpawner.ChildProcessSpawner,
      Effect.map(ChildProcessSpawner.ChildProcessSpawner, (real) =>
        ChildProcessSpawner.make((command) =>
          real.spawn(command).pipe(
            Effect.tap((handle) =>
              Effect.sync(() => {
                if (command._tag !== "StandardCommand") return;
                const spawn = {
                  command: command.command,
                  args: command.args.map(String),
                  env: command.options.env ?? {},
                  exit: Effect.exit(handle.exitCode),
                };
                spawned.push(spawn);
                Queue.offerUnsafe(spawns, spawn);
              }),
            ),
          ),
        ),
      ),
    ).pipe(Layer.provide(NodeServices.layer));
    // Setup's readiness reaches the agents service from beside it, as the server wires it; a
    // person's profile saves are the RPC layer's, as in `server.ts`.
    const layer = Layer.mergeAll(
      HostedBlenderAgents.layerFollowSetup,
      HostedProgramProfileConfirmations.layer.pipe(Layer.provideMerge(HostedProgramSetup.layer)),
    ).pipe(
      Layer.provideMerge(makeHostedProgramServices({ systemRoot: root })),
      Layer.provideMerge(McpProviderSessions.layer),
      Layer.provideMerge(recording),
      Layer.provideMerge(base),
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.succeed(HostProcess.Environment, environment),
          Layer.succeed(HostProcess.HomeDirectory, dir),
          Layer.succeed(HostProcess.Platform, "linux"),
        ),
      ),
    );
    // Its own scope, so a test can stop the server as T3 stops, before the test ends.
    const serverScope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(serverScope, Exit.void));
    const context = yield* Layer.buildWithScope(layer, serverScope);
    const projectId = ProjectId.make("project-hosted-host");
    yield* Context.get(context, ProjectService.ProjectService).create({
      commandId: CommandId.make("command:hosted-host:project"),
      projectId,
      title: "Hosted host",
      workspaceRoot: workspace,
    });
    const orchestrator = Context.get(context, Orchestrator.OrchestratorV2);
    /** Another of the project's threads, in its workspace. */
    const createThread = (id: ThreadId) =>
      orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`command:hosted-host:${id}`),
        threadId: id,
        projectId,
        title: id,
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
    yield* createThread(threadId);
    const eventSink = Context.get(context, EventSink.EventSinkV2);
    let written = 0;
    /** A person writes in the thread and its turn is running, as while its agent calls a tool. */
    const nextEvent = (matches: (event: OrchestrationV2DomainEvent) => boolean) =>
      eventSink.latestSequence().pipe(
        Effect.flatMap((afterSequence) =>
          eventSink.stream({ afterSequence }).pipe(
            Stream.filter(({ event }) => matches(event)),
            Stream.runHead,
            Effect.forkChild,
          ),
        ),
      );
    const worker = Context.get(context, EffectWorker.OrchestrationEffectWorkerV2);
    const startTurn = (id: ThreadId) =>
      Effect.gen(function* () {
        const n = ++written;
        const running = yield* nextEvent(
          (event) =>
            event.threadId === id &&
            event.type === "provider-turn.updated" &&
            event.payload.status === "running",
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`command:hosted-host:turn:${n}`),
          threadId: id,
          messageId: MessageId.make(`message:hosted-host:turn:${n}`),
          text: "Go ahead.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(running);
      });
    /** The provider ends the thread's latest turn, and T3 has handled its end. */
    const finishTurn = (id: ThreadId) =>
      Effect.gen(function* () {
        const started = turns.findLast((entry) => entry.turn.threadId === id);
        if (started === undefined) return yield* Effect.die(`no turn of ${id} to finish`);
        const { turn, events } = started;
        const ended = yield* nextEvent(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === turn.runId &&
            event.payload.status === "completed",
        );
        const now = yield* DateTime.now;
        const providerTurn = {
          id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
          providerThreadId: turn.providerThread.id,
          nodeId: turn.rootNodeId,
          runAttemptId: turn.attemptId,
          nativeTurnRef: null,
          ordinal: turn.providerTurnOrdinal,
          status: "completed",
          startedAt: now,
          completedAt: now,
        } as const;
        yield* Queue.offerAll(events, [
          { type: "provider_turn.updated", driver: codex, providerTurn },
          {
            type: "turn.terminal",
            driver: codex,
            providerThreadId: providerTurn.providerThreadId,
            providerTurnId: providerTurn.id,
            runOrdinal: turn.runOrdinal,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          },
        ]);
        yield* Fiber.join(ended);
        yield* worker.drain();
      });
    const read = (name: string) => {
      const file = NodePath.join(standIn, name);
      return NodeFS.existsSync(file)
        ? NodeFS.readFileSync(file, "utf8")
            .split("\n")
            .filter((line) => line.length > 0)
        : [];
    };
    return {
      /**
       * Runs `effect` as the server's own fibers do, with its environment: a profile's `find`
       * resolves against the caller's.
       */
      asServer: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.provideService(effect, HostProcess.Environment, environment),
      workspace,
      blender,
      service: Context.get(context, HostedProgram.HostedProgram),
      setup: Context.get(context, HostedBlenderSetup.HostedBlenderSetup),
      agents: Context.get(context, HostedBlenderAgents.HostedBlenderAgents),
      proxy: Context.get(context, ProgramMcpProxy.ProgramMcpProxy),
      /** Stops the server's services, as T3 stopping does. */
      shutdown: Scope.close(serverScope, Exit.void),
      sessions: Context.get(context, McpProviderSessions.McpProviderSessions),
      settings: Context.get(context, ServerSettings.ServerSettingsService),
      /** The profiles agents see, as Settings' profiles feed them. */
      agentProfiles: Context.get(context, AgentProfiles),
      programProfiles: Context.get(context, HostedProgramProfiles.HostedProgramProfiles),
      /** A person's profile saves and confirmations. */
      confirmations: Context.get(
        context,
        HostedProgramProfileConfirmations.HostedProgramProfileConfirmations,
      ),
      orchestrator,
      createThread,
      startTurn,
      finishTurn,
      /** The whole server's services, for a layer built over them, such as the MCP tools. */
      context,
      standIn,
      /**
       * Drops a marker the stand-in helper polls for (`fail`, `state.json`, `next-state.json`),
       * written beside it and renamed into place, so the helper never reads it half written.
       */
      marker: (name: "fail" | "state.json" | "next-state.json", value: object = {}) => {
        const file = NodePath.join(standIn, name);
        NodeFS.writeFileSync(`${file}.part`, JSON.stringify(value));
        NodeFS.renameSync(`${file}.part`, file);
      },
      /** Every process the host started, oldest first; `spawns` has each as it starts. */
      spawned,
      spawns,
      /** Every command the helpers got on stdin, in order; only that program's, given its file. */
      helperCommands: (file?: string) =>
        read(file === undefined ? "commands.log" : `commands-${file}.log`).map(
          (line) => JSON.parse(line) as Record<string, unknown>,
        ),
    };
  },
);
