import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { HostedProgramError, type HostedProgramCopyTarget } from "@t3tools/contracts/hostedBlender";
import { type HostedProgramCopyBackResult } from "@t3tools/contracts/hostedProgram";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { hostedProgramEnvironment } from "../../state/hostedBlender";
import { formatEnvironmentQueryError } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";

type CopyToCopyBack = Pick<HostedProgramCopyTarget, "copy" | "master" | "profile">;
type Asked = Extract<HostedProgramCopyBackResult, { readonly status: "masterChanged" }>;

const baseName = (relativePath: string) => relativePath.split("/").at(-1) ?? relativePath;

const isHostedProgramError = Schema.is(HostedProgramError);

/**
 * Copies the thread's working copy back over its master, whole, as web does. Once the master has
 * changed since the copy was made, the person is asked first, and agreeing replaces only the
 * version they were asked about.
 */
export function useCopyBack(thread: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const m = useMessages();
  const run = useAtomCommand(hostedProgramEnvironment.copyBack, { reportFailure: false });

  const attempt = async (target: CopyToCopyBack, answer: Asked | null) => {
    const master = baseName(target.master);
    const result = await run({
      environmentId: thread.environmentId,
      input: {
        threadId: thread.threadId,
        profile: target.profile,
        copy: target.copy,
        ...(answer === null ? {} : { masterRevision: answer.masterRevision }),
      },
    });
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      // A program without a hook may have anything open: it has to be closed first.
      const open =
        isHostedProgramError(error) && error.reason === "programOpen" ? error.program : undefined;
      return Dialog.alert(
        gt`Couldn't copy back to ${{ master }}`,
        open === undefined
          ? formatEnvironmentQueryError(result.cause, m)
          : gt`Quit ${{ program: open }} first: T3 Code can't tell what it has open.`,
      );
    }
    if (result.value.status !== "masterChanged") {
      return Dialog.alert(gt`Copied back to ${{ master }}`);
    }
    const asked = result.value;
    const name = baseName(asked.master);
    Dialog.confirm({
      title: gt`${{ name }} changed since this working copy was made`,
      message: gt`Copying back replaces ${{ name }} with the working copy, and what changed in it since is lost.`,
      confirmText: gt`Replace ${{ name }}`,
      destructive: true,
      onConfirm: () =>
        void attempt({ copy: asked.copy, master: asked.master, profile: target.profile }, asked),
    });
  };

  return (target: CopyToCopyBack) => void attempt(target, null);
}
