import { programOfThread } from "@t3tools/client-runtime/state/hosted-blender";
import { masterOf } from "@t3tools/client-runtime/state/hosted-programs";
import { BLENDER_PROFILE_ID, type HostedProgram, type ScopedThreadRef } from "@t3tools/contracts";
import { useEffect, useEffectEvent } from "react";
import { create } from "zustand";

import type { HostedBlenderRole } from "@t3tools/contracts";

import { useHostedBlenderMasterState, useHostedBlenderState } from "~/state/hostedBlender";

import { type QuitFile, useQuitHostedBlender } from "./useQuitHostedBlender";

interface QuitRequest {
  readonly id: number;
  readonly threadRef: ScopedThreadRef;
  readonly file: QuitFile;
  readonly dirty: boolean;
  readonly role: HostedBlenderRole;
  /** Another of the thread's programs than Blender. */
  readonly program?: HostedProgram | undefined;
  /** Asked already: a palette mounted again later must not quit a second time. */
  readonly started: boolean;
}

// The command palette closes as its action runs, so the quit and its dialog live outside it.
const useQuitRequestStore = create<{ readonly request: QuitRequest | null }>(() => ({
  request: null,
}));

/** Quits one of the thread's programs as the pane's Quit does, asking first where it can. */
export function requestHostedBlenderQuit(
  threadRef: ScopedThreadRef,
  file: QuitFile,
  dirty: boolean,
  role: HostedBlenderRole,
  program?: HostedProgram,
): void {
  useQuitRequestStore.setState((state) => ({
    request: {
      id: (state.request?.id ?? 0) + 1,
      threadRef,
      file,
      dirty,
      role,
      program,
      started: false,
    },
  }));
}

/** Where the palette's Quit hosted Blender asks and runs; mounted beside the palette. */
export function HostedBlenderQuitRequests() {
  const request = useQuitRequestStore((state) => state.request);
  return request === null ? null : <PaletteQuit key={request.id} {...request} />;
}

function PaletteQuit(props: QuitRequest) {
  // Live, so a dialog asked again after Blender opened another file names that file.
  const working = useHostedBlenderState(props.role === "working" ? props.threadRef : null);
  const master = masterOf(
    useHostedBlenderMasterState(props.role === "master" ? props.threadRef : null),
    BLENDER_PROFILE_ID,
  );
  const state =
    props.role === "master"
      ? master
      : props.program === undefined
        ? working
        : programOfThread(working, props.program.id);
  const live = state?.status === "running" || state?.status === "starting" ? state : props.file;
  const quit = useQuitHostedBlender(
    props.threadRef,
    live,
    props.role === "master"
      ? { role: "master" }
      : props.program === undefined
        ? {}
        : { program: props.program },
  );
  const start = useEffectEvent(() => {
    // Claimed once, so neither a second effect run (Strict Mode) nor a later mount asks again.
    let claimed = false;
    useQuitRequestStore.setState((state) => {
      if (state.request?.id !== props.id || state.request.started) return state;
      claimed = true;
      return { request: { ...state.request, started: true } };
    });
    if (claimed) quit.request(props.dirty);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the quit the palette asked for once this, which outlives the palette, is mounted
  useEffect(() => {
    start();
  }, []);
  return quit.dialog;
}
