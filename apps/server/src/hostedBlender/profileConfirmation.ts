// @effect-diagnostics nodeBuiltinImport:off - a profile's revision is a synchronous hash of it.
import * as NodeCrypto from "node:crypto";

import type { HostedProgramProfile } from "@t3tools/contracts";

const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canonical)
    : typeof value === "object" && value !== null
      ? Object.fromEntries(
          Object.keys(value)
            .toSorted()
            .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
        )
      : value;

/**
 * Everything the profile is but its confirmation, hashed: what it finds, runs and sets, the hook
 * it loads, and its MCP's command and environment. A changed field of any kind asks the person
 * again.
 */
export const revisionOf = (profile: HostedProgramProfile) => {
  const { confirmed: _confirmed, ...rest } = profile;
  return NodeCrypto.createHash("sha256")
    .update(JSON.stringify(canonical(rest)))
    .digest("hex");
};

/**
 * Whether a person stands behind exactly this profile, launch and MCP alike: T3 ships it, or a
 * person approved this revision of it. Gate anything that runs a profile's commands on it.
 */
export const isConfirmed = (profile: HostedProgramProfile) =>
  profile.origin === "shipped" || profile.confirmed?.revision === revisionOf(profile);
