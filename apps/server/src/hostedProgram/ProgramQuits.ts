import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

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
