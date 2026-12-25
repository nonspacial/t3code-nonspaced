// oxlint-disable effecttsgo/node-builtin-import -- a profile's revision is a synchronous hash of it.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import {
  type HostedProgramConfirmation,
  type HostedProgramProfile,
  HostedProgramProfileRevision,
} from "@t3tools/contracts/hostedProgram";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";

const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canonical)
    : typeof value === "object" && value !== null
      ? Object.fromEntries(
          Object.entries(value)
            .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([key, entry]) => [key, canonical(entry)]),
        )
      : value;

const brandRevision = HostedProgramProfileRevision.make;

/**
 * Everything the profile is but its confirmation, hashed: what it finds, runs and sets, the hook
 * it loads, and its MCP's command, environment and tools. A changed field of any kind asks the
 * person again.
 */
export const revisionOf = (profile: HostedProgramProfile): HostedProgramProfileRevision => {
  const { confirmed: _confirmed, ...rest } = profile;
  return brandRevision(
    NodeCrypto.createHash("sha256")
      .update(JSON.stringify(canonical(rest)))
      .digest("hex"),
  );
};

/** A `find` entry with a leading `~/` in the person's home; null where there is none. */
const homePath = (entry: string, environment: NodeJS.ProcessEnv) => {
  if (!entry.startsWith("~/")) return entry;
  const home = environment.HOME;
  return home === undefined || home === "" ? null : NodePath.join(home, entry.slice(2));
};

/**
 * The program the profile's `find` resolves to on this host now, as Settings, confirmation and a
 * launch all find it: the first entry that is an executable, by path (`~/` is the person's home)
 * or on PATH. Undefined when none is. Always absolute, as this server found it: the helper starts
 * it from its own private folder.
 */
export const findProgram = Effect.fnUntraced(function* (
  profile: HostedProgramProfile,
  environment?: NodeJS.ProcessEnv,
) {
  const resolve = yield* SpawnExecutableResolution;
  const platform = yield* HostProcess.Platform;
  const env = environment ?? (yield* HostProcess.Environment);
  for (const entry of profile.find) {
    const candidate = homePath(entry, env);
    if (candidate === null) continue;
    const found = yield* Effect.promise(async () => resolve(candidate, platform, env));
    if (found !== undefined) return NodePath.resolve(found);
  }
  return undefined;
});

/**
 * Whether `confirmation` approves a profile of `revision` whose `find` resolves to `program` now:
 * the profile as it is, with the same program. A shipped profile needs none until a person
 * overrides it; `HostedProgramProfiles` says which applies (`get(id).confirmed`, `executable`).
 */
export const isConfirmedAs = (
  confirmation: HostedProgramConfirmation | undefined,
  revision: HostedProgramProfileRevision,
  program: string | undefined,
) => confirmation?.revision === revision && confirmation.program === program;
