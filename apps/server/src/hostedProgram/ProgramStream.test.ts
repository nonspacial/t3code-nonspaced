import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { HOSTED_BLENDER_STREAM_STOPPED_CLOSE_CODE } from "@t3tools/contracts/hostedBlender";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";

import { makeHostedProgramHost } from "../../testkit/HostedProgramHarness.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as HostedProgram from "./HostedProgram.ts";
import { routeLayer } from "./ProgramStream.ts";

const threadId = ThreadId.make("thread-program-stream");
const platformLayer = NodeHttpPlatform.layer.pipe(Layer.provideMerge(NodeServices.layer));

// The server's own auth over an in-memory database: each socket carries a real media ticket.
const layerAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-program-stream-test-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

type Message = Record<string, unknown> & { readonly type: string };

interface Viewer {
  readonly socket: WebSocket;
  readonly opened: Effect.Effect<void>;
  readonly closed: Effect.Effect<number>;
  readonly send: (message: Record<string, unknown>) => Effect.Effect<void>;
  /** The next message of `type` the server sent, skipping frames and other messages. */
  readonly next: (type: string) => Effect.Effect<Message>;
}

/** The stream route over a host's real hosted programs, and sockets to it with real tickets. */
const streamServer = Effect.fn(function* (service: HostedProgram.HostedProgram["Service"]) {
  const services = yield* Layer.build(
    HttpRouter.serve(
      routeLayer.pipe(
        Layer.provide(Layer.succeed(HostedProgram.HostedProgram, service)),
        Layer.provide(platformLayer),
      ),
      { disableListenLog: true },
    ).pipe(Layer.provideMerge(NodeHttpServer.layerTest), Layer.provideMerge(layerAuth)),
  );
  const server = Context.get(services, HttpServer.HttpServer);
  const auth = Context.get(services, EnvironmentAuth.EnvironmentAuth);
  const origin = HttpServer.formatAddress(server.address).replace(/^http/, "ws");
  return Effect.fn(function* (
    scopes: ReadonlyArray<AuthEnvironmentScope>,
    route = "/api/hosted-program-stream/blender",
    query = "",
  ) {
    const session = yield* auth.issueSession({ scopes });
    const { ticket } = yield* auth.issueWebSocketTicket(session, { use: "media" });
    const messages = yield* Queue.unbounded<Message>();
    const opened = yield* Deferred.make<void>();
    const closed = yield* Deferred.make<number>();
    const socket = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const socket = new WebSocket(
          `${origin}${route}/ws?threadId=${threadId}&wsTicket=${encodeURIComponent(Redacted.value(ticket))}${query}`,
        );
        socket.binaryType = "arraybuffer";
        socket.addEventListener("open", () => Deferred.doneUnsafe(opened, Effect.void));
        socket.addEventListener("close", (event) =>
          Deferred.doneUnsafe(closed, Effect.succeed(event.code)),
        );
        socket.addEventListener("message", (event) => {
          if (typeof event.data === "string") Queue.offerUnsafe(messages, JSON.parse(event.data));
        });
        return socket;
      }),
      (socket) => Effect.sync(() => socket.close()),
    );
    const next = (type: string): Effect.Effect<Message> =>
      Queue.take(messages).pipe(
        Effect.filterOrElse(
          (message) => message.type === type,
          () => next(type),
        ),
      );
    return {
      socket,
      opened: Deferred.await(opened),
      closed: Deferred.await(closed),
      send: (message) =>
        Deferred.await(opened).pipe(
          Effect.andThen(Effect.sync(() => socket.send(JSON.stringify(message)))),
        ),
      next,
    } satisfies Viewer;
  });
});

/**
 * The real service with each viewer's `input`, `ack` and `setVisible` watched: every message
 * handed to them, as it is handed, and the most handled at once. Each takes a moment, as input
 * does while the helper's stdin is full. Each attach is noted as it is asked for.
 */
