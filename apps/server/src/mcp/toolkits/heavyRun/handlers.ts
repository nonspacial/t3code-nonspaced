import { HeavyRunToolError } from "@t3tools/contracts/heavyRun";
import * as Effect from "effect/Effect";

import * as AgentHeavyRuns from "../../../heavyRun/AgentHeavyRuns.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { HeavyRunToolkit } from "./tools.ts";

const handlers = {
  heavy_run: McpToolAccess.actsAsCaller(({ command, cancel, ...options }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { threadId } = (yield* McpInvocationContext.requireThreadScope(scope, "heavy_run"))
        .thread;
      const heavyRuns = yield* AgentHeavyRuns.AgentHeavyRuns;
      if ((command === undefined) === (cancel === undefined)) {
        return yield* new HeavyRunToolError({
          reason: "Pass `command` to run, or `cancel` with a run's `id`, not both.",
        });
      }
      const called =
        cancel === undefined
          ? heavyRuns.run({ threadId, command: command!, ...options })
          : heavyRuns.cancel({ threadId, id: cancel });
      return yield* called.pipe(
        Effect.mapError((error) => new HeavyRunToolError({ reason: error.message })),
      );
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof HeavyRunToolkit.tools>;

export const layer = McpToolAccess.toLayer(HeavyRunToolkit, handlers);
