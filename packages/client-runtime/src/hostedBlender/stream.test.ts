// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- drives the browser transport under fake timers and a moved system clock.
import { HOSTED_BLENDER_STREAM_STOPPED_CLOSE_CODE } from "@t3tools/contracts/hostedBlender";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { ViewerFlow } from "../../../../apps/server/src/hostedProgram/ViewerFlow.ts";
import {
  avcFrameSize,
  createHostedBlenderStreamClient,
  refusedStreamRetry,
  unreachableRetryDelay,
} from "./stream.ts";

afterEach(() => vi.unstubAllGlobals());

class FakeSocket extends EventTarget {
  static OPEN = 1;
  static instances: FakeSocket[] = [];
  readyState = 0;
  binaryType = "blob";
  sent: string[] = [];
  closed = false;
  readonly url: string;
  constructor(url: string) {
    super();
    this.url = url;
    FakeSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
  }
  open() {
    this.readyState = FakeSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }
  receive(data: ArrayBuffer | string) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
  closeWith(code: number) {
    this.dispatchEvent(Object.assign(new Event("close"), { code, reason: "" }));
  }
}

const semu = (key: boolean, accessUnit: number[]) => {
  const bytes = new Uint8Array(16 + accessUnit.length);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x53454d55);
  bytes[4] = 1;
  bytes[5] = key ? 1 : 0;
  view.setBigUint64(8, 1000n);
  bytes.set(accessUnit, 16);
  return bytes.buffer;
};
// An SPS (High, level 3.1) and an IDR slice, then a delta slice.
const keyframe = semu(true, [0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1f, 0, 0, 0, 1, 0x65, 0x88]);
const delta = semu(false, [0, 0, 0, 1, 0x41, 0x9a]);

it("acks a frame only once the decoder has taken it, and sizes the display", async () => {
  FakeSocket.instances = [];
  const decoded: string[] = [];
  let output: VideoFrameOutputCallback | undefined;
  let decoderInstance: (EventTarget & { decodeQueueSize: number }) | undefined;
  const configured = Promise.withResolvers<VideoDecoderConfig>();
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal(
    "EncodedVideoChunk",
    class {
      readonly init: EncodedVideoChunkInit;
      constructor(init: EncodedVideoChunkInit) {
        this.init = init;
      }
    },
  );
  vi.stubGlobal(
    "VideoDecoder",
    class extends EventTarget {
      static isConfigSupported = async () => ({ supported: true });
      state = "unconfigured";
      decodeQueueSize = 0;
      constructor(init: VideoDecoderInit) {
        super();
        output = init.output;
        decoderInstance = this;
      }
      configure(config: VideoDecoderConfig) {
        this.state = "configured";
        configured.resolve(config);
      }
      decode(chunk: { init: EncodedVideoChunkInit }) {
        decoded.push(chunk.init.type);
      }
      close() {
        this.state = "closed";
      }
    },
  );
  const present = vi.fn(() => true);
  const statuses: string[] = [];
  const client = createHostedBlenderStreamClient(
    {
      access: { httpBase: "https://t3", wsBase: "wss://t3/blender", credentials: false, query: {} },
      threadId: "thread-1",
    },
    { present },
    {
      onStatus: (status) => statuses.push(status),
      onStats: vi.fn(),
      onFrameRate: vi.fn(),
      onUnauthorized: vi.fn(),
    },
  );
  const socket = FakeSocket.instances[0]!;
  expect(socket.url).toBe("wss://t3/blender/ws?threadId=thread-1");
  client.resize(1600.4, 900);
  socket.open();
  const ack = JSON.stringify({ type: "ack" });
  const acks = () => socket.sent.filter((message) => message === ack).length;
  expect(socket.sent).toEqual([JSON.stringify({ type: "resize", width: 1600, height: 900 })]);

  // The keyframe's ack waits for the decoder, so no delta arrives while it is configured.
  socket.receive(keyframe);
  expect(acks()).toBe(0);
  expect((await configured.promise).codec).toBe("avc1.64001f");
  expect(acks()).toBe(1);
  expect(decoded).toEqual(["key"]);

  // A decoder that falls behind holds the ack until it catches up.
  decoderInstance!.decodeQueueSize = 9;
  socket.receive(delta);
  expect(decoded).toEqual(["key", "delta"]);
  expect(acks()).toBe(1);
  decoderInstance!.decodeQueueSize = 0;
  decoderInstance!.dispatchEvent(new Event("dequeue"));
  expect(acks()).toBe(2);

  output?.({ displayWidth: 1600, displayHeight: 900, close: vi.fn() } as unknown as VideoFrame);
  expect(present).toHaveBeenCalledOnce();

  socket.closeWith(HOSTED_BLENDER_STREAM_STOPPED_CLOSE_CODE);
  expect(statuses).toEqual(["connecting", "live", "stopped"]);
  expect(FakeSocket.instances).toHaveLength(1);
  client.stop();

  // Asked for the thread's master Blender, it watches that one.
  createHostedBlenderStreamClient(
    {
      access: { httpBase: "https://t3", wsBase: "wss://t3/blender", credentials: false, query: {} },
      threadId: "thread-1",
      master: true,
    },
    { present },
    { onStatus: vi.fn(), onStats: vi.fn(), onFrameRate: vi.fn(), onUnauthorized: vi.fn() },
  ).stop();
  expect(FakeSocket.instances.at(-1)!.url, "the master").toBe(
    "wss://t3/blender/ws?threadId=thread-1&role=master",
  );
});

