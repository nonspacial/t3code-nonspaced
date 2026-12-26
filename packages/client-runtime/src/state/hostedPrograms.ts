import { EnvironmentScopeRequiredError } from "@t3tools/contracts/environmentConnectHttp";
import {
  EnvironmentAuthInvalidError,
  EnvironmentConnectApprovalPendingError,
  EnvironmentOperationForbiddenError,
} from "@t3tools/contracts/environmentHttp";
import {
  type HostedBlenderMasterState,
  type HostedBlenderSetupCheck,
  type HostedBlenderSetupState,
  type HostedBlenderRole,
  type HostedBlenderThreadState,
  type HostedProgramCopyTarget,
  type HostedProgramState,
} from "@t3tools/contracts/hostedBlender";
import {
  BLENDER_PROFILE_ID,
  type HostedProgramListing,
  type HostedProgramProfile,
  hostedProgramBuiltIn,
  hostedProgramListingConfirmed,
  type HostedProgram,
  type HostedProgramHookMessage,
  type HostedProgramLaunchPart,
  type HostedProgramLaunchPreview,
  type HostedProgramLaunchValue,
  type HostedProgramMemoryReport,
} from "@t3tools/contracts/hostedProgram";
import * as Schema from "effect/Schema";

import {
  BLENDER_NAME,
  blenderUnsaved,
  otherPrograms,
  type ProgramUnsaved,
} from "./hostedProgramEnvironment.ts";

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
  /** The pane can show the master: only Blender opens one. */
  readonly showsMaster: boolean;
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
function blenderRailItem(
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
          copyBackTo: copyTargetFor(working, BLENDER_PROFILE_ID)?.master ?? null,
          showsMaster: true,
        }
      : null,
    ended: null,
  };
}

/**
 * Choosing the Master side opens the master, or joins the one an agent's copy-back runs, so the
 * server keeps it open for the pane: unless the desktop Blender has it (Move into T3 Code takes it
 * from there), or a kept copy's card comes first.
 */
export const masterOpensWhenShown = (
  master: HostedBlenderMasterState | null,
): master is Extract<
  HostedBlenderMasterState,
  { readonly status: "failed" | "notOpen" | "starting" | "running" }
> =>
  master !== null &&
  (master.status === "failed" ||
    master.status === "starting" ||
    master.status === "running" ||
    (master.status === "notOpen" && master.desktop !== "open"));

/**
 * Switching away from the Master side tells the server the pane no longer shows it, whatever its
 * state, so an open still on its way never keeps it running for nobody. A failed start has nothing
 * to release.
 */
const masterReleasedWhenHidden = (master: HostedBlenderMasterState | null): boolean =>
  master !== null && master.status !== "none" && master.status !== "failed";

/** What the server hears as the pane's Blender side goes from one copy to another. */
export type MasterSideStep = "open" | "close" | "release" | "none";

/**
 * Every switch of the pane's Blender side goes through this: choosing Master opens or joins it
 * (again too, to count an agent's as shown); leaving Master closes or releases it. Staying on the
 * working copy tells nothing: the hold is the thread's, and another client may be showing it.
 */
export const masterSideStep = (
  from: HostedBlenderRole,
  to: HostedBlenderRole,
  master: HostedBlenderMasterState | null,
): MasterSideStep =>
  to === "master"
    ? masterOpensWhenShown(master)
      ? "open"
      : "none"
    : from !== "master"
      ? "none"
      : masterClosesWhenHidden(master)
        ? "close"
        : masterReleasedWhenHidden(master)
          ? "release"
          : "none";

/**
 * The side a screen last told the server about, kept with the thread it was for: a screen reused
 * for another thread starts that thread afresh, where a first Working render sends nothing. Only
 * a change is told, once the master's state is known.
 */
export const createMasterSideTracker = () => {
  let told: { readonly scope: string; readonly side: HostedBlenderRole } | null = null;
  return {
    next: (
      scope: string,
      side: HostedBlenderRole,
      master: HostedBlenderMasterState | null,
    ): MasterSideStep => {
      if (told?.scope !== scope) told = { scope, side: "working" };
      const from = told.side;
      if (master === null || from === side) return "none";
      told = { scope, side };
      return masterSideStep(from, side, master);
    },
    /** The server already knows `side`, as after a cancelled close went back to Master. */
    tell: (scope: string, side: HostedBlenderRole) => {
      told = { scope, side };
    },
  };
};

