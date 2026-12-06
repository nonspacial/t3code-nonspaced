import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { BLENDER_NAME } from "@t3tools/client-runtime/state/hosted-blender";
import type { ProjectId, ScopedThreadRef } from "@t3tools/contracts";
import { BotIcon, Box, PlusIcon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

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
import {
  hostedBlenderEnvironment,
  useHostedBlenderMasterState,
  useHostedBlenderState,
} from "~/state/hostedBlender";

import { BlenderPanel } from "../blender/BlenderPanel";
import { useBlenderRoleStore } from "../blender/blenderRole";
import { ProgramRail } from "./ProgramRail";
import { blenderRailProgram, CREATE_WITH_AGENT_COMING } from "./railProgram";

/**
 * The thread's hosted programs in one right-panel surface: a rail of programs beside the one
 * shown. Blender is the only program so far.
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
  const role = useBlenderRoleStore(
    (store) => store.roles[scopedThreadKey(props.threadRef)] ?? "working",
  );
  const blender = blenderRailProgram(working, master, role);
  const programs = blender === null ? [] : [blender];
  const [chosen, setChosen] = useState<string | null>(null);
  const activeId = programs.some((program) => program.id === chosen)
    ? chosen
    : (programs[0]?.id ?? null);
  return (
    <div className="flex h-full min-h-0">
      <ProgramRail
        programs={programs}
        activeId={activeId}
        onSwitch={setChosen}
        onShowCopy={(_id, next) => useBlenderRoleStore.getState().setRole(props.threadRef, next)}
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
            running={blender?.running === true}
          />
        }
      />
      <div className="min-w-0 flex-1">
        <BlenderPanel {...props} />
      </div>
    </div>
  );
}

/** `+` at the rail's foot: the programs this host can open here. */
function OpenProgramMenu(props: {
  readonly threadRef: ScopedThreadRef;
  /** The pane's own thread and project: its files open in its Blender, whatever thread shows. */
  readonly target: ActiveProjectTarget | null;
  readonly running: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const canOpen = useAtomValue(
    hostedBlenderEnvironment.open.permissionAtom(props.threadRef.environmentId),
  );
  const state = useHostedBlenderState(props.threadRef);
  if (!canOpen) return null;
  const unavailable = state?.status === "unavailable";
  return (
    <Menu>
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
          <MenuItem
            disabled={unavailable}
            onClick={() => openCommandPalette({ open: "blend-files", target: props.target })}
          >
            <Box />
            {BLENDER_NAME}
            <MenuItemDetail>
              {unavailable ? <T>Not available on this host</T> : props.running ? gt`Running` : null}
            </MenuItemDetail>
          </MenuItem>
        </MenuGroup>
        <MenuSeparator />
        {/* Shown now so profile setup only has to switch it on. */}
        <MenuItem disabled>
          <BotIcon />
          <T>Create with agent…</T>
          <MenuItemDetail>{messages(CREATE_WITH_AGENT_COMING)}</MenuItemDetail>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}
