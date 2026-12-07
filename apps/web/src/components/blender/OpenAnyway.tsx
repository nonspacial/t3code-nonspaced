import { notEnoughMemoryQuestion } from "@t3tools/client-runtime/state/hosted-program-environment";
import { T, useLocale, useMessages } from "gt-react";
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
import { formatBytes } from "~/lib/formatBytes";

interface Asked {
  readonly error: unknown;
  readonly openAnyway: () => void;
  readonly onCancel: (() => void) | undefined;
}

/**
 * The person's answer when an open would crowd the machine's memory or GPU memory: asked, never
 * queued. `ask` takes an open's failure and is true when it asked, running `openAnyway` on yes.
 */
export function useOpenAnyway() {
  const messages = useMessages();
  const locale = useLocale();
  const [asked, setAsked] = useState<Asked | null>(null);
  const ask = (error: unknown, openAnyway: () => void, onCancel?: () => void) => {
    if (notEnoughMemoryQuestion(error, formatBytes) === null) return false;
    setAsked({ error, openAnyway, onCancel });
    return true;
  };
  const list = new Intl.ListFormat(locale, { type: "conjunction" });
  // Worded here, so it follows the language on screen.
  const question =
    asked === null
      ? null
      : notEnoughMemoryQuestion(asked.error, formatBytes, messages, (items) => list.format(items));
  const dialog = (
    <AlertDialog
      open={asked !== null}
      onOpenChange={(open) => {
        if (open || asked === null) return;
        setAsked(null);
        asked.onCancel?.();
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            <T>Open anyway?</T>
          </AlertDialogTitle>
          <AlertDialogDescription>
            {question}{" "}
            <T>
              Opening it may slow the computer down. T3 Code never stops a running program to free
              memory: quit one to make room.
            </T>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" size="sm" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button
            size="sm"
            onClick={() => {
              if (asked === null) return;
              setAsked(null);
              asked.openAnyway();
            }}
          >
            <T>Open anyway</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
  return { ask, dialog };
}
