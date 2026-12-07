import type {
  HostedBlenderMasterState,
  HostedBlenderRole,
  HostedBlenderThreadState,
} from "@t3tools/contracts";
import { masterOf, type RailItem } from "@t3tools/client-runtime/state/hosted-programs";
import { BLENDER_PROFILE_ID } from "@t3tools/contracts";

import { profileIconOf } from "./ProfileIcon";
import { Box, type LucideIcon } from "lucide-react";

export type { CopyStatus, ProgramCopies } from "@t3tools/client-runtime/state/hosted-programs";

/** One program on the Programs pane's rail, drawn with its lucide icon. */
export interface RailProgram extends Omit<RailItem, "icon" | "ended"> {
  readonly icon: LucideIcon;
  readonly ended?: RailItem["ended"];
}

type Up = Extract<HostedBlenderThreadState, { readonly status: "running" | "starting" }>;
const isUp = (
  state: HostedBlenderThreadState | HostedBlenderMasterState | null,
): state is Up | Extract<HostedBlenderMasterState, { readonly status: "running" | "starting" }> =>
  state?.status === "running" || state?.status === "starting";

/**
 * The Blender a Quit acts on: the copy the pane shows when it runs, else whichever copy does.
 * Null while neither runs.
 */
export function quittableBlender(
  working: HostedBlenderThreadState | null,
  master: HostedBlenderMasterState | null,
  shown: HostedBlenderRole,
) {
  const blenderMaster = masterOf(master, BLENDER_PROFILE_ID);
  const masterUp = isUp(blenderMaster) ? blenderMaster : null;
  const workingUp = isUp(working) ? working : null;
  if (shown === "master" && masterUp !== null) return { state: masterUp, role: "master" as const };
  if (workingUp !== null) return { state: workingUp, role: "working" as const };
  return masterUp === null ? null : { state: masterUp, role: "master" as const };
}

/** Whether either of the thread's Blenders runs, as the Programs tab counts it. */
export const blenderRunning = (
  working: HostedBlenderThreadState | null,
  master: HostedBlenderMasterState | null,
) => isUp(working) || isUp(masterOf(master, BLENDER_PROFILE_ID));

/** A rail program as web draws it: the shared model with its lucide icon. */
export const railProgramOf = (item: RailItem): RailProgram => ({
  ...item,
  icon: item.id === BLENDER_PROFILE_ID ? Box : profileIconOf(item.icon),
});
