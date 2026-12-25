import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { HostedBlenderRole } from "@t3tools/contracts/hostedBlender";
import type { HostedProgramProfileId } from "@t3tools/contracts/hostedProgram";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { create } from "zustand";

import { useRightPanelStore } from "~/rightPanelStore";

/** Why the master didn't open when the person chose it, worded as they saw it. */
export interface MasterRefusal {
  readonly text: string;
  /** Refused for memory: the person may open it anyway. */
  readonly openAnyway: boolean;
}

/** A switch of the pane's Blender side the pane still has to tell the server about. */
export interface SideRequest {
  readonly from: HostedBlenderRole;
  readonly to: HostedBlenderRole;
}

/**
 * Which of a thread's programs its Programs pane shows, by profile, and which of its Blenders: a
 * link to the master's file picks the master. A refused open of the master stays on the Master
 * side until it opens or the person switches away. `showSide` is every switch the person makes,
 * which the pane then carries to the server; `setRole` alone only shows.
 */
export const useProgramRoleStore = create<{
  readonly roles: Readonly<Record<string, HostedBlenderRole>>;
  readonly programs: Readonly<Record<string, HostedProgramProfileId>>;
  readonly masterRefusals: Readonly<Record<string, MasterRefusal>>;
  readonly sideRequests: Readonly<Record<string, SideRequest>>;
  readonly setRole: (threadRef: ScopedThreadRef, role: HostedBlenderRole) => void;
  readonly showSide: (threadRef: ScopedThreadRef, role: HostedBlenderRole) => void;
  readonly takeSideRequest: (threadRef: ScopedThreadRef) => void;
  readonly setProgram: (threadRef: ScopedThreadRef, program: HostedProgramProfileId) => void;
  readonly setMasterRefusal: (threadRef: ScopedThreadRef, refusal: MasterRefusal | null) => void;
}>()((set) => ({
  roles: {},
  programs: {},
  masterRefusals: {},
  sideRequests: {},
  showSide: (threadRef, role) => {
    const key = scopedThreadKey(threadRef);
    const state = useProgramRoleStore.getState();
    // Switches before the pane applied the first are one: from where the server last heard.
    const from = state.sideRequests[key]?.from ?? state.roles[key] ?? "working";
    state.setRole(threadRef, role);
    set((current) => ({ sideRequests: { ...current.sideRequests, [key]: { from, to: role } } }));
  },
  takeSideRequest: (threadRef) =>
    set((state) => {
      const { [scopedThreadKey(threadRef)]: _taken, ...sideRequests } = state.sideRequests;
      return { sideRequests };
    }),
  setRole: (threadRef, role) =>
    set((state) => {
      const key = scopedThreadKey(threadRef);
      const { [key]: _refusal, ...masterRefusals } = state.masterRefusals;
      return {
        roles: { ...state.roles, [key]: role },
        ...(role === "working" ? { masterRefusals } : {}),
      };
    }),
  setMasterRefusal: (threadRef, refusal) =>
    set((state) => {
      const key = scopedThreadKey(threadRef);
      const { [key]: _refusal, ...rest } = state.masterRefusals;
      return { masterRefusals: refusal === null ? rest : { ...rest, [key]: refusal } };
    }),
  setProgram: (threadRef, program) =>
    set((state) => ({ programs: { ...state.programs, [scopedThreadKey(threadRef)]: program } })),
}));

/** Opens the thread's Blender pane on `role`'s Blender, as the copies menu would switch to it. */
export function openBlenderPane(threadRef: ScopedThreadRef, role: HostedBlenderRole): void {
  useProgramRoleStore.getState().showSide(threadRef, role);
  useRightPanelStore.getState().open(threadRef, "programs");
}

export const blenderRoleFor = (threadRef: ScopedThreadRef): HostedBlenderRole =>
  useProgramRoleStore.getState().roles[scopedThreadKey(threadRef)] ?? "working";