it("reports who controls Blender and whether it holds the mouse, and sends input while open", () => {
  FakeSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("EncodedVideoChunk", vi.fn());
  vi.stubGlobal("VideoDecoder", vi.fn());
  const control = vi.fn();
  const cursor = vi.fn();
  const client = createHostedBlenderStreamClient(
    {
      access: { httpBase: "https://t3", wsBase: "wss://t3/blender", credentials: false, query: {} },
      threadId: "thread-1",
    },
    { present: vi.fn(() => true) },
    {
      onStatus: vi.fn(),
      onStats: vi.fn(),
      onFrameRate: vi.fn(),
      onUnauthorized: vi.fn(),
      onControl: control,
      onCursor: cursor,
    },
  );
  const socket = FakeSocket.instances[0]!;
  // Input before the socket opens would land on a stale controller; it is dropped.
  client.send({ type: "key", code: 30, pressed: true });
  socket.open();
  client.send({ type: "takeControl", takeOver: false });
  expect(socket.sent).toEqual([JSON.stringify({ type: "takeControl", takeOver: false })]);
  socket.receive(JSON.stringify({ type: "control", canOperate: true, controller: "you" }));
  socket.receive(JSON.stringify({ type: "cursor", captured: true }));
  expect(control).toHaveBeenCalledWith({ canOperate: true, controller: "you" });
  expect(cursor).toHaveBeenCalledWith(true);

  // A reconnect starts view-only until the server says otherwise.
  socket.closeWith(1012);
  expect(control).toHaveBeenLastCalledWith({ canOperate: false, controller: "unclaimed" });
  expect(cursor).toHaveBeenLastCalledWith(false);
  client.stop();
});

it("says the stream can't be reached when no connection opens in time, and keeps trying", () => {
  FakeSocket.instances = [];
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("EncodedVideoChunk", vi.fn());
  vi.stubGlobal("VideoDecoder", vi.fn());
  const statuses: string[] = [];
  const client = createHostedBlenderStreamClient(
    {
      access: { httpBase: "https://t3", wsBase: "wss://t3/blender", credentials: false, query: {} },
      threadId: "thread-1",
    },
    { present: vi.fn(() => true) },
    {
      onStatus: (status) => statuses.push(status),
      onStats: vi.fn(),
      onFrameRate: vi.fn(),
      onUnauthorized: vi.fn(),
    },
  );
  // A socket that hangs, as one to an address this network can't reach does.
  vi.advanceTimersByTime(9_000);
  expect(statuses).toEqual(["connecting"]);
  vi.advanceTimersByTime(1_000);
  expect(statuses).toEqual(["connecting", "unreachable"]);
  // The stalled attempt is closed, and a fresh one starts after the backoff.
  expect(FakeSocket.instances[0]!.closed).toBe(true);
  vi.advanceTimersByTime(499);
  expect(FakeSocket.instances).toHaveLength(1);
  vi.advanceTimersByTime(1);
  expect(FakeSocket.instances).toHaveLength(2);
  // A late open of the abandoned socket changes nothing.
  FakeSocket.instances[0]!.open();
  expect(statuses.at(-1)).toBe("unreachable");

  // The next one stalls too, and waits longer before the third.
  vi.advanceTimersByTime(10_000);
  expect(FakeSocket.instances[1]!.closed).toBe(true);
  vi.advanceTimersByTime(999);
  expect(FakeSocket.instances).toHaveLength(2);
  vi.advanceTimersByTime(1);
  expect(FakeSocket.instances).toHaveLength(3);

  // Once a socket opens it is connecting again, and a later drop is a plain retry.
  FakeSocket.instances[2]!.open();
  expect(statuses.at(-1)).toBe("connecting");
  FakeSocket.instances[2]!.closeWith(1006);
  vi.advanceTimersByTime(500);
  expect(FakeSocket.instances).toHaveLength(4);
  FakeSocket.instances[3]!.open();
  vi.advanceTimersByTime(20_000);
  expect(statuses.filter((status) => status === "unreachable")).toHaveLength(1);
  client.stop();
});

