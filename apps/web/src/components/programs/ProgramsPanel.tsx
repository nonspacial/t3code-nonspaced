import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  BLENDER_NAME,
  hostedProgramSetupAvailable,
  servesHostedPrograms,
} from "@t3tools/client-runtime/state/hosted-blender";
import {
  activeRailId,
  copyTargetFor,
  railItems,
} from "@t3tools/client-runtime/state/hosted-programs";
import { BLENDER_PROFILE_ID, type ProjectId, type ScopedThreadRef } from "@t3tools/contracts";
import { BotIcon, PlusIcon } from "lucide-react";
import { msg, T, useGT, useMessages } from "gt-react";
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
  hostedBlenderEnvironment,
  useHostedBlenderMasterState,
  useHostedBlenderState,
  useHostedProgramProfiles,
} from "~/state/hostedBlender";

import { BlenderPanel } from "../blender/BlenderPanel";
import { useBlenderRoleStore } from "../blender/blenderRole";
import { ProfileIcon } from "./ProfileIcon";
import { ProgramRail } from "./ProgramRail";
import { useCopyBack } from "./useCopyBack";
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
  const working = useHostedBlenderState(props.threadRef);
  const master = useHostedBlenderMasterState(props.threadRef);
  const threadKey = scopedThreadKey(props.threadRef);
  const role = useBlenderRoleStore((store) => store.roles[threadKey] ?? "working");
  const items = railItems(working, master, role);
  const programs = items.map(railProgramOf);
  // The program shown is the pane's own choice, kept outside so the mini-player can float another.
  const chosen = useBlenderRoleStore((store) => store.programs[threadKey]);
  const activeId = activeRailId(items, chosen);
  // Only a host with hosted programs copies back, and only for those who may change files there.
  const serves = servesHostedPrograms(useServerConfigs().get(props.threadRef.environmentId));
  const canCopyBack = useAtomValue(
    hostedBlenderEnvironment.copyBack.permissionAtom(props.threadRef.environmentId),
  );
  const copyBack = useCopyBack(props.threadRef);
  return (
    <div className="flex h-full min-h-0">
      {copyBack.dialog}
      <ProgramRail
        programs={programs}
        activeId={activeId}
        onSwitch={(id) => useBlenderRoleStore.getState().setProgram(props.threadRef, id)}
        // Only Blender has a master to show; another program shows its working copy alone.
        onShowCopy={(id, next) => {
          if (id === BLENDER_PROFILE_ID)
            useBlenderRoleStore.getState().setRole(props.threadRef, next);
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
        <BlenderPanel
          key={activeId ?? BLENDER_PROFILE_ID}
          {...props}
          {...(activeId === null ? {} : { program: activeId })}
        />
      </div>
    </div>
  );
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
  const messages = useMessages();
  const [open, setOpen] = useState(false);
  const canOpen = useAtomValue(
    hostedBlenderEnvironment.open.permissionAtom(props.threadRef.environmentId),
  );
  const canCreate = useAtomValue(
    hostedBlenderEnvironment.createWithAgent.permissionAtom(props.threadRef.environmentId),
  );
  const navigate = useNavigate();
  const state = useHostedBlenderState(props.threadRef);
  // Asked only while the menu is open, and only of a host that serves hosted programs; one from
  // before them has only Blender.
  const config = useServerConfigs().get(props.threadRef.environmentId);
  const serves = servesHostedPrograms(config);
  const setupAvailable = hostedProgramSetupAvailable(config);
  const listings = useHostedProgramProfiles(
    open && serves ? props.threadRef.environmentId : null,
  ).listings;
  if (!canOpen) return null;
  const unavailable = state?.status === "unavailable";
  const profiles = listings?.map((listing) => listing.profile) ?? [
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
            // Another program opens here when it opens one kind of file, picked in the palette.
            const extension =
              !blender && "project" in profile && profile.project.kind === "file"
                ? profile.project.extensions[0]
                : undefined;
            const program =
              extension === undefined
                ? undefined
                : { id: profile.id, name: profile.name, extension };
            // The mode the profile doesn't open in by default, offered beside it; only a host
            // that lists profiles has open modes, and only a file is ever copied.
            const other =
              "project" in profile && profile.project.kind === "file"
                ? profile.project.defaultOpen === "workingCopy"
                  ? { workingCopy: false, label: gt`Open ${{ program: profile.name }} directly…` }
                  : {
                      workingCopy: true,
                      label: gt`Open ${{ program: profile.name }} as working copy…`,
                    }
                : null;
            return (
              <Fragment key={profile.id}>
                <MenuItem
                  disabled={(!blender && program === undefined) || unavailable}
                  onClick={() =>
                    openCommandPalette({
                      open: "blend-files",
                      target: props.target,
                      ...(program === undefined ? {} : { program }),
                    })
                  }
                >
                  <ProfileIcon icon={profile.icon} />
                  {profile.name}
                  <MenuItemDetail>
                    {!blender && program === undefined ? (
                      messages(OPENS_LATER)
                    ) : unavailable ? (
                      <T>Not available on this host</T>
                    ) : props.running.includes(profile.id) ? (
                      gt`Running`
                    ) : null}
                  </MenuItemDetail>
                </MenuItem>
                {other === null ? null : (
                  <MenuItem
                    disabled={unavailable}
                    onClick={() =>
                      openCommandPalette({
                        open: "blend-files",
                        target: props.target,
                        workingCopy: other.workingCopy,
                        ...(program === undefined ? {} : { program }),
                      })
                    }
                  >
                    <ProfileIcon icon={profile.icon} />
                    {other.label}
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

/** Programs that open a folder or nothing don't open from the pane yet. */
const OPENS_LATER = msg("Coming with more programs");
