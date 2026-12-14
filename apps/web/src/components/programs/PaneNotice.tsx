import type { ComponentProps } from "react";

import { cn } from "~/lib/utils";

/** A strip across the top of the Programs pane, above the stream or a card, with any actions. */
export function PaneNotice({
  tone,
  className,
  ...props
}: ComponentProps<"div"> & { readonly tone: "info" | "warning" }) {
  return (
    <div
      className={cn(
        "flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-3 py-1.5 text-xs",
        tone === "info" ? "bg-info/8 text-info-foreground" : "bg-warning/8 text-warning-foreground",
        className,
      )}
      {...props}
    />
  );
}
