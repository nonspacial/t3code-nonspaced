import type {
  HostedBlenderRole,
  HostedProgramProfileId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { create } from "zustand";

import { useRightPanelStore } from "~/rightPanelStore";

/**
 * Which of a thread's programs its Programs pane shows, by profile, and which of its Blenders: a
 * link to the master's file picks the master.
 */
export const useProgramRoleStore = create<{
  readonly roles: Readonly<Record<string, HostedBlenderRole>>;
  readonly programs: Readonly<Record<string, HostedProgramProfileId>>;
  readonly setRole: (threadRef: ScopedThreadRef, role: HostedBlenderRole) => void;
  readonly setProgram: (threadRef: ScopedThreadRef, program: HostedProgramProfileId) => void;
}>()((set) => ({
  roles: {},
  programs: {},
  setRole: (threadRef, role) =>
    set((state) => ({ roles: { ...state.roles, [scopedThreadKey(threadRef)]: role } })),
  setProgram: (threadRef, program) =>
    set((state) => ({ programs: { ...state.programs, [scopedThreadKey(threadRef)]: program } })),
}));

/** Opens the thread's Blender pane on `role`'s Blender. */
export function openBlenderPane(threadRef: ScopedThreadRef, role: HostedBlenderRole): void {
  useProgramRoleStore.getState().setRole(threadRef, role);
  useRightPanelStore.getState().open(threadRef, "programs");
}

export const blenderRoleFor = (threadRef: ScopedThreadRef): HostedBlenderRole =>
  useProgramRoleStore.getState().roles[scopedThreadKey(threadRef)] ?? "working";
