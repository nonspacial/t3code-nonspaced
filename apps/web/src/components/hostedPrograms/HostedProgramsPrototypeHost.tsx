/**
 * PROTOTYPE for hosted programs (throwaway). Mounts the variant switcher, its simulation toggles and
 * the shared dialogs on the thread route and `/settings/blender` when `?variant=` is set.
 */
/* oxlint-disable t3code/no-untranslated-copy -- prototype stub data and dev-only switcher chrome */
import { useLocation } from "@tanstack/react-router";

import { PrototypeVariantSwitcher } from "../PrototypeVariantSwitcher";
import { HostedProgramsPrototypeDialogs } from "./HostedProgramsPrototypeParts";
import {
  PROTOTYPE_VARIANTS,
  cycleAgentWorking,
  cycleUnsaved,
  profileById,
  toggleSavePrompt,
  usePrototypeVariant,
  useHostedProgramsPrototype,
} from "./hostedProgramsPrototypeStore";

const PANE_NAMES = {
  A: "Tab per program",
  B: "Programs surface + launcher",
  C: "Icon rail",
};
const SETTINGS_NAMES = {
  A: "Grouped cards",
  B: "Master–detail",
  C: "Table + drawer",
};

export function HostedProgramsPrototypeHost() {
  const variant = usePrototypeVariant();
  const pathname = useLocation({ select: (location) => location.pathname });
  const agentId = useHostedProgramsPrototype((state) => state.agentWorkingProfileId);
  const running = useHostedProgramsPrototype((state) => state.running);
  const lastAction = useHostedProgramsPrototype((state) => state.lastAction);
  const activeProfileId = useHostedProgramsPrototype((state) => state.activeProfileId);
  if (variant === null) return null;
  const onSettings = pathname.startsWith("/settings");
  if (onSettings && pathname !== "/settings/blender") return null;
  const activeProgram = running.find((program) => program.profileId === activeProfileId);
  const promptProgram = running.find((program) => !profileById(program.profileId)?.hook);
  const toggleClass =
    "cursor-pointer rounded-full border border-background/30 px-2 py-0.5 hover:bg-background/15";
  return (
    <>
      <HostedProgramsPrototypeDialogs />
      <PrototypeVariantSwitcher
        variants={PROTOTYPE_VARIANTS}
        current={variant}
        names={onSettings ? SETTINGS_NAMES : PANE_NAMES}
        status={lastAction}
      >
        <button type="button" className={toggleClass} onClick={cycleAgentWorking}>
          Agent working: {agentId === null ? "off" : (profileById(agentId)?.name ?? agentId)}
        </button>
        {activeProgram ? (
          <button
            type="button"
            className={toggleClass}
            onClick={() => cycleUnsaved(activeProgram.profileId)}
          >
            Unsaved ({profileById(activeProgram.profileId)?.name}): {activeProgram.unsaved}
          </button>
        ) : null}
        {promptProgram ? (
          <button type="button" className={toggleClass} onClick={toggleSavePrompt}>
            Save prompt ({profileById(promptProgram.profileId)?.name}):{" "}
            {promptProgram.waitingAtSavePrompt ? "on" : "off"}
          </button>
        ) : null}
      </PrototypeVariantSwitcher>
    </>
  );
}