const watchingInput = Effect.fn(function* (service: HostedProgram.HostedProgram["Service"]) {
  const inputs = yield* Queue.unbounded<unknown>();
  const handled: Array<unknown> = [];
  const attaches: Array<readonly [string, string | undefined, string | undefined]> = [];
  let running = 0;
  let mostAtOnce = 0;
  const watch = <A, E>(message: unknown, handle: Effect.Effect<A, E>) =>
    Effect.suspend(() => {
      running += 1;
      mostAtOnce = Math.max(mostAtOnce, running);
      handled.push(message);
      Queue.offerUnsafe(inputs, message);
      return Effect.yieldNow.pipe(
        Effect.andThen(Effect.yieldNow),
        Effect.andThen(handle),
        Effect.ensuring(Effect.sync(() => (running -= 1))),
      );
    });
  const watched: HostedProgram.HostedProgram["Service"] = {
    ...service,
    attachViewer: (id, options) =>
      Effect.suspend(() => {
        attaches.push([id, options.role, options.profile]);
        return service.attachViewer(id, options);
      }).pipe(
        Effect.map((attached) =>
          attached._tag !== "attached"
            ? attached
            : {
                ...attached,
                viewer: {
                  ...attached.viewer,
                  input: (message) => watch(message, attached.viewer.input(message)),
                  ack: watch({ type: "ack" }, attached.viewer.ack),
                  setVisible: (visible) =>
                    watch({ type: "visibility", visible }, attached.viewer.setVisible(visible)),
                },
              },
        ),
      ),
  };
  return {
    service: watched,
    /** Every message handed to a viewer's input, ack or visibility, in order. */
    handled: () => handled,
    /** The next message handed to a viewer's input, ack or visibility. */
    nextInput: Queue.take(inputs),
    mostAtOnce: () => mostAtOnce,
    /** Each attach asked for: its thread, role and profile. */
    attaches,
  };
});

/**
 * A host running the thread's hosted Blender, and the stream route serving it. Under a test
 * clock, the host and its Blender still run on real time; only the route's own waits don't.
 */
const runningBlender = Effect.fn(function* (options?: {
  readonly testClock?: boolean;
  readonly watchInput?: boolean;
}) {
  const start = Effect.gen(function* () {
    const host = yield* makeHostedProgramHost(threadId);
    yield* host.service.open({ threadId, relativePath: "cube.blend", workingCopy: false });
    yield* host.service.threadState(threadId).pipe(
      Stream.filter((state) => state.status === "running"),
      Stream.runHead,
    );
    return host;
  });
  const host = yield* options?.testClock === true ? TestClock.withLive(start) : start;
  const watched = yield* watchingInput(host.service);
  const connect = yield* streamServer(
    options?.watchInput === true ? watched.service : host.service,
  );
  return { ...host, connect, watched };
});

/** Once the helper has every command `viewer` sent before it: the stand-in hides its cursor. */
const syncPoint = (viewer: Viewer) =>
  Effect.gen(function* () {
    yield* viewer.send({ type: "button", button: 274, pressed: true });
    yield* viewer.next("cursor");
    yield* viewer.send({ type: "button", button: 274, pressed: false });
    yield* viewer.next("cursor");
  });

/** Takes control for `viewer`, reporting the first word it hears as it does. */
const takeControl = (viewer: Viewer) =>
  Effect.gen(function* () {
    expect((yield* viewer.next("control")).controller).toBe("unclaimed");
    yield* viewer.send({ type: "takeControl", takeOver: false });
    expect((yield* viewer.next("control")).controller).toBe("you");
  });

/** The viewer's link as the server has it: answering a ping, or closed. */
const liveness = (viewer: Viewer) =>
  viewer
    .send({ type: "ping" })
    .pipe(
      Effect.andThen(
        Effect.raceFirst(
          viewer.next("pong").pipe(Effect.as("answers")),
          viewer.closed.pipe(Effect.as("closed")),
        ),
      ),
    );

