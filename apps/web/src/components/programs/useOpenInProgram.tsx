import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { BLENDER_NAME } from "@t3tools/client-runtime/state/hosted-program-environment";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { HostedProgramError, NOT_PROGRAM_FILE } from "@t3tools/contracts/hostedBlender";
import {
  BLENDER_PROFILE_ID,
  type HostedProgramProfile,
  type HostedProgramProfileId,
} from "@t3tools/contracts/hostedProgram";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { useRightPanelStore } from "~/rightPanelStore";
import { hostedProgramEnvironment, useHostedProgramState } from "~/state/hostedProgram";
import { formatEnvironmentQueryError } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

import { useProgramRoleStore } from "../blender/blenderRole";
import { useOpenAnyway } from "../blender/OpenAnyway";

/** A profile's program the palette and the pane's + open, by what its project is. */
export interface ProgramToOpen {
  readonly id: HostedProgramProfileId;
  readonly name: string;
  /** A file of its own (any file without extensions), a folder, or nothing. */
  readonly kind: HostedProgramProfile["project"]["kind"];
  /** A file program's kinds of file, with their dots. */
  readonly extensions: ReadonlyArray<string>;
}

/** Blender, which the palette opens `.blend` files in when nothing else is named. */
export const BLENDER_TO_OPEN: ProgramToOpen = {
  id: BLENDER_PROFILE_ID,
  name: BLENDER_NAME,
  kind: "file",
  extensions: [".blend"],
};

/**
 * How the pane's + and the palette open a profile: in its own program (Blender's needs none
 * named), and for a file program the mode it doesn't open in by default, offered beside it. Null
 * for a profile from a host that doesn't list its project.
 */
export const programOpenOf = (
  profile: Pick<HostedProgramProfile, "id" | "name"> & {
    readonly project?: HostedProgramProfile["project"];
  },
): {
  readonly program: ProgramToOpen | undefined;
  /** For a file program, whether its other mode is a working copy; null without one. */
  readonly otherWorkingCopy: boolean | null;
} | null => {
  const project = profile.project;
  if (project === undefined) return null;
  return {
    program:
      profile.id === BLENDER_PROFILE_ID
        ? undefined
        : {
            id: profile.id,
            name: profile.name,
            kind: project.kind,
            extensions: project.kind === "file" ? project.extensions : [],
          },
    otherWorkingCopy: project.kind === "file" ? project.defaultOpen !== "workingCopy" : null,
  };
};

/** The entry for the open mode `fileOpenOf` offers beside the default. */
export const otherOpenLabel = (
  gt: ReturnType<typeof useGT>,
  program: string,
  workingCopy: boolean,
) => (workingCopy ? gt`Open ${{ program }} as working copy…` : gt`Open ${{ program }} directly…`);

const isHostedProgramError = Schema.is(HostedProgramError);

/**
 * Opening a workspace file or folder, or nothing, in a program other than Blender for the thread,
 * then showing it in the Programs pane. `onSettled` runs once the open is over, done or failed.
 */
export function useOpenInProgram(
  threadRef: ScopedThreadRef,
  program: ProgramToOpen,
  onSettled?: () => void,
) {
  const gt = useGT();
  const m = useMessages();
  const state = useHostedProgramState(threadRef);
  const canOpen = useAtomValue(
    hostedProgramEnvironment.openProgram.permissionAtom(threadRef.environmentId),
  );
  const open = useAtomCommand(hostedProgramEnvironment.openProgram, { reportFailure: false });
  const available = canOpen && state !== null && state.status !== "unavailable";
  const memory = useOpenAnyway();
  const showPane = () => useRightPanelStore.getState().open(threadRef, "programs");

  /**
   * `relativePath` is none for a program with no project. `openAnyway`: the person said yes to
   * opening past the machine's memory.
   */
  const openFile = async (
    relativePath: string | undefined,
    workingCopy?: boolean,
    openAnyway = false,
  ) => {
    const result = await open({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        profile: program.id,
        ...(relativePath === undefined ? {} : { relativePath }),
        ...(workingCopy === undefined ? {} : { workingCopy }),
        ...(openAnyway ? { openAnyway } : {}),
      },
    });
    if (result._tag === "Success") {
      onSettled?.();
      useProgramRoleStore.getState().setProgram(threadRef, program.id);
      return showPane();
    }
    const error = squashAtomCommandFailure(result);
    // Asked, never queued: the open stays the one waiting until the person answers.
    if (memory.ask(error, () => void openFile(relativePath, workingCopy, true), onSettled)) return;
    onSettled?.();
    // Switched off, or the hidden display is missing: the pane says what.
    if (
      isHostedProgramError(error) &&
      (error.reason === "notSetUp" || error.reason === "unavailable")
    ) {
      return showPane();
    }
    // The server's words name no program; these name the one it was opened in.
    const said = !isHostedProgramError(error)
      ? null
      : error.reason === "otherFileOpen"
        ? gt`This thread's ${{ program: program.name }} already has another file open. Quit it first.`
        : error.reason === "openInAnotherThread"
          ? gt`This file is already open in another thread's ${{ program: program.name }}.`
          : error.reason === "notInWorkspace"
            ? gt`Only files in the thread's workspace can be opened in ${{ program: program.name }}.`
            : error.reason === NOT_PROGRAM_FILE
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
