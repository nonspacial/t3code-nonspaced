import type {
  HostedBlenderRole,
  HostedBlenderStreamServerMessage,
  HostedBlenderViewerMessage,
} from "@t3tools/contracts/hostedBlender";
import type { HostedProgramProfileId } from "@t3tools/contracts/hostedProgram";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";

import { isRelease } from "./HeldInput.ts";
import { type HelperCommand, helperCommandForInput } from "./HelperProtocol.ts";
import { displaySize, LAUNCH_SIZE } from "./helperLaunch.ts";
import type { HostedProgram, ProgramViewerOutput } from "./HostedProgram.ts";
import { agentLocked, type Instance, type ViewerEntry } from "./programInstance.ts";
import { ViewerFlow } from "./ViewerFlow.ts";

const MAX_VIEWERS = 4;
const KEYFRAME_REQUEST_INTERVAL_MS = 250;

/** What the viewers of a program need from the service that runs it. */
export interface ViewersHost {
  readonly serviceScope: Scope.Scope;
  readonly runPromise: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
  readonly instanceFor: (
    threadId: string,
    role: HostedBlenderRole | undefined,
    profileId?: HostedProgramProfileId,
  ) => Instance | undefined;
  /** A quit-if-clean is being taken back: no viewer joins the program meanwhile. */
  readonly cancellingQuit: (instance: Instance) => boolean;
  /** T3 is saving, closing or quitting the program, so its capture stays paused. */
  readonly closingByT3: (instance: Instance) => boolean;
  readonly syncOutcome: (instance: Instance) => Effect.Effect<void>;
  /** A pane came into view: a change on disk waiting for one is checked now. */
  readonly askReload: (instance: Instance) => Effect.Effect<void>;
  /** The last pane went: a reload waiting for one is let go. */
  readonly panesGone: (instance: Instance) => Effect.Effect<void>;
}

/**
 * The panes watching a program: their stream of frames and messages, who controls it, the
 * display size and bitrate they set, and capture only while one is on screen.
 */
