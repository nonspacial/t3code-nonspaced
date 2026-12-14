import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  BLENDER_NAME,
  hostedProgramSetupAvailable,
  servesHostedPrograms,
} from "@t3tools/client-runtime/state/hosted-program-environment";
import {
  activeRailId,
  copyTargetFor,
  masterClosesWhenHidden,
  masterOpensWhenShown,
  masterReleasedWhenHidden,
  profileOpenable,
  railItems,
} from "@t3tools/client-runtime/state/hosted-programs";
import {
  BLENDER_PROFILE_ID,
  type HostedBlenderRole,
  type ProjectId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { BotIcon, PlusIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { Fragment, useState } from "react";
import { useNavigate } from "@tanstack/react-router";

import { openCommandPalette } from "~/commandPaletteBus";
import type { ComposerThreadTarget } from "~/composerDraftStore";
import { Button } from "~/components/ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemDetail,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "~/components/ui/menu";
import type { ActiveProjectTarget } from "~/hooks/useActiveProjectTarget";
import { useServerConfigs } from "~/state/entities";
import {
  hostedProgramEnvironment,
  useHostedBlenderMasterState,
  useHostedBlenderSetupState,
  useHostedProgramState,
  useHostedProgramProfiles,
} from "~/state/hostedProgram";

import { ProgramPanel } from "./ProgramPane";
import { useOpenMaster } from "../blender/BlenderMaster";
import { useProgramRoleStore } from "../blender/blenderRole";
import { useQuitHostedBlender } from "../blender/useQuitHostedBlender";
import { ProfileIcon } from "./ProfileIcon";
import { ProgramRail } from "./ProgramRail";
import { useCopyBack } from "./useCopyBack";
import { useActiveProjectTarget } from "~/hooks/useActiveProjectTarget";

import { requestProgramOpen } from "./paletteOpen";
import { otherOpenLabel, programOpenOf } from "./useOpenInProgram";
import { railProgramOf } from "./railProgram";

/**
 * The thread's hosted programs in one right-panel surface: a rail of programs beside the one
 * shown, one stream at a time.
 */
export function ProgramsPanel(props: {
  readonly threadRef: ScopedThreadRef;
  readonly visible: boolean;
  readonly composerTarget: ComposerThreadTarget;
  readonly projectId?: ProjectId | undefined;
  /** The pane's thread's project folder, where `+` looks for files to open. */
  readonly workspaceRoot?: string | undefined;
  readonly projectName?: string | null | undefined;
}) {
  const working = useHostedProgramState(props.threadRef);
  const master = useHostedBlenderMasterState(props.threadRef);
  const threadKey = scopedThreadKey(props.threadRef);
  const role = useProgramRoleStore((store) => store.roles[threadKey] ?? "working");
  const items = railItems(working, master, role);
  const programs = items.map(railProgramOf);
  // The program shown is the pane's own choice, kept outside so the mini-player can float another.
  const chosen = useProgramRoleStore((store) => store.programs[threadKey]);
  const activeId = activeRailId(items, chosen);
  // Only a host with hosted programs copies back, and only for those who may change files there.
  const serves = servesHostedPrograms(useServerConfigs().get(props.threadRef.environmentId));
  const canCopyBack = useAtomValue(
    hostedProgramEnvironment.copyBack.permissionAtom(props.threadRef.environmentId),
  );
  const copyBack = useCopyBack(props.threadRef);
  const showCopy = useShowBlenderCopy(props.threadRef);
  return (
    <div className="flex h-full min-h-0">
      {copyBack.dialog}
      {showCopy.dialog}
      <ProgramRail
        programs={programs}
        activeId={activeId}
        onSwitch={(id) => useProgramRoleStore.getState().setProgram(props.threadRef, id)}
        // Only Blender has a master to show; another program shows its working copy alone.
        onShowCopy={(id, next) => {
          if (id === BLENDER_PROFILE_ID) showCopy.show(next);
        }}
        {...(serves && canCopyBack
          ? {
              onCopyBack: (id: string) => {
                const target = copyTargetFor(working, id);
                if (target !== undefined) void copyBack.copyBack(target);
              },
            }
          : {})}
        foot={
          <OpenProgramMenu
            threadRef={props.threadRef}
            target={
              props.workspaceRoot
                ? {
                    environmentId: props.threadRef.environmentId,
                    cwd: props.workspaceRoot,
                    projectName: props.projectName ?? "",
                    threadRef: props.threadRef,
                  }
                : null
            }
            running={programs.filter((program) => program.running).map((program) => program.id)}
          />
        }
      />
      <div className="min-w-0 flex-1">
        {/* One program's stream at a time: switching ends one and starts the other. */}
        <ProgramPanel
          key={activeId ?? BLENDER_PROFILE_ID}
          {...props}
          {...(activeId === null ? {} : { program: activeId })}
        />
      </div>
    </div>
  );
}

/**
 * The copies menu's choice of Blender's side. Master opens the master Blender, which runs only
 * while shown or while an agent copies back; the working copy closes it again, through the save
 * prompt when it has unsaved changes, staying on the master if the person cancels.
 */
function useShowBlenderCopy(threadRef: ScopedThreadRef) {
  const master = useHostedBlenderMasterState(threadRef);
  const opener = useOpenMaster(threadRef);
  const setRole = (role: HostedBlenderRole) =>
    useProgramRoleStore.getState().setRole(threadRef, role);
  const running = masterClosesWhenHidden(master) ? master : null;
  const relativePath = master !== null && "relativePath" in master ? master.relativePath : "";
  const quit = useQuitHostedBlender(
    threadRef,
    running ?? { relativePath },
    { role: "master" },
    () => setRole("working"),
  );
  const show = (next: HostedBlenderRole) => {
    const shown = useProgramRoleStore.getState().roles[scopedThreadKey(threadRef)] ?? "working";
    if (next === shown) return;
    if (next === "master") {
      setRole("master");
      if (masterOpensWhenShown(master)) void opener.open(master.relativePath);
      return;
    }
    // Released whatever its state, so an open still on its way can't keep it running for nobody.
    if (running !== null) return quit.request(running.dirty);
    if (masterReleasedWhenHidden(master)) return quit.request(false);
    setRole("working");
  };
  return { show, dialog: quit.dialog };
}

/** `+` at the rail's foot: the programs this host can open here. */
function OpenProgramMenu(props: {
  readonly threadRef: ScopedThreadRef;
  /** The pane's own thread and project: its files open in its Blender, whatever thread shows. */
  readonly target: ActiveProjectTarget | null;
  /** The profiles the thread runs a program of. */
  readonly running: ReadonlyArray<string>;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const shown = useActiveProjectTarget()?.threadRef ?? null;
  const canOpen = useAtomValue(
    hostedProgramEnvironment.open.permissionAtom(props.threadRef.environmentId),
  );
  const canCreate = useAtomValue(
    hostedProgramEnvironment.createWithAgent.permissionAtom(props.threadRef.environmentId),
  );
  const navigate = useNavigate();
  const state = useHostedProgramState(props.threadRef);
  // Asked only while the menu is open, and only of a host that serves hosted programs; one from
  // before them has only Blender.
  const config = useServerConfigs().get(props.threadRef.environmentId);
  const serves = servesHostedPrograms(config);
  const setupAvailable = hostedProgramSetupAvailable(config);
  const listings = useHostedProgramProfiles(
    open && serves ? props.threadRef.environmentId : null,
  ).listings;
  const setup = useHostedBlenderSetupState(open && serves ? props.threadRef.environmentId : null);
  if (!canOpen) return null;
  const unavailable = state?.status === "unavailable";
  // Only what would open: the server refuses any other only after a file is picked.
  const profiles = listings
    ?.filter((listing) => profileOpenable(listing, setup))
    .map((listing) => listing.profile) ?? [
    { id: BLENDER_PROFILE_ID, name: BLENDER_NAME, icon: "box" },
  ];
  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger
        render={<Button size="icon-sm" variant="ghost" aria-label={gt`Open a program`} />}
      >
        <PlusIcon />
      </MenuTrigger>
      <MenuPopup side="right" align="end">
        <MenuGroup>
          <MenuGroupLabel>
            <T context="heading, programs that can be opened">Open</T>
          </MenuGroupLabel>
          {profiles.map((profile) => {
            const blender = profile.id === BLENDER_PROFILE_ID;
            const opens = programOpenOf(profile);
            const program = opens?.program;
            // A folder or file program picks what to open; one with no project just starts.
            const openPicked = (workingCopy?: boolean) =>
              program?.kind === "none"
                ? requestProgramOpen(props.threadRef, undefined, shown, undefined, program)
                : openCommandPalette({
                    open: "program-files",
                    target: props.target,
                    ...(workingCopy === undefined ? {} : { workingCopy }),
                    ...(program === undefined ? {} : { program }),
                  });
            return (
              <Fragment key={profile.id}>
                <MenuItem
                  disabled={(!blender && program === undefined) || unavailable}
                  onClick={() => openPicked()}
                >
                  <ProfileIcon icon={profile.icon} />
                  {profile.name}
                  <MenuItemDetail>
                    {unavailable ? (
                      <T>Not available on this host</T>
                    ) : props.running.includes(profile.id) ? (
                      gt`Running`
                    ) : null}
                  </MenuItemDetail>
                </MenuItem>
                {opens === null || opens.otherWorkingCopy === null ? null : (
                  <MenuItem
                    disabled={unavailable}
                    onClick={() => openPicked(opens.otherWorkingCopy ?? undefined)}
                  >
                    <ProfileIcon icon={profile.icon} />
                    {otherOpenLabel(gt, profile.name, opens.otherWorkingCopy)}
                  </MenuItem>
                )}
              </Fragment>
            );
          })}
        </MenuGroup>
        <MenuSeparator />
        {canCreate && setupAvailable ? (
          <MenuItem
            onClick={() =>
              void navigate({
                to: "/settings/hosted-programs",
                search: { machine: props.threadRef.environmentId, create: true },
              })
            }
          >
            <BotIcon />
            <T>Create with agent…</T>
          </MenuItem>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}
