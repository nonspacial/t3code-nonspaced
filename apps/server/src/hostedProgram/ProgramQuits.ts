import { HostedProgramError } from "@t3tools/contracts/hostedBlender";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { hookSupports } from "./controlHook.ts";
import type { HelperWindow } from "./HelperProtocol.ts";
import type { HooklessTimings, ProgramTest } from "./HostedProgram.ts";
import {
  type Closing,
  type Instance,
  type QuitRequest,
  quitLive,
  quitsByBoundedHook,
  stopWaiting,
  type UnkeepableEdits,
} from "./programInstance.ts";

/** A quit's deadline as the hook reads it, short of T3's own so its answer arrives first. */
export const QUIT_ANSWER_MARGIN = Duration.seconds(1);

/**
 * How an ending waits: until `until` (epoch ms). Settling never stops a Blender that said it is
 * saving or writing its quit copy; a shutdown has one deadline for everything, then stops it.
 */
export interface Deadline {
  readonly until: number;
  readonly shutdown: boolean;
}

export const deadlineIn = (timeout: Duration.Input, shutdown: boolean) =>
  Clock.currentTimeMillis.pipe(
    Effect.map((now): Deadline => ({ until: now + Duration.toMillis(timeout), shutdown })),
  );

export const within = <A, E>(effect: Effect.Effect<A, E>, deadline: Deadline) =>
  Clock.currentTimeMillis.pipe(
    Effect.flatMap((now) => effect.pipe(Effect.timeoutOption(Math.max(0, deadline.until - now)))),
  );

/** What the quits need from the service whose programs they end. */
export interface QuitsHost {
  readonly hooklessTimings: HooklessTimings;
  readonly shuttingDown: () => boolean;
  readonly tracked: (instance: Instance) => ReadonlyArray<QuitRequest>;
  readonly acknowledged: (instance: Instance) => boolean;
  readonly quitTimeoutOf: (instance: Instance) => Duration.Input;
  readonly newQuit: (
    instance: Instance,
    kind: QuitRequest["kind"],
    by: QuitRequest["by"],
    options?: {
      readonly filepath?: string | undefined;
      readonly hold?: boolean;
      readonly deadline?: Deadline;
      readonly phase?: QuitRequest["phase"];
    },
  ) => Effect.Effect<QuitRequest>;
  readonly doneWaiting: (instance: Instance, request: QuitRequest) => Effect.Effect<void>;
  readonly writeRunFacts: (instance: Instance) => Effect.Effect<void>;
  readonly syncOutcome: (instance: Instance) => Effect.Effect<void>;
  readonly closeAnswered: (
    instance: Instance,
    evidence: ProgramTest["evidence"],
  ) => Effect.Effect<void>;
  readonly revokeAgentListener: (instance: Instance) => Effect.Effect<void>;
  readonly publishNow: () => Effect.Effect<void>;
  readonly keepOpen: (
    instance: Instance,
    request: QuitRequest,
    why: UnkeepableEdits | "noReply" | "expired",
  ) => Effect.Effect<void>;
  readonly stayOpen: (instance: Instance) => Effect.Effect<void>;
}

/**
 * Every way T3 ends a program: a forced stop, a quit sent to its hook, a close sent as its ✕, and
 * the waits between, each matched to its own `QuitRequest`.
 */
