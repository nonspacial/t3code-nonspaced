import { ProviderTurnId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import type * as EffectWorker from "../src/orchestration-v2/EffectWorker.ts";
import type * as EventSink from "../src/orchestration-v2/EventSink.ts";
import type { ScriptedStartedTurn } from "./McpToolkitSupport.ts";

/** The scripted provider ends `started` normally, and T3 has handled its end. */
export const finishScriptedTurn = (
  { turn, events }: ScriptedStartedTurn,
  eventSink: EventSink.EventSinkV2["Service"],
  worker: EffectWorker.OrchestrationEffectWorkerV2["Service"],
) =>
  Effect.gen(function* () {
    const ended = yield* eventSink.latestSequence().pipe(
      Effect.flatMap((afterSequence) =>
        eventSink.stream({ afterSequence }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.id === turn.runId &&
              event.payload.status === "completed",
          ),
          Stream.runHead,
          Effect.forkChild,
        ),
      ),
    );
    const now = yield* DateTime.now;
    const driver = turn.providerThread.driver;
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
      { type: "provider_turn.updated", driver, providerTurn },
      {
        type: "turn.terminal",
        driver,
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
