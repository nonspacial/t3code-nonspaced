import { useAtomValue } from "@effect/atom-react";
import {
  blendFileName,
  type HeldQuit,
  heldQuitOf,
  isDiscardUnconfirmed,
  isQuitUnanswered,
  quitFileOf,
} from "@t3tools/client-runtime/state/hosted-blender";
import {
  BLENDER_PROFILE_ID,
  type EnvironmentId,
  HostedBlenderError,
  type HostedBlenderRunningState,
  type HostedProgram,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { msg, useGT } from "gt-react-native";
import { useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { hostedBlenderEnvironment } from "../../state/hostedBlender";
import { formatEnvironmentQueryError } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";

const isHostedBlenderError = Schema.is(HostedBlenderError);
const isOpenFileChanged = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return isHostedBlenderError(error) && error.reason === "openFileChanged";
};

/**
 * Quitting one of the thread's programs, as web does. Blender, and a program whose hook saves or
 * quits, asks first about unsaved changes; any other program is asked to close as its ✕ does,
 * and its own save prompt shows in the stream. `role` picks the thread's master Blender.
 */
export function useQuitProgram(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly program: HostedProgram;
  readonly role?: "master";
}) {
  const gt = useGT();
  const canQuit = useAtomValue(hostedBlenderEnvironment.quit.permissionAtom(props.environmentId));
  const quit = useAtomCommand(hostedBlenderEnvironment.quit, { reportFailure: false });
  const [quitting, setQuitting] = useState(false);
  const { program } = props;
  const blender = program.id === BLENDER_PROFILE_ID;
  const saves = blender || program.hook?.includes("save") === true;
  const discards = blender || program.hook?.includes("quit") === true;
  const targeted = {
    profile: program.id,
    ...(props.role === undefined ? {} : { role: props.role }),
  };

  const report = (cause: Cause.Cause<unknown>) =>
    Dialog.alert(
      blender ? m(msg("Couldn't quit Blender")) : gt`Couldn't quit ${{ program: program.name }}`,
      !blender
        ? formatEnvironmentQueryError(cause)
        : isDiscardUnconfirmed(cause)
          ? m(
              msg(
                "Blender didn't answer, so it stays open with its changes. If it still doesn't answer, choosing Quit without saving again stops it and keeps what Blender last autosaved.",
              ),
            )
          : isQuitUnanswered(cause)
            ? m(
                msg(
                  "Blender didn't answer, so it stays open, and the quit won't run later on its own. Try again once Blender has finished what it's doing.",
                ),
              )
            : formatEnvironmentQueryError(cause),
    );

  // `discard` only from the dialog's Quit without saving. Both choices name the file the dialog
  // showed, and are refused once the program has another file open, which asks afresh.
  const run = async (
    state: HostedBlenderRunningState,
    choice: { readonly save: boolean; readonly discard?: boolean },
  ) => {
    setQuitting(true);
    const named =
      (choice.save || choice.discard === true) && state.openFile !== undefined
        ? { openFile: state.openFile }
        : {};
    const result = await quit({
      environmentId: props.environmentId,
      input: {
        threadId: props.threadId,
        save: choice.save,
        ...(choice.discard === true ? { discard: true } : {}),
        ...named,
        ...targeted,
      },
    }).finally(() => setQuitting(false));
    if (result._tag === "Success") return;
    if (isOpenFileChanged(result.cause)) return askToQuit(state, undefined, true);
    // Held for edits a recovery copy can't keep: the same choice again, saying which.
    const held = choice.discard === true ? null : heldQuitOf(result.cause);
    if (held !== null) return askToQuit(state, held);
    report(result.cause);
  };

  const askToQuit = (state: HostedBlenderRunningState, heldBy?: HeldQuit, changed = false) => {
    const held =
      heldBy ?? (state.quitHeld === undefined ? null : { edits: state.quitHeld, images: [] });
    // Without a choice to offer, Quit is the close itself.
    if ((!state.dirty && held === null) || (!saves && !discards)) {
      return void run(state, { save: false });
    }
    const name = blendFileName(quitFileOf(state), gt`Untitled scene`);
    const detail = !blender
      ? discards
        ? gt`Changes ${{ program: program.name }} hasn't saved are lost if you quit without saving.`
        : gt`Quit closes ${{ program: program.name }} as its ✕ does, and it asks about changes it hasn't saved.`
      : held === null
        ? gt`Changes Blender hasn't saved are lost if you quit without saving.`
        : held.edits === "catalogs"
          ? gt`Blender has unsaved asset catalog edits, which quitting without saving discards.`
          : held.images.length > 0
            ? gt`Blender couldn't save ${{ images: held.images.join(", ") }}, so quitting without saving discards their edits.`
            : gt`Blender has unsaved image edits, which quitting without saving discards.`;
    const opened = !changed
      ? null
      : blender
        ? gt`Blender has ${{ name }} open now.`
        : gt`${{ program: program.name }} has ${{ name }} open now.`;
    Dialog.alert(
      gt`Save changes to ${{ name }} before quitting?`,
      opened === null ? detail : `${opened} ${detail}`,
      [
        { text: gt`Cancel`, style: "cancel" },
        discards
          ? {
              text: gt`Quit without saving`,
              style: "destructive",
              onPress: () => void run(state, { save: false, discard: true }),
            }
          : { text: gt`Quit`, onPress: () => void run(state, { save: false }) },
        ...(saves
          ? [{ text: gt`Save and quit`, onPress: () => void run(state, { save: true }) }]
          : []),
      ],
    );
  };

  return { canQuit, quitting, askToQuit: (state: HostedBlenderRunningState) => askToQuit(state) };
}
