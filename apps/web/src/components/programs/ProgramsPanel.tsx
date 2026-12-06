import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ProjectId, ScopedThreadRef } from "@t3tools/contracts";
import { Box, PlusIcon } from "lucide-react";
import { T, useGT } from "gt-react";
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
  MenuTrigger,
} from "~/components/ui/menu";
import {
  hostedBlenderEnvironment,
  useHostedBlenderMasterState,
  useHostedBlenderState,
} from "~/state/hostedBlender";

import { BlenderPanel } from "../blender/BlenderPanel";
import { useBlenderRoleStore } from "../blender/blenderRole";
import { ProgramRail } from "./ProgramRail";
import { BLENDER_NAME, blenderRailProgram } from "./railProgram";

/**
 * The thread's hosted programs in one right-panel surface: a rail of programs beside the one
 * shown. Blender is the only program so far.
 */
export function ProgramsPanel(props: {
  readonly threadRef: ScopedThreadRef;
  readonly visible: boolean;
  readonly composerTarget: ComposerThreadTarget;
  readonly projectId?: ProjectId | undefined;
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
        foot={<OpenProgramMenu threadRef={props.threadRef} running={blender?.running === true} />}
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
  readonly running: boolean;
}) {
  const gt = useGT();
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
            onClick={() => openCommandPalette({ open: "blend-files" })}
          >
            <Box />
            {BLENDER_NAME}
            <MenuItemDetail>
              {unavailable ? <T>Not available on this host</T> : props.running ? gt`Running` : null}
            </MenuItemDetail>
          </MenuItem>
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}
