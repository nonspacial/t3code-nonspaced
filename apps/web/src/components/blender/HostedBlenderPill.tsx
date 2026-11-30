import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { BoxIcon } from "lucide-react";

import { useRightPanelStore } from "../../rightPanelStore";
import { Button } from "../ui/button";

/** Opens the thread's hosted Blender pane, named by the working copy its agent works in. */
export function HostedBlenderPill(props: {
  readonly threadRef: ScopedThreadRef;
  readonly fileName: string;
}) {
  const gt = useGT();
  return (
    <Button
      size="xs"
      variant="glass"
      className="min-w-0 shrink"
      aria-label={gt("Watch {name} in Blender", { name: props.fileName })}
      onClick={() => useRightPanelStore.getState().open(props.threadRef, "blender")}
    >
      <BoxIcon aria-hidden="true" />
      <span className="truncate">{props.fileName}</span>
    </Button>
  );
}
