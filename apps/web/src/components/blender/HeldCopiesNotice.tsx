import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { HostedBlenderHeldBehind } from "@t3tools/contracts/hostedBlender";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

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
import { formatBytes } from "~/lib/formatBytes";
import { fileName } from "./useQuitHostedBlender";
import { hostedProgramEnvironment } from "~/state/hostedProgram";
import { formatEnvironmentQueryError } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { PaneNotice } from "../programs/PaneNotice";

/** The date a held copy goes anyway, in the host's regional format. */
export const heldExpiryDate = (expiresAt: number) =>
  new Date(expiresAt).toLocaleDateString(undefined, { dateStyle: "medium" });

/**
 * The held copies a delete confirmation shows, as they were when it opened: Delete removes those
 * holds, and the server leaves any copy held again since.
 */
export interface HeldDeleteTarget {
  readonly copies: HostedBlenderHeldBehind["copies"];
  readonly threads: string;
  readonly master: string;
  /** Their master has changed since, and T3 Code can't tell whether their work reached it. */
  readonly behind: boolean;
}

/** Asks before held working copies are deleted for good, naming them. */
export function ConfirmHeldDelete(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly target: HeldDeleteTarget | null;
  readonly pending: boolean;
  readonly onDelete: (target: HeldDeleteTarget) => void;
}) {
  const gt = useGT();
  const { target } = props;
  const count = target?.copies.length ?? 0;
  const master = target?.master ?? "";
  return (
    <AlertDialog open={props.open && target !== null} onOpenChange={props.onOpenChange}>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {gt`${plural({ count }, { "=1": "Delete this held working copy?", other: part`Delete ${{ count }} held working copies?` })}`}
          </AlertDialogTitle>
          {/* Scrolls, so a long list of threads keeps the buttons on screen. */}
          <AlertDialogDescription>
            {gt({
              context: "the threads whose held working copies would be deleted",
            })`From ${{ threads: target?.threads ?? "" }}.`}{" "}
            {target?.behind === true
              ? gt`${plural({ count }, { "=1": part`${{ master }} has changed since T3 Code held this copy, but T3 Code can't tell whether that thread's work reached it. Deleting the copy can't be undone.`, other: part`${{ master }} has changed since T3 Code held these copies, but T3 Code can't tell whether those threads' work reached it. Deleting them can't be undone.` })}`
              : gt`The thread can't pick this copy up again once it's deleted. This can't be undone.`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" size="sm" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button
            variant="destructive"
            size="sm"
            disabled={props.pending || target === null}
            onClick={() => target !== null && props.onDelete(target)}
          >
            <T context="deletes held working copies">Delete</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

/**
 * Asked once the master has changed since other threads' working copies of it were held: T3 Code
 * can't tell whether their work reached the master. Delete asks first; Keep stops the question.
 */
export function HeldCopiesNotice(props: {
  readonly threadRef: ScopedThreadRef;
  readonly behind: HostedBlenderHeldBehind;
}) {
  const gt = useGT();
  const m = useMessages();
  const environmentId = props.threadRef.environmentId;
  const canAnswer = useAtomValue(hostedProgramEnvironment.deleteHeld.permissionAtom(environmentId));
  const deleteHeld = useAtomCommand(hostedProgramEnvironment.deleteHeld, { reportFailure: false });
  const keepHeld = useAtomCommand(hostedProgramEnvironment.keepHeld, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [target, setTarget] = useState<HeldDeleteTarget | null>(null);
  const answer = async (keep: boolean, copies: HeldDeleteTarget["copies"]) => {
    setPending(true);
    const input = { environmentId, input: { copies } };
    const result = await (keep ? keepHeld(input) : deleteHeld(input));
    setPending(false);
    setConfirming(false);
    if (result._tag === "Failure") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Couldn't change the held working copies`,
          description: formatEnvironmentQueryError(result.cause, m),
        }),
      );
    }
  };
  const threads =
    props.behind.threadTitles.length > 0
      ? props.behind.threadTitles.join(", ")
      : gt`Unknown thread`;
  const count = props.behind.copies.length;
  const master = fileName(props.behind.master);
  return (
    <PaneNotice tone="info">
      <span className="min-w-0 flex-1">
        {gt`${plural({ count }, { "=1": part`${{ master }} has changed since T3 Code held the working copy of it from ${{ threads }} (${{ size: formatBytes(props.behind.bytes) }}). T3 Code can't tell whether that thread's work reached the master. Delete it, or keep it until ${{ date: heldExpiryDate(props.behind.expiresAt) }}.`, other: part`${{ master }} has changed since T3 Code held ${{ count }} working copies of it from ${{ threads }} (${{ size: formatBytes(props.behind.bytes) }}). T3 Code can't tell whether those threads' work reached the master. Delete them, or keep them until ${{ date: heldExpiryDate(props.behind.expiresAt) }}.` })}`}
      </span>
      {canAnswer ? (
        <span className="flex gap-2">
          <Button
            size="xs"
            variant="outline"
            disabled={pending}
            onClick={() => {
              setTarget({ copies: props.behind.copies, threads, master, behind: true });
              setConfirming(true);
            }}
          >
            <T context="deletes held working copies">Delete</T>
          </Button>
          <Button
            size="xs"
            variant="ghost"
            disabled={pending}
            onClick={() => void answer(true, props.behind.copies)}
          >
            <T context="keeps held working copies">Keep</T>
          </Button>
        </span>
      ) : null}
      <ConfirmHeldDelete
        open={confirming}
        onOpenChange={setConfirming}
        target={target}
        pending={pending}
        onDelete={(shown) => void answer(false, shown.copies)}
      />
    </PaneNotice>
  );
}
