import type {
  HostedBlenderMasterState,
  HostedBlenderRole,
  HostedBlenderThreadState,
  HostedProgramState,
} from "@t3tools/contracts";
import { BLENDER_PROFILE_ID } from "@t3tools/contracts";
import {
  BLENDER_NAME,
  blenderUnsaved,
  type ProgramUnsaved,
} from "@t3tools/client-runtime/state/hosted-blender";
import { msg } from "gt-react";

import { profileIconOf } from "./ProfileIcon";
import { Box, type LucideIcon } from "lucide-react";

/** Why Create with agent is off until profile setup lands. */
export const CREATE_WITH_AGENT_COMING = msg("Coming with profile setup");

/** Whether one copy's program is up. */
export type CopyStatus = "running" | "starting" | "failed" | "off";

/** A program with a working copy and a master, and which of the two the pane shows. */
export interface ProgramCopies {
  readonly shown: HostedBlenderRole;
  /** Null while no working copy is open. */
  readonly working: string | null;
  readonly workingStatus: CopyStatus;
  readonly master: string;
  readonly masterStatus: CopyStatus;
  /** The master the thread's copy-back target goes to, as the server names it; null with none. */
  readonly copyBackTo: string | null;
}

/** One program on the Programs pane's rail. */
export interface RailProgram {
  readonly id: string;
  readonly name: string;
  readonly icon: LucideIcon;
  readonly running: boolean;
  /** Null while nothing is open to save. */
  readonly unsaved: ProgramUnsaved | null;
  readonly agentWorking: boolean;
  readonly copies: ProgramCopies | null;
  /** How its last run ended, while that is what it shows: a card to reopen, or a failed start. */
  readonly ended?: "closed" | "crashed" | "failed" | null;
}

type Up = Extract<HostedBlenderThreadState, { readonly status: "running" | "starting" }>;
const isUp = (
  state: HostedBlenderThreadState | HostedBlenderMasterState | null,
): state is Up | Extract<HostedBlenderMasterState, { readonly status: "running" | "starting" }> =>
  state?.status === "running" || state?.status === "starting";

const copyStatus = (state: HostedBlenderThreadState | HostedBlenderMasterState | null) =>
  state?.status === "running" || state?.status === "starting" || state?.status === "failed"
    ? state.status
    : "off";

/**
 * The Blender a Quit acts on: the copy the pane shows when it runs, else whichever copy does.
 * Null while neither runs.
 */
export function quittableBlender(
  working: HostedBlenderThreadState | null,
  master: HostedBlenderMasterState | null,
  shown: HostedBlenderRole,
) {
  const masterUp = isUp(master) ? master : null;
  const workingUp = isUp(working) ? working : null;
  if (shown === "master" && masterUp !== null) return { state: masterUp, role: "master" as const };
  if (workingUp !== null) return { state: workingUp, role: "working" as const };
  return masterUp === null ? null : { state: masterUp, role: "master" as const };
}

/** Whether either of the thread's Blenders runs, as the Programs tab counts it. */
export const blenderRunning = (
  working: HostedBlenderThreadState | null,
  master: HostedBlenderMasterState | null,
) => isUp(working) || isUp(master);

/** Several copies: unsaved if any is, unknown if any can't say, else saved. */
const unsavedOf = (copies: ReadonlyArray<ProgramUnsaved>): ProgramUnsaved | null =>
  copies.length === 0
    ? null
    : copies.includes("yes")
      ? "yes"
      : copies.includes("unknown")
        ? "unknown"
        : "no";

/**
 * The thread's Blender on the rail: while either Blender runs, or something of the last one waits
 * to be reopened, or the thread has a master to show.
 */
export function blenderRailProgram(
  working: HostedBlenderThreadState | null,
  master: HostedBlenderMasterState | null,
  shown: HostedBlenderRole,
): RailProgram | null {
  const hasMaster = master !== null && master.status !== "none";
  const kept =
    working?.status === "closed" || working?.status === "crashed" || working?.status === "failed";
  if (!isUp(working) && !isUp(master) && !kept && !hasMaster) return null;
  const up = [working, master].filter(isUp);
  return {
    id: BLENDER_PROFILE_ID,
    name: BLENDER_NAME,
    icon: Box,
    running: up.length > 0,
    unsaved: unsavedOf(up.map(blenderUnsaved)),
    agentWorking: up.some((state) => state.agentActing === true),
    copies: hasMaster
      ? {
          shown,
          working: isUp(working) ? working.relativePath : null,
          workingStatus: copyStatus(working),
          master: master.relativePath,
          masterStatus: copyStatus(master),
          copyBackTo:
            working !== null && "copyTarget" in working
              ? (working.copyTarget?.master ?? null)
              : null,
        }
      : null,
  };
}

/** Another of the thread's programs on the rail: no copies menu, since it opens as it is. */
export function otherRailProgram(state: HostedProgramState): RailProgram {
  const up = state.status === "running" || state.status === "starting";
  return {
    id: state.program.id,
    name: state.program.name,
    icon: profileIconOf(state.program.icon),
    running: up,
    unsaved: up ? blenderUnsaved(state) : null,
    agentWorking: up && state.agentActing === true,
    copies: null,
    ended: up ? null : state.status,
  };
}