describe("a live stream whose link dies", () => {
  const live = () => {
    FakeSocket.instances = [];
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("EncodedVideoChunk", vi.fn());
    vi.stubGlobal("VideoDecoder", vi.fn());
    const statuses: string[] = [];
    const control = vi.fn();
    const client = createHostedBlenderStreamClient(
      {
        access: {
          httpBase: "https://t3",
          wsBase: "wss://t3/blender",
          credentials: false,
          query: {},
        },
        threadId: "thread-1",
      },
      { present: vi.fn(() => true) },
      {
        onStatus: (status) => statuses.push(status),
        onStats: vi.fn(),
        onFrameRate: vi.fn(),
        onUnauthorized: vi.fn(),
        onControl: control,
      },
    );
    const socket = FakeSocket.instances[0]!;
    socket.open();
    socket.receive(JSON.stringify({ type: "control", canOperate: true, controller: "you" }));
    const pings = () =>
      socket.sent.filter((message) => message === JSON.stringify({ type: "ping" }));
    return { client, socket, statuses, control, pings };
  };

  it("says so within seconds when a server that answers pings goes silent, and tries again", () => {
    const { client, socket, statuses, control, pings } = live();
    vi.advanceTimersByTime(2_000);
    expect(pings()).toHaveLength(1);
    socket.receive(JSON.stringify({ type: "pong" }));
    // The network drops: the socket stays open, but nothing more arrives.
    vi.advanceTimersByTime(5_000);
    expect(statuses).not.toContain("unreachable");
    vi.advanceTimersByTime(4_000);
    expect(statuses.at(-1)).toBe("unreachable");
    expect(socket.closed).toBe(true);
    expect(control).toHaveBeenLastCalledWith({ canOperate: false, controller: "unclaimed" });
    // Recovery is the usual backoff.
    vi.advanceTimersByTime(500);
    expect(FakeSocket.instances).toHaveLength(2);
    FakeSocket.instances[1]!.open();
    expect(statuses.at(-1)).toBe("connecting");
    client.stop();
  });

  it("never calls a server from before pings stalled for being quiet", () => {
    const { client, socket, statuses } = live();
    vi.advanceTimersByTime(60_000);
    expect(statuses).not.toContain("unreachable");
    expect(socket.closed).toBe(false);
    client.stop();
  });

  it("says it can't reach the stream when the device goes offline between connections", () => {
    const { client, socket, statuses } = live();
    // The socket closed a moment before the platform said the network went.
    socket.closeWith(1006);
    expect(statuses.at(-1)).toBe("connecting");
    client.setOnline(false);
    expect(statuses.at(-1)).toBe("unreachable");
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.instances).toHaveLength(1);
    client.setOnline(true);
    expect(FakeSocket.instances).toHaveLength(2);
    client.stop();
  });

  it("gives a late heartbeat a fresh ping before calling a healthy socket dead", () => {
    const { client, socket, statuses } = live();
    vi.advanceTimersByTime(2_000);
    socket.receive(JSON.stringify({ type: "pong" }));
    // A throttled background tab: the clock moves on, the heartbeat doesn't run.
    vi.setSystemTime(Date.now() + 30_000);
    vi.advanceTimersByTime(2_000);
    expect(statuses).not.toContain("unreachable");
    expect(socket.closed).toBe(false);
    // The fresh ping is answered: the socket was fine all along.
    socket.receive(JSON.stringify({ type: "pong" }));
    vi.advanceTimersByTime(4_000);
    expect(socket.closed).toBe(false);
    // A socket that doesn't answer even then is dead.
    vi.advanceTimersByTime(8_000);
    expect(statuses.at(-1)).toBe("unreachable");
    client.stop();
  });

  it("gives up at once when the device goes offline, and tries at once when it is back", () => {
    const { client, socket, statuses, control } = live();
    client.setOnline(false);
    expect(socket.closed).toBe(true);
    expect(statuses.at(-1)).toBe("unreachable");
    expect(control).toHaveBeenLastCalledWith({ canOperate: false, controller: "unclaimed" });
    // Offline, nothing is tried however long it lasts.
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.instances).toHaveLength(1);
    client.setOnline(true);
    expect(FakeSocket.instances).toHaveLength(2);
    client.stop();
  });
});

