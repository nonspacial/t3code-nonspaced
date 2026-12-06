import { HostedBlenderError } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT, Var } from "gt-react";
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

const isHostedBlenderError = Schema.is(HostedBlenderError);

interface Asked {
  readonly holders: ReadonlyArray<string>;
  readonly openAnyway: () => void;
  readonly onCancel: (() => void) | undefined;
}

/**
 * The person's answer when an open would crowd the machine's memory or GPU memory: asked, never
 * queued. `ask` takes an open's failure and is true when it asked, running `openAnyway` on yes.
 */
export function useOpenAnyway() {
  const gt = useGT();
  const [asked, setAsked] = useState<Asked | null>(null);
  const ask = (error: unknown, openAnyway: () => void, onCancel?: () => void) => {
    if (!isHostedBlenderError(error) || error.reason !== "notEnoughMemory") return false;
    setAsked({ holders: error.memoryHolders ?? [], openAnyway, onCancel });
    return true;
  };
  // The server's own words for each holder: who, what and how much.
  const holders = asked === null ? "" : asked.holders.join("; ") || gt`other programs`;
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
            <T>
              Not enough memory: <Var>{holders}</Var>. Open anyway?
            </T>{" "}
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