export const makeQuits = Effect.fnUntraced(function* (host: QuitsHost) {
  const {
    hooklessTimings,
    tracked,
    acknowledged,
    quitTimeoutOf,
    newQuit,
    doneWaiting,
    writeRunFacts,
    syncOutcome,
    closeAnswered,
    revokeAgentListener,
    publishNow,
    keepOpen,
    stayOpen,
  } = host;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  // Last resort: the helper stops Blender with SIGTERM, then SIGKILL, as the quit T3 asked.
  const forceQuit = Effect.fn("HostedProgram.forceQuit")(function* (
    instance: Instance,
    request: QuitRequest,
  ) {
    if (quitLive(request)) request.phase = "stopping";
    if (instance.fiber) yield* Fiber.interrupt(instance.fiber);
  });

  const pastDeadline = Effect.fnUntraced(function* (
    instance: Instance,
    deadline: Deadline,
    request: QuitRequest,
  ) {
    if (!deadline.shutdown && acknowledged(instance)) {
      // Another hook said it is quitting but may never finish: T3 stops waiting, and says so,
      // but never stops it. Only a deleted thread waits it out, as for Blender.
      if (quitsByBoundedHook(instance) && request.by !== "deleted") {
        const ended = yield* Deferred.await(instance.ended).pipe(
          Effect.timeoutOption(hooklessTimings.hookAnswer),
        );
        return Option.isSome(ended) ? undefined : ("inProgress" as const);
      }
      return yield* Deferred.await(instance.ended);
    }
    // T3 is exiting, but this Blender said it is saving or writing its quit copy, which is then
    // the only copy of its latest work: it is left to finish, never stopped mid-write.
    if (deadline.shutdown && acknowledged(instance)) {
      instance.released = true;
      // Before the outcome, so a salvage that reads `released` reads the discard with it.
      yield* writeRunFacts(instance);
      if (instance.stateDir !== null) {
        yield* fileSystem
          .writeFileString(path.join(instance.stateDir, "outcome"), "released")
          .pipe(Effect.ignore);
      }
      yield* instance.helper({ type: "detach" });
      return yield* forceQuit(instance, request);
    }
    // Saves go through a temporary file, so stopping Blender never damages the user's file.
    instance.stopNow = deadline.shutdown;
    // A program its hook can't quit says nothing of it as it dies: the record says T3 stopped
    // it, whichever close it was waiting on.
    if (!hookSupports(instance.profile, "quit")) {
      yield* newQuit(instance, "stop", deadline.shutdown ? "shutdown" : "deleted", {
        phase: "stopping",
      });
    }
    yield* forceQuit(instance, request);
  });

  /** Past the deadline a held quit leaves a Blender that never said it is quitting running. */
  const awaitEnded = Effect.fnUntraced(function* (
    instance: Instance,
    deadline: Deadline,
    request: QuitRequest,
    hold = false,
  ) {
    const ended = yield* within(Deferred.await(instance.ended), deadline);
    if (Option.isSome(ended)) return;
    if (hold && !deadline.shutdown && !acknowledged(instance)) return "noReply" as const;
    return yield* pastDeadline(instance, deadline, request);
  });

  /**
   * Asks the add-on to quit without saving, waiting until the deadline for it to connect. One
   * that may leave Blender open (a discard, a held quit) is refused by the add-on once T3 has
   * stopped waiting, so what T3 then says stays true.
   */
  const sendQuit = Effect.fnUntraced(function* (
    instance: Instance,
    request: QuitRequest,
    deadline: Deadline,
  ) {
    request.phase = "asking";
    request.deadline = deadline.until;
    const connected = yield* within(Deferred.await(instance.controlReady), deadline).pipe(
      Effect.raceFirst(Deferred.await(instance.ended).pipe(Effect.as(Option.none()))),
    );
    const control = instance.control;
    if (Option.isNone(connected) || control === null) return false;
    instance.asked.set(request.id, "quit");
    // Short of T3's own deadline, so an answer to one Blender takes reaches T3 before it.
    yield* control
      .write(
        instance.hook.quitLine({
          ...request,
          deadline: deadline.until - Duration.toMillis(QUIT_ANSWER_MARGIN),
        }),
      )
      .pipe(Effect.raceFirst(Deferred.await(control.closed)));
    return true;
  });

  /** The file a Save and quit Blender began is saving, until it fails. */
  const savingFileOf = (instance: Instance) => {
    const heard = instance.pendingSave?.request.heard;
    return heard?._tag === "saving" || heard?._tag === "saved" ? heard.filepath : null;
  };

  /**
   * The person's Quit without saving, or a quit of a Blender still starting. A discard names the
   * file the dialog showed: Blender refuses it with another open, and stays open.
   */
  const quitWithoutSaving = Effect.fn("HostedProgram.quitWithoutSaving")(function* (
    instance: Instance,
    filepath?: string,
    /** The person's discard, which stops only a Blender that confirmed it. */
    discard = false,
  ) {
    // The person's last discard went unheard; another unheard one stops Blender.
    const previous = instance.quit;
    const askedBefore =
      discard &&
      previous?.kind === "discard" &&
      previous.phase === "gaveUp" &&
      previous.heard._tag === "nothing";
    const deadline = yield* deadlineIn(quitTimeoutOf(instance), false);
    const request = yield* newQuit(instance, discard ? "discard" : "stop", "person", {
      filepath,
      deadline,
    });
    return yield* Effect.gen(function* () {
      // The add-on ends the agent's grant as it takes the quit; one that leaves Blender open
      // leaves the grant too. A Blender T3 stops loses it here.
      const stop = revokeAgentListener(instance).pipe(Effect.andThen(forceQuit(instance, request)));
      // A program its hook can't quit is only quit so while still starting, with no window.
      if (!hookSupports(instance.profile, "quit")) return yield* stop;
      // Quitting a Blender still starting has nothing of its session to keep. A discard its
      // dropped connection can't carry is unconfirmed like any other, never a stop.
      const connected = yield* Deferred.isDone(instance.controlReady);
      if (instance.control === null && !(discard && connected)) return yield* stop;
      const sent = instance.control !== null && (yield* sendQuit(instance, request, deadline));
      if (!sent && !discard) return yield* stop;
      const outcome = sent
        ? yield* within(
            Effect.raceFirst(
              Deferred.await(instance.ended).pipe(Effect.as("ended" as const)),
              Deferred.await(request.settled).pipe(Effect.as("settled" as const)),
            ),
            deadline,
          )
        : Option.none();
      if (Option.isSome(outcome) && outcome.value === "ended") return;
      if (request.heard._tag === "refused") {
        request.phase = "gaveUp";
        stopWaiting(instance, request.id);
        yield* stayOpen(instance);
        return yield* new HostedProgramError({ reason: "openFileChanged" });
      }
      // Unheard, the discard may still be waiting in a busy Blender that has another file open
      // by now, so nothing is stopped as a discard, and the add-on refuses it once it is read.
      // A Save and quit stuck saving the named file is that file's, and Blender can't open another.
      const saving = savingFileOf(instance);
      // A hook T3 doesn't stop on its word confirms a discard only by taking that discard.
      const confirmed = instance.hook.stopsOnItsWord
        ? tracked(instance).some((quit) => quit.heard._tag === "accepted") ||
          (saving !== null && (filepath === undefined || saving === filepath))
        : request.heard._tag === "accepted";
      if (discard && !confirmed) {
        request.phase = "gaveUp";
        // From now, before anything waits: a late acceptance must not make it a discard.
        stopWaiting(instance, request.id);
        // Another hook never said which file it would discard: it is never stopped for one.
        if (!askedBefore || !instance.hook.stopsOnItsWord) {
          yield* stayOpen(instance);
          return yield* new HostedProgramError({ reason: "discardUnconfirmed" });
        }
        // Asked twice and silent both times: stopped, but ended as a crash is, so what it last
        // autosaved is kept and only Discard on its card, naming the file, removes it.
        yield* revokeAgentListener(instance);
        if (instance.fiber) yield* Fiber.interrupt(instance.fiber);
        return;
      }
      // It said it is quitting the file the person chose to lose, or this is no discard: past
      // the deadline it is stopped; saves never damage the file. Never another program on its
      // hook's word alone: it runs on, still quitting.
      if (discard && !instance.hook.stopsOnItsWord) {
        return yield* new HostedProgramError({ reason: "quitInProgress" });
      }
      return yield* stop;
    }).pipe(Effect.ensuring(doneWaiting(instance, request)));
  });

  /**
   * Quits without saving, so Blender writes its quit copy, which the run keeps to reopen. With
   * `hold`, a Blender with edits outside the .blend stays open, and this returns which; one
   * that doesn't answer stays open too, returning `noReply`.
   */
  const end = Effect.fn("HostedProgram.end")(function* (
    instance: Instance,
    given: Deadline,
    by: QuitRequest["by"],
    hold = false,
  ) {
    yield* Effect.annotateCurrentSpan({ threadId: instance.threadId, shutdown: given.shutdown });
    // Gone already: how it ended was settled when the helper exited.
    if (instance.exitQuits !== null) return yield* Deferred.await(instance.ended);
    // A held quit may leave Blender open for the agent to save what holds it: the add-on ends
    // the grant itself once it quits. Any other close is no longer the agent's.
    const holds = hold && !host.shuttingDown() && !given.shutdown;
    if (!holds) yield* revokeAgentListener(instance);
    // A close already under way answers this one too; a background one is owed if it goes unheard.
    const live = instance.quit;
    if (live?.kind === "close" && quitLive(live)) {
      if (live.by === "person" && (by === "settle" || by === "switchOff")) live.by = by;
      // Blender's answer to that close answers this one: the edits that hold it, or too late.
      const answered = holds
        ? yield* within(
            Effect.raceFirst(
              Deferred.await(instance.ended).pipe(Effect.as(false)),
              Deferred.await(live.settled).pipe(Effect.as(true)),
            ),
            given,
          )
        : Option.none();
      if (Option.isSome(answered) && answered.value) {
        return live.heard._tag === "held" ? live.heard.edits : ("expired" as const);
      }
      return yield* awaitEnded(instance, given, live, holds);
    }
    // Marked first, so a connection dropping during the stop reads as this close, not a loss.
    const request = yield* newQuit(instance, "close", by, { hold: holds, phase: "queued" });
    return yield* closeWith(instance, request, given, holds).pipe(
      Effect.ensuring(doneWaiting(instance, request)),
    );
  });

  // Runs inside end's span.
  const closeWith = Effect.fnUntraced(function* (
    instance: Instance,
    request: QuitRequest,
    given: Deadline,
    holds: boolean,
  ) {
    let deadline = given;
    // A Save and quit already under way decides first; only a failed one leaves work to keep.
    // Settling waits however long a save Blender has begun takes; one still queued in a busy
    // Blender, never begun by the deadline, is left to run if this close holds, and otherwise
    // stopped as any unanswered quit is. A shutdown keeps its one deadline.
    const pending = instance.pendingSave;
    if (pending !== null) {
      const answered = yield* within(Deferred.await(pending.done), deadline);
      if (Option.isNone(answered) && (deadline.shutdown || !acknowledged(instance))) {
        if (holds) return yield* keepOpen(instance, request, "noReply");
        return yield* pastDeadline(instance, deadline, request);
      }
      const saved = Option.isSome(answered) ? answered.value : yield* Deferred.await(pending.done);
      if (saved) return yield* awaitEnded(instance, deadline, request);
      // Blender stays open after a failed save; the recovery quit gets a deadline of its own.
      if (!deadline.shutdown) deadline = yield* deadlineIn(quitTimeoutOf(instance), false);
      // A save lost with its connection usually means Blender is gone (a crash): its run ends
      // on its own and keeps what it left as such.
      const control = instance.control;
      if (control === null || (yield* Deferred.isDone(control.closed))) {
        const ended = yield* within(Deferred.await(instance.ended), deadline);
        if (Option.isSome(ended)) return;
      }
    }
    request.phase = "asking";
    if (instance.stateDir !== null && hookSupports(instance.profile, "quit")) {
      // If the server stops before this run ends, the next start still reads it as closed.
      yield* fileSystem
        .writeFileString(path.join(instance.stateDir, "outcome"), "closing")
        .pipe(Effect.ignore);
    }
    if (!hookSupports(instance.profile, "quit")) {
      const answer = yield* askClose(instance, request, deadline);
      if (answer === "ended") return;
      // A close is sent once and never on T3's clock: the person answers the program's own
      // prompt in the pane. One closing out of sight has the windowless grace to finish.
      if (holds) {
        if (answer === "finishing") return;
        request.phase = "gaveUp";
        // It stays open: a save confirmed for this close no longer has the last word.
        instance.saved = false;
        yield* stayOpen(instance);
        return answer === "noAnswer"
          ? ("noReply" as const)
          : answer === "prompt"
            ? undefined
            : answer;
      }
      // T3 stopping or a deleted thread: after the wait T3 stops it.
      return yield* awaitEnded(instance, deadline, request);
    }
    // A Blender still starting has until the deadline to connect, so its session is kept.
    // One still loading by then is left to load, as a busy one is.
    if (!(yield* sendQuit(instance, request, deadline))) {
      if (holds && !(yield* Deferred.isDone(instance.ended))) {
        return yield* keepOpen(instance, request, "noReply");
      }
      return yield* pastDeadline(instance, deadline, request);
    }
    if (holds) {
      const outcome = yield* within(
        Effect.raceFirst(
          Deferred.await(instance.ended).pipe(Effect.as(false)),
          Deferred.await(request.settled).pipe(Effect.as(true)),
        ),
        deadline,
      );
      if (Option.isNone(outcome)) {
        // Busy past the deadline (a render, a bake, a long load): left as it is, and the
        // add-on refuses the quit once it reads it.
        if (!acknowledged(instance) && !host.shuttingDown()) {
          return yield* keepOpen(instance, request, "noReply");
        }
        return yield* pastDeadline(instance, deadline, request);
      }
      if (!outcome.value) return;
      const heard = request.heard;
      if (heard._tag !== "held") return yield* keepOpen(instance, request, "expired");
      // T3 stopping meanwhile can't wait for the edits to be saved.
      if (host.shuttingDown()) {
        const again = yield* newQuit(instance, "close", "shutdown");
        return yield* Effect.gen(function* () {
          yield* sendQuit(instance, again, deadline);
          return yield* awaitEnded(instance, deadline, again);
        }).pipe(Effect.ensuring(doneWaiting(instance, again)));
      }
      return yield* keepOpen(instance, request, heard.edits);
    }
    return yield* awaitEnded(instance, deadline, request, holds);
  });

  /**
   * Asks a program without a hook to close, as a click on its ✕ does, and reads what it did from
   * its windows and its exit: it ended, opened its own prompt over its main window, lost its
   * windows while still running, or showed nothing within the answer window.
   */
  const askClose = Effect.fnUntraced(function* (
    instance: Instance,
    request: QuitRequest,
    given: Deadline,
  ) {
    const listed = yield* SubscriptionRef.get(instance.windows);
    const previous = instance.closing;
    // Its prompt from an earlier close is still up, which another close would only cancel.
    if (previous?.shown === "prompt" && listed.some((window) => window.id === previous.prompt)) {
      return "prompt" as const;
    }
    const closing: Closing = {
      id: request.id,
      request,
      ack: yield* Deferred.make<number | null>(),
      before: new Set(listed.map((window) => window.id)),
      main: null,
      shown: "sent",
      prompt: null,
      cleanAsWindowsWent: null,
    };
    instance.closing = closing;
    yield* syncOutcome(instance);
    // In turn with input, so a close never lands inside an agent's keys or a drag; the wait for
    // that turn counts against the caller's deadline, never the program's answer window.
    const dispatched = yield* within(
      instance.inputLock.withPermits(1)(instance.helper({ type: "close", id: closing.id })),
      given,
    );
    // One answer window for the helper's word and the program's, from the close going out.
    const now = yield* Clock.currentTimeMillis;
    const answerTimeoutMs = instance.profile.close?.answerTimeoutMs;
    const deadline = {
      until: Math.min(
        now +
          (answerTimeoutMs === undefined
            ? Duration.toMillis(hooklessTimings.answer)
            : answerTimeoutMs),
        given.until,
      ),
      shutdown: given.shutdown,
    };
    const answered = yield* within(
      Effect.gen(function* () {
        if (Option.isNone(dispatched)) return yield* Effect.never;
        const main = yield* Effect.raceFirst(
          Deferred.await(closing.ack).pipe(Effect.asSome),
          Deferred.await(instance.ended).pipe(Effect.as(Option.none<number | null>())),
        );
        if (Option.isNone(main)) return "ended" as const;
        const asked = main.value;
        if (asked === null) return "noWindow" as const;
        const prompt = SubscriptionRef.changes(instance.windows).pipe(
          Stream.map((windows) =>
            windows.find((window) => window.parent === asked && !closing.before.has(window.id)),
          ),
          Stream.filter((window): window is HelperWindow => window !== undefined),
          Stream.runHead,
        );
        const shown = yield* Effect.raceFirst(
          Deferred.await(instance.ended).pipe(Effect.as(Option.none<HelperWindow>())),
          prompt,
        );
        if (Option.isNone(shown)) return "ended" as const;
        closing.prompt = shown.value.id;
        return "prompt" as const;
      }),
      deadline,
    );
    const answer = Option.isSome(answered)
      ? answered.value
      : (yield* SubscriptionRef.get(instance.windows)).length === 0
        ? ("finishing" as const)
        : // A prompt drawn inside the main window, a busy program, or a close it ignores: the
          // pane shows which, and a prompt window that opens later still counts as the prompt.
          ("noAnswer" as const);
    if (answer !== "ended") closing.shown = answer;
    if (answer === "prompt") yield* closeAnswered(instance, "observed");
    yield* syncOutcome(instance);
    yield* publishNow();
    return answer;
  });

  return { forceQuit, quitWithoutSaving, end };
});