it("waits to retry a stalled connection until its pane is on screen again", () => {
  FakeSocket.instances = [];
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("EncodedVideoChunk", vi.fn());
  vi.stubGlobal("VideoDecoder", vi.fn());
  const client = createHostedBlenderStreamClient(
    {
      access: { httpBase: "https://t3", wsBase: "wss://t3/blender", credentials: false, query: {} },
      threadId: "thread-1",
      visible: false,
    },
    { present: vi.fn(() => true) },
    { onStatus: vi.fn(), onStats: vi.fn(), onFrameRate: vi.fn(), onUnauthorized: vi.fn() },
  );
  // Covered (a hidden tab, or Settings over the thread): a stalled attempt is given up, not retried.
  vi.advanceTimersByTime(10_000);
  expect(FakeSocket.instances[0]!.closed).toBe(true);
  vi.advanceTimersByTime(60_000);
  expect(FakeSocket.instances).toHaveLength(1);
  // Shown again, it tries at once.
  client.setVisible(true);
  expect(FakeSocket.instances).toHaveLength(2);
  expect(FakeSocket.instances[1]!.url).toBe("wss://t3/blender/ws?threadId=thread-1");
  client.stop();
});

it("tells the server when the pane leaves the screen and comes back, across reconnects", () => {
  FakeSocket.instances = [];
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("EncodedVideoChunk", vi.fn());
  vi.stubGlobal("VideoDecoder", vi.fn());
  const events = {
    onStatus: vi.fn(),
    onStats: vi.fn(),
    onFrameRate: vi.fn(),
    onUnauthorized: vi.fn(),
  };
  const access = {
    httpBase: "https://t3",
    wsBase: "wss://t3/blender",
    credentials: false,
    query: {},
  };

  // A pane mounted off screen connects hidden, so the server never attaches it as visible.
  const offScreen = createHostedBlenderStreamClient(
    { access, threadId: "thread-1", visible: false },
    { present: vi.fn(() => true) },
    events,
  );
  const hidden = FakeSocket.instances[0]!;
  expect(hidden.url, "mounted off screen").toBe("wss://t3/blender/ws?threadId=thread-1&hidden=1");
  hidden.open();
  expect(hidden.sent, "mounted off screen").toEqual([]);
  offScreen.stop();

  const client = createHostedBlenderStreamClient(
    { access, threadId: "thread-1" },
    { present: vi.fn(() => true) },
    events,
  );
  const first = FakeSocket.instances[1]!;
  // A viewer starts visible, so an on-screen pane says nothing.
  first.open();
  client.setVisible(true);
  client.setVisible(false);
  client.setVisible(false);
  client.setVisible(true);
  expect(first.sent).toEqual([
    JSON.stringify({ type: "visibility", visible: false }),
    JSON.stringify({ type: "visibility", visible: true }),
  ]);

  // A pane hidden while reconnecting says so as it connects, before the server attaches it, so
  // nothing starts capturing or reloading for it; it says nothing more once open.
  client.setVisible(false);
  first.closeWith(1012);
  // Only the reconnect: a socket left connecting would retry for ever.
  vi.advanceTimersByTime(500);
  const second = FakeSocket.instances[2]!;
  expect(second.url).toBe("wss://t3/blender/ws?threadId=thread-1&hidden=1");
  second.open();
  expect(second.sent).toEqual([]);
  // Shown again before the next connection opens, it says so once open.
  second.closeWith(1012);
  vi.advanceTimersByTime(1_000);
  const third = FakeSocket.instances[3]!;
  client.setVisible(true);
  third.open();
  expect(third.sent).toEqual([JSON.stringify({ type: "visibility", visible: true })]);
  client.stop();
});
it("starts a new decoder when a keyframe brings a new frame size, and keeps it otherwise", async () => {
  FakeSocket.instances = [];
  const decoders: Array<{
    config: VideoDecoderConfig | null;
    decoded: string[];
    state: string;
  }> = [];
  let configured = Promise.withResolvers<void>();
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal(
    "EncodedVideoChunk",
    class {
      readonly init: EncodedVideoChunkInit;
      constructor(init: EncodedVideoChunkInit) {
        this.init = init;
      }
    },
  );
  vi.stubGlobal(
    "VideoDecoder",
    class extends EventTarget {
      static isConfigSupported = async () => ({ supported: true });
      readonly record = {
        config: null as VideoDecoderConfig | null,
        decoded: [] as string[],
        state: "unconfigured",
      };
      decodeQueueSize = 0;
      constructor() {
        super();
        decoders.push(this.record);
      }
      get state() {
        return this.record.state;
      }
      configure(config: VideoDecoderConfig) {
        this.record.state = "configured";
        this.record.config = config;
        configured.resolve();
      }
      decode(chunk: { init: EncodedVideoChunkInit }) {
        this.record.decoded.push(chunk.init.type);
      }
      close() {
        this.record.state = "closed";
      }
    },
  );
  const client = createHostedBlenderStreamClient(
    {
      access: { httpBase: "https://t3", wsBase: "wss://t3/blender", credentials: false, query: {} },
      threadId: "thread-1",
    },
    { present: vi.fn(() => true) },
    { onStatus: vi.fn(), onStats: vi.fn(), onFrameRate: vi.fn(), onUnauthorized: vi.fn() },
  );
  const socket = FakeSocket.instances[0]!;
  socket.open();
  socket.receive(keyframe);
  await configured.promise;
  expect(decoders[0]?.decoded).toEqual(["key"]);
  // The same SPS again, with a different slice: the same decoder carries on.
  socket.receive(semu(true, [0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1f, 0, 0, 0, 1, 0x65, 0x99]));
  expect(decoders).toHaveLength(1);
  expect(decoders[0]!.decoded).toEqual(["key", "key"]);
  // The display resized: a different SPS (here level 4.0) starts a decoder of its own, since some
  // decoders (Android's WebView) keep the first frame size.
  configured = Promise.withResolvers();
  socket.receive(semu(true, [0, 0, 0, 1, 0x67, 0x64, 0x00, 0x28, 0, 0, 0, 1, 0x65, 0x88]));
  await configured.promise;
  expect(decoders[1]?.decoded).toEqual(["key"]);
  expect(decoders[0]!.state).toBe("closed");
  expect(decoders[1]!.config?.codec).toBe("avc1.640028");

  // The decoder is told the frame size, which Android's WebView needs to show it uncropped.
  configured = Promise.withResolvers();
  socket.receive(
    semu(true, [0, 0, 0, 1, ...SPS["nvh264enc high 1044x2002"], 0, 0, 0, 1, 0x65, 0x88]),
  );
  await configured.promise;
  expect(decoders[2]?.config, "the frame size").toMatchObject({
    codec: "avc1.64002a",
    codedWidth: 1044,
    codedHeight: 2002,
  });
  client.stop();
});