export const makeViewers = (host: ViewersHost) => {
  const {
    serviceScope,
    runPromise,
    instanceFor,
    cancellingQuit,
    closingByT3,
    syncOutcome,
    askReload,
    panesGone,
  } = host;
  let nextViewerId = 0;
  let nextShownAt = 0;
  // The size the last pane asked for, any program's: a program starts at it, so one whose window
  // never follows its display (Wine 9 and 10's desktops) still fits a pane that size.
  let lastPaneSize = LAUNCH_SIZE;

  const broadcast = (instance: Instance, message: HostedBlenderStreamServerMessage) =>
    Effect.forEach(
      instance.viewers,
      (viewer) => Queue.offer(viewer.queue, { _tag: "message", message }),
      { discard: true },
    );

  const controlMessage = (
    instance: Instance,
    viewer: ViewerEntry,
  ): HostedBlenderStreamServerMessage => ({
    type: "control",
    canOperate: viewer.canOperate,
    controller:
      instance.session.controller === null
        ? "unclaimed"
        : instance.session.controller === viewer.id
          ? "you"
          : "another-viewer",
  });

  const broadcastControl = (instance: Instance) =>
    Effect.forEach(
      instance.viewers,
      (viewer) =>
        Queue.offer(viewer.queue, { _tag: "message", message: controlMessage(instance, viewer) }),
      { discard: true },
    );

  // Both run inside the session's order, so a handoff's releases follow everything the last
  // controller sent and nothing it sent can land after them.
  // Checked as each input is sent, not as it is queued: input queued before the agent's call
  // started is refused too. Letting go of a key or button still held always goes through.
  const sendInput = (instance: Instance, command: HelperCommand) =>
    runPromise(
      Effect.suspend(() =>
        (!agentLocked(instance) || isRelease(command)) && instance.held.shouldSend(command)
          ? Effect.andThen(
              Effect.sync(() => {
                if (command.type === "keymap") {
                  instance.keymap = { layout: command.layout, variant: command.variant };
                }
              }),
              instance.helper(command),
            )
          : Effect.void,
      ),
    );
  const releaseHeld = (instance: Instance) =>
    runPromise(
      Effect.suspend(() =>
        Effect.forEach(instance.held.releaseAll(), instance.helper, { discard: true }),
      ),
    );
  // Refusals (control changed, Blender gone) mean the input no longer applies.
  const settle = (work: Promise<unknown>) =>
    Effect.promise(() => work.then(Function.constUndefined, Function.constUndefined));

  /** The viewer that most recently opened or showed its pane, among those that `match`. */
  const latestShown = (instance: Instance, match: (viewer: ViewerEntry) => boolean) => {
    let latest: ViewerEntry | null = null;
    for (const viewer of instance.viewers) {
      if (match(viewer) && (latest === null || viewer.shownAt > latest.shownAt)) latest = viewer;
    }
    return latest;
  };

  /** The viewer whose acks set the bitrate: the one in control, else the latest on screen. */
  const leadViewer = (instance: Instance) =>
    instance.viewers.find(
      (viewer) => viewer.visible && viewer.id === instance.session.controller,
    ) ?? latestShown(instance, (viewer) => viewer.visible);

  // The display follows the viewer in control, or else the latest pane shown. A floating
  // player that never sends a size leaves the display as it is.
  const applySize = (instance: Instance) =>
    Effect.suspend(() => {
      const sizer =
        instance.viewers.find(
          (viewer) => viewer.size !== null && viewer.id === instance.session.controller,
        ) ??
        latestShown(instance, (viewer) => viewer.size !== null && viewer.visible) ??
        latestShown(instance, (viewer) => viewer.size !== null);
      if (sizer?.size == null) return Effect.void;
      const size = displaySize(sizer.size.width, sizer.size.height);
      const key = `${size.width}x${size.height}`;
      if (key === instance.displaySize) return Effect.void;
      instance.displaySize = key;
      return instance.helper({ type: "resize", ...size });
    });

  // Runs from both a viewer's input and its detach, inside their spans.
  const releaseControl = Effect.fnUntraced(function* (instance: Instance, viewer: ViewerEntry) {
    if (instance.session.controller !== viewer.id) return;
    const releasing = instance.session.disconnect(viewer.id, () => releaseHeld(instance));
    yield* broadcastControl(instance);
    yield* settle(releasing);
    yield* applySize(instance);
  });

  // Input arrives for every pointer move; it shares the viewer's stream span.
  const handleViewerInput = Effect.fnUntraced(function* (
    instance: Instance,
    viewer: ViewerEntry,
    message: HostedBlenderViewerMessage,
  ) {
    const owner = instance.session.controller;
    switch (message.type) {
      case "takeControl": {
        if (!viewer.canOperate || owner === viewer.id) return;
        // While the agent's call runs nobody takes control: this viewer keeps what it was told.
        if (agentLocked(instance)) {
          return yield* Queue.offer(viewer.queue, {
            _tag: "message",
            message: controlMessage(instance, viewer),
          });
        }
        // Someone else won the race: tell this viewer, whose view of control is stale.
        if (owner !== null && !message.takeOver) {
          return yield* Queue.offer(viewer.queue, {
            _tag: "message",
            message: controlMessage(instance, viewer),
          });
        }
        const handoff =
          owner === null
            ? Promise.resolve()
            : instance.session.disconnect(owner, () => releaseHeld(instance));
        const taking = instance.session.take(viewer.id);
        yield* broadcastControl(instance);
        yield* settle(Promise.all([handoff, taking]));
        return yield* applySize(instance);
      }
      case "releaseControl":
        return yield* releaseControl(instance, viewer);
      // The stream route answers a ping itself; one reaching here asks nothing of the program.
      case "ping":
        return;
      default: {
        if (owner !== viewer.id) return;
        // Acting in the pane after its prompt went is what says the person cancelled the close.
        const closing = instance.closing;
        if (
          closing?.shown === "dismissed" &&
          (message.type === "key" || message.type === "button") &&
          message.pressed
        ) {
          closing.shown = "cancelled";
          yield* syncOutcome(instance);
        }
        const command = helperCommandForInput(message);
        return yield* settle(instance.session.human(viewer.id, () => sendInput(instance, command)));
      }
    }
  });

  const statsMessage = (instance: Instance): HostedBlenderStreamServerMessage | null =>
    instance.stats === null
      ? null
      : {
          type: "stats",
          ...instance.stats,
          memoryBytes: instance.memoryBytes,
          ...(instance.gpuMemoryBytes === null ? {} : { gpuMemoryBytes: instance.gpuMemoryBytes }),
        };

  // Keyframe requests, packets, control lines, memory samples and viewer detaches run many times
  // per instance; they share its `HostedProgram.run` span instead of each opening one.
  const requestKeyframe: (instance: Instance) => Effect.Effect<void> = Effect.fnUntraced(function* (
    instance: Instance,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const wait = instance.lastKeyframeRequest + KEYFRAME_REQUEST_INTERVAL_MS - now;
    if (wait > 0) {
      // Deferred, not dropped: on an idle viewport no later frame would ask again.
      if (instance.keyframeDeferred) return;
      instance.keyframeDeferred = true;
      yield* Effect.sleep(wait).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            instance.keyframeDeferred = false;
            return requestKeyframe(instance);
          }),
        ),
        Effect.forkIn(serviceScope),
      );
      return;
    }
    instance.lastKeyframeRequest = now;
    yield* instance.helper({ type: "keyframe" });
  });

  const setBitrate = (instance: Instance, kbps: number | null) =>
    kbps === null ? Effect.void : instance.helper({ type: "bitrate", kbps });

  // With no viewer on screen, capture and encoding stop entirely, and the helper gives its encoder
  // back; it resumes on a keyframe.
  const applyCapture = (instance: Instance) =>
    Effect.suspend(() => {
      const wanted = instance.viewers.some((viewer) => viewer.visible);
      if (wanted === instance.capturing) return Effect.void;
      // A Blender being saved, closed or quit isn't resumed; a failed save catches up. Nobody
      // watching always pauses it.
      if (wanted && closingByT3(instance)) return Effect.void;
      instance.capturing = wanted;
      return instance.helper({ type: wanted ? "resume" : "pause" });
    });

  // A viewer that joins or shows its pane starts on a keyframe, whatever was asked for lately.
  const joinOnKeyframe = (instance: Instance) =>
    Effect.suspend(() => {
      instance.lastKeyframeRequest = Number.NEGATIVE_INFINITY;
      return requestKeyframe(instance);
    });

  const detach = Effect.fnUntraced(function* (instance: Instance, entry: ViewerEntry) {
    const index = instance.viewers.indexOf(entry);
    if (index >= 0) instance.viewers.splice(index, 1);
    yield* Queue.shutdown(entry.queue);
    // Its pause (and the encoder it gives back) goes first: the program a rail switch shows next
    // may be asking for an encoder now, before this one's input is let go.
    yield* applyCapture(instance);
    yield* releaseControl(instance, entry);
    yield* applySize(instance);
    yield* panesGone(instance);
  });

  // Showing a pane joins on a keyframe, as attaching does; a hidden pane gets no frames.
  const setVisible = Effect.fn("HostedProgram.setVisible")(function* (
    instance: Instance,
    entry: ViewerEntry,
    visible: boolean,
  ) {
    if (entry.visible === visible) return;
    entry.visible = visible;
    entry.flow.resync();
    if (visible) entry.shownAt = nextShownAt++;
    yield* applyCapture(instance);
    yield* applySize(instance);
    if (visible) {
      yield* joinOnKeyframe(instance);
      yield* askReload(instance);
    } else {
      yield* panesGone(instance);
    }
  });

  // Acks arrive for every frame; they share the viewer's stream span.
  const ackFrame = Effect.fnUntraced(function* (instance: Instance, entry: ViewerEntry) {
    const now = yield* Clock.currentTimeMillis;
    const { send, latencyMs, measuresLink, requestKeyframe: wantsKeyframe } = entry.flow.ack(now);
    for (const frame of send) yield* Queue.offer(entry.queue, { _tag: "frame", data: frame.data });
    if (wantsKeyframe) yield* requestKeyframe(instance);
    if (latencyMs === null || !measuresLink || leadViewer(instance) !== entry) return;
    if (instance.bitrateLead !== entry.id) {
      instance.bitrateLead = entry.id;
      instance.bitrate.reset();
    }
    yield* setBitrate(instance, instance.bitrate.ack(latencyMs, now));
  });

  const attachViewer: HostedProgram["Service"]["attachViewer"] = Effect.fn(
    "HostedProgram.attachViewer",
  )(function* (threadId, { canOperate, role, visible = true, profile }) {
    yield* Effect.annotateCurrentSpan({ threadId, canOperate, role, visible, profile });
    const instance = instanceFor(threadId, role, profile);
    // Nor a viewer: the master may still quit under it.
    if (instance === undefined || cancellingQuit(instance)) return { _tag: "stopped" as const };
    if (instance.viewers.length >= MAX_VIEWERS) return { _tag: "full" as const };
    const entry: ViewerEntry = {
      id: `viewer-${nextViewerId++}`,
      canOperate,
      // ViewerFlow bounds the frames queued here; the rest are small, infrequent messages.
      queue: yield* Queue.unbounded<ProgramViewerOutput>(),
      flow: new ViewerFlow(),
      size: null,
      visible,
      shownAt: nextShownAt++,
    };
    instance.viewers.push(entry);
    yield* Effect.addFinalizer(() => detach(instance, entry));
    const initial: HostedBlenderStreamServerMessage[] = [
      controlMessage(instance, entry),
      { type: "cursor", captured: instance.cursorCaptured },
    ];
    if (instance.viewport) initial.push({ type: "viewport", ...instance.viewport });
    const stats = statsMessage(instance);
    if (stats) initial.push(stats);
    yield* Queue.offerAll(
      entry.queue,
      initial.map((message) => ({ _tag: "message" as const, message })),
    );
    yield* applyCapture(instance);
    if (visible) {
      yield* joinOnKeyframe(instance);
      yield* askReload(instance);
    }
    return {
      _tag: "attached" as const,
      viewer: {
        output: entry.queue,
        ack: Effect.suspend(() => ackFrame(instance, entry)),
        resize: (width, height) =>
          Effect.suspend(() => {
            entry.size = { width, height };
            lastPaneSize = displaySize(width, height);
            return applySize(instance);
          }),
        setVisible: (visible) => setVisible(instance, entry, visible),
        input: (message) => handleViewerInput(instance, entry, message),
      },
    };
  });

  return {
    broadcast,
    releaseHeld,
    settle,
    applySize,
    statsMessage,
    requestKeyframe,
    applyCapture,
    attachViewer,
    launchSize: () => lastPaneSize,
  };
};
