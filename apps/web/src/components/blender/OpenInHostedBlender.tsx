import { useAtomValue } from "@effect/atom-react";
import {
  servesHostedPrograms,
  stillSavingText,
} from "@t3tools/client-runtime/state/hosted-blender";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { masterOf } from "@t3tools/client-runtime/state/hosted-programs";
import { BLENDER_PROFILE_ID, HostedBlenderError, type ScopedThreadRef } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { BoxIcon } from "lucide-react";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { PreviewAction } from "~/components/files/previewChrome";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Button } from "~/components/ui/button";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { useRightPanelStore } from "~/rightPanelStore";
import {
  hostedBlenderEnvironment,
  useHostedBlenderMasterState,
  useHostedBlenderState,
} from "~/state/hostedBlender";
import { keptCopyOf, showKeptCopy } from "./keptCopies";
import { useServerConfigs } from "~/state/entities";
import { formatEnvironmentQueryError } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

import { useBlenderRoleStore } from "./blenderRole";
import { useOpenAnyway } from "./OpenAnyway";
import { fileName } from "./useQuitHostedBlender";

const isHostedBlenderError = Schema.is(HostedBlenderError);

/** The person's answer once the desktop Blender was found with the file open. */
type DesktopChoice = "openHere" | "move";

/** Opens a workspace `.blend` in the thread's hosted Blender, then shows the Programs pane. */
export function OpenInHostedBlender(props: {
  readonly threadRef: ScopedThreadRef;
  readonly relativePath: string;
}) {
  const gt = useGT();
  const opener = useOpenInHostedBlender(props.threadRef);
  if (!opener.available) return null;
  return (
    <>
      <PreviewAction
        label={gt`Open in hosted Blender`}
        disabled={opener.pending}
        onPress={() => void opener.open(props.relativePath)}
      >
        <BoxIcon />
      </PreviewAction>
      {opener.dialog}
    </>
  );
}

/**
 * Opening a `.blend` in the thread's hosted Blender, asking first when the desktop Blender has it
 * open. `available` is false where the person can't open one there. `onSettled` runs once an
 * open is over: done, failed, or its question answered or dismissed.
 */