it("sends its size again when it is granted control, so the display follows it", () => {
  FakeSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("EncodedVideoChunk", vi.fn());
  vi.stubGlobal("VideoDecoder", vi.fn());
  const client = createHostedBlenderStreamClient(
    {
      access: { httpBase: "https://t3", wsBase: "wss://t3/blender", credentials: false, query: {} },
      threadId: "thread-1",
    },
    { present: vi.fn(() => true) },
    { onStatus: vi.fn(), onStats: vi.fn(), onFrameRate: vi.fn(), onUnauthorized: vi.fn() },
  );
  const socket = FakeSocket.instances[0]!;
  client.resize(1044, 2002);
  socket.open();
  const resize = JSON.stringify({ type: "resize", width: 1044, height: 2002 });
  expect(socket.sent).toEqual([resize]);
  socket.receive(JSON.stringify({ type: "control", canOperate: true, controller: "unclaimed" }));
  expect(socket.sent).toEqual([resize]);
  socket.receive(JSON.stringify({ type: "control", canOperate: true, controller: "you" }));
  expect(socket.sent).toEqual([resize, resize]);
  // Still in control: nothing new to say.
  socket.receive(JSON.stringify({ type: "control", canOperate: true, controller: "you" }));
  expect(socket.sent).toEqual([resize, resize]);
  client.stop();
});

