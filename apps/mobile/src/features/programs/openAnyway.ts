import { notEnoughMemoryQuestion } from "@t3tools/client-runtime/state/hosted-program-environment";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";

/**
 * Asks "Open anyway?" when an open failed because the machine can't fit the program, as web does:
 * never queued, and opened again with `openAnyway` on yes. False for any other failure.
 */
export function askOpenAnyway(error: unknown, locale: string, openAnyway: () => void): boolean {
  const list = new Intl.ListFormat(locale, { type: "conjunction" });
  const question = notEnoughMemoryQuestion(error, formatBytes, m, (items) => list.format(items));
  if (question === null) return false;
  Dialog.alert(
    m(msg("Open anyway?")),
    `${question} ${m(msg("Opening it may slow the computer down. T3 Code never stops a running program to free memory: quit one to make room."))}`,
    [
      { text: m(msg("Cancel")), style: "cancel" },
      { text: m(msg("Open anyway")), onPress: openAnyway },
    ],
  );
  return true;
}
