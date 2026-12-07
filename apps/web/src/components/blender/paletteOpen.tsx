import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useEffect, useEffectEvent } from "react";
import { create } from "zustand";

import { useActiveProjectTarget } from "~/hooks/useActiveProjectTarget";

import { type ProgramToOpen, useOpenInProgram } from "../programs/useOpenInProgram";
import { useOpenInHostedBlender } from "./OpenInHostedBlender";

interface OpenRequest {
  readonly id: number;
  readonly threadRef: ScopedThreadRef;
  /** None for a program with no project. */
  readonly relativePath: string | undefined;
  /** How it opens; without it, the profile's default. */
  readonly workingCopy: boolean | undefined;
  /** The program it opens in; Blender without one. */
  readonly program: ProgramToOpen | undefined;
  /** The thread on screen when it was picked; once another shows, a waiting pick is dropped. */
  readonly pickedOn: string | null;
  /** Sent already: a palette mounted again later must not open the file a second time. */
  readonly started: boolean;
}

/** How long a pick waits for the thread's Blender state before it is dropped. */
const START_DEADLINE_MS = 5_000;

const sameFile = (
  request: OpenRequest,
  threadRef: ScopedThreadRef,
  relativePath: string | undefined,
  program: ProgramToOpen | undefined,
) =>
  scopedThreadKey(request.threadRef) === scopedThreadKey(threadRef) &&
  request.relativePath === relativePath &&
  request.program?.id === program?.id;

// The command palette closes as its file is picked, so the opens and their dialogs live outside
// it: one at a time, so a question about the desktop Blender is never dropped by the next pick.
const useOpenRequestStore = create<{
  readonly next: number;
  readonly queue: ReadonlyArray<OpenRequest>;
}>(() => ({ next: 1, queue: [] }));

/**
 * Marks the request at the head of the queue as started, once: true only for the caller that
 * claimed it, so an effect started twice (Strict Mode) opens the file once.
 */
const claim = (id: number) => {
  let claimed = false;
  useOpenRequestStore.setState((state) => {
    const [head, ...rest] = state.queue;
    if (head === undefined || head.id !== id || head.started) return state;
    claimed = true;
    return { queue: [{ ...head, started: true }, ...rest] };
  });
  return claimed;
};

const settle = (id: number) =>
  useOpenRequestStore.setState((state) => ({
    queue: state.queue.filter((request) => request.id !== id),
  }));

/**
 * Opens a `.blend` in the thread's hosted Blender as the file preview's button does, or a file or
 * folder in the thread's `program`, or nothing for a program with no project.
 */
export function requestHostedBlenderOpen(
  threadRef: ScopedThreadRef,
  relativePath: string | undefined,
  shownThread: ScopedThreadRef | null,
  workingCopy?: boolean,
  program?: ProgramToOpen,
): void {
  useOpenRequestStore.setState((state) =>
    // Picked again before the first pick was over: one open.
    state.queue.some((request) => sameFile(request, threadRef, relativePath, program))
      ? state
      : {
          next: state.next + 1,
          queue: [
            ...state.queue,
            {
              id: state.next,
              threadRef,
              relativePath,
              workingCopy,
              program,
              pickedOn: shownThread === null ? null : scopedThreadKey(shownThread),
              started: false,
            },
          ],
        },
  );
}

/** Where the palette's Open Blender… and other programs' opens run and ask; beside the palette. */
export function HostedBlenderOpenRequests() {
  const request = useOpenRequestStore((state) => state.queue[0] ?? null);
  if (request === null) return null;
  return request.program === undefined ? (
    <PaletteOpen key={request.id} {...request} />
  ) : (
    <PaletteProgramOpen key={request.id} {...request} program={request.program} />
  );
}

function PaletteOpen(props: OpenRequest) {
  const opener = useOpenInHostedBlender(props.threadRef, () => settle(props.id));
  useStartWhenReady(props, {
    available: opener.available,
    // Blender always opens a file.
    open: async (relativePath, workingCopy) =>
      relativePath === undefined ? settle(props.id) : opener.open(relativePath, workingCopy),
  });
  return opener.dialog;
}

function PaletteProgramOpen(props: OpenRequest & { readonly program: ProgramToOpen }) {
  const opener = useOpenInProgram(props.threadRef, props.program, () => settle(props.id));
  useStartWhenReady(props, opener);
  return opener.dialog;
}

/** Starts the request once its opener can, while its thread is still the one on screen. */
function useStartWhenReady(
  props: OpenRequest,
  opener: {
    readonly available: boolean;
    readonly open: (relativePath: string | undefined, workingCopy?: boolean) => Promise<void>;
  },
) {
  const shown = useActiveProjectTarget()?.threadRef ?? null;
  const shownKey = shown === null ? null : scopedThreadKey(shown);
  const start = useEffectEvent(() => {
    if (claim(props.id)) void opener.open(props.relativePath, props.workingCopy);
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
}
