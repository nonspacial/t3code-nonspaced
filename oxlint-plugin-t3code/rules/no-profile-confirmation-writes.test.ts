import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-profile-confirmation-writes");

describe("t3code/no-profile-confirmation-writes", () => {
  rule.valid(
    "allows reading and agents' unconfirmed saves",
    `import * as HostedProgramProfiles from "../hostedBlender/HostedProgramProfiles.ts";
     export const profiles = HostedProgramProfiles.HostedProgramProfiles;`,
  );

  rule.invalid(
    "reports an MCP toolkit importing the write side",
    `import * as HostedProgramProfileConfirmations from "../../../hostedBlender/HostedProgramProfileConfirmations.ts";
     export const writes = HostedProgramProfileConfirmations.HostedProgramProfileConfirmations;`,
  );

  rule.invalid(
    "reports a type-only import, which would still name the service to yield",
    `import type { HostedProgramProfileConfirmations } from "./HostedProgramProfileConfirmations.ts";
     export type Writes = HostedProgramProfileConfirmations;`,
  );

  rule.invalid(
    "reports a re-export",
    `export * from "./hostedBlender/HostedProgramProfileConfirmations.ts";`,
  );

  rule.invalid(
    "reports a dynamic import",
    `export const load = () => import("./hostedBlender/HostedProgramProfileConfirmations.ts");`,
  );
});
