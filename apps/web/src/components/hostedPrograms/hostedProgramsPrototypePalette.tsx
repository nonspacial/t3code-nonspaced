/**
 * PROTOTYPE for hosted programs (throwaway). Command palette entries for hosted programs, the same in
 * every variant. Handlers drive the in-memory stub store only.
 */
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { PowerIcon, BotIcon } from "lucide-react";

import { useRightPanelStore } from "~/rightPanelStore";
import { type CommandPaletteActionItem, ITEM_ICON_CLASS } from "../CommandPalette.logic";
import { ProfileIcon } from "./HostedProgramsPrototypeParts";
import {
  availabilityOf,
  requestOpen,
  requestQuit,
  setCreateDialogOpen,
  useHostedProgramsPrototype,
  usePrototypeVariant,
} from "./hostedProgramsPrototypeStore";

export function useHostedProgramsPrototypePaletteItems(
  threadRef: ScopedThreadRef | null,
): CommandPaletteActionItem[] {
  const gt = useGT();
  const variant = usePrototypeVariant();
  const profiles = useHostedProgramsPrototype((state) => state.profiles);
  const running = useHostedProgramsPrototype((state) => state.running);
  if (variant === null) return [];
  const open = (profileId: string, workingCopy: boolean) => {
    if (threadRef) useRightPanelStore.getState().show(threadRef);
    requestOpen(profileId, workingCopy);
  };
  const items: CommandPaletteActionItem[] = [];
  for (const profile of profiles) {
    const availability = availabilityOf(profile, running);
    const blocked = availability === "unconfirmed" || availability === "not-installed";
    const description = blocked
      ? availability === "unconfirmed"
        ? gt("Confirm it in Settings → Hosted programs first")
        : gt("Not installed")
      : availability === "running"
        ? gt("Running in this thread")
        : undefined;
    const icon = <ProfileIcon icon={profile.icon} className={ITEM_ICON_CLASS} />;
    items.push({
      kind: "action",
      value: `action:prototype-open-${profile.id}`,
      searchTerms: [profile.name, "open", "hosted", "program"],
      title: gt("Open {program}…", { program: profile.name }),
      ...(description ? { description } : {}),
      disabled: blocked,
      icon,
      run: async () => open(profile.id, profile.defaultOpen === "working-copy"),
    });
    if (profile.projectKind === "file") {
      items.push({
        kind: "action",
        value: `action:prototype-open-copy-${profile.id}`,
        searchTerms: [profile.name, "open", "working copy", "hosted", "program"],
        title: gt("Open {program} as working copy…", { program: profile.name }),
        ...(description ? { description } : {}),
        disabled: blocked || availability === "running",
        icon,
        run: async () => open(profile.id, true),
      });
    }
    if (availability === "running") {
      items.push({
        kind: "action",
        value: `action:prototype-quit-${profile.id}`,
        searchTerms: [profile.name, "quit", "close", "stop", "hosted", "program"],
        title: gt("Quit {program}", { program: profile.name }),
        icon: <PowerIcon className={ITEM_ICON_CLASS} />,
        run: async () => requestQuit(profile.id),
      });
    }
  }
  items.push({
    kind: "action",
    value: "action:prototype-create-profile",
    searchTerms: ["program", "profile", "create", "agent", "hosted"],
    title: gt("Create a program profile with an agent"),
    icon: <BotIcon className={ITEM_ICON_CLASS} />,
    run: async () => setCreateDialogOpen(true),
  });
  return items;
}
