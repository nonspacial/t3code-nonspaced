import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
  HOSTED_BLENDER_STREAM_STOPPED_CLOSE_CODE,
  ThreadId,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpRouter, HttpServer } from "effect/http";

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

/** A host running the thread's hosted Blender, and the stream route serving it. */
const runningBlender = Effect.fn(function* () {
  const host = yield* makeHostedProgramHost(threadId);
  const connect = yield* streamServer(host.service);
  yield* host.service.open({ threadId, relativePath: "cube.blend", workingCopy: false });
  yield* host.service.threadState(threadId).pipe(
    Stream.filter((state) => state.status === "running"),
    Stream.runHead,
  );
  return { ...host, connect };
});

/** Once the helper has every command `viewer` sent before it: the stand-in hides its cursor. */
const syncPoint = (viewer: Viewer) =>
  Effect.gen(function* () {
    yield* viewer.send({ type: "button", button: 274, pressed: true });
    yield* viewer.next("cursor");
    yield* viewer.send({ type: "button", button: 274, pressed: false });
    yield* viewer.next("cursor");
  });

it.live("serves each profile's program on its own route, and only Blender on the old route", () =>
  Effect.gen(function* () {
    const host = yield* makeHostedProgramHost(threadId);
    const connect = yield* streamServer(host.service);
    yield* host.service.open({ threadId, relativePath: "cube.blend", workingCopy: false });
    yield* host.service.threadState(threadId).pipe(
      Stream.filter((state) => state.status === "running"),
      Stream.runHead,
    );
    // Blender's own route and the route apps from before hosted programs use both show it.
    for (const route of ["/api/hosted-program-stream/blender", "/api/hosted-blender-stream"]) {
      const viewer = yield* connect([AuthOrchestrationReadScope], route);
      expect((yield* viewer.next("control")).canOperate, route).toBe(false);
    }
    // Another profile's route shows only that program, which this thread doesn't run.
    const freecad = yield* connect(
      [AuthOrchestrationReadScope],
      "/api/hosted-program-stream/freecad",
    );
    expect(yield* freecad.closed).toBe(HOSTED_BLENDER_STREAM_STOPPED_CLOSE_CODE);
    for (const unknown of [
      "/api/hosted-program-stream",
      "/api/hosted-program-stream/blender/more",
      "/api/hosted-program-stream/Krita",
    ]) {
      const viewer = yield* connect([AuthOrchestrationReadScope], unknown);
      expect(yield* viewer.closed, unknown).not.toBe(HOSTED_BLENDER_STREAM_STOPPED_CLOSE_CODE);
    }
  }).pipe(Effect.scoped),
);

it.live("closes with the stopped code when the thread has no hosted Blender", () =>
  Effect.gen(function* () {
    const host = yield* makeHostedProgramHost(threadId);
    const connect = yield* streamServer(host.service);
    const viewer = yield* connect([AuthOrchestrationReadScope]);
    expect(yield* viewer.closed).toBe(HOSTED_BLENDER_STREAM_STOPPED_CLOSE_CODE);
  }).pipe(Effect.scoped),
);

it.live("refuses sessions that can't read threads", () =>
  Effect.gen(function* () {
    const { connect } = yield* runningBlender();
    const refused = yield* connect([AuthTerminalReadScope]);
    expect(yield* refused.closed).not.toBe(HOSTED_BLENDER_STREAM_STOPPED_CLOSE_CODE);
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
    // A watch-only session's take over moves nothing.
    yield* watcher.send({ type: "takeControl", takeOver: true });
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

it.live("passes visibility on, and hands a viewer's messages on in the order they came", () =>
  Effect.gen(function* () {
    const { connect, helperCommands } = yield* runningBlender();
    const viewer = yield* connect([AuthOrchestrationReadScope, AuthTerminalOperateScope]);
    expect((yield* viewer.next("control")).controller).toBe("unclaimed");
    yield* viewer.send({ type: "takeControl", takeOver: false });
    expect((yield* viewer.next("control")).controller).toBe("you");
    yield* viewer.send({ type: "visibility", visible: false });
    for (let code = 1; code <= 100; code++) {
      yield* viewer.send({ type: "key", code, pressed: true });
      yield* viewer.send({ type: "key", code, pressed: false });
      yield* viewer.send({ type: "ack" });
    }
    yield* viewer.send({ type: "visibility", visible: true });
    yield* syncPoint(viewer);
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
    const { connect, helperCommands } = yield* runningBlender();
    // A watch-only session pings too: liveness needs no control.
    const viewer = yield* connect([AuthOrchestrationReadScope]);
    yield* viewer.opened;
    yield* viewer.send({ type: "ping" });
    expect(yield* viewer.next("pong")).toEqual({ type: "pong" });
    expect(helperCommands().filter((command) => command.type === "ping")).toEqual([]);
  }).pipe(Effect.scoped),
);

it.effect(
  "lets go of a viewer whose link died, so the same phone back on another network isn't locked out",
  () =>
    Effect.gen(function* () {
      const { connect } = yield* runningBlender();
      const phone = yield* connect([AuthOrchestrationReadScope, AuthTerminalOperateScope]);
      expect((yield* phone.next("control")).controller).toBe("unclaimed");
      yield* phone.send({ type: "takeControl", takeOver: false });
      expect((yield* phone.next("control")).controller).toBe("you");
      yield* phone.send({ type: "ping" });
      yield* phone.next("pong");
      // A Wi-Fi to cellular handoff: the old socket goes silent, and nothing closes it.
      yield* TestClock.adjust("10 seconds");
      expect(phone.socket.readyState).toBe(WebSocket.OPEN);
      yield* TestClock.adjust("5 seconds");
      yield* phone.closed;
      // Back on the new network, it takes control without taking it over from itself.
      const back = yield* connect([AuthOrchestrationReadScope, AuthTerminalOperateScope]);
      yield* back.send({ type: "takeControl", takeOver: false });
      expect((yield* back.next("control")).controller).toBe("unclaimed");
      expect((yield* back.next("control")).controller).toBe("you");
    }).pipe(Effect.scoped),
);

it.effect("keeps a viewer that never pinged, or that says it is off screen, however quiet", () =>
  Effect.gen(function* () {
    const { connect } = yield* runningBlender();
    // A client from before pings, quiet on an idle viewport.
    const older = yield* connect([AuthOrchestrationReadScope]);
    // A throttled background tab, which said it was hidden before going quiet.
    const hidden = yield* connect([AuthOrchestrationReadScope]);
    yield* Effect.all([older.opened, hidden.opened]);
    yield* hidden.send({ type: "ping" });
    yield* hidden.send({ type: "visibility", visible: false });
    yield* hidden.next("pong");
    yield* TestClock.adjust("1 minute");
    expect([older.socket.readyState, hidden.socket.readyState]).toEqual([
      WebSocket.OPEN,
      WebSocket.OPEN,
    ]);
  }).pipe(Effect.scoped),
);
