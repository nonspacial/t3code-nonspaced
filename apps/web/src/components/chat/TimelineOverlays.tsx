import { T } from "gt-react";
import { ChevronDownIcon, PaperclipIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "../ui/button";

export function WorkspaceFileDropOverlay() {
  return (
    <div
      className="pointer-events-none absolute inset-2 z-40 flex items-center justify-center rounded-2xl border-2 border-dashed border-primary/60 bg-primary/[0.035]"
      data-chat-workspace-drop-overlay="true"
    >
      <div
        role="status"
        className="flex items-center gap-2 rounded-full border border-primary/25 bg-background/95 px-4 py-2.5 text-sm font-medium text-foreground shadow-lg"
      >
        <PaperclipIcon className="size-4 text-primary" aria-hidden="true" />
        <T>Drop files to attach</T>
      </div>
    </div>
  );
}

/**
 * The controls over the end of the timeline, `bottom` pixels up, clear of the composer and its
 * attached banners.
 */
export function TimelineEndControls(props: {
  readonly bottom: number;
  readonly children: ReactNode;
}) {
  return (
    <div
      className="chat-scroll-to-bottom pointer-events-none absolute z-30 flex select-none justify-center py-1.5"
      style={{ bottom: props.bottom }}
    >
      <div
        data-timeline-end-controls="true"
        className="pointer-events-auto flex min-w-0 max-w-full items-center gap-2"
      >
        {props.children}
      </div>
    </div>
  );
}

/** The summary names what waits at the end of the timeline, which is out of view while it shows. */
export function ScrollToEndControl(props: {
  readonly summary: string | null;
  readonly onScrollToEnd: () => void;
}) {
  return (
    // Gives way before the controls beside it, down to its label: the summary truncates first.
    <Button
      onPointerDown={(event) => event.preventDefault()}
      onClick={props.onScrollToEnd}
      className="shrink-[1000]"
      size="xs"
      variant="glass"
    >
      <ChevronDownIcon className="size-3.5" />
      {props.summary === null ? (
        <T>Scroll to end</T>
      ) : (
        <span className="grid grid-cols-[auto_minmax(0,max-content)] gap-1.5">
          <span>
            <T>Scroll to end</T>
          </span>
          <span className="truncate text-muted-foreground">
            <span aria-hidden>· </span>
            {props.summary}
          </span>
        </span>
      )}
    </Button>
  );
}
