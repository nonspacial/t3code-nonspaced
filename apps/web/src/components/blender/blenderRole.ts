import type {
  HostedBlenderRole,
  HostedProgramProfileId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { create } from "zustand";

import { useRightPanelStore } from "~/rightPanelStore";

/** Why the master didn't open when the person chose it, worded as they saw it. */
export interface MasterRefusal {
  readonly text: string;
  /** Refused for memory: the person may open it anyway. */
  readonly openAnyway: boolean;
}

/**
 * Which of a thread's programs its Programs pane shows, by profile, and which of its Blenders: a
 * link to the master's file picks the master. A refused open of the master stays on the Master
 * side until it opens or the person switches away.
 */
export const useProgramRoleStore = create<{
  readonly roles: Readonly<Record<string, HostedBlenderRole>>;
  readonly programs: Readonly<Record<string, HostedProgramProfileId>>;
  readonly masterRefusals: Readonly<Record<string, MasterRefusal>>;
  readonly setRole: (threadRef: ScopedThreadRef, role: HostedBlenderRole) => void;
  readonly setProgram: (threadRef: ScopedThreadRef, program: HostedProgramProfileId) => void;
  readonly setMasterRefusal: (threadRef: ScopedThreadRef, refusal: MasterRefusal | null) => void;
}>()((set) => ({
  roles: {},
  programs: {},
  masterRefusals: {},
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

/** Opens the thread's Blender pane on `role`'s Blender. */
export function openBlenderPane(threadRef: ScopedThreadRef, role: HostedBlenderRole): void {
  useProgramRoleStore.getState().setRole(threadRef, role);
  useRightPanelStore.getState().open(threadRef, "programs");
}

export const blenderRoleFor = (threadRef: ScopedThreadRef): HostedBlenderRole =>
  useProgramRoleStore.getState().roles[scopedThreadKey(threadRef)] ?? "working";