// SPS NAL units (header byte first) from GStreamer's nvh264enc and x264enc at the sizes a hosted
// Blender's display takes; x264's carry emulation-prevention bytes.
const SPS = {
  "nvh264enc baseline 1280x720": [
    0x67, 0x42, 0xc0, 0x1f, 0x95, 0x90, 0x05, 0x00, 0x5b, 0xb0, 0x16, 0xa0, 0x20, 0x20, 0x28, 0x00,
    0x00, 0x1f, 0x40, 0x00, 0x07, 0x53, 0x04, 0x20,
  ],
  "nvh264enc baseline 1046x1336": [
    0x67, 0x42, 0xc0, 0x28, 0x95, 0x90, 0x04, 0x20, 0x2a, 0x79, 0xa5, 0xc0, 0x5a, 0x80, 0x80, 0x80,
    0xa0, 0x00, 0x00, 0x7d, 0x00, 0x00, 0x1d, 0x4c, 0x10, 0x80,
  ],
  "nvh264enc baseline 1044x2002": [
    0x67, 0x42, 0xc0, 0x2a, 0x95, 0x90, 0x04, 0x20, 0x3f, 0x79, 0xe2, 0x30, 0x16, 0xa0, 0x20, 0x20,
    0x28, 0x00, 0x00, 0x1f, 0x40, 0x00, 0x07, 0x53, 0x04, 0x20,
  ],
  "nvh264enc high 1044x2002": [
    0x67, 0x64, 0x00, 0x2a, 0xac, 0x2b, 0x20, 0x08, 0x40, 0x7e, 0xf3, 0xc4, 0x60, 0x2d, 0x40, 0x40,
    0x40, 0x50, 0x00, 0x00, 0x3e, 0x80, 0x00, 0x0e, 0xa6, 0x08, 0x40,
  ],
  "x264enc 1280x720": [
    0x67, 0x42, 0xc0, 0x1f, 0xda, 0x01, 0x40, 0x16, 0xec, 0x05, 0xa8, 0x08, 0x08, 0x0a, 0x00, 0x00,
    0x03, 0x00, 0x02, 0x00, 0x00, 0x03, 0x00, 0x79, 0x1e, 0x30, 0x65, 0x40,
  ],
  "x264enc 1046x1336": [
    0x67, 0x42, 0xc0, 0x28, 0xda, 0x01, 0x08, 0x0a, 0x9e, 0x69, 0x70, 0x16, 0xa0, 0x20, 0x20, 0x28,
    0x00, 0x00, 0x03, 0x00, 0x08, 0x00, 0x00, 0x03, 0x01, 0xe4, 0x78, 0xc1, 0x95,
  ],
  "x264enc 1044x2002": [
    0x67, 0x42, 0xc0, 0x2a, 0xda, 0x01, 0x08, 0x0f, 0xde, 0x78, 0x8c, 0x05, 0xa8, 0x08, 0x08, 0x0a,
    0x00, 0x00, 0x03, 0x00, 0x02, 0x00, 0x00, 0x03, 0x00, 0x79, 0x1e, 0x30, 0x65, 0x40,
  ],
};

