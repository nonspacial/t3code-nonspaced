import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  notEnoughMemoryQuestion,
  stillSavingText,
} from "@t3tools/client-runtime/state/hosted-blender";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, HostedBlenderError, type ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { formatBytes } from "@t3tools/shared/formatBytes";
import * as Schema from "effect/Schema";
import { msg, useGT } from "gt-react-native";
import { useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { hostedBlenderEnvironment, useHostedBlenderState } from "../../state/hostedBlender";
import { formatEnvironmentQueryError } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";

const noPermission = Atom.make(false);
const isHostedBlenderError = Schema.is(HostedBlenderError);

/**
 * "Open in hosted Blender" for a workspace `.blend`: starts the thread's hosted Blender with it,
 * then shows Blender. Watching a Blender that already has the file open needs no more than
 * seeing the thread; starting one needs `orchestration:operate`.
 */
export function useOpenInHostedBlender(
  target: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly relativePath: string;
  } | null,
) {
  const gt = useGT();
  const navigation = useNavigation();
  const state = useHostedBlenderState(target).data;
  const canOpen = useAtomValue(
    target === null
      ? noPermission
      : hostedBlenderEnvironment.open.permissionAtom(target.environmentId),
  );
  const open = useAtomCommand(hostedBlenderEnvironment.open, { reportFailure: false });
  const [pending, setPending] = useState(false);
  if (target === null || state === null || state.status === "unavailable") return null;
  const alreadyOpen =
    (state.status === "running" || state.status === "starting") &&
    state.relativePath === target.relativePath;
  if (!canOpen && !alreadyOpen) return null;

  const showBlender = () =>
    navigation.navigate("ThreadBlender", {
      environmentId: String(target.environmentId),
      threadId: String(target.threadId),
    });
  const name = target.relativePath.slice(target.relativePath.lastIndexOf("/") + 1);
  /**
   * `desktopDirty`: the desktop Blender had unsaved changes when the person chose. `openAnyway`:
   * the person answered yes to opening though memory is short.
   */
  const openFile = async (
    desktop?: "openHere" | "move",
    desktopDirty = false,
    openAnyway = false,
  ): Promise<void> => {
    // Switched off, Blender says so. Otherwise opening checks the server, the first time or
    // again once when it wasn't ready, as on web.
    if (alreadyOpen || (state.status === "notSetUp" && state.missing.includes("enabled"))) {
      return showBlender();
    }
    setPending(true);
    const result = await open({
      environmentId: target.environmentId,
      input: {
        threadId: target.threadId,
        relativePath: target.relativePath,
        ...(desktop === undefined ? {} : { desktop }),
        ...(openAnyway ? { openAnyway } : {}),
      },
    }).finally(() => setPending(false));
    // Moved, the file is open in the thread's master Blender, which only web and desktop show.
    if (result._tag === "Success" && desktop === "move") {
      return Dialog.alert(
        m(msg("Moved into T3 Code")),
        m(
          msg`${{ name }} is open in this thread's master Blender. The Blender pane in T3 Code on web or desktop shows it.`,
        ),
      );
    }
    if (result._tag === "Success" && desktop === "openHere" && desktopDirty) {
      showBlender();
      return Dialog.alert(
        m(msg`Your desktop Blender still has unsaved changes to ${{ name }}`),
        m(msg("Whichever Blender saves second overwrites the other's work.")),
      );
    }
    if (result._tag === "Success") return showBlender();
    const error = squashAtomCommandFailure(result);
    // The machine can't fit it: asked, never queued, as on web.
    const short = notEnoughMemoryQuestion(error, formatBytes, m);
    if (short !== null) {
      return Dialog.alert(m(msg("Open anyway?")), short, [
        { text: m(msg("Cancel")), style: "cancel" },
        {
          text: m(msg("Open anyway")),
          onPress: () => void openFile(desktop, desktopDirty, true),
        },
      ]);
    }
    // The desktop Blender has the file open: the person chooses, as on web.
    if (
      isHostedBlenderError(error) &&
      (error.reason === "desktopOpen" || error.reason === "desktopUnsaved")
    ) {
      return askAboutDesktop(error.reason === "desktopUnsaved");
    }
    // The check found something missing, or a recovery copy waits: Blender shows which.
    if (
      desktop !== "move" &&
      isHostedBlenderError(error) &&
      (error.reason === "notSetUp" ||
        error.reason === "unavailable" ||
        error.reason === "recoveryPending")
    ) {
      return showBlender();
    }
    Dialog.alert(
      desktop === "move"
        ? m(msg("Couldn't move into T3 Code"))
        : m(msg("Couldn't open in hosted Blender")),
      stillSavingText(result.cause, name, m) ?? formatEnvironmentQueryError(result.cause),
    );
  };
  const askAboutDesktop = (dirty: boolean) =>
    Dialog.alert(
      dirty
        ? m(msg`Your desktop Blender has unsaved changes to ${{ name }}`)
        : m(msg`Your desktop Blender has ${{ name }} open`),
      dirty
        ? m(
            msg`Move into T3 Code saves ${{ name }} in your desktop Blender, with its unsaved changes, quits that Blender and opens the file here. Its undo history is lost. Opening the saved file here leaves those changes unsaved there, and whichever Blender saves second overwrites the other's work.`,
          )
        : m(
            msg`Move into T3 Code saves ${{ name }} in your desktop Blender, quits that Blender and opens the file here. Its undo history is lost. Opening it here as well puts two Blenders on one file, and whichever saves second overwrites the other's work.`,
          ),
      [
        { text: m(msg("Cancel")), style: "cancel" },
        {
          text: dirty ? m(msg("Open saved file here")) : m(msg("Open here as well")),
          onPress: () => void openFile("openHere", dirty),
        },
        { text: m(msg("Move into T3 Code")), onPress: () => void openFile("move") },
      ],
    );
  return {
    title: gt`Open in hosted Blender`,
    disabled: pending,
    onPress: () => void openFile(),
  };
}
