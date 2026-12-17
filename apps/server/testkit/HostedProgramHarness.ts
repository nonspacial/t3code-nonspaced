// oxlint-disable effecttsgo/node-builtin-import -- the stand-in tools are written and read synchronously.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  CommandId,
  type HostedProgramProfileId,
  ProjectId,
  ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import { ChildProcessSpawner } from "effect/process";

import * as DesktopBlender from "../src/hostedProgram/DesktopBlender.ts";
import * as HostedBlenderAgents from "../src/hostedProgram/HostedBlenderAgents.ts";
import * as HostedBlenderSetup from "../src/hostedProgram/HostedBlenderSetup.ts";
import * as HostedProgram from "../src/hostedProgram/HostedProgram.ts";
import * as HostedProgramProfileConfirmations from "../src/hostedProgram/HostedProgramProfileConfirmations.ts";
import * as HostedProgramProfiles from "../src/hostedProgram/HostedProgramProfiles.ts";
import * as HostedProgramSetup from "../src/hostedProgram/HostedProgramSetup.ts";
import * as ProgramMcpProxy from "../src/hostedProgram/ProgramMcpProxy.ts";
import { AgentProfiles } from "../src/hostedProgram/profileRoute.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProjectService from "../src/project/ProjectService.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import { makeFakeBlenderHost, script, tempDir } from "./HostedBlenderHost.ts";
import { makeHostedProgramServices } from "./HostedProgramServices.ts";
import { makeMcpTestBaseLayer } from "./McpToolkitSupport.ts";

/**
 * The hidden display helper and its program: Blender answers the control socket as T3's add-on
 * does, any other program shows one FakeCAD window. Each stdin command goes to `commands.log`
 * in `$STANDIN_DIR`, and to `commands-<file>.log` for the file it opened; a middle button hides the cursor while down, `$STANDIN_REFUSAL` makes
 * Blender's agent listener refuse every call.
 */
const STAND_IN_HELPER = String.raw`
import json, os, socket, struct, sys, threading
args = sys.argv[1:]
if args[:1] == ["probe"]:
    print(json.dumps({"encoder": "x264enc"}))
    sys.exit(0)
folder = os.environ["STANDIN_DIR"]
lock = threading.Lock()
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
def exited():
    event({"type": "exited", "process": "blender", "code": 0, "signal": None})
    os._exit(0)
blender = "--t3-control" in args
event({"type": "ready", "capture": "extImageCopyCapture", "target": "window",
       "encoder": "x264enc", "width": 1280, "height": 720, "cursorTracking": True})
if blender:
    event({"type": "windowCaptured", "title": "3D Viewport"})
    blend = next(arg for arg in args if arg.endswith(".blend"))
    listener = ["starting" if "--t3-mcp-listen" in args else "off"]
    def refuse_calls():
        # Blender Lab's listener on the port T3 gave it (JSON, NUL-terminated), refusing every
        # call as the add-on does for a file changed on disk and not loaded yet.
        mcp = socket.socket()
        mcp.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        mcp.bind(("127.0.0.1", int(args[args.index("--t3-mcp-port") + 1])))
        mcp.listen(8)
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
            connection.sendall((json.dumps({"type": "state", "filepath": blend, "dirty": False,
                                            "agentListener": listener[0]}) + "\n").encode())
        state()
        for line in connection.makefile():
            command = json.loads(line)
            kind = command.get("type")
            if kind == "grantAgentListener" and listener[0] == "starting":
                if os.environ.get("STANDIN_REFUSAL"):
                    threading.Thread(target=refuse_calls, daemon=True).start()
                listener[0] = "ready"
                state()
            if kind == "stopAgentListener":
                # As the add-on does: access ends, Blender stays open.
                listener[0] = "off"
                state()
            if kind in ("quit", "quitIfClean"):
                connection.sendall((json.dumps({"type": "quitting", "filepath": blend, "dirty": False,
                                                "id": command.get("id")}) + "\n").encode())
                exited()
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
    if kind == "quit":
        exited()
exited()
`;

const python = NodeChildProcess.execFileSync("sh", ["-c", "command -v python3"], {
  encoding: "utf8",
}).trim();

export interface HostedProgramHostOptions {
  /** Profiles whose "Allow agents" is on; Blender's by default. */
  readonly allowAgents?: ReadonlyArray<HostedProgramProfileId>;
  /** Blender Lab's `blender-mcp` as setup finds it, by its path; none by default. */
  readonly blenderMcp?: string;
  /** More of the server's own environment, which reaches every program it starts. */
  readonly env?: Readonly<Record<string, string>>;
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
    NodeFS.writeFileSync(helper, `#!${python}\n${STAND_IN_HELPER}`, { mode: 0o755 });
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
    const base = makeMcpTestBaseLayer({
      baseDir: dir,
      prefix: "t3-hosted-host-state-",
      settings: {
        blenderPath: blender,
        hostedPrograms: {
          enabled: true,
          programs: Object.fromEntries(
            [...new Set(["blender", ...allowAgents])].map((id) => [
              id,
              {
                allowAgents: allowAgents.includes(id),
                ...(id === "blender" && options.blenderMcp !== undefined
                  ? { mcpPath: options.blenderMcp }
                  : {}),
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
    // No desktop Blender runs on this host: its add-on's port is one nothing listens on.
    const desktopBlender = Layer.effect(
      DesktopBlender.DesktopBlender,
      Effect.gen(function* () {
        const net = yield* NetService.NetService;
        const fileSystem = yield* FileSystem.FileSystem;
        return DesktopBlender.make({
          port: yield* net.reserveLoopbackPort().pipe(Effect.orDie),
          desktopBlenderRunning: Effect.succeed(false),
          processAlive: () => Effect.succeed(false),
          saveToken: fileSystem.makeTempDirectoryScoped({ prefix: "t3-move-" }).pipe(
            Effect.map((folder) => ({
              path: `${folder}/saved`,
              written: fileSystem.exists(`${folder}/saved`).pipe(Effect.orElseSucceed(() => false)),
            })),
            Effect.orDie,
          ),
        });
      }),
    ).pipe(Layer.provide(Layer.mergeAll(NetService.layer, NodeServices.layer)));
    // Setup's readiness reaches the agents service from beside it, as the server wires it; a
    // person's profile saves are the RPC layer's, as in `server.ts`.
    const layer = Layer.mergeAll(
      HostedBlenderAgents.layerFollowSetup,
      HostedProgramProfileConfirmations.layer.pipe(Layer.provideMerge(HostedProgramSetup.layer)),
    ).pipe(
      Layer.provideMerge(makeHostedProgramServices({ desktopBlender, systemRoot: root })),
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