it.each(Object.entries(SPS))("reads the cropped frame size from the SPS (%s)", (name, bytes) => {
  const [width, height] = name.split(" ").at(-1)!.split("x").map(Number);
  expect(avcFrameSize(new Uint8Array(bytes))).toEqual({ width, height });
});

// Blender at 60 fps through the real ViewerFlow to the real stream client, over a link with
// `roundTripMs` and a decoder that takes `decodeMs(now)` per frame.
const simulateStream = async (options: {
  readonly roundTripMs: number;
  readonly configureMs: number;
  readonly resizesAt: ReadonlyArray<number>;
  readonly decodeMs: (now: number) => number;
}) => {
  const oneWay = options.roundTripMs / 2;
  const clock = () => vi.getMockedSystemTime()!.getTime();
  const flow = new ViewerFlow();
  const sent: number[] = [];
  const decoded: Array<{ readonly decoder: number; readonly id: number }> = [];
  const presentedAt: number[] = [];
  let acks = 0;
  let socket: SimSocket | null = null;

  class SimSocket extends EventTarget {
    static OPEN = 1;
    readyState = 0;
    binaryType = "blob";
    constructor(_url: string) {
      super();
      socket = this;
      setTimeout(() => {
        this.readyState = SimSocket.OPEN;
        this.dispatchEvent(new Event("open"));
      }, oneWay);
    }
    send(data: string) {
      if (JSON.parse(data).type !== "ack") return;
      setTimeout(() => {
        acks += 1;
        const acked = flow.ack(clock());
        for (const frame of acked.send) deliver(frame);
        wantKeyframe ||= acked.requestKeyframe;
      }, oneWay);
    }
    close() {}
  }
  const deliver = (frame: { readonly key: boolean; readonly data: Uint8Array }) => {
    sent.push(Number(new DataView(frame.data.buffer).getBigUint64(8)));
    const raw = frame.data.slice().buffer;
    setTimeout(() => socket!.dispatchEvent(new MessageEvent("message", { data: raw })), oneWay);
  };

  let decoders = 0;
  class SimDecoder extends EventTarget {
    static isConfigSupported = () => {
      const support = Promise.withResolvers<{ readonly supported: boolean }>();
      setTimeout(() => support.resolve({ supported: true }), options.configureMs);
      return support.promise;
    };
    readonly index = decoders++;
    readonly output: VideoFrameOutputCallback;
    state = "unconfigured";
    queue: number[] = [];
    busy = false;
    get decodeQueueSize() {
      return this.queue.length;
    }
    constructor(init: VideoDecoderInit) {
      super();
      this.output = init.output;
    }
    configure() {
      this.state = "configured";
    }
    decode(chunk: { readonly timestamp: number }) {
      this.queue.push(chunk.timestamp);
      this.next();
    }
    next() {
      if (this.busy || this.queue.length === 0) return;
      this.busy = true;
      setTimeout(() => {
        this.busy = false;
        if (this.state !== "configured") return;
        decoded.push({ decoder: this.index, id: this.queue.shift()! });
        this.output({ displayWidth: 1, displayHeight: 1, close() {} } as unknown as VideoFrame);
        this.dispatchEvent(new Event("dequeue"));
        this.next();
      }, options.decodeMs(clock()));
    }
    close() {
      this.state = "closed";
      this.queue = [];
    }
  }

  vi.stubGlobal("WebSocket", SimSocket);
  vi.stubGlobal("VideoDecoder", SimDecoder);
  vi.stubGlobal(
    "EncodedVideoChunk",
    class {
      readonly timestamp: number;
      constructor(init: EncodedVideoChunkInit) {
        this.timestamp = init.timestamp;
      }
    },
  );

  const client = createHostedBlenderStreamClient(
    {
      access: { httpBase: "https://t3", wsBase: "wss://t3/blender", credentials: false, query: {} },
      threadId: "thread-1",
    },
    { present: () => (presentedAt.push(clock()), true) },
    { onStatus: () => {}, onStats: () => {}, onFrameRate: () => {}, onUnauthorized: () => {} },
  );

  // Joining asks for a keyframe; so does a viewer that fell too far behind, at most every 250 ms
  // as the server does. A resize starts a keyframe with a new SPS.
  let wantKeyframe = true;
  let lastKeyframe = Number.NEGATIVE_INFINITY;
  let size = 0;
  const resizes = [...options.resizesAt];
  for (let id = 1; id <= 600; id++) {
    await vi.advanceTimersByTimeAsync(1000 / 60);
    const now = clock();
    if (resizes.length > 0 && resizes[0]! <= now) {
      resizes.shift();
      size += 1;
      wantKeyframe = true;
      lastKeyframe = Number.NEGATIVE_INFINITY;
    }
    const key = wantKeyframe && now - lastKeyframe >= 250;
    if (key) {
      wantKeyframe = false;
      lastKeyframe = now;
    }
    const accessUnit = key
      ? [0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1f + size, 0, 0, 0, 1, 0x65, 0x88]
      : [0, 0, 0, 1, 0x41, 0x9a];
    const data = new Uint8Array(16 + accessUnit.length);
    const view = new DataView(data.buffer);
    view.setUint32(0, 0x53454d55);
    data[4] = 1;
    data[5] = key ? 1 : 0;
    view.setBigUint64(8, BigInt(id));
    data.set(accessUnit, 16);
    const offered = flow.offer({ key, data }, now);
    if (offered.send) deliver(offered.send);
    wantKeyframe ||= offered.requestKeyframe;
  }
  await vi.advanceTimersByTimeAsync(2000);
  client.stop();
  return { sent, decoded, acks, presentedAt };
};

