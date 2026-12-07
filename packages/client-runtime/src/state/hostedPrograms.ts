import {
  BLENDER_PROFILE_ID,
  type HostedProgramLaunchPart,
  type HostedProgramLaunchPreview,
  type HostedProgramLaunchValue,
  type HostedBlenderMasterState,
  type HostedBlenderRole,
  type HostedBlenderThreadState,
  type HostedProgramState,
} from "@t3tools/contracts";

import {
  BLENDER_NAME,
  blenderUnsaved,
  otherPrograms,
  type ProgramUnsaved,
} from "./hostedBlender.ts";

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

/** One program on the Programs pane's rail, as every client shows it. */
export interface RailItem {
  readonly id: string;
  readonly name: string;
  /** The profile's `icon`; each client draws its own. */
  readonly icon: string | undefined;
  readonly running: boolean;
  /** Null while nothing is open to save. */
  readonly unsaved: ProgramUnsaved | null;
  readonly agentWorking: boolean;
  readonly copies: ProgramCopies | null;
  /** How its last run ended, while that is what it shows: a card to reopen, or a failed start. */
  readonly ended: "closed" | "crashed" | "failed" | null;
}

type UpState = Extract<
  HostedBlenderThreadState | HostedBlenderMasterState,
  { readonly status: "running" | "starting" }
>;
const isUp = (
  state: HostedBlenderThreadState | HostedBlenderMasterState | null,
): state is UpState => state?.status === "running" || state?.status === "starting";

const copyStatus = (state: HostedBlenderThreadState | HostedBlenderMasterState | null) =>
  state?.status === "running" || state?.status === "starting" || state?.status === "failed"
    ? state.status
    : "off";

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
export function blenderRailItem(
  working: HostedBlenderThreadState | null,
  master: HostedBlenderMasterState | null,
  shown: HostedBlenderRole,
): RailItem | null {
  const hasMaster = master !== null && master.status !== "none";
  const kept =
    working?.status === "closed" || working?.status === "crashed" || working?.status === "failed";
  if (!isUp(working) && !isUp(master) && !kept && !hasMaster) return null;
  const up = [working, master].filter(isUp);
  return {
    id: BLENDER_PROFILE_ID,
    name: BLENDER_NAME,
    icon: "box",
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
    ended: null,
  };
}

/** Another of the thread's programs on the rail: no copies menu, since it opens as it is. */
export function otherRailItem(state: HostedProgramState): RailItem {
  const up = state.status === "running" || state.status === "starting";
  return {
    id: state.program.id,
    name: state.program.name,
    icon: state.program.icon,
    running: up,
    unsaved: up ? blenderUnsaved(state) : null,
    agentWorking: up && state.agentActing === true,
    copies: null,
    ended: up ? null : state.status,
  };
}

/** Every program the thread's rail shows: Blender first, then the others as the server lists them. */
export function railItems(
  working: HostedBlenderThreadState | null,
  master: HostedBlenderMasterState | null,
  shown: HostedBlenderRole,
): ReadonlyArray<RailItem> {
  const blender = blenderRailItem(working, master, shown);
  return [...(blender === null ? [] : [blender]), ...otherPrograms(working).map(otherRailItem)];
}

/** The program shown: the one chosen while it is on the rail, else the first. */
export const activeRailId = (
  items: ReadonlyArray<RailItem>,
  chosen: string | null | undefined,
): string | null => items.find((item) => item.id === chosen)?.id ?? items[0]?.id ?? null;

/**
 * What a tap on a rail program does. From another program it only switches, so switching never
 * opens a menu by accident; on the program shown, a tap opens or closes its copies menu, if any.
 */
export function railTap(
  current: { readonly activeId: string | null; readonly copiesOpen: boolean },
  item: Pick<RailItem, "id" | "copies">,
): "switch" | "openCopies" | "closeCopies" | "none" {
  if (item.id !== current.activeId) return "switch";
  if (item.copies === null) return "none";
  return current.copiesOpen ? "closeCopies" : "openCopies";
}

/** How a value only a launch knows is written in a command: a short name in ‹›. */
const valueToken = (value: HostedProgramLaunchValue) =>
  `‹${value.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}›`;

const partsText = (parts: ReadonlyArray<HostedProgramLaunchPart>) =>
  parts.map((part) => (typeof part === "string" ? part : valueToken(part.value))).join("");

const quoted = (arg: string) => (/[\s"']/.test(arg) ? `"${arg.replaceAll('"', '\\"')}"` : arg);

/** A profile's launch, or its MCP's, as text: the command as it runs and the variables it adds. */
export const launchText = (launch: Pick<HostedProgramLaunchPreview, "command" | "env">) => ({
  command: launch.command.map((arg) => quoted(partsText(arg.parts))).join(" "),
  env: launch.env.map((variable) => `${variable.name}=${partsText(variable.parts)}`),
});
