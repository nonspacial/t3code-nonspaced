import { BLENDER_PROFILE_ID, type HostedBlenderRole } from "@t3tools/contracts";

import type { LayoutVariant } from "../../lib/layout";

/** What the Programs screen and its deep link name: the thread, and the program and copy shown. */
export type ProgramsRouteParams = {
  readonly environmentId: string;
  readonly threadId: string;
  readonly program?: string;
  readonly role?: HostedBlenderRole;
};

/**
 * Where the Programs screen puts its programs: a slim row above the stream on a phone, so the
 * stream keeps the width, and web's side rail where the window has columns (an unfolded foldable
 * or a tablet). The width class follows folding, so the screen switches live.
 */
export const programsArrangement = (variant: LayoutVariant): "row" | "rail" =>
  variant === "compact" ? "row" : "rail";

/**
 * How Settings shows the environment's profiles: a list whose rows open a full-screen page on a
 * phone, and web's table with its details drawer where the window has columns, switching live.
 */
export const profilesArrangement = (variant: LayoutVariant): "list" | "table" =>
  variant === "compact" ? "list" : "table";

/** The old `…/blender` link, from before hosted programs: the Programs screen showing Blender. */
export const blenderLinkRedirect = (params: {
  readonly environmentId: string;
  readonly threadId: string;
}): ProgramsRouteParams => ({
  environmentId: params.environmentId,
  threadId: params.threadId,
  program: BLENDER_PROFILE_ID,
});