/** Switching away from the Master side closes the master Blender the thread has running. */
export const masterClosesWhenHidden = (
  master: HostedBlenderMasterState | null,
): master is Extract<HostedBlenderMasterState, { readonly status: "running" | "starting" }> =>
  master !== null && (master.status === "running" || master.status === "starting");

/**
 * The thread's master if it is Blender's, else none: a master naming no program is from a server
 * before other programs had masters, and is Blender's.
 */
export const blenderMasterOf = (
  master: HostedBlenderMasterState | null | undefined,
): HostedBlenderMasterState | null => {
  if (master === null || master === undefined) return null;
  return master.status === "none" || (master.profile ?? BLENDER_PROFILE_ID) === BLENDER_PROFILE_ID
    ? master
    : { status: "none" };
};

/**
 * Another of the thread's programs on the rail. With the thread's working copy it has a copies
 * menu, for copy-back: its master isn't shown, since only Blender opens one.
 */
function otherRailItem(
  state: HostedProgramState,
  target: HostedProgramCopyTarget | undefined,
): RailItem {
  const up = state.status === "running" || state.status === "starting";
  const showsCopy = up && showsCopyOf(target, state.relativePath);
  return {
    id: state.program.id,
    name: state.program.name,
    icon: state.program.icon,
    running: up,
    unsaved: up ? blenderUnsaved(state) : null,
    agentWorking: up && state.agentActing === true,
    copies:
      target === undefined
        ? null
        : {
            shown: "working",
            working: showsCopy ? state.relativePath : null,
            workingStatus: showsCopy ? state.status : "off",
            master: target.master,
            masterStatus: "off",
            copyBackTo: target.master,
            showsMaster: false,
          },
    ended: up ? null : state.status,
  };
}

/** Every program the thread's rail shows: Blender first, then the others as the server lists them. */
export function railItems(
  working: HostedBlenderThreadState | null,
  master: HostedBlenderMasterState | null,
  shown: HostedBlenderRole,
): ReadonlyArray<RailItem> {
  const blender = blenderRailItem(working, blenderMasterOf(master), shown);
  return [
    ...(blender === null ? [] : [blender]),
    ...otherPrograms(working).map((state) =>
      otherRailItem(state, copyTargetFor(working, state.program.id)),
    ),
  ];
}

/**
 * The way into the thread's programs from its chat: whenever the rail has anything (a program
 * running, or one left to reopen), naming a running one before the others.
 */
export const programsEntry = (
  items: ReadonlyArray<RailItem>,
): {
  /** The program it names, which it opens. */
  readonly id: string;
  readonly name: string;
  readonly icon: string | undefined;
  readonly count: number;
} | null => {
  const lead = items.find((item) => item.running) ?? items[0];
  return lead === undefined
    ? null
    : { id: lead.id, name: lead.name, icon: lead.icon, count: items.length };
};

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
export const launchValueToken = (value: HostedProgramLaunchValue) =>
  `‹${value.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}›`;

/** One argument or variable value as text, with the values a launch fills in named. */
export const launchPartsText = (parts: ReadonlyArray<HostedProgramLaunchPart>) =>
  parts.map((part) => (typeof part === "string" ? part : launchValueToken(part.value))).join("");

