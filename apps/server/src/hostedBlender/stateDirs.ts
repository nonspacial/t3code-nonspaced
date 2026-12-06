import { BLENDER_PROFILE_ID } from "@t3tools/contracts";
import type * as Path from "effect/Path";

/** Where T3 keeps a profile's state: records, recovery copies, launches. */
export const stateRootOf = (path: Path.Path, stateDir: string, profile: string) =>
  path.join(stateDir, "hosted-programs", profile);

/**
 * Where builds before hosted programs kept Blender's state. What is there is read and changed
 * where it is, never moved; nothing new is written there.
 */
export const legacyStateRootOf = (path: Path.Path, stateDir: string, profile: string) =>
  profile === BLENDER_PROFILE_ID ? path.join(stateDir, "hosted-blender") : null;
