import {
  BLENDER_PROFILE_ID,
  type EnvironmentId,
  type HostedProgramCopyBackResult,
  type HostedProgramCopyTarget,
  type ThreadId,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { hostedBlenderEnvironment } from "../../state/hostedBlender";
import { formatEnvironmentQueryError } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";

type Asked = Extract<HostedProgramCopyBackResult, { readonly status: "masterChanged" }>;

const baseName = (relativePath: string) => relativePath.split("/").at(-1) ?? relativePath;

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
  const run = useAtomCommand(hostedBlenderEnvironment.copyBack, { reportFailure: false });

  const attempt = async (target: HostedProgramCopyTarget, answer: Asked | null) => {
    const master = baseName(target.master);
    const result = await run({
      environmentId: thread.environmentId,
      input: {
        threadId: thread.threadId,
        profile: target.profile ?? BLENDER_PROFILE_ID,
        copy: target.copy,
        ...(answer === null ? {} : { masterRevision: answer.masterRevision }),
      },
    });
    if (result._tag === "Failure") {
      return Dialog.alert(
        gt`Couldn't copy back to ${{ master }}`,
        formatEnvironmentQueryError(result.cause),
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
        void attempt(
          {
            copy: asked.copy,
            master: asked.master,
            ...(target.profile === undefined ? {} : { profile: target.profile }),
          },
          asked,
        ),
    });
  };

  return (target: HostedProgramCopyTarget) => void attempt(target, null);
}
