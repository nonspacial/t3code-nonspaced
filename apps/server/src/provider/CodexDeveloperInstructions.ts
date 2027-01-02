import type { AgentFeedbackMode } from "@t3tools/contracts/settings";
import type { V2AdditionalContextEntry } from "effect-codex-app-server/schema";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";

import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_HOSTED_PROGRAMS_INSTRUCTIONS,
  t3CodeOrchestrationSections,
} from "@t3tools/provider-core/server/orchestrationInstructions";

import { hostedProgramInstructions } from "../hostedProgram/profileRoute.ts";

/** Codex silently truncates additionalContext values over 1,000 tokens, counted as UTF-8 bytes / 4. */
export const CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES = 4_000;

export interface T3CodeToolAvailability {
  readonly browser: boolean;
  readonly device: boolean;
  /** T3 gave the session hosted programs: their tools and Blender's MCP servers. */
  readonly hostedBlender?: boolean;
  readonly nativeSubagents?: boolean;
  readonly homeWidgets?: boolean;
  /** Its brief comes with its messages, so it gets none of the general sections. */
  readonly captain?: boolean;
}

const normalizeAvailability = (
  availability: boolean | T3CodeToolAvailability,
): T3CodeToolAvailability =>
  typeof availability === "boolean" ? { browser: availability, device: false } : availability;

/** Whole paragraphs packed into values within the cap, so a long section is never cut mid-step. */
const withinCap = (section: string): ReadonlyArray<string> =>
  section.split("\n\n").reduce<Array<string>>((values, paragraph) => {
    const last = values.at(-1);
    const joined = last === undefined ? paragraph : `${last}\n\n${paragraph}`;
    if (
      last !== undefined &&
      Buffer.byteLength(joined, "utf8") <= CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES
    ) {
      values[values.length - 1] = joined;
    } else {
      values.push(paragraph);
    }
    return values;
  }, []);

/** Instructions for unavailable tools would steer the model away from its remaining automation. */
const toolInstructions = (tools: T3CodeToolAvailability): string =>
  [
    tools.browser ? T3_CODE_BROWSER_TOOL_INSTRUCTIONS : "",
    tools.device ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS : "",
  ]
    .filter(Boolean)
    .join("\n\n");

export interface CodexRuntimeInfo {
  readonly agentFeedback?: AgentFeedbackMode;
  readonly model: string;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
}

/** Keep this outside collaboration mode; model-catalog mode text overrides client developer_instructions. */
export function buildCodexAdditionalContext(
  runtime: CodexRuntimeInfo,
  toolsAvailable: boolean | T3CodeToolAvailability = true,
): Record<string, V2AdditionalContextEntry> {
  const availability = normalizeAvailability(toolsAvailable);
  const captain = availability.captain === true;
  const tools = captain ? "" : toolInstructions(availability);
  const hostedBlender = availability.hostedBlender === true;
  // Split values to fit per-entry caps; number keys because Codex emits them in key order.
  return {
    ...Object.fromEntries(
      (captain
        ? []
        : t3CodeOrchestrationSections(availability.nativeSubagents, {
            themeRouting: true,
            widgetRouting: availability.homeWidgets === true,
          })
      ).map((section, index) => [
        `t3_code_orchestration_${String(index + 1).padStart(2, "0")}`,
        { kind: "application" as const, value: section },
      ]),
    ),
    t3_code_runtime: {
      kind: "application",
      value: buildRuntimeInstructions({
        harness: "Codex",
        ...runtime,
        pullRequestLinking: !captain,
      }),
    },
    ...(tools ? { t3_code_tools: { kind: "application", value: tools } } : {}),
    // Entries of their own: with the browser and device text they would pass the per-entry cap.
    ...(hostedBlender
      ? Object.fromEntries(
          hostedProgramInstructions(T3_CODE_HOSTED_PROGRAMS_INSTRUCTIONS)
            .flatMap(withinCap)
            .map((value, index) => [
              `t3_code_hosted_programs_${String(index + 1).padStart(2, "0")}`,
              { kind: "application" as const, value },
            ]),
        )
      : {}),
  };
}
