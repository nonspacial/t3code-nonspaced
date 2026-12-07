import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  HostedBlenderError,
  type HostedProgramProfileId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { useRightPanelStore } from "~/rightPanelStore";
import { hostedBlenderEnvironment, useHostedBlenderState } from "~/state/hostedBlender";
import { formatEnvironmentQueryError } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

import { useBlenderRoleStore } from "../blender/blenderRole";

/** A profile's program the palette opens a file in, by the one kind of file it lists. */
export interface ProgramToOpen {
  readonly id: HostedProgramProfileId;
  readonly name: string;
  /** With its dot. */
  readonly extension: string;
}

const isHostedBlenderError = Schema.is(HostedBlenderError);

/**
 * Opening a workspace file in a program other than Blender for the thread, then showing it in
 * the Programs pane. `onSettled` runs once the open is over, done or failed.
 */
export function useOpenInProgram(
  threadRef: ScopedThreadRef,
  program: ProgramToOpen,
  onSettled?: () => void,
) {
  const gt = useGT();
  const m = useMessages();
  const state = useHostedBlenderState(threadRef);
  const canOpen = useAtomValue(
    hostedBlenderEnvironment.openProgram.permissionAtom(threadRef.environmentId),
  );
  const open = useAtomCommand(hostedBlenderEnvironment.openProgram, { reportFailure: false });
  const available = canOpen && state !== null && state.status !== "unavailable";
  const showPane = () => useRightPanelStore.getState().open(threadRef, "programs");

  const openFile = async (relativePath: string, workingCopy?: boolean) => {
    const result = await open({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        profile: program.id,
        relativePath,
        ...(workingCopy === undefined ? {} : { workingCopy }),
      },
    });
    onSettled?.();
    if (result._tag === "Success") {
      useBlenderRoleStore.getState().setProgram(threadRef, program.id);
      return showPane();
    }
    const error = squashAtomCommandFailure(result);
    // Switched off, or the hidden display is missing: the pane says what.
    if (
      isHostedBlenderError(error) &&
      (error.reason === "notSetUp" || error.reason === "unavailable")
    ) {
      return showPane();
    }
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Couldn't open in ${{ program: program.name }}`,
        description: formatEnvironmentQueryError(result.cause, m),
      }),
    );
  };
  return { available, open: openFile };
}