export function useOpenInHostedBlender(threadRef: ScopedThreadRef, onSettled?: () => void) {
  const gt = useGT();
  const m = useMessages();
  const state = useHostedBlenderState(threadRef);
  const master = masterOf(useHostedBlenderMasterState(threadRef), BLENDER_PROFILE_ID);
  const canOpen = useAtomValue(
    hostedBlenderEnvironment.open.permissionAtom(threadRef.environmentId),
  );
  const canOpenMaster = useAtomValue(
    hostedBlenderEnvironment.openMaster.permissionAtom(threadRef.environmentId),
  );
  const open = useAtomCommand(hostedBlenderEnvironment.open, { reportFailure: false });
  const openMaster = useAtomCommand(hostedBlenderEnvironment.openMaster, {
    reportFailure: false,
  });
  const [pending, setPending] = useState(false);
  const memory = useOpenAnyway();
  // The desktop Blender has the file open: whether with unsaved changes, while the person chooses.
  const [onDesktop, setOnDesktop] = useState<{
    readonly relativePath: string;
    readonly dirty: boolean;
    readonly workingCopy: boolean | undefined;
  } | null>(null);
  // A host from before open modes opens files as they are; a newer one opens Blender's as a
  // working copy unless told otherwise.
  const serves = servesHostedPrograms(useServerConfigs().get(threadRef.environmentId));
  const available = canOpen && state !== null && state.status !== "unavailable";

  const showPane = () => useRightPanelStore.getState().open(threadRef, "programs");
  const showMaster = async (relativePath: string, openAnyway = false) => {
    useBlenderRoleStore.getState().setRole(threadRef, "master");
    // As the Master side's Open in T3 Code; one on the desktop is left for that side to move.
    if (
      canOpenMaster &&
      (master?.status === "failed" || (master?.status === "notOpen" && master.desktop !== "open"))
    ) {
      setPending(true);
      const result = await openMaster({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, ...(openAnyway ? { openAnyway } : {}) },
      });
      setPending(false);
      const error = result._tag === "Failure" ? squashAtomCommandFailure(result) : null;
      // A yes opens it as this request would have, and settles it the same way when done.
      const yes = () =>
        void showMaster(relativePath, true).then((asked) => {
          if (asked !== true) onSettled?.();
        });
      if (memory.ask(error, yes, onSettled)) return true;
      // A copy of the master was kept meanwhile: the Master side shows its card first.
      if (
        result._tag === "Failure" &&
        !(isHostedBlenderError(error) && error.reason === "recoveryPending")
      ) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Couldn't open the master`,
            description:
              stillSavingText(result.cause, fileName(relativePath), m) ??
              formatEnvironmentQueryError(result.cause, m),
          }),
        );
      }
    }
    showPane();
  };
  /** `workingCopy`: how it opens; without it, the profile's default. */
  const openFile = async (
    relativePath: string,
    workingCopy?: boolean,
    desktop?: DesktopChoice,
    desktopDirty = false,
    openAnyway = false,
  ) => {
    const asked = await attempt(relativePath, workingCopy, desktop, desktopDirty, openAnyway);
    if (asked !== true) onSettled?.();
  };
  /**
   * True when it asks about the desktop Blender first. `desktopDirty`: the desktop Blender had
   * unsaved changes when the person chose.
   */
  const attempt = async (
    relativePath: string,
    workingCopy: boolean | undefined,
    desktop: DesktopChoice | undefined,
    desktopDirty: boolean,
    openAnyway: boolean,
  ): Promise<boolean | void> => {
    if (state === null || state.status === "unavailable") return;
    const name = fileName(relativePath);
    // Opened as it is, the thread's master file belongs to its master Blender, as a chat link to
    // it shows; opened as a working copy, it opens the thread's copy of it.
    const direct = workingCopy === false || !serves;
    if (
      direct &&
      master !== null &&
      master.status !== "none" &&
      master.relativePath === relativePath
    ) {
      return showMaster(relativePath);
    }
    // Switched off, the pane says so. Otherwise opening checks the server, the first time or
    // again once when it wasn't ready (a busy GPU fails the test encode); it needs the same
    // permission.
    if (state.status === "notSetUp" && state.missing.includes("enabled")) return showPane();
    // The pane offers the unsaved changes a closed Blender kept of this file first.
    if (keptCopyOf(state, relativePath)?.recovery === true) {
      showKeptCopy(threadRef, state, relativePath);
      return showPane();
    }
    setPending(true);
    const result = await open({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        relativePath: relativePath,
        ...(desktop === undefined ? {} : { desktop }),
        ...(workingCopy === undefined ? {} : { workingCopy }),
        ...(openAnyway ? { openAnyway } : {}),
      },
    });
    setPending(false);
    // Moved, the file is the thread's master, open in its master Blender; otherwise the pane
    // shows the working Blender that opened it, whichever side it was on.
    if (result._tag === "Success") {
      useBlenderRoleStore.getState().setRole(threadRef, desktop === "move" ? "master" : "working");
    }
    if (desktop === "openHere" && desktopDirty && result._tag === "Success") {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: gt`Your desktop Blender still has unsaved changes to ${{ name }}`,
          description: gt`Whichever Blender saves second overwrites the other's work.`,
        }),
      );
    }
    if (result._tag === "Success") return showPane();
    const error = squashAtomCommandFailure(result);
    // Asked, never queued: on yes it opens regardless of memory.
    if (
      memory.ask(
        error,
        () => void openFile(relativePath, workingCopy, desktop, desktopDirty, true),
        onSettled,
      )
    ) {
      return true;
    }
    if (
      isHostedBlenderError(error) &&
      (error.reason === "desktopOpen" || error.reason === "desktopUnsaved")
    ) {
      setOnDesktop({ relativePath, dirty: error.reason === "desktopUnsaved", workingCopy });
      return true;
    }
    // The first open checked the server and found something missing: the pane shows what.
    if (
      isHostedBlenderError(error) &&
      (error.reason === "notSetUp" || error.reason === "unavailable")
    )
      return showPane();
    // A copy of this file was kept meanwhile: its card comes first, on the side that kept it.
    if (isHostedBlenderError(error) && error.reason === "recoveryPending") {
      if (desktop === "move") {
        useBlenderRoleStore.getState().setRole(threadRef, "master");
      } else {
        showKeptCopy(threadRef, state, relativePath);
      }
      return showPane();
    }
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title:
          desktop === "move" ? gt`Couldn't move into T3 Code` : gt`Couldn't open in hosted Blender`,
        description:
          stillSavingText(result.cause, name, m) ?? formatEnvironmentQueryError(result.cause, m),
      }),
    );
  };
  const choose = (desktop: DesktopChoice) => {
    if (onDesktop === null) return;
    setOnDesktop(null);
    void openFile(onDesktop.relativePath, onDesktop.workingCopy, desktop, onDesktop.dirty);
  };
  const name = fileName(onDesktop?.relativePath ?? "");
  const dialog = (
    <AlertDialog
      open={onDesktop !== null}
      onOpenChange={(open) => {
        if (open) return;
        setOnDesktop(null);
        onSettled?.();
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {onDesktop?.dirty === true
              ? gt`Your desktop Blender has unsaved changes to ${{ name }}`
              : gt`Your desktop Blender has ${{ name }} open`}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {onDesktop?.dirty === true ? (
              <T>
                Move into T3 Code saves <Var>{name}</Var> in your desktop Blender, with its unsaved
                changes, quits that Blender and opens the file here. Its undo history is lost.
              </T>
            ) : (
              <T>
                Move into T3 Code saves <Var>{name}</Var> in your desktop Blender, quits that
                Blender and opens the file here. Its undo history is lost.
              </T>
            )}{" "}
            {onDesktop?.dirty === true
              ? gt`Opening the saved file here leaves those changes unsaved in your desktop Blender, and whichever Blender saves second overwrites the other's work.`
              : gt`Opening it here as well puts two Blenders on one file, and whichever saves second overwrites the other's work.`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" size="sm" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button variant="outline" size="sm" disabled={pending} onClick={() => choose("openHere")}>
            {onDesktop?.dirty === true ? <T>Open saved file here</T> : <T>Open here as well</T>}
          </Button>
          <Button size="sm" disabled={pending} onClick={() => choose("move")}>
            <T>Move into T3 Code</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
  return {
    available,
    pending,
    open: openFile,
    dialog: (
      <>
        {dialog}
        {memory.dialog}
      </>
    ),
  };
}
