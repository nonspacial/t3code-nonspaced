import type { HostedProgramProfile } from "@t3tools/contracts/hostedProgram";

import { BLENDER_HOOK } from "./blenderHook.ts";
import { CORE_HOOK, extensionOf, type ProgramHook } from "./controlHook.ts";

/** Each extension's hook facts, by the name a shipped profile's hook gives it. */
const EXTENSION_HOOKS = new Map<string, ProgramHook>([["blender", BLENDER_HOOK]]);

/**
 * A profile's hook facts, for code outside the service: its extension's, else the core
 * protocol's. The service's own hook adds the extension's calls, made with its state.
 */
export const hookFactsOf = (profile: HostedProgramProfile): ProgramHook => {
  const extension = extensionOf(profile);
  return (extension === undefined ? undefined : EXTENSION_HOOKS.get(extension)) ?? CORE_HOOK;
};

/** Its hook has an extension, whose own setup finds and launches its program. */
export const hasHookExtension = (profile: HostedProgramProfile) =>
  hookFactsOf(profile) !== CORE_HOOK;