describe("the stream client against the server's ViewerFlow", () => {
  afterEach(() => vi.useRealTimers());

  const expectWhole = (run: Awaited<ReturnType<typeof simulateStream>>) => {
    // Every frame on the wire is acked, so no slot of the window is lost for good.
    expect(run.acks).toBe(run.sent.length);
    // Every frame the server sent is decoded, in order: no delta is dropped.
    expect(run.decoded.map((entry) => entry.id)).toEqual(run.sent);
  };
  const fps = (presentedAt: ReadonlyArray<number>, from: number, to: number) =>
    (presentedAt.filter((at) => at >= from && at < to).length * 1000) / (to - from);

  it.each([
    ...[100].map((roundTripMs) => ({
      label: `starts, resizes six times and keeps 60 fps over a ${roundTripMs} ms round trip`,
      roundTripMs,
      resizesAt: [1500, 3000, 4500, 6000, 7500, 9000],
      decodeMs: () => 2,
      steadyFrom: 1000,
    })),
    {
      label: "a decoder that falls behind for two seconds loses no slot and recovers",
      roundTripMs: 50,
      resizesAt: [],
      decodeMs: (now: number) => (now >= 3000 && now < 5000 ? 30 : 2),
      steadyFrom: 6000,
    },
  ])("R1: $label", async ({ roundTripMs, resizesAt, decodeMs, steadyFrom }) => {
    vi.useFakeTimers({ now: 0 });
    const run = await simulateStream({ roundTripMs, configureMs: 40, resizesAt, decodeMs });
    expectWhole(run);
    expect(fps(run.presentedAt, steadyFrom, 10_000)).toBeGreaterThanOrEqual(59);
    expect(run.presentedAt.at(-1)).toBeGreaterThanOrEqual(10_000 - 100 + roundTripMs / 2);
  });
});

describe("unreachableRetryDelay", () => {
  it("waits longer after each failed attempt, up to ten seconds", () => {
    expect([1, 2, 3, 4, 10].map(unreachableRetryDelay)).toEqual([500, 1000, 2000, 4000, 10_000]);
  });
});

describe("refusedStreamRetry", () => {
  it("refreshes a refused ticket at once a few times, then backs off saying it can't reach the stream", () => {
    expect([1, 2, 3].map(refusedStreamRetry)).toEqual([
      { status: "connecting", delayMs: 0 },
      { status: "connecting", delayMs: 0 },
      { status: "connecting", delayMs: 0 },
    ]);
    expect([4, 5, 6, 20].map(refusedStreamRetry)).toEqual([
      { status: "unreachable", delayMs: 500 },
      { status: "unreachable", delayMs: 1000 },
      { status: "unreachable", delayMs: 2000 },
      { status: "unreachable", delayMs: 10_000 },
    ]);
  });
});
