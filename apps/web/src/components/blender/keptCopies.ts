import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  HostedBlenderKeptCopy,
  HostedBlenderMasterState,
  HostedBlenderThreadState,
} from "@t3tools/contracts/hostedBlender";
import { create } from "zustand";

/**
 * Which kept copy each thread's card shows, the newest until someone picks another, and the
 * reload notice each of its Blenders last dismissed, by when that reload kept its copy. Kept
 * here, not in the pane, which unmounts whenever the right panel shows something else.
 */
export const useKeptCopySelection = create<{
  /** By `selectionKey`: Blender's by thread, every other program's by thread and profile. */
  readonly byThread: Readonly<Record<string, string>>;
  readonly select: (threadRef: ScopedThreadRef, key: string, profile?: string) => void;
  readonly dismissedReloads: Readonly<Record<string, number>>;
  readonly dismissReload: (threadRef: ScopedThreadRef, master: boolean, at: number) => void;
}>((set) => ({
  byThread: {},
  select: (threadRef, key, profile) =>
    set((state) => ({
      byThread: { ...state.byThread, [selectionKey(threadRef, profile)]: key },
    })),
  dismissedReloads: {},
  dismissReload: (threadRef, master, at) =>
    set((state) => ({
      dismissedReloads: { ...state.dismissedReloads, [reloadKey(threadRef, master)]: at },
    })),
}));

export const selectionKey = (threadRef: ScopedThreadRef, profile?: string) =>
  profile === undefined ? scopedThreadKey(threadRef) : `${scopedThreadKey(threadRef)}:${profile}`;

export const reloadKey = (threadRef: ScopedThreadRef, master: boolean) =>
  `${scopedThreadKey(threadRef)}:${master ? "master" : "working"}`;

/** The kept copy of a workspace file, if the thread's Blender left one for it. */
export const keptCopyOf = (
  state: HostedBlenderThreadState | HostedBlenderMasterState | null,
  relativePath: string,
): HostedBlenderKeptCopy | undefined =>
  state !== null && "copies" in state
    ? state.copies.find(
        (copy) => copy.file.kind === "workspace" && copy.file.relativePath === relativePath,
      )
    : undefined;

/** Shows that file's card first, when the thread keeps a copy of it. */
export const showKeptCopy = (
  threadRef: ScopedThreadRef,
  state: HostedBlenderThreadState | HostedBlenderMasterState | null,
  relativePath: string,
): boolean => {
  const copy = keptCopyOf(state, relativePath);
  if (copy === undefined) return false;
  useKeptCopySelection.getState().select(threadRef, copy.key);
  return true;
};
