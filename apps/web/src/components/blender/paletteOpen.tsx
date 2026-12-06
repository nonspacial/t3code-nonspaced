import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useEffect, useEffectEvent } from "react";
import { create } from "zustand";

import { useActiveProjectTarget } from "~/hooks/useActiveProjectTarget";

import { useOpenInHostedBlender } from "./OpenInHostedBlender";

interface OpenRequest {
  readonly id: number;
  readonly threadRef: ScopedThreadRef;
  readonly relativePath: string;
  /** The thread on screen when it was picked; once another shows, a waiting pick is dropped. */
  readonly pickedOn: string | null;
  /** Sent already: a palette mounted again later must not open the file a second time. */
  readonly started: boolean;
}

/** How long a pick waits for the thread's Blender state before it is dropped. */
const START_DEADLINE_MS = 5_000;

const sameFile = (request: OpenRequest, threadRef: ScopedThreadRef, relativePath: string) =>
  scopedThreadKey(request.threadRef) === scopedThreadKey(threadRef) &&
  request.relativePath === relativePath;

// The command palette closes as its file is picked, so the opens and their dialogs live outside
// it: one at a time, so a question about the desktop Blender is never dropped by the next pick.
const useOpenRequestStore = create<{
  readonly next: number;
  readonly queue: ReadonlyArray<OpenRequest>;
}>(() => ({ next: 1, queue: [] }));

const settle = (id: number) =>
  useOpenRequestStore.setState((state) => ({
    queue: state.queue.filter((request) => request.id !== id),
  }));

/** Opens a `.blend` in the thread's hosted Blender as the file preview's button does. */
export function requestHostedBlenderOpen(
  threadRef: ScopedThreadRef,
  relativePath: string,
  shownThread: ScopedThreadRef | null,
): void {
  useOpenRequestStore.setState((state) =>
    // Picked again before the first pick was over: one open.
    state.queue.some((request) => sameFile(request, threadRef, relativePath))
      ? state
      : {
          next: state.next + 1,
          queue: [
            ...state.queue,
            {
              id: state.next,
              threadRef,
              relativePath,
              pickedOn: shownThread === null ? null : scopedThreadKey(shownThread),
              started: false,
            },
          ],
        },
  );
}

/** Where the palette's Open Blender… opens and asks; mounted beside the palette. */
export function HostedBlenderOpenRequests() {
  const request = useOpenRequestStore((state) => state.queue[0] ?? null);
  return request === null ? null : <PaletteOpen key={request.id} {...request} />;
}

function PaletteOpen(props: OpenRequest) {
  const opener = useOpenInHostedBlender(props.threadRef, () => settle(props.id));
  const shown = useActiveProjectTarget()?.threadRef ?? null;
  const shownKey = shown === null ? null : scopedThreadKey(shown);
  const start = useEffectEvent(() => {
    useOpenRequestStore.setState((state) => ({
      queue: state.queue.map((request) =>
        request.id === props.id ? { ...request, started: true } : request,
      ),
    }));
    void opener.open(props.relativePath);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the open the palette asked for once the thread's Blender state, which outlives the palette, is known
  useEffect(() => {
    if (props.started) return;
    if (shownKey !== props.pickedOn) return settle(props.id);
    if (opener.available) start();
  }, [opener.available, props.started, props.id, props.pickedOn, shownKey]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a pick still waiting after a while was not meant for now
  useEffect(() => {
    if (props.started) return;
    const timer = setTimeout(() => settle(props.id), START_DEADLINE_MS);
    return () => clearTimeout(timer);
  }, [props.started, props.id]);
  return opener.dialog;
}
