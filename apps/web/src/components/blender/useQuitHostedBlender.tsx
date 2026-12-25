import {
  BLENDER_NAME,
  blendFileName,
  type HeldQuit,
  heldQuitOf,
  isDiscardUnconfirmed,
  isOpenFileChanged,
  isQuitUnanswered,
  quitFileOf,
} from "@t3tools/client-runtime/state/hosted-program-environment";
import { hookAnswers } from "@t3tools/client-runtime/state/hosted-programs";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { type HostedBlenderKeptFile } from "@t3tools/contracts/hostedBlender";
import { BLENDER_PROFILE_ID, type HostedProgram } from "@t3tools/contracts/hostedProgram";
import type * as Cause from "effect/Cause";
import { T, useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";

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
import { hostedProgramEnvironment } from "~/state/hostedProgram";
import { formatEnvironmentQueryError } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

/** What the dialog asks about: the file Blender had open as it opened, and which Blender. */
interface Asked {
  readonly openFile: HostedBlenderKeptFile | undefined;
  readonly relativePath: string;
  readonly target: QuitTarget;
  /** It changed while the dialog was open, or a choice found Blender had another file open. */
  readonly changed?: true;
}

/** Which program: its master Blender, a master by its key, or another of the thread's programs. */
type QuitTarget = {
  readonly role?: "master";
  readonly master?: string;
  readonly program?: HostedProgram;
};

const askedKey = (asked: Asked) =>
  JSON.stringify([
    quitFileOf(asked),
    asked.target.role ?? null,
    asked.target.master ?? null,
    asked.target.program?.id ?? null,
  ]);

export const fileName = (relativePath: string) =>
  relativePath.slice(relativePath.lastIndexOf("/") + 1);

/** What a quit names: the running Blender's launch file and, once Blender has said, its open one. */
export interface QuitFile {
  readonly relativePath: string;
  readonly openFile?: HostedBlenderKeptFile | undefined;
  /** An earlier quit was held by these unsaved edits, so this one asks first. */
  readonly quitHeld?: HeldQuit["edits"] | undefined;
}

/**
 * Quitting a thread's hosted Blender, asking first whether to save a file with changes, named
 * as the file Blender has open now. `target` picks its master Blender, or a master by its key
 * when no thread uses it.
 */
export function useQuitHostedBlender(
  threadRef: ScopedThreadRef,
  file: QuitFile,
  target: QuitTarget = {},
  /** The person cancelled the save prompt: the program stays as it was. */
  onCancel?: () => void,
) {
  const gt = useGT();
  const m = useMessages();
  const quit = useAtomCommand(hostedProgramEnvironment.quit, { reportFailure: false });
  // The file and target the dialog opened for: a choice acts on these, never on what is live.
  const [asked, setAsked] = useState<Asked | null>(null);
  const live: Asked = { openFile: file.openFile, relativePath: file.relativePath, target };
  // What held the last quit asked here; the running state's word stands in before one.
  const [held, setHeld] = useState<HeldQuit | null>(null);
  // Another file opened, or another Blender targeted, while it was open: it asks afresh.
  if (asked !== null && askedKey(asked) !== askedKey(live)) {
    setAsked({ ...live, changed: true });
    setHeld(null);
  }
  const confirming = asked !== null;
  const setConfirming = (open: boolean) => setAsked(open ? live : null);
  const shownHeld =
    held ?? (file.quitHeld === undefined ? null : { edits: file.quitHeld, images: [] });
  const [saving, setSaving] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  // Chosen while a Save and quit waited in a busy Blender, which the discard then ended.
  const discarded = useRef(false);
  const program = target.program;
  const name = blendFileName(
    quitFileOf(asked ?? live),
    program === undefined || program.id === BLENDER_PROFILE_ID ? gt`Untitled scene` : gt`Untitled`,
  );
  // Another program offers what its hook does; without one, Quit asks its window to close as
  // its ✕ does, and its own save prompt shows in the stream.
  const saves = program === undefined || hookAnswers(program, "save");
  const discards = program === undefined || hookAnswers(program, "quit");
  const blenderTitle = gt`Couldn't quit Blender`;
  const report = (cause: Cause.Cause<unknown>) =>
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title:
          program === undefined ? blenderTitle : gt`Couldn't quit ${{ program: program.name }}`,
        description: isQuitUnanswered(cause)
          ? // Without a hook the close has gone to its window, which may still answer it.
            program !== undefined && !discards
            ? gt`${{ program: program.name }} hasn't answered yet. Check the pane before trying again.`
            : gt`${{ program: program?.name ?? BLENDER_NAME }} didn't answer, so it stays open, and the quit won't run later on its own. Try again once it has finished what it's doing.`
          : program === undefined && isDiscardUnconfirmed(cause)
            ? gt`Blender didn't answer, so it stays open with its changes. If it still doesn't answer, choosing Quit without saving again stops it and keeps what Blender last autosaved.`
            : formatEnvironmentQueryError(cause, m),
      }),
    );
  // Either choice names the file the dialog showed, and is refused once Blender has another open.
  const chosen = asked ?? live;
  const named = chosen.openFile === undefined ? {} : { openFile: chosen.openFile };
  const targeted = {
    profile: chosen.target.program?.id ?? BLENDER_PROFILE_ID,
    ...(chosen.target.role === undefined ? {} : { role: chosen.target.role }),
    ...(chosen.target.master === undefined ? {} : { master: chosen.target.master }),
  };
  // Blender has another file open by then: the dialog stays, asking afresh for that one.
  const askAgain = () => {
    setHeld(null);
    setAsked((current) => (current === null ? null : { ...current, changed: true }));
  };
  const saveAndQuit = async () => {
    setSaving(true);
    discarded.current = false;
    const result = await quit({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, save: true, ...named, ...targeted },
    });
    setSaving(false);
    if (discarded.current) return;
    if (result._tag === "Failure" && isOpenFileChanged(result.cause)) return askAgain();
    // Images it couldn't save: the dialog stays, naming them, with Quit without saving.
    const heldBy = result._tag === "Failure" ? heldQuitOf(result.cause) : null;
    if (heldBy !== null) return setHeld(heldBy);
    setConfirming(false);
    if (result._tag === "Failure") report(result.cause);
  };
  // `discard` only from the dialog's Quit without saving: a file believed clean may have changed
  // since its last report, and the server then keeps what Blender says is unsaved.
  const quitWithoutSaving = async (discard: boolean) => {
    setDiscarding(true);
    discarded.current = discard;
    const result = await quit({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        save: false,
        ...(discard ? { discard, ...named } : {}),
        ...targeted,
      },
    });
    setDiscarding(false);
    if (result._tag === "Failure" && isOpenFileChanged(result.cause)) {
      discarded.current = false;
      return askAgain();
    }
    // Held for edits a recovery copy can't keep: the dialog says which, one click from discarding.
    const heldBy = result._tag === "Failure" && !discard ? heldQuitOf(result.cause) : null;
    if (heldBy !== null) {
      setHeld(heldBy);
      return setConfirming(true);
    }
    setConfirming(false);
    if (result._tag === "Failure") report(result.cause);
  };
  const changeOpen = (open: boolean) => {
    setConfirming(open);
    if (!open) setHeld(null);
    if (!open) onCancel?.();
  };
  return {
    quitting: saving || discarding,
    // Without a choice to offer, Quit is the close itself.
    request: (dirty: boolean) =>
      (dirty || file.quitHeld !== undefined) && (saves || discards)
        ? setConfirming(true)
        : void quitWithoutSaving(false),
    dialog: (
      <AlertDialog open={confirming} onOpenChange={changeOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt`Save changes to ${{ name }} before quitting?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {asked?.changed === true ? (
                <>
                  {program === undefined
                    ? gt`Blender has ${{ name }} open now.`
                    : gt`${{ program: program.name }} has ${{ name }} open now.`}{" "}
                </>
              ) : null}
              {program !== undefined && !discards ? (
                gt`Quit closes ${{ program: program.name }} as its ✕ does, and it asks about changes it hasn't saved.`
              ) : program !== undefined ? (
                gt`Changes ${{ program: program.name }} hasn't saved are lost if you quit without saving.`
              ) : shownHeld === null ? (
                <T>Changes Blender hasn't saved are lost if you quit without saving.</T>
              ) : shownHeld.edits === "catalogs" ? (
                <T>
                  Blender has unsaved asset catalog edits, which quitting without saving discards.
                </T>
              ) : shownHeld.images.length > 0 ? (
                gt`Blender couldn't save ${{ images: shownHeld.images.join(", ") }}, so quitting without saving discards their edits.`
              ) : (
                <T>Blender has unsaved image edits, which quitting without saving discards.</T>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" size="sm" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            {/* Open while a save waits in a busy Blender: the way out of a save that never ends. */}
            {discards ? (
              <Button
                variant="outline"
                size="sm"
                disabled={discarding}
                onClick={() => void quitWithoutSaving(true)}
              >
                <T>Quit without saving</T>
              </Button>
            ) : (
              <Button
                variant="outline"
                size="sm"
                disabled={saving || discarding}
                onClick={() => void quitWithoutSaving(false)}
              >
                <T>Quit</T>
              </Button>
            )}
            {saves ? (
              <Button size="sm" disabled={saving || discarding} onClick={() => void saveAndQuit()}>
                <T>Save and quit</T>
              </Button>
            ) : null}
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    ),
  };
}
