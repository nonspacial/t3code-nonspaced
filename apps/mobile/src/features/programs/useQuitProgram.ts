import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  blendFileName,
  type HeldQuit,
  heldQuitOf,
  isDiscardUnconfirmed,
  isOpenFileChanged,
  isQuitUnanswered,
  programOfThread,
  quitFileOf,
} from "@t3tools/client-runtime/state/hosted-program-environment";
import { hookAnswers } from "@t3tools/client-runtime/state/hosted-programs";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type HostedBlenderRunningState } from "@t3tools/contracts/hostedBlender";
import { BLENDER_PROFILE_ID, type HostedProgram } from "@t3tools/contracts/hostedProgram";
import type * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, useGT, useMessages } from "gt-react-native";
import { useContext, useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { hostedProgramEnvironment } from "../../state/hostedBlender";
import { formatEnvironmentQueryError } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";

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
  /** The person cancelled the save prompt: the program stays as it was. */
  readonly onCancel?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const canQuit = useAtomValue(hostedProgramEnvironment.quit.permissionAtom(props.environmentId));
  const quit = useAtomCommand(hostedProgramEnvironment.quit, { reportFailure: false });
  const [quitting, setQuitting] = useState(false);
  const { program } = props;
  const blender = program.id === BLENDER_PROFILE_ID;
  const saves = blender || hookAnswers(program, "save");
  const discards = blender || hookAnswers(program, "quit");
  const targeted = {
    profile: program.id,
    ...(props.role === undefined ? {} : { role: props.role }),
  };

  // The program's state as the server last sent it, since a dialog's answer arrives later.
  const latestState = (): HostedBlenderRunningState | null => {
    const thread = { environmentId: props.environmentId, input: { threadId: props.threadId } };
    if (props.role === "master") {
      const master = AsyncResult.getOrElse(
        registry.get(hostedProgramEnvironment.masterState(thread)),
        () => null,
      );
      return master?.status === "running" ? master : null;
    }
    const working = AsyncResult.getOrElse(
      registry.get(hostedProgramEnvironment.threadState(thread)),
      () => null,
    );
    const state = blender ? working : programOfThread(working, program.id);
    return state?.status === "running" ? state : null;
  };

  // Worded as web's: a program without a hook got a close, which its window may still answer.
  const report = (cause: Cause.Cause<unknown>) =>
    Dialog.alert(
      gt`Couldn't quit ${{ program: program.name }}`,
      isQuitUnanswered(cause)
        ? !blender && !discards
          ? gt`${{ program: program.name }} hasn't answered yet. Check the pane before trying again.`
          : gt`${{ program: program.name }} didn't answer, so it stays open, and the quit won't run later on its own. Try again once it has finished what it's doing.`
        : blender && isDiscardUnconfirmed(cause)
          ? m(
              msg(
                "Blender didn't answer, so it stays open with its changes. If it still doesn't answer, choosing Quit without saving again stops it and keeps what Blender last autosaved.",
              ),
            )
          : formatEnvironmentQueryError(cause, m),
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
    if (isOpenFileChanged(result.cause)) {
      const latest = latestState();
      return latest === null ? undefined : askToQuit(latest, undefined, true);
    }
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
    const name = blendFileName(quitFileOf(state), blender ? gt`Untitled scene` : gt`Untitled`);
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
    const opened = changed ? gt`${{ program: program.name }} has ${{ name }} open now.` : null;
    Dialog.alert(
      gt`Save changes to ${{ name }} before quitting?`,
      opened === null ? detail : `${opened} ${detail}`,
      [
        { text: gt`Cancel`, style: "cancel", onPress: () => props.onCancel?.() },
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
