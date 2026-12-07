import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { HostedBlenderError, type ScopedThreadRef } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react";
import { useEffect, useEffectEvent } from "react";
import { create } from "zustand";

import { useOpenAnyway } from "~/components/blender/OpenAnyway";
import { useBlenderRoleStore } from "~/components/blender/blenderRole";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { useRightPanelStore } from "~/rightPanelStore";
import { hostedBlenderEnvironment } from "~/state/hostedBlender";
import { formatEnvironmentQueryError } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

import type { PaletteProgram } from "../CommandPalette.logic";

const isHostedBlenderError = Schema.is(HostedBlenderError);

interface OpenRequest {
  readonly id: number;
  readonly threadRef: ScopedThreadRef;
  readonly relativePath: string;
  readonly program: PaletteProgram;
  /** Sent already: a request mounted again (Strict Mode) must not open the file twice. */
  readonly started: boolean;
}

// The palette closes as its file is picked, so opens and their questions live outside it.
const useOpenRequestStore = create<{
  readonly next: number;
  readonly queue: ReadonlyArray<OpenRequest>;
}>(() => ({ next: 1, queue: [] }));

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

/** Opens a file in the thread's program of a profile other than Blender, then shows it. */
export function requestProgramOpen(
  threadRef: ScopedThreadRef,
  relativePath: string,
  program: PaletteProgram,
): void {
  useOpenRequestStore.setState((state) =>
    state.queue.some(
      (request) =>
        scopedThreadKey(request.threadRef) === scopedThreadKey(threadRef) &&
        request.relativePath === relativePath &&
        request.program.id === program.id,
    )
      ? state
      : {
          next: state.next + 1,
          queue: [
            ...state.queue,
            { id: state.next, threadRef, relativePath, program, started: false },
          ],
        },
  );
}

/** Where the palette's opens in programs other than Blender run and ask; mounted beside it. */
export function ProgramOpenRequests() {
  const request = useOpenRequestStore((state) => state.queue[0] ?? null);
  return request === null ? null : <ProgramOpen key={request.id} {...request} />;
}

function ProgramOpen(props: OpenRequest) {
  const gt = useGT();
  const m = useMessages();
  const memory = useOpenAnyway();
  const open = useAtomCommand(hostedBlenderEnvironment.openProgram, { reportFailure: false });
  const { threadRef, relativePath, program } = props;
  // Where the pane says more than a toast could (not set up, a kept copy waiting), it shows.
  const showPane = () => {
    useBlenderRoleStore.getState().setProgram(threadRef, program.id);
    useRightPanelStore.getState().open(threadRef, "programs");
  };
  const run = async (openAnyway: boolean) => {
    const result = await open({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        relativePath,
        profile: program.id,
        ...(openAnyway ? { openAnyway } : {}),
      },
    });
    if (result._tag === "Success") {
      showPane();
      return settle(props.id);
    }
    const error = squashAtomCommandFailure(result);
    if (
      memory.ask(
        error,
        () => void run(true),
        () => settle(props.id),
      )
    ) {
      return;
    }
    if (
      isHostedBlenderError(error) &&
      (error.reason === "notSetUp" ||
        error.reason === "unavailable" ||
        error.reason === "recoveryPending")
    ) {
      showPane();
    } else {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Couldn't open in ${{ program: program.name }}`,
          description: formatEnvironmentQueryError(result.cause, m),
        }),
      );
    }
    settle(props.id);
  };
  const start = useEffectEvent(() => {
    if (claim(props.id)) void run(false);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the open the palette asked for once it has closed
  useEffect(() => {
    if (!props.started) start();
  }, [props.started]);
  return memory.dialog;
}
