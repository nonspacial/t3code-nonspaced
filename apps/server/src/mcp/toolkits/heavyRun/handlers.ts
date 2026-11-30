import { HeavyRunToolError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as AgentHeavyRuns from "../../../heavyRun/AgentHeavyRuns.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as TaskFolders from "../../../workspace/TaskFolders.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { HeavyRunToolkit } from "./tools.ts";

const refused = (reason: string) => new HeavyRunToolError({ reason });

/**
 * The command runs as the server's user with no approval prompt, so it follows the rule for
 * the project's own commands: Full access only, and never in Plan mode.
 */
const requireFullAccess = Effect.fnUntraced(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threadId = (yield* McpInvocationContext.requireThreadScope(scope, "heavy_run")).thread
    .threadId;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  // A mode that can't be read might be Plan or below Full access: refusing is the safe answer.
  const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
  if (shell === null) {
    return yield* refused(
      "heavy_run needs this thread's mode, which T3 could not read. Try again.",
    );
  }
  if (shell.interactionMode === "plan") {
    return yield* refused(
      "heavy_run runs a command, and Plan mode is read-only. Ask the user to leave Plan mode first.",
    );
  }
  const maxRuntimeMode = (yield* ServerSettings.ServerSettingsService).managedPolicy?.limits
    ?.maxRuntimeMode;
  if (
    TaskFolders.projectCommandsForAgent(shell.linkOrigin, shell, maxRuntimeMode) !== "permitted"
  ) {
    return yield* refused(
      `heavy_run runs commands without asking the user, so it needs Full access, and this thread runs in ${shell.runtimeMode}. Run the command in your shell instead.`,
    );
  }
  return threadId;
});

const handlers = {
  heavy_run: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const threadId = yield* requireFullAccess();
      const heavyRuns = yield* AgentHeavyRuns.AgentHeavyRuns;
      return yield* heavyRuns
        .run({ threadId, ...input })
        .pipe(Effect.mapError((error) => refused(error.message)));
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof HeavyRunToolkit.tools>;

export const layer = McpToolAccess.toLayer(HeavyRunToolkit, handlers);
