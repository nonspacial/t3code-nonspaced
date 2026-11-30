import { useAtomValue } from "@effect/atom-react";
import { stillSavingText } from "@t3tools/client-runtime/state/hosted-blender";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { HostedBlenderError, type ScopedThreadRef } from "@t3tools/contracts";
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
import { formatEnvironmentQueryError } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

import { useBlenderRoleStore } from "./blenderRole";
import { fileName } from "./useQuitHostedBlender";

const isHostedBlenderError = Schema.is(HostedBlenderError);

/** The person's answer once the desktop Blender was found with the file open. */
type DesktopChoice = "openHere" | "move";

/** Opens a workspace `.blend` in the thread's hosted Blender, then shows the Blender pane. */
export function OpenInHostedBlender(props: {
  readonly threadRef: ScopedThreadRef;
  readonly relativePath: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const state = useHostedBlenderState(props.threadRef);
  const master = useHostedBlenderMasterState(props.threadRef);
  const canOpen = useAtomValue(
    hostedBlenderEnvironment.open.permissionAtom(props.threadRef.environmentId),
  );
  const canOpenMaster = useAtomValue(
    hostedBlenderEnvironment.openMaster.permissionAtom(props.threadRef.environmentId),
  );
  const open = useAtomCommand(hostedBlenderEnvironment.open, { reportFailure: false });
  const openMaster = useAtomCommand(hostedBlenderEnvironment.openMaster, {
    reportFailure: false,
  });
  const [pending, setPending] = useState(false);
  // The desktop Blender has the file open: whether with unsaved changes, while the person chooses.
  const [onDesktop, setOnDesktop] = useState<{ readonly dirty: boolean } | null>(null);
  if (!canOpen || state === null || state.status === "unavailable") return null;

  const name = fileName(props.relativePath);
  const showPane = () => useRightPanelStore.getState().open(props.threadRef, "blender");
  // The thread's master file belongs to its master Blender, as a chat link to it shows.
  const isMaster =
    master !== null && master.status !== "none" && master.relativePath === props.relativePath;
  const showMaster = async () => {
    useBlenderRoleStore.getState().setRole(props.threadRef, "master");
    // As the Master side's Open in T3 Code; one on the desktop is left for that side to move.
    if (
      canOpenMaster &&
      (master?.status === "failed" || (master?.status === "notOpen" && master.desktop !== "open"))
    ) {
      setPending(true);
      const result = await openMaster({
        environmentId: props.threadRef.environmentId,
        input: { threadId: props.threadRef.threadId },
      });
      setPending(false);
      const error = result._tag === "Failure" ? squashAtomCommandFailure(result) : null;
      // A copy of the master was kept meanwhile: the Master side shows its card first.
      if (
        result._tag === "Failure" &&
        !(isHostedBlenderError(error) && error.reason === "recoveryPending")
      ) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Couldn't open the master"),
            description:
              stillSavingText(result.cause, fileName(props.relativePath), m) ??
              formatEnvironmentQueryError(result.cause, m),
          }),
        );
      }
    }
    showPane();
  };
  /** `desktopDirty`: the desktop Blender had unsaved changes when the person chose. */
  const openFile = async (desktop?: DesktopChoice, desktopDirty = false) => {
    if (isMaster) return showMaster();
    // Switched off, the pane says so. Otherwise opening checks the server, the first time or
    // again once when it wasn't ready (a busy GPU fails the test encode); it needs the same
    // permission.
    if (state.status === "notSetUp" && state.missing.includes("enabled")) return showPane();
    // The pane offers the unsaved changes a closed Blender kept of this file first.
    if (keptCopyOf(state, props.relativePath)?.recovery === true) {
      showKeptCopy(props.threadRef, state, props.relativePath);
      return showPane();
    }
    setPending(true);
    const result = await open({
      environmentId: props.threadRef.environmentId,
      input: {
        threadId: props.threadRef.threadId,
        relativePath: props.relativePath,
        ...(desktop === undefined ? {} : { desktop }),
      },
    });
    setPending(false);
    // Moved, the file is the thread's master, open in its master Blender; otherwise the pane
    // shows the working Blender that opened it, whichever side it was on.
    if (result._tag === "Success") {
      useBlenderRoleStore
        .getState()
        .setRole(props.threadRef, desktop === "move" ? "master" : "working");
    }
    if (desktop === "openHere" && desktopDirty && result._tag === "Success") {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: gt("Your desktop Blender still has unsaved changes to {name}", { name }),
          description: gt("Whichever Blender saves second overwrites the other's work."),
        }),
      );
    }
    if (result._tag === "Success") return showPane();
    const error = squashAtomCommandFailure(result);
    if (
      isHostedBlenderError(error) &&
      (error.reason === "desktopOpen" || error.reason === "desktopUnsaved")
    ) {
      return setOnDesktop({ dirty: error.reason === "desktopUnsaved" });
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
        useBlenderRoleStore.getState().setRole(props.threadRef, "master");
      } else {
        showKeptCopy(props.threadRef, state, props.relativePath);
      }
      return showPane();
    }
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title:
          desktop === "move"
            ? gt("Couldn't move into T3 Code")
            : gt("Couldn't open in hosted Blender"),
        description:
          stillSavingText(result.cause, name, m) ?? formatEnvironmentQueryError(result.cause, m),
      }),
    );
  };
  const choose = (desktop: DesktopChoice) => {
    const dirty = onDesktop?.dirty === true;
    setOnDesktop(null);
    void openFile(desktop, dirty);
  };
  return (
    <>
      <PreviewAction
        label={gt("Open in hosted Blender")}
        disabled={pending}
        onPress={() => void openFile()}
      >
        <BoxIcon />
      </PreviewAction>
      <AlertDialog
        open={onDesktop !== null}
        onOpenChange={(open) => {
          if (!open) setOnDesktop(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {onDesktop?.dirty === true
                ? gt("Your desktop Blender has unsaved changes to {name}", { name })
                : gt("Your desktop Blender has {name} open", { name })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {onDesktop?.dirty === true ? (
                <T>
                  Move into T3 Code saves <Var>{name}</Var> in your desktop Blender, with its
                  unsaved changes, quits that Blender and opens the file here. Its undo history is
                  lost.
                </T>
              ) : (
                <T>
                  Move into T3 Code saves <Var>{name}</Var> in your desktop Blender, quits that
                  Blender and opens the file here. Its undo history is lost.
                </T>
              )}{" "}
              {onDesktop?.dirty === true
                ? gt(
                    "Opening the saved file here leaves those changes unsaved in your desktop Blender, and whichever Blender saves second overwrites the other's work.",
                  )
                : gt(
                    "Opening it here as well puts two Blenders on one file, and whichever saves second overwrites the other's work.",
                  )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" size="sm" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="outline"
              size="sm"
              disabled={pending}
              onClick={() => choose("openHere")}
            >
              {onDesktop?.dirty === true ? <T>Open saved file here</T> : <T>Open here as well</T>}
            </Button>
            <Button size="sm" disabled={pending} onClick={() => choose("move")}>
              <T>Move into T3 Code</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
