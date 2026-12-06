import type {
  HostedBlenderMasterState,
  HostedBlenderRole,
  HostedBlenderThreadState,
} from "@t3tools/contracts";
import { BLENDER_PROFILE_ID } from "@t3tools/contracts";
import { Box, type LucideIcon } from "lucide-react";

/** A product name, the same in every language. */
export const BLENDER_NAME = "Blender";

/** Unsaved changes: `unknown` for a program that can't say. */
export type ProgramUnsaved = "yes" | "no" | "unknown";

/** A program with a working copy and a master, and which of the two the pane shows. */
export interface ProgramCopies {
  readonly shown: HostedBlenderRole;
  /** Null while no working copy is open. */
  readonly working: string | null;
  readonly master: string;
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
}

type Up = Extract<HostedBlenderThreadState, { readonly status: "running" | "starting" }>;
const isUp = (
  state: HostedBlenderThreadState | HostedBlenderMasterState | null,
): state is Up | Extract<HostedBlenderMasterState, { readonly status: "running" | "starting" }> =>
  state?.status === "running" || state?.status === "starting";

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
    unsaved: up.length === 0 ? null : up.some((state) => state.dirty) ? "yes" : "no",
    agentWorking: up.some((state) => state.agentActing === true),
    copies: hasMaster
      ? {
          shown,
          working: isUp(working) ? working.relativePath : null,
          master: master.relativePath,
        }
      : null,
  };
}
