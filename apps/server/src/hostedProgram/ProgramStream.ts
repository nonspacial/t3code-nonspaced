import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import { AuthOrchestrationReadScope, AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import {
  HOSTED_BLENDER_STREAM_FULL_CLOSE_CODE,
  HOSTED_BLENDER_STREAM_PATH,
  HOSTED_BLENDER_STREAM_STOPPED_CLOSE_CODE,
  HostedBlenderStreamClientMessage,
} from "@t3tools/contracts/hostedBlender";
import {
  BLENDER_PROFILE_ID,
  HOSTED_PROGRAM_STREAM_PATH,
  HostedProgramProfileId,
} from "@t3tools/contracts/hostedProgram";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";

import { authenticateMediaRequest, failEnvironmentInternal } from "../auth/http.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { requestUrl } from "../requestUrl.ts";
import * as HostedProgram from "./HostedProgram.ts";

const MAX_SOCKET_BUFFER_BYTES = 8 * 1024 * 1024;
const textDecoder = new TextDecoder();
const decodeClientMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(HostedBlenderStreamClientMessage),
);

const isProfileId = Schema.is(HostedProgramProfileId);
const PONG = JSON.stringify({ type: "pong" });
// A client that pings does so every 2 s: this long without a word, on screen, its link is dead.
const VIEWER_SILENT_MS = 12_000;
const VIEWER_CHECK_INTERVAL = "2 seconds";

/**
 * The program a socket path names: `<profile>/ws` under the hosted-program route, or Blender on
 * the route apps from before hosted programs use, which never show another program as Blender.
 */
const programOf = (pathname: string): HostedProgramProfileId | undefined => {
  if (pathname === `${HOSTED_BLENDER_STREAM_PATH}/ws`) return BLENDER_PROFILE_ID;
  const prefix = `${HOSTED_PROGRAM_STREAM_PATH}/`;
  if (!pathname.startsWith(prefix) || !pathname.endsWith("/ws")) return undefined;
  const profile = pathname.slice(prefix.length, -"/ws".length);
  return isProfileId(profile) ? profile : undefined;
};

