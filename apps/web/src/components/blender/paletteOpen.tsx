import type { ScopedThreadRef } from "@t3tools/contracts";
import { useEffect, useEffectEvent } from "react";
import { create } from "zustand";

import { useOpenInHostedBlender } from "./OpenInHostedBlender";

interface OpenRequest {
  readonly id: number;
  readonly threadRef: ScopedThreadRef;
  readonly relativePath: string;
  /** Sent already: a palette mounted again later must not open the file a second time. */
  readonly started: boolean;
}

// The command palette closes as its file is picked, so the open and its dialog live outside it.
const useOpenRequestStore = create<{ readonly request: OpenRequest | null }>(() => ({
  request: null,
}));

/** Opens a `.blend` in the thread's hosted Blender as the file preview's button does. */
export function requestHostedBlenderOpen(threadRef: ScopedThreadRef, relativePath: string): void {
  useOpenRequestStore.setState((state) => ({
    request: { id: (state.request?.id ?? 0) + 1, threadRef, relativePath, started: false },
  }));
}

/** Where the palette's Open Blender… opens and asks; mounted beside the palette. */
export function HostedBlenderOpenRequests() {
  const request = useOpenRequestStore((state) => state.request);
  return request === null ? null : <PaletteOpen key={request.id} {...request} />;
}

function PaletteOpen(props: OpenRequest) {
  const opener = useOpenInHostedBlender(props.threadRef);
  const start = useEffectEvent(() => {
    useOpenRequestStore.setState((state) =>
      state.request?.id === props.id ? { request: { ...state.request, started: true } } : state,
    );
    void opener.open(props.relativePath);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the open the palette asked for once the thread's Blender state, which outlives the palette, is known
  useEffect(() => {
    if (opener.available && !props.started) start();
  }, [opener.available, props.started]);
  return opener.dialog;
}
