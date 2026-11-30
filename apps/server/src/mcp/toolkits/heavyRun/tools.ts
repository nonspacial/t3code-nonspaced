import {
  HeavyRunToolError,
  HeavyRunToolInput,
  HeavyRunToolResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as AgentHeavyRuns from "../../../heavyRun/AgentHeavyRuns.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const HeavyRunTool = Tool.make("heavy_run", {
  description:
    "Run a long or memory-heavy command (headless `blender -b`, renders, test or check suites that start many processes) through the machine's queue, shared by every agent here. It starts once it fits in free memory beside other runs; while it waits, the result says why and who holds the memory. Returns exit code, output tail, wait, run time and peak memory. A run past 30 s returns its `id` now, and its result reaches this thread when it ends; `cancel` with that `id` stops it. Not for quick commands.",
  parameters: HeavyRunToolInput,
  success: HeavyRunToolResult,
  failure: Schema.Union([HeavyRunToolError, OrchestratorMcpFailure]),
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    AgentHeavyRuns.AgentHeavyRuns,
    // The caller's thread, which McpToolAccess reads before the handler runs.
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Run a heavy command")
  // It runs a command: Claude's Plan mode blocks tools that are not read-only.
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const HeavyRunToolkit = Toolkit.make(HeavyRunTool);