it.live("serves each profile's program on its own route, and only Blender on the old route", () =>
  Effect.gen(function* () {
    const { service, helperCommands } = yield* makeHostedProgramHost(threadId);
    const watched = yield* watchingInput(service);
    const connect = yield* streamServer(watched.service);
    // Nothing runs in the thread yet: Blender's route closes with the stopped code.
    const none = yield* connect([AuthOrchestrationReadScope]);
    expect(yield* none.closed).toBe(HOSTED_BLENDER_STREAM_STOPPED_CLOSE_CODE);
    yield* service.open({ threadId, relativePath: "cube.blend", workingCopy: false });
    yield* service.threadState(threadId).pipe(
      Stream.filter((state) => state.status === "running"),
      Stream.runHead,
    );
    // The thread's master too, which only a viewer asking for it reaches.
    yield* service.openMaster({ threadId, relativePath: "scene.blend" });
    yield* service.masterState(threadId).pipe(
      Stream.filter((state) => state.status === "running"),
      Stream.runHead,
    );
    const operate = [AuthOrchestrationReadScope, AuthTerminalOperateScope] as const;
    // Blender's own route shows its working Blender, and its master only when asked for.
    for (const [query, file, code] of [
      ["", "cube.blend", 30],
      ["&role=master", "scene.blend", 31],
    ] as const) {
      const viewer = yield* connect(operate, "/api/hosted-program-stream/blender", query);
      yield* takeControl(viewer);
      yield* viewer.send({ type: "key", code, pressed: true });
      yield* syncPoint(viewer);
      yield* viewer.send({ type: "releaseControl" });
      expect(
        helperCommands(file).filter((command) => command.type === "key" && command.pressed),
        file,
      ).toEqual([{ type: "key", code, pressed: true }]);
    }
    // So does the route apps from before hosted programs use: the working Blender.
    const old = yield* connect(operate, "/api/hosted-blender-stream");
    yield* takeControl(old);
    yield* old.send({ type: "key", code: 32, pressed: true });
    yield* syncPoint(old);
    expect(
      helperCommands("cube.blend").filter((command) => command.type === "key" && command.pressed),
    ).toEqual([
      { type: "key", code: 30, pressed: true },
      { type: "key", code: 32, pressed: true },
    ]);
    // Another profile's route shows only that program, which this thread doesn't run.
    const freecad = yield* connect(
      [AuthOrchestrationReadScope],
      "/api/hosted-program-stream/freecad",
    );
    expect(yield* freecad.closed).toBe(HOSTED_BLENDER_STREAM_STOPPED_CLOSE_CODE);
    expect(watched.attaches).toEqual([
      [threadId, "working", "blender"],
      [threadId, "working", "blender"],
      [threadId, "master", "blender"],
      [threadId, "working", "blender"],
      [threadId, "working", "freecad"],
    ]);
    for (const unknown of [
      "/api/hosted-program-stream",
      "/api/hosted-program-stream/blender/more",
      "/api/hosted-program-stream/Krita",
    ]) {
      const viewer = yield* connect([AuthOrchestrationReadScope], unknown);
      expect(yield* viewer.closed, unknown).not.toBe(HOSTED_BLENDER_STREAM_STOPPED_CLOSE_CODE);
    }
    expect(watched.attaches, "attached for a route no program has").toHaveLength(5);
  }).pipe(Effect.scoped),
);

it.live("refuses sessions that can't read threads", () =>
  Effect.gen(function* () {
    const { connect, watched } = yield* runningBlender({ watchInput: true });
    const refused = yield* connect([AuthTerminalReadScope]);
    expect(yield* refused.closed).not.toBe(HOSTED_BLENDER_STREAM_STOPPED_CLOSE_CODE);
    expect(watched.attaches).toEqual([]);
  }).pipe(Effect.scoped),
);

it.live("lets only a session that can operate terminals take control and send input", () =>
  Effect.gen(function* () {
    const { connect, helperCommands } = yield* runningBlender();
    const watcher = yield* connect([AuthOrchestrationReadScope]);
    expect(yield* watcher.next("control")).toMatchObject({ canOperate: false });
    const operator = yield* connect([AuthOrchestrationReadScope, AuthTerminalOperateScope]);
    expect(yield* operator.next("control")).toMatchObject({
      canOperate: true,
      controller: "unclaimed",
    });
    // A watch-only session's take over moves nothing: its pong says the server has handled it.
    yield* watcher.send({ type: "takeControl", takeOver: true });
    yield* watcher.send({ type: "ping" });
    yield* watcher.next("pong");
    yield* operator.send({ type: "takeControl", takeOver: false });
    expect((yield* operator.next("control")).controller).toBe("you");
    // Out of range and unknown input never reaches the program.
    yield* operator.send({ type: "key", code: 99_999, pressed: true });
    yield* operator.send({ type: "keymap", layout: "us;rm", variant: "" });
    yield* operator.send({ type: "key", code: 30, pressed: true });
    yield* syncPoint(operator);
    expect(
      helperCommands().filter((command) => command.type === "key" || command.type === "keymap"),
    ).toEqual([{ type: "key", code: 30, pressed: true }]);
    // Letting go reaches the program's viewers: control is anyone's again.
    yield* operator.send({ type: "releaseControl" });
    expect((yield* operator.next("control")).controller).toBe("unclaimed");
  }).pipe(Effect.scoped),
);

