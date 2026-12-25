import type { DeviceHubAccess } from "@t3tools/client-runtime/device/hub-access";
import { refusedStreamRetry } from "@t3tools/client-runtime/hosted-blender/stream";
import type { HostedBlenderTouchDrag } from "@t3tools/client-runtime/hosted-blender/touch";
import { HostedBlenderController } from "@t3tools/contracts/hostedBlender";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export interface BlenderStreamConfiguration {
  readonly access: DeviceHubAccess;
  readonly threadId: string;
  /** The thread's master Blender instead of its working one. */
  readonly master?: boolean;
  /** Blender's touch orbits on a one-finger drag; another program's drags with the left button. */
  readonly drag: HostedBlenderTouchDrag;
  readonly colors: { readonly background: string; readonly muted: string };
  /** Translated in React Native: the WebView cannot load the catalogs. */
  readonly labels: { readonly viewport: string };
}

/** What React Native asks of the WebView's stream. */
export type BlenderStreamCommand =
  | { readonly type: "takeControl"; readonly takeOver: boolean }
  | { readonly type: "releaseControl" }
  /** Z, which opens Blender's shading pie. */
  | { readonly type: "shadingPie" }
  /** The frame on screen, which the page answers with a `snapshot` message. */
  | { readonly type: "snapshot" }
  /** The view's layout changed (a fold, a rotation): size the display to it once settled. */
  | { readonly type: "measure" };

const BlenderStreamMessage = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("status"),
    // `error` is the document's own bootstrap failure.
    status: Schema.Literals([
      "connecting",
      "live",
      "stopped",
      "full",
      "unsupported",
      "unreachable",
      "error",
    ]),
  }),
  Schema.Struct({
    type: Schema.Literal("rate"),
    framesPerSecond: Schema.Number,
    bitsPerSecond: Schema.Number,
  }),
  Schema.Struct({ type: Schema.Literal("unauthorized") }),
  /** The size of the frames shown, in stream pixels. */
  Schema.Struct({ type: Schema.Literal("frameSize"), width: Schema.Number, height: Schema.Number }),
  Schema.Struct({
    type: Schema.Literal("control"),
    canOperate: Schema.Boolean,
    controller: HostedBlenderController,
  }),
  /** The last frame as the link went, kept to show behind the notice; null without one. */
  Schema.Struct({
    type: Schema.Literal("lastFrame"),
    frame: Schema.NullOr(
      Schema.Struct({ dataUrl: Schema.String, width: Schema.Number, height: Schema.Number }),
    ),
  }),
  /** The frame on screen as a PNG, or null before one has arrived. */
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    frame: Schema.NullOr(
      Schema.Struct({ dataUrl: Schema.String, width: Schema.Number, height: Schema.Number }),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("stats"),
    encoder: Schema.String,
    target: Schema.Literals(["window", "output"]),
    memoryBytes: Schema.NullOr(Schema.Number),
    gpuMemoryBytes: Schema.optionalKey(Schema.Number),
    /** The hardware encoder refused a session, so this stream encodes on the CPU. */
    softwareEncode: Schema.optionalKey(Schema.Boolean),
  }),
]);
export type BlenderStreamMessage = typeof BlenderStreamMessage.Type;
export type BlenderStreamStats = Extract<BlenderStreamMessage, { readonly type: "stats" }>;

const decodeMessage = Schema.decodeUnknownOption(Schema.fromJsonString(BlenderStreamMessage));

/** A message the WebView posted, or null when it isn't one. */
export const blenderStreamMessage = (data: string): BlenderStreamMessage | null =>
  Option.getOrNull(decodeMessage(data));

export type BlenderViewerStatus = Extract<
  BlenderStreamMessage,
  { readonly type: "status" }
>["status"];

/** One WebView's stream: `viewer` keys the WebView and its single-use ticket. */
export interface BlenderViewer {
  readonly viewer: string;
  readonly status: BlenderViewerStatus;
  /** Upgrades refused before the socket opened since the stream was last live. */
  readonly refusals: number;
  /** How long to wait before the next viewer, while the stream can't be reached. */
  readonly retryInMs: number | null;
}

export type BlenderViewerEvent =
  | { readonly type: "status"; readonly status: BlenderViewerStatus }
  /** The upgrade was refused before the socket opened: a fresh ticket, now or after a wait. */
  | { readonly type: "refused"; readonly viewer: string }
  /** The wait after a refusal is over. */
  | { readonly type: "retry"; readonly viewer: string }
  | { readonly type: "reconnect"; readonly viewer: string };

export const initialBlenderViewer = (viewer: string): BlenderViewer => ({
  viewer,
  status: "connecting",
  refusals: 0,
  retryInMs: null,
});

export function blenderViewerReducer(
  state: BlenderViewer,
  event: BlenderViewerEvent,
): BlenderViewer {
  switch (event.type) {
    case "status":
      if (event.status === "live") return { ...state, status: "live", refusals: 0 };
      // A new viewer connecting hasn't reached the stream yet.
      if (state.status === "unreachable" && event.status === "connecting") return state;
      return { ...state, status: event.status };
    case "refused": {
      const refusals = state.refusals + 1;
      const retry = refusedStreamRetry(refusals);
      return retry.delayMs === 0
        ? {
            viewer: event.viewer,
            status: state.status === "unreachable" ? state.status : retry.status,
            refusals,
            retryInMs: null,
          }
        : { ...state, status: retry.status, refusals, retryInMs: retry.delayMs };
    }
    case "retry":
      return { ...state, viewer: event.viewer, retryInMs: null };
    case "reconnect":
      return initialBlenderViewer(event.viewer);
  }
}
