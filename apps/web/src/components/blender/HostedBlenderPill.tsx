import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { BoxIcon } from "lucide-react";

import { Button } from "../ui/button";
import { openBlenderPane } from "./blenderRole";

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
      className="shrink"
      aria-label={gt`Watch ${{ name: props.fileName }} in Blender`}
      onClick={() => openBlenderPane(props.threadRef, "working")}
    >
      <BoxIcon aria-hidden="true" />
      {/* A zero-minimum track lets the name truncate to nothing while the icon stays. */}
      <span className="grid grid-cols-[minmax(0,max-content)]">
        <span className="truncate">{props.fileName}</span>
      </span>
    </Button>
  );
}
