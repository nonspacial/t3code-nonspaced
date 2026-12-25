import { BLENDER_PROFILE_ID } from "@t3tools/contracts/hostedProgram";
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

/**
 * Where a profile's held-copy records are. Blender's stay where builds before hosted programs read
 * them while such a build may still run here: both hold a copy at the same place in the
 * workspace, and one that couldn't see the other's record would hold over it. The contract step,
 * once those builds are retired, moves them under `hosted-programs/blender/` with the rest.
 */
export const heldRecordsRootOf = (path: Path.Path, stateDir: string, profile: string) =>
  legacyStateRootOf(path, stateDir, profile) ?? stateRootOf(path, stateDir, profile);
