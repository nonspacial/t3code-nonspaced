import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { BLENDER_NAME } from "@t3tools/client-runtime/state/hosted-blender";
import {
  BLENDER_PROFILE_ID,
  HostedBlenderError,
  type HostedProgramProfile,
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
import { useOpenAnyway } from "../blender/OpenAnyway";

/** A profile's program the palette opens a file in, by the one kind of file it lists. */
export interface ProgramToOpen {
  readonly id: HostedProgramProfileId;
  readonly name: string;
  /** With its dot. */
  readonly extension: string;
}

/** Blender, which the palette opens `.blend` files in when nothing else is named. */
export const BLENDER_TO_OPEN: ProgramToOpen = {
  id: BLENDER_PROFILE_ID,
  name: BLENDER_NAME,
  extension: ".blend",
};

/**
 * How the pane's + and the palette open a profile's files: in its own program (Blender's needs
 * none named), and the mode it doesn't open in by default, offered beside it. Null for a profile
 * that opens no file, or one from a host that doesn't list its project.
 */
export const fileOpenOf = (
  profile: Pick<HostedProgramProfile, "id" | "name"> & {
    readonly project?: HostedProgramProfile["project"];
  },
): { readonly program: ProgramToOpen | undefined; readonly otherWorkingCopy: boolean } | null => {
  if (profile.project?.kind !== "file") return null;
  const extension = profile.project.extensions[0];
  const blender = profile.id === BLENDER_PROFILE_ID;
  if (!blender && extension === undefined) return null;
  return {
    program:
      blender || extension === undefined
        ? undefined
        : { id: profile.id, name: profile.name, extension },
    otherWorkingCopy: profile.project.defaultOpen !== "workingCopy",
  };
};

/** The entry for the open mode `fileOpenOf` offers beside the default. */
export const otherOpenLabel = (
  gt: ReturnType<typeof useGT>,
  program: string,
  workingCopy: boolean,
) => (workingCopy ? gt`Open ${{ program }} as working copy…` : gt`Open ${{ program }} directly…`);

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
  const memory = useOpenAnyway();
  const showPane = () => useRightPanelStore.getState().open(threadRef, "programs");

  /** `openAnyway`: the person said yes to opening past the machine's memory. */
  const openFile = async (relativePath: string, workingCopy?: boolean, openAnyway = false) => {
    const result = await open({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        profile: program.id,
        relativePath,
        ...(workingCopy === undefined ? {} : { workingCopy }),
        ...(openAnyway ? { openAnyway } : {}),
      },
    });
    if (result._tag === "Success") {
      onSettled?.();
      useBlenderRoleStore.getState().setProgram(threadRef, program.id);
      return showPane();
    }
    const error = squashAtomCommandFailure(result);
    // Asked, never queued: the open stays the one waiting until the person answers.
    if (memory.ask(error, () => void openFile(relativePath, workingCopy, true), onSettled)) return;
    onSettled?.();
    // Switched off, or the hidden display is missing: the pane says what.
    if (
      isHostedBlenderError(error) &&
      (error.reason === "notSetUp" || error.reason === "unavailable")
    ) {
      return showPane();
    }
    // The server's words name no program; these name the one it was opened in.
    const said = !isHostedBlenderError(error)
      ? null
      : error.reason === "otherFileOpen"
        ? gt`This thread's ${{ program: program.name }} already has another file open. Quit it first.`
        : error.reason === "openInAnotherThread"
          ? gt`This file is already open in another thread's ${{ program: program.name }}.`
          : error.reason === "notInWorkspace"
            ? gt`Only files in the thread's workspace can be opened in ${{ program: program.name }}.`
            : error.reason === "notBlendFile"
              ? gt`${{ program: program.name }} can't open this kind of file.`
              : error.reason === "profileUnconfirmed"
                ? gt`Confirm ${{ program: program.name }} in Settings › Hosted programs before opening it.`
                : error.reason === "programNotFound"
                  ? gt`${{ program: program.name }} isn't installed on this host, or isn't where its profile looks.`
                  : null;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Couldn't open in ${{ program: program.name }}`,
        description: said ?? formatEnvironmentQueryError(result.cause, m),
      }),
    );
  };
  return { available, open: openFile, dialog: memory.dialog };
}
