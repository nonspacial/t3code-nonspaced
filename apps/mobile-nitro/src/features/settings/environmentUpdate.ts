import { createRuntimeCommand } from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";

import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { type EnvironmentReleaseSource, findEnvironmentUpdate } from "./environmentUpdate.logic.ts";

export const checkEnvironmentUpdate = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:settings:check-environment-update",
  concurrency: {
    mode: "singleFlight",
    key: (source: EnvironmentReleaseSource) =>
      `${source.releaseRepository ?? ""}@${source.serverVersion}`,
  },
  execute: (source: EnvironmentReleaseSource) =>
    findEnvironmentUpdate(source).pipe(Effect.timeout("20 seconds")),
});
