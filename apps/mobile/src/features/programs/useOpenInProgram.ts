import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { HostedProgramError } from "@t3tools/contracts/hostedBlender";
import { type HostedProgramProfile } from "@t3tools/contracts/hostedProgram";
import { useNavigation } from "@react-navigation/native";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { hostedProgramEnvironment } from "../../state/hostedBlender";
import { formatEnvironmentQueryError } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { askOpenAnyway } from "./openAnyway";

const noPermission = Atom.make(false);
const isHostedProgramError = Schema.is(HostedProgramError);

/**
 * "Open in <program>" for a workspace file another program's profile names its own: opens it in
 * the thread's program the profile's default way, then shows the Programs screen.
 */
export function useOpenInProgram(
  target: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly relativePath: string;
    readonly profile: HostedProgramProfile;
  } | null,
) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const navigation = useNavigation();
  const canOpen = useAtomValue(
    target === null
      ? noPermission
      : hostedProgramEnvironment.openProgram.permissionAtom(target.environmentId),
  );
  const open = useAtomCommand(hostedProgramEnvironment.openProgram, { reportFailure: false });
  const [pending, setPending] = useState(false);
  if (target === null || !canOpen) return null;
  const { profile } = target;
  const program = profile.name;

  const showProgram = () =>
    navigation.navigate("ThreadPrograms", {
      environmentId: String(target.environmentId),
      threadId: String(target.threadId),
      program: profile.id,
    });
  const openFile = async (openAnyway = false): Promise<void> => {
    setPending(true);
    const result = await open({
      environmentId: target.environmentId,
      input: {
        threadId: target.threadId,
        profile: profile.id,
        relativePath: target.relativePath,
        ...(openAnyway ? { openAnyway } : {}),
      },
    }).finally(() => setPending(false));
    if (result._tag === "Success") return showProgram();
    const error = squashAtomCommandFailure(result);
    if (askOpenAnyway(error, locale, m, () => void openFile(true))) return;
    // Switched off, or the hidden display is missing: the Programs screen says what.
    if (
      isHostedProgramError(error) &&
      (error.reason === "notSetUp" || error.reason === "unavailable")
    ) {
      return showProgram();
    }
    Dialog.alert(gt`Couldn't open in ${{ program }}`, formatEnvironmentQueryError(result.cause, m));
  };
  return {
    title: gt`Open in ${{ program }}`,
    disabled: pending,
    onPress: () => void openFile(),
  };
}
