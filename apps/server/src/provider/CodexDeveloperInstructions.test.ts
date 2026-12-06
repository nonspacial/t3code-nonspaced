import * as NodeAssert from "node:assert/strict";

import { T3_CODE_HOSTED_PROGRAMS_INSTRUCTIONS } from "@t3tools/provider-core/server/orchestrationInstructions";

import { BLENDER_PROFILE } from "../hostedBlender/blenderProfile.ts";
import { describe, it } from "vite-plus/test";

import {
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
} from "./CodexDeveloperInstructions.ts";

describe("buildCodexAdditionalContext", () => {
  describe.each([
    { model: "custom-model", modelName: "Custom 🦊 Model", reasoningEffort: "xhigh" },
  ])("with runtime $model", (runtime) => {
    it.each([{ browser: true, device: true, hostedBlender: true }])(
      "keeps every entry within Codex's per-entry cap with tools %j",
      (availability) => {
        const context = buildCodexAdditionalContext(runtime, availability);

        for (const [key, entry] of Object.entries(context)) {
          // Codex counts ceil(UTF-8 bytes / 4) tokens, excluding keys and wrappers.
          const bytes = Buffer.byteLength(entry.value, "utf8");
          const limit = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES;
          NodeAssert.ok(
            bytes <= limit,
            `${key}: ${bytes} UTF-8 bytes exceeds Codex's ${limit}-byte per-entry cap by ${bytes - limit} bytes; split the instructions into separate entries to avoid silent truncation`,
          );
        }
      },
    );
  });
});

describe("Codex hosted programs context", () => {
  it("adds the hosted programs block and Blender's, each in its own entry, only when T3 gave the session hosted programs", () => {
    const runtime = { model: "gpt-6.1-sol" };
    const withBlender = buildCodexAdditionalContext(runtime, {
      browser: true,
      device: true,
      hostedBlender: true,
    });
    NodeAssert.equal(
      withBlender.t3_code_hosted_programs_01?.value,
      T3_CODE_HOSTED_PROGRAMS_INSTRUCTIONS,
    );
    NodeAssert.equal(
      withBlender.t3_code_hosted_programs_02?.value,
      BLENDER_PROFILE.agent.instructions,
    );
    NodeAssert.ok(!withBlender.t3_code_tools?.value.includes("hosted programs"));
    NodeAssert.ok(
      !Object.keys(buildCodexAdditionalContext(runtime, { browser: true, device: true })).some(
        (key) => key.startsWith("t3_code_hosted_programs"),
      ),
    );
  });
});
