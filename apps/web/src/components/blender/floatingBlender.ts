import { programOfThread } from "@t3tools/client-runtime/state/hosted-program-environment";
import { type HostedBlenderThreadState } from "@t3tools/contracts/hostedBlender";
import { BLENDER_PROFILE_ID } from "@t3tools/contracts/hostedProgram";

import type { PreviewMiniPlayerSource } from "../../previewMiniPlayerStore";

export interface FloatingBlenderInput {
  readonly runningTurnId: string | null;
  /** The turn this was last decided for; each turn floats the pane at most once. */
  readonly decidedTurnId: string | null;
  readonly state: HostedBlenderThreadState | null;
  /** Null until the saved settings have loaded. */
  readonly autoShowFloatingPreview: boolean | null;
  /** What already floats over this thread's chat. */
  readonly floating: PreviewMiniPlayerSource | null;
  /** The Blender pane is the right panel's shown tab. */
  readonly panelShown: boolean;
}

const isUp = (state: { readonly status: string } | null) =>
  state?.status === "starting" || state?.status === "running";

/** The program a floating source shows: its own, else Blender, whose state the thread's is. */
const floatedState = (
  state: HostedBlenderThreadState,
  floating: Extract<PreviewMiniPlayerSource, { kind: "blender" }>,
) =>
  floating.program === undefined || floating.program === BLENDER_PROFILE_ID
    ? state
    : programOfThread(state, floating.program);

/**
 * While an agent works in a thread with a hosted Blender, the Blender pane floats over chat,
 * as an agent-opened device does. Each turn decides once, so a pane the user closed stays closed
 * until the next turn, and a browser or device already floating keeps its place. A floating pane
 * whose program stopped closes, whichever program it shows.
 */
export function floatingBlenderAction(input: FloatingBlenderInput): {
  readonly action: "float" | "close" | "none";
  readonly decidedTurnId: string | null;
} {
  if (
    input.floating?.kind === "blender" &&
    input.state !== null &&
    !isUp(floatedState(input.state, input.floating))
  ) {
    return { action: "close", decidedTurnId: input.decidedTurnId };
  }
  if (
    input.runningTurnId === null ||
    input.runningTurnId === input.decidedTurnId ||
    !isUp(input.state) ||
    input.autoShowFloatingPreview === null
  ) {
    return { action: "none", decidedTurnId: input.decidedTurnId };
  }
  const float = input.autoShowFloatingPreview && input.floating === null && !input.panelShown;
  return { action: float ? "float" : "none", decidedTurnId: input.runningTurnId };
}

// Per scoped thread, so a float the user closed stays closed while they visit other threads.
// The threads visited most recently; one visited longer ago decides its turn afresh.
const decidedTurns = new Map<string, string>();
const REMEMBERED_THREADS = 64;

/** `floatingBlenderAction` for `threadKey`, remembering which turn it last decided. */
export function decideFloatingBlender(
  threadKey: string,
  input: Omit<FloatingBlenderInput, "decidedTurnId">,
): "float" | "close" | "none" {
  const { action, decidedTurnId } = floatingBlenderAction({
    ...input,
    decidedTurnId: decidedTurns.get(threadKey) ?? null,
  });
  if (decidedTurnId !== null) {
    decidedTurns.delete(threadKey);
    decidedTurns.set(threadKey, decidedTurnId);
    if (decidedTurns.size > REMEMBERED_THREADS) {
      decidedTurns.delete(decidedTurns.keys().next().value!);
    }
  }
  return action;
}

export function resetFloatingBlenderDecisionsForTests(): void {
  decidedTurns.clear();
}
