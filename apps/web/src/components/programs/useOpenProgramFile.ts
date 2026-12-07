import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { HostedBlenderError, type ScopedThreadRef } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react";

import { useBlenderRoleStore } from "~/components/blender/blenderRole";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { useRightPanelStore } from "~/rightPanelStore";
import { hostedBlenderEnvironment } from "~/state/hostedBlender";
import { formatEnvironmentQueryError } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

import type { PaletteProgram } from "../CommandPalette.logic";

const isHostedBlenderError = Schema.is(HostedBlenderError);

/**
 * Opens a file in the thread's program of a profile other than Blender, then shows it in the
 * Programs pane. Where the pane says more than a toast could (not set up, a kept copy waiting),
 * it shows the pane instead.
 */
export function useOpenProgramFile() {
  const gt = useGT();
  const m = useMessages();
  const open = useAtomCommand(hostedBlenderEnvironment.openProgram, { reportFailure: false });
  return async (threadRef: ScopedThreadRef, relativePath: string, program: PaletteProgram) => {
    const showPane = () => {
      useBlenderRoleStore.getState().setProgram(threadRef, program.id);
      useRightPanelStore.getState().open(threadRef, "programs");
    };
    const result = await open({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, relativePath, profile: program.id },
    });
    if (result._tag === "Success") return showPane();
    const error = squashAtomCommandFailure(result);
    if (
      isHostedBlenderError(error) &&
      (error.reason === "notSetUp" ||
        error.reason === "unavailable" ||
        error.reason === "recoveryPending")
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
}