const quoted = (arg: string) => (/[\s"']/.test(arg) ? `"${arg.replaceAll('"', '\\"')}"` : arg);

/** A command's arguments as they run, quoted where needed; `conditional` for those only some launches add. */
export const launchArgs = (command: HostedProgramLaunchPreview["command"]) =>
  command.map((arg) => ({
    text: quoted(launchPartsText(arg.parts)),
    conditional: arg.when !== undefined,
  }));

/** A profile's launch, or its MCP's, as text: the command as it runs and the variables it adds. */
export const launchText = (launch: Pick<HostedProgramLaunchPreview, "command" | "env">) => ({
  command: launchArgs(launch.command)
    .map((arg) => arg.text)
    .join(" "),
  env: launch.env.map((variable) => `${variable.name}=${launchPartsText(variable.parts)}`),
});

/** The thread's copy-back target in `program`, in any of the thread's states; undefined without one. */
export const copyTargetFor = (
  working: HostedBlenderThreadState | null,
  program: string,
): HostedProgramCopyTarget | undefined =>
  working !== null && "copyTargets" in working
    ? working.copyTargets?.find((target) => target.profile === program)
    : undefined;

/** The program shows its working copy: the file it has open is the target's copy. */
const showsCopyOf = (
  target: HostedProgramCopyTarget | undefined,
  relativePath: string | undefined,
): target is HostedProgramCopyTarget =>
  target !== undefined && target.relativePath === relativePath;

/**
 * The program's copy-back target while the program shows that copy (`relativePath` is the file
 * it has open): Copy back takes it then, and replaces its master.
 */
export const shownCopyTarget = (
  working: HostedBlenderThreadState | null,
  program: string,
  relativePath: string | undefined,
): HostedProgramCopyTarget | undefined => {
  const target = copyTargetFor(working, program);
  return showsCopyOf(target, relativePath) ? target : undefined;
};

/** Whether the program's control hook answers `message`; without a hook T3 uses its baseline. */
export const hookAnswers = (program: HostedProgram, message: HostedProgramHookMessage) =>
  program.hook?.includes(message) === true;

const isAccessRefusal = Schema.is(
  Schema.Union([
    EnvironmentAuthInvalidError,
    EnvironmentScopeRequiredError,
    EnvironmentOperationForbiddenError,
    EnvironmentConnectApprovalPendingError,
  ]),
);

/**
 * What a viewer does with its stream's access: `denied` once the host has said this session may
 * not watch (its session lacks the scope, or the ticket was refused for it), which stops; `retry`
 * when the ticket couldn't be fetched, which backs off and tries again; else `ready`.
 */
export const streamAccessState = (input: {
  /** The host's session answer lacks `orchestration:read`, which watching needs. */
  readonly watchDenied: boolean;
  readonly failure: unknown;
}): "denied" | "retry" | "ready" =>
  input.watchDenied || isAccessRefusal(input.failure)
    ? "denied"
    : input.failure === null || input.failure === undefined
      ? "ready"
      : "retry";

/** Blender's setup check, which is how T3 knows its Blender is installed; null until checked. */
export const blenderInstallCheck = (
  profile: HostedProgramProfile,
  setup: HostedBlenderSetupState | null,
): HostedBlenderSetupCheck | null => {
  if (profile.id !== BLENDER_PROFILE_ID || setup?.result?.status !== "checked") return null;
  return setup.result.checks.find((check) => check.item === "blender") ?? null;
};

/**
 * Whether the profile's program is installed: Blender by its setup check (null until checked),
 * any other by whether its `find` resolves on the host.
 */
export const profileInstalled = (
  listing: HostedProgramListing,
  setup: HostedBlenderSetupState | null,
): HostedBlenderSetupCheck["status"] | null =>
  hostedProgramBuiltIn(listing.profile)
    ? (blenderInstallCheck(listing.profile, setup)?.status ?? null)
    : listing.program === undefined
      ? "missing"
      : "ok";

/** The server's only GPUs are integrated, so programs' RAM and GPU memory come out of one pool. */
export const unifiedMemory = (report: HostedProgramMemoryReport): boolean =>
  report.gpus.length > 0 && report.gpus.every((gpu) => gpu.integrated);

/**
 * Whether a client offers to open the profile: confirmed, and its program found here. Blender is
 * offered until its setup check says it isn't there, since opening it runs that check.
 */
export const profileOpenable = (
  listing: HostedProgramListing,
  setup: HostedBlenderSetupState | null,
): boolean => {
  if (!hostedProgramListingConfirmed(listing)) return false;
  const installed = profileInstalled(listing, setup);
  return installed === null || installed === "ok";
};

/**
 * The openable profile a workspace file opens in from the file viewer: one whose files it is,
 * whatever the extension's case. None for a file no such profile names its own.
 */
export const fileProgramOf = (
  listings: ReadonlyArray<HostedProgramListing>,
  setup: HostedBlenderSetupState | null,
  relativePath: string,
): HostedProgramProfile | undefined => {
  const lower = relativePath.toLowerCase();
  return listings.find(
    (listing) =>
      profileOpenable(listing, setup) &&
      listing.profile.project.kind === "file" &&
      listing.profile.project.extensions.some((extension) =>
        lower.endsWith(extension.toLowerCase()),
      ),
  )?.profile;
};
