import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { HostedProgramError, type HostedProgramCopyTarget } from "@t3tools/contracts/hostedBlender";
import { type HostedProgramCopyBackResult } from "@t3tools/contracts/hostedProgram";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages } from "gt-react";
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
import { hostedProgramEnvironment } from "~/state/hostedProgram";
import { formatEnvironmentQueryError } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

import { fileName } from "../blender/useQuitHostedBlender";

type CopyToCopyBack = Pick<HostedProgramCopyTarget, "copy" | "master" | "profile">;

const isHostedProgramError = Schema.is(HostedProgramError);

/** The question, with the program of the copy it is about. */
type Asked = Extract<HostedProgramCopyBackResult, { readonly status: "masterChanged" }> &
  Pick<HostedProgramCopyTarget, "profile">;

/**
 * Copying the thread's copy-back target, as the server names it, back over its master, whole.
 * Once the master has changed since the copy was made, the person is asked first, and agreeing
 * replaces only the version they were asked about, for that same copy.
 */
export function useCopyBack(threadRef: ScopedThreadRef) {
  const gt = useGT();
  const m = useMessages();
  const run = useAtomCommand(hostedProgramEnvironment.copyBack, { reportFailure: false });
  const [asked, setAsked] = useState<Asked | null>(null);
  const [pending, setPending] = useState(false);

  const attempt = async (target: CopyToCopyBack, answer: Asked | null) => {
    const master = target.master;
    setPending(true);
    const result = await run({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        profile: target.profile,
        copy: target.copy,
        ...(answer === null ? {} : { masterRevision: answer.masterRevision }),
      },
    });
    setPending(false);
    setAsked(null);
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      // A program without a hook may have anything open: it has to be closed first.
      const open =
        isHostedProgramError(error) && error.reason === "programOpen" ? error.program : undefined;
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Couldn't copy back to ${{ master: fileName(master) }}`,
          description:
            open === undefined
              ? formatEnvironmentQueryError(result.cause, m)
              : gt`Quit ${{ program: open }} first: T3 Code can't tell what it has open.`,
        }),
      );
      return;
    }
    if (result.value.status === "masterChanged") {
      setAsked({ ...result.value, profile: target.profile });
      return;
    }
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: gt`Copied back to ${{ master: fileName(master) }}`,
      }),
    );
  };

  const name = fileName(asked?.master ?? "");
  const dialog = (
    <AlertDialog
      open={asked !== null}
      onOpenChange={(open) => {
        if (!open) setAsked(null);
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{gt`${{ name }} changed since this working copy was made`}</AlertDialogTitle>
          <AlertDialogDescription>
            {gt`Copying back replaces ${{ name }} with the working copy, and what changed in it since is lost.`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" size="sm" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button
            variant="destructive"
            size="sm"
            disabled={pending || asked === null}
            onClick={() =>
              asked !== null &&
              void attempt(
                { copy: asked.copy, master: asked.master, profile: asked.profile },
                asked,
              )
            }
          >
            {gt`Replace ${{ name }}`}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
  return { copyBack: (target: CopyToCopyBack) => attempt(target, null), dialog };
}