it.live("passes visibility on, and handles a viewer's messages one at a time", () =>
  Effect.gen(function* () {
    const { connect, helperCommands, watched } = yield* runningBlender({ watchInput: true });
    const viewer = yield* connect([AuthOrchestrationReadScope, AuthTerminalOperateScope]);
    yield* takeControl(viewer);
    yield* viewer.send({ type: "visibility", visible: false });
    for (let code = 1; code <= 100; code++) {
      yield* viewer.send({ type: "key", code, pressed: true });
      yield* viewer.send({ type: "key", code, pressed: false });
      yield* viewer.send({ type: "ack" });
    }
    yield* viewer.send({ type: "visibility", visible: true });
    yield* syncPoint(viewer);
    // A flood of input waits on the socket: never two messages in the service at once, and each
    // reaches it in the order sent, every ack included, which frees the viewer's frame window.
    expect(watched.mostAtOnce()).toBe(1);
    expect(watched.handled().slice(1, 303)).toEqual([
      { type: "visibility", visible: false },
      ...Array.from({ length: 100 }, (_, index) => [
        { type: "key", code: index + 1, pressed: true },
        { type: "key", code: index + 1, pressed: false },
        { type: "ack" },
      ]).flat(),
      { type: "visibility", visible: true },
    ]);
    const commands = helperCommands().filter((command) =>
      ["key", "pause", "resume"].includes(command.type as string),
    );
    // The only viewer hid, so capture paused, then resumed once it showed again; the input
    // between reached the program in the order it was sent.
    const seen = commands.slice(commands.findIndex((command) => command.type === "pause"));
    expect(seen.filter((command) => command.type !== "key").map((command) => command.type)).toEqual(
      ["pause", "resume"],
    );
    expect(seen.at(-1)?.type).toBe("resume");
    expect(
      seen.filter((command) => command.type === "key" && command.pressed).map((key) => key.code),
    ).toEqual(Array.from({ length: 100 }, (_, index) => index + 1));
  }).pipe(Effect.scoped),
);

it.live("answers a viewer's ping at once, so a client can tell a live link from a dead one", () =>
  Effect.gen(function* () {
    const { connect, watched } = yield* runningBlender({ watchInput: true });
    // A watch-only session pings too: liveness needs no control.
    const viewer = yield* connect([AuthOrchestrationReadScope]);
    yield* viewer.send({ type: "ping" });
    expect(yield* viewer.next("pong")).toEqual({ type: "pong" });
    // Messages are handled in order, so once the key after it reaches the service, the ping
    // has had its chance to.
    yield* viewer.send({ type: "key", code: 30, pressed: true });
    yield* watched.nextInput.pipe(Effect.repeat({ until: (input) => isKey(input) }));
    expect(watched.handled().filter((input) => !isKey(input))).toEqual([]);
  }).pipe(Effect.scoped),
);

const isKey = (input: unknown) =>
  typeof input === "object" && input !== null && "type" in input && input.type === "key";

it.effect(
  "lets go of a viewer whose link died, so the same phone back on another network isn't locked out",
  () =>
    Effect.gen(function* () {
      const { connect } = yield* runningBlender({ testClock: true });
      const phone = yield* connect([AuthOrchestrationReadScope, AuthTerminalOperateScope]);
      yield* takeControl(phone);
      yield* phone.send({ type: "ping" });
      yield* phone.next("pong");
      // A Wi-Fi to cellular handoff: the old socket goes silent, and nothing closes it.
      yield* TestClock.adjust("10 seconds");
      // The server still has it: a viewer arriving now sees it in control.
      const watcher = yield* connect([AuthOrchestrationReadScope]);
      expect((yield* watcher.next("control")).controller).toBe("another-viewer");
      yield* TestClock.adjust("5 seconds");
      yield* phone.closed;
      // Back on the new network, it takes control without taking it over from itself.
      const back = yield* connect([AuthOrchestrationReadScope, AuthTerminalOperateScope]);
      yield* takeControl(back);
    }).pipe(Effect.scoped),
);

it.effect("keeps a viewer that never pinged, or that says it is off screen, however quiet", () =>
  Effect.gen(function* () {
    const { connect } = yield* runningBlender({ testClock: true });
    // A client from before pings, quiet on an idle viewport, in control.
    const older = yield* connect([AuthOrchestrationReadScope, AuthTerminalOperateScope]);
    yield* takeControl(older);
    // A throttled background tab, which said it was hidden before going quiet.
    const hidden = yield* connect([AuthOrchestrationReadScope]);
    // Its pong says the server has both, handled in order, before the clock moves.
    yield* hidden.send({ type: "visibility", visible: false });
    yield* hidden.send({ type: "ping" });
    yield* hidden.next("pong");
    yield* TestClock.adjust("1 minute");
    // The server still has both: the older one still holds control, and the tab still answers.
    const watcher = yield* connect([AuthOrchestrationReadScope]);
    expect((yield* watcher.next("control")).controller).toBe("another-viewer");
    expect(yield* liveness(hidden)).toBe("answers");
  }).pipe(Effect.scoped),
);