// Request middleware owns tracing, including long-lived WebSocket sessions.
const makeHandler = Effect.fnUntraced(function* (blender: HostedProgram.HostedProgram["Service"]) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  if (Option.isNone(url) || request.headers.upgrade?.toLowerCase() !== "websocket") {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }
  const program = programOf(url.value.pathname);
  if (program === undefined) return HttpServerResponse.text("Not Found", { status: 404 });
  // Watching needs only read access; guest links have no session and never reach this.
  const session = yield* authenticateMediaRequest(AuthOrchestrationReadScope);
  // Taking control is a shell's worth of power: Blender's Python console runs anything.
  const canOperate = session.scopes.includes(AuthTerminalOperateScope);
  const threadId = url.value.searchParams.get("threadId") ?? "";
  if (threadId.length === 0) return HttpServerResponse.text("Not Found", { status: 404 });
  const sessions = yield* SessionStore.SessionStore;
  const stream = Effect.scoped(
    Effect.gen(function* () {
      const role = url.value.searchParams.get("role") === "master" ? "master" : "working";
      // A tab reconnecting in the background says so up front, so nothing starts for it.
      const visible = url.value.searchParams.get("hidden") !== "1";
      const attached = yield* blender.attachViewer(threadId, {
        canOperate,
        role,
        visible,
        profile: program,
      });
      const incoming = NodeHttpServerRequest.toIncomingMessage(request);
      // H.264 is already compressed; without deflate every pending write stays in the socket
      // buffer bounded below.
      delete incoming.headers["sec-websocket-extensions"];
      const transport = incoming.socket;
      const socket = yield* request.upgrade;
      const reader = yield* socket.reader;
      const writer = yield* socket.writer;
      // A refused upgrade reads as an auth failure to ticket clients, so these are close codes.
      const stopped = writer.write(
        new Socket.CloseEvent(HOSTED_BLENDER_STREAM_STOPPED_CLOSE_CODE, "stopped"),
      );
      if (attached._tag === "stopped") {
        yield* stopped;
        return HttpServerResponse.empty();
      }
      if (attached._tag === "full") {
        yield* writer.write(new Socket.CloseEvent(HOSTED_BLENDER_STREAM_FULL_CLOSE_CODE, "full"));
        return HttpServerResponse.empty();
      }
      const viewer = attached.viewer;
      const write = (data: Uint8Array | string) =>
        Effect.suspend(() => {
          const bytes = typeof data === "string" ? Buffer.byteLength(data) : data.byteLength;
          if (transport.writableLength + bytes + 14 > MAX_SOCKET_BUFFER_BYTES) {
            return Effect.sync(() => transport.destroy()).pipe(Effect.andThen(Effect.interrupt));
          }
          return writer.write(data);
        });
      const sendOutput = Queue.take(viewer.output).pipe(
        Effect.flatMap((output) => {
          switch (output._tag) {
            case "frame":
              return write(output.data);
            case "message":
              return write(JSON.stringify(output.message));
            case "stopped":
              return stopped.pipe(Effect.andThen(Effect.interrupt));
          }
        }),
      );
      // A viewer that pings and says it's on screen is expired once it goes silent: a phone that
      // moved networks leaves a half-open socket, which would otherwise hold control. Clients
      // from before pings, and hidden ones (a throttled tab), are never judged on silence.
      let pings = false;
      let onScreen = visible;
      let lastHeard = yield* Clock.currentTimeMillis;
      const expireWhenSilent = Effect.gen(function* () {
        while (true) {
          yield* Effect.sleep(VIEWER_CHECK_INTERVAL);
          const now = yield* Clock.currentTimeMillis;
          if (pings && onScreen && now - lastHeard > VIEWER_SILENT_MS) return;
        }
      });
      // Acks and input arrive for every frame and pointer move; they share the session span.
      const receive = Effect.fnUntraced(function* (chunk: Uint8Array | string) {
        lastHeard = yield* Clock.currentTimeMillis;
        const message = decodeClientMessage(
          typeof chunk === "string" ? chunk : textDecoder.decode(chunk),
        );
        if (Option.isNone(message)) return;
        if (message.value.type === "ack") return yield* viewer.ack;
        if (message.value.type === "ping") {
          pings = true;
          return yield* write(PONG);
        }
        if (message.value.type === "resize") {
          return yield* viewer.resize(message.value.width, message.value.height);
        }
        if (message.value.type === "visibility") {
          onScreen = message.value.visible;
          return yield* viewer.setVisible(message.value.visible);
        }
        // In order and one at a time, so a flood of input waits on the socket, not in memory.
        return yield* viewer.input(message.value);
      });
      const receiveInput = reader.pull.pipe(
        Effect.flatMap((chunks) => Effect.forEach(chunks, receive, { discard: true })),
      );
      return yield* Effect.raceFirst(
        Effect.raceFirst(Effect.forever(sendOutput), Effect.forever(receiveInput)).pipe(
          Effect.onInterrupt(() => Effect.sync(() => transport.destroy())),
        ),
        // Ending here closes the socket, and the scope detaches the viewer as any close does.
        expireWhenSilent.pipe(
          Effect.andThen(Effect.sync(() => transport.destroy())),
          Effect.as(HttpServerResponse.empty()),
        ),
      );
    }),
  ).pipe(Effect.orElseSucceed(() => HttpServerResponse.empty()));
  return yield* Effect.raceFirst(
    stream,
    sessions.awaitInvalidation(session.sessionId).pipe(
      Effect.as(HttpServerResponse.empty()),
      Effect.catchTags({
        SessionCredentialVerificationError: (error) =>
          failEnvironmentInternal("internal_error", error),
      }),
    ),
  );
});

export const routeLayer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const blender = yield* HostedProgram.HostedProgram;
    // Each of a thread's programs has its own viewers, under its profile.
    yield* router.add("GET", `${HOSTED_PROGRAM_STREAM_PATH}/*`, makeHandler(blender));
    // Apps from before hosted programs watch the program the thread's state shows here.
    yield* router.add("GET", `${HOSTED_BLENDER_STREAM_PATH}/*`, makeHandler(blender));
  }),
);
