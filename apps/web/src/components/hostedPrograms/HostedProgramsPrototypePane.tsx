/**
 * PROTOTYPE for hosted programs (throwaway). Right-panel layouts by `?variant=`: A one tab per
 * program, B one Programs surface with a launcher grid, C one Programs surface with an icon rail.
 */
import { useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  BotIcon,
  CameraIcon,
  ChevronRightIcon,
  InfoIcon,
  LayoutGridIcon,
  LockIcon,
  PlusIcon,
  PowerIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemDetail,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import { PanelTabCloseButton } from "../ui/panel-tab-close-button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import {
  AgentLockBanner,
  AllowAgentsControl,
  AvailabilityBadge,
  OpenModeText,
  ProfileIcon,
  SavePromptNotice,
  StreamPlaceholder,
  UnsavedBadge,
  UsageText,
} from "./HostedProgramsPrototypeParts";
import {
  type PrototypeVariant,
  type ProgramProfile,
  type RunningProgram,
  availabilityOf,
  formatGb,
  freeMemory,
  leavePane,
  profileById,
  requestOpen,
  requestQuit,
  setCreateDialogOpen,
  showLauncher,
  showPane,
  takeScreenshot,
  useHostedProgramsPrototype,
} from "./hostedProgramsPrototypeStore";

function useGoToSettings() {
  const router = useRouter();
  return (variant: PrototypeVariant) => router.history.push(`/settings/blender?variant=${variant}`);
}

/** Tabs the prototype adds to the right panel's strip, after the real ones. */
export function HostedProgramsPrototypeStripTabs(props: {
  variant: PrototypeVariant;
  ownsDesktopTitleBar: boolean;
}) {
  const gt = useGT();
  const running = useHostedProgramsPrototype((state) => state.running);
  const paneActive = useHostedProgramsPrototype((state) => state.paneActive);
  const activeProfileId = useHostedProgramsPrototype((state) => state.activeProfileId);
  const agentId = useHostedProgramsPrototype((state) => state.agentWorkingProfileId);
  const tabClass = (active: boolean) =>
    cn(
      "cursor-pointer group/tab flex h-6 max-w-40 shrink-0 items-center gap-1 rounded-md pr-2 pl-1.5 text-xs",
      props.ownsDesktopTitleBar && "[-webkit-app-region:no-drag]",
      active
        ? "bg-accent text-foreground"
        : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
    );
  if (props.variant === "A") {
    return running.map((program) => {
      const profile = profileById(program.profileId);
      if (!profile) return null;
      const active = paneActive && activeProfileId === program.profileId;
      return (
        <div
          key={program.profileId}
          className={tabClass(active)}
          data-prototype-tab={`hosted:${program.profileId}`}
        >
          <PanelTabCloseButton
            label={gt("Quit {program}", { program: profile.name })}
            onClick={() => requestQuit(profile.id)}
          >
            {agentId === profile.id ? (
              <Spinner size="xs" />
            ) : (
              <ProfileIcon icon={profile.icon} className="size-3" />
            )}
          </PanelTabCloseButton>
          <button
            type="button"
            className="flex min-w-0 cursor-pointer items-center gap-1"
            aria-pressed={active}
            onClick={() => showPane(profile.id)}
          >
            <span className="truncate">{profile.name}</span>
            {program.unsaved === "yes" ? (
              <span className="size-1.5 shrink-0 rounded-full bg-warning" aria-hidden />
            ) : null}
          </button>
        </div>
      );
    });
  }
  return (
    <div className={tabClass(paneActive)} data-prototype-tab="programs">
      <PanelTabCloseButton label={gt("Close Programs")} onClick={leavePane}>
        <LayoutGridIcon className="size-3" />
      </PanelTabCloseButton>
      <button
        type="button"
        className="flex min-w-0 cursor-pointer items-center gap-1"
        aria-pressed={paneActive}
        onClick={() => showPane(activeProfileId ?? running[0]?.profileId ?? null)}
      >
        <span className="truncate">{gt("Programs")}</span>
        <Badge variant="secondary" size="sm">
          {running.length}
        </Badge>
      </button>
    </div>
  );
}

/** What the prototype adds to the tab strip's + menu. */
export function HostedProgramsPrototypeAddMenuItems(props: { variant: PrototypeVariant }) {
  const gt = useGT();
  const profiles = useHostedProgramsPrototype((state) => state.profiles);
  const running = useHostedProgramsPrototype((state) => state.running);
  const goToSettings = useGoToSettings();
  if (props.variant !== "A") {
    return (
      <>
        <MenuSeparator />
        <MenuItem onClick={showLauncher}>
          <LayoutGridIcon />
          {gt("Programs")}
          <MenuItemDetail>{gt("{count} running", { count: running.length })}</MenuItemDetail>
        </MenuItem>
      </>
    );
  }
  return (
    <>
      <MenuSeparator />
      <MenuGroup>
        <MenuGroupLabel>{gt("Hosted programs")}</MenuGroupLabel>
        {profiles.map((profile) => {
          const availability = availabilityOf(profile, running);
          if (availability === "ready") {
            return (
              <MenuSub key={profile.id}>
                <MenuSubTrigger>
                  <ProfileIcon icon={profile.icon} className="size-4" />
                  {profile.name}
                </MenuSubTrigger>
                <MenuSubPopup>
                  <MenuItem onClick={() => requestOpen(profile.id, false)}>
                    {gt("Open")}
                    {profile.defaultOpen === "direct" ? (
                      <MenuItemDetail>{gt("default")}</MenuItemDetail>
                    ) : null}
                  </MenuItem>
                  <MenuItem onClick={() => requestOpen(profile.id, true)}>
                    {gt("Open as working copy")}
                    {profile.defaultOpen === "working-copy" ? (
                      <MenuItemDetail>{gt("default")}</MenuItemDetail>
                    ) : null}
                  </MenuItem>
                  <MenuSeparator />
                  <MenuItem disabled>
                    {gt("Needs about {ram} RAM, {gpu} GPU", {
                      ram: formatGb(profile.expectedMemoryGb),
                      gpu: formatGb(profile.expectedGpuGb),
                    })}
                  </MenuItem>
                </MenuSubPopup>
              </MenuSub>
            );
          }
          if (availability === "running") {
            return (
              <MenuItem key={profile.id} onClick={() => showPane(profile.id)}>
                <ProfileIcon icon={profile.icon} className="size-4" />
                {profile.name}
                <MenuItemDetail>{gt("Running")}</MenuItemDetail>
              </MenuItem>
            );
          }
          return (
            <MenuItem key={profile.id} onClick={() => goToSettings("A")}>
              <ProfileIcon icon={profile.icon} className="size-4 opacity-60" />
              <span className="text-muted-foreground">{profile.name}</span>
              <MenuItemDetail>
                {availability === "unconfirmed" ? gt("Confirm in Settings") : gt("Install…")}
              </MenuItemDetail>
            </MenuItem>
          );
        })}
        <MenuSeparator />
        <MenuItem onClick={() => setCreateDialogOpen(true)}>
          <BotIcon />
          {gt("Create a profile with an agent…")}
        </MenuItem>
      </MenuGroup>
    </>
  );
}

/** The right panel's content while a prototype tab is active. */
export function HostedProgramsPrototypePane(props: { variant: PrototypeVariant }) {
  const enabled = useHostedProgramsPrototype((state) => state.enabled);
  const gt = useGT();
  if (!enabled) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-center text-muted-foreground text-sm">
        {gt("Hosted programs are off. Turn them on in Settings → Hosted programs.")}
      </div>
    );
  }
  switch (props.variant) {
    case "A":
      return <PaneA />;
    case "B":
      return <PaneB />;
    case "C":
      return <PaneC />;
  }
}

function useActiveProgram(): { program: RunningProgram; profile: ProgramProfile } | null {
  const running = useHostedProgramsPrototype((state) => state.running);
  const activeProfileId = useHostedProgramsPrototype((state) => state.activeProfileId);
  const profiles = useHostedProgramsPrototype((state) => state.profiles);
  const program = running.find((entry) => entry.profileId === activeProfileId) ?? null;
  const profile = profiles.find((entry) => entry.id === program?.profileId);
  return program && profile ? { program, profile } : null;
}

// ─── A: a tab per program ─────────────────────────────────────────────────────

function PaneA() {
  const gt = useGT();
  const active = useActiveProgram();
  const agentId = useHostedProgramsPrototype((state) => state.agentWorkingProfileId);
  if (!active) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-center text-muted-foreground text-sm">
        {gt("No hosted program is running. Open one from the + in the tab strip.")}
      </div>
    );
  }
  const { program, profile } = active;
  const locked = agentId === profile.id;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b px-3 py-1.5 text-xs">
        <span className="font-medium">{profile.name}</span>
        <span className="min-w-0 truncate font-mono text-muted-foreground">{program.file}</span>
        <Badge variant={program.openMode === "working-copy" ? "info" : "outline"}>
          <OpenModeText program={program} />
        </Badge>
        <UnsavedBadge unsaved={program.unsaved} />
        <span className="ms-auto text-muted-foreground">
          <UsageText program={program} />
        </span>
        <Button
          size="xs"
          variant="outline"
          disabled={locked}
          onClick={() => requestQuit(profile.id)}
        >
          <PowerIcon />
          {gt("Quit")}
        </Button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-2 p-2">
        {locked ? <AgentLockBanner profile={profile} /> : null}
        {program.waitingAtSavePrompt ? <SavePromptNotice profile={profile} /> : null}
        <StreamPlaceholder profile={profile} program={program} locked={locked} />
      </div>
      <div className="border-t px-3 py-2">
        <AllowAgentsControl program={program} profile={profile} />
      </div>
    </div>
  );
}

// ─── B: Programs surface with a launcher ──────────────────────────────────────

function PaneB() {
  const gt = useGT();
  const running = useHostedProgramsPrototype((state) => state.running);
  const launcherOpen = useHostedProgramsPrototype((state) => state.launcherOpen);
  const activeProfileId = useHostedProgramsPrototype((state) => state.activeProfileId);
  const agentId = useHostedProgramsPrototype((state) => state.agentWorkingProfileId);
  const active = useActiveProgram();
  const showingLauncher = launcherOpen || active === null;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-8 shrink-0 items-center gap-1 border-b px-2" role="tablist">
        {running.map((program) => {
          const profile = profileById(program.profileId);
          if (!profile) return null;
          const selected = !showingLauncher && activeProfileId === profile.id;
          return (
            <button
              key={profile.id}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => showPane(profile.id)}
              className={cn(
                "flex h-6 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs",
                selected
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
              )}
            >
              {agentId === profile.id ? (
                <Spinner size="xs" />
              ) : (
                <ProfileIcon icon={profile.icon} className="size-3" />
              )}
              {profile.name}
              {program.unsaved === "yes" ? (
                <span className="size-1.5 rounded-full bg-warning" aria-hidden />
              ) : null}
            </button>
          );
        })}
        <Button
          size="icon-xs"
          variant={showingLauncher ? "secondary" : "ghost-muted"}
          aria-label={gt("Open a program")}
          onClick={showLauncher}
        >
          <PlusIcon />
        </Button>
      </div>
      {showingLauncher ? (
        <LauncherGrid />
      ) : (
        <ProgramViewB
          program={active.program}
          profile={active.profile}
          locked={agentId === active.profile.id}
        />
      )}
    </div>
  );
}

function ProgramViewB(props: {
  program: RunningProgram;
  profile: ProgramProfile;
  locked: boolean;
}) {
  const gt = useGT();
  const { program, profile, locked } = props;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {locked ? (
        <div className="p-2 pb-0">
          <AgentLockBanner profile={profile} compact />
        </div>
      ) : null}
      {program.waitingAtSavePrompt ? (
        <div className="p-2 pb-0">
          <SavePromptNotice profile={profile} />
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1 p-2">
        <StreamPlaceholder profile={profile} program={program} locked={locked} />
      </div>
      <dl className="grid shrink-0 grid-cols-2 gap-x-4 gap-y-2 border-t px-3 py-2 text-xs">
        <div>
          <dt className="text-muted-foreground">{gt("File")}</dt>
          <dd className="truncate font-mono">{program.file}</dd>
          <dd className="text-muted-foreground">
            <OpenModeText program={program} />
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{gt("Unsaved")}</dt>
          <dd>
            <UnsavedBadge unsaved={program.unsaved} />
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{gt("Memory")}</dt>
          <dd>
            <UsageText program={program} />
          </dd>
        </div>
        <div className="flex items-end justify-end">
          <Button
            size="xs"
            variant="outline"
            disabled={locked}
            onClick={() => requestQuit(profile.id)}
          >
            <PowerIcon />
            {gt("Quit {program}", { program: profile.name })}
          </Button>
        </div>
        <div className="col-span-2">
          <AllowAgentsControl program={program} profile={profile} />
        </div>
      </dl>
    </div>
  );
}

function LauncherGrid() {
  const gt = useGT();
  const profiles = useHostedProgramsPrototype((state) => state.profiles);
  const running = useHostedProgramsPrototype((state) => state.running);
  const goToSettings = useGoToSettings();
  const [workingCopy, setWorkingCopy] = useState<boolean | null>(null);
  const free = freeMemory(running);
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium text-sm">{gt("Open a program")}</h3>
        <span className="text-muted-foreground text-xs">
          {gt("Free for programs: {ram} RAM · {gpu} GPU", {
            ram: formatGb(free.ramGb),
            gpu: formatGb(free.gpuGb),
          })}
        </span>
      </div>
      <div className="flex items-center gap-2 text-xs">
        <Switch
          id="prototype-launch-working-copy"
          size="sm"
          checked={workingCopy === true}
          mixed={workingCopy === null}
          onCheckedChange={(checked) => setWorkingCopy(checked)}
        />
        <label htmlFor="prototype-launch-working-copy">
          {workingCopy === null
            ? gt("Open as each profile's default (Blender: working copy)")
            : workingCopy
              ? gt("Open as a working copy")
              : gt("Open the original file")}
        </label>
      </div>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-2">
        {profiles.map((profile) => {
          const availability = availabilityOf(profile, running);
          const usable = availability === "ready" || availability === "running";
          return (
            <button
              key={profile.id}
              type="button"
              onClick={() =>
                usable ? requestOpen(profile.id, workingCopy ?? undefined) : goToSettings("B")
              }
              className={cn(
                "flex cursor-pointer flex-col items-start gap-1.5 rounded-lg border p-3 text-left text-xs hover:bg-accent/50",
                !usable && "border-dashed",
              )}
            >
              <ProfileIcon
                icon={profile.icon}
                className={cn("size-6", !usable && "text-muted-foreground")}
              />
              <span className="font-medium text-sm">{profile.name}</span>
              <AvailabilityBadge availability={availability} />
              <span className="text-muted-foreground">
                {availability === "unconfirmed"
                  ? gt("Review its command in Settings")
                  : availability === "not-installed"
                    ? gt("Install instructions in Settings")
                    : availability === "running"
                      ? gt("Show it")
                      : gt("~{ram} · default {mode}", {
                          ram: formatGb(profile.expectedMemoryGb),
                          mode:
                            profile.defaultOpen === "working-copy"
                              ? gt("working copy")
                              : gt("original"),
                        })}
              </span>
            </button>
          );
        })}
        <button
          type="button"
          onClick={() => setCreateDialogOpen(true)}
          className="flex cursor-pointer flex-col items-start gap-1.5 rounded-lg border border-dashed p-3 text-left text-muted-foreground text-xs hover:bg-accent/50 hover:text-foreground"
        >
          <BotIcon className="size-6" />
          <span className="font-medium text-sm">{gt("Another program…")}</span>
          <span>{gt("Create a profile with an agent")}</span>
        </button>
      </div>
    </div>
  );
}

// ─── C: icon rail ─────────────────────────────────────────────────────────────

function PaneC() {
  const gt = useGT();
  const running = useHostedProgramsPrototype((state) => state.running);
  const profiles = useHostedProgramsPrototype((state) => state.profiles);
  const activeProfileId = useHostedProgramsPrototype((state) => state.activeProfileId);
  const agentId = useHostedProgramsPrototype((state) => state.agentWorkingProfileId);
  const goToSettings = useGoToSettings();
  const [openMode, setOpenMode] = useState<"default" | "direct" | "working-copy">("default");
  const [roles, setRoles] = useState<Record<string, "working" | "master">>({});
  const [flyout, setFlyout] = useState<string | null>(null);
  const active = useActiveProgram();
  const flyoutProgram = running.find((program) => program.profileId === flyout) ?? null;
  return (
    <div className="relative flex min-h-0 flex-1">
      <nav
        className="flex w-12 shrink-0 flex-col items-center gap-1.5 border-r py-2"
        aria-label={gt("Hosted programs")}
      >
        {running.map((program) => {
          const profile = profileById(program.profileId);
          if (!profile) return null;
          const selected = activeProfileId === profile.id;
          const hasMaster = program.master !== null;
          return (
            <div key={profile.id} className="relative">
            <button
              type="button"
              aria-label={profile.name}
              aria-pressed={selected}
              onClick={() => showPane(profile.id)}
              className={cn(
                "relative flex size-9 cursor-pointer items-center justify-center rounded-md",
                selected ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/60",
              )}
            >
              <ProfileIcon icon={profile.icon} className="size-4.5" />
              <span
                className="absolute top-1 right-1 size-1.5 rounded-full bg-success"
                aria-hidden
              />
              {program.unsaved !== "no" ? (
                <span
                  className={cn(
                    "absolute right-1 bottom-1 size-1.5 rounded-full",
                    program.unsaved === "yes" ? "bg-warning" : "border border-warning",
                  )}
                  aria-hidden
                />
              ) : null}
              {agentId === profile.id ? (
                <span className="absolute inset-0 flex items-center justify-center rounded-md bg-background/70">
                  <Spinner size="sm" />
                </span>
              ) : null}
            </button>
            {hasMaster ? (
              <button
                type="button"
                aria-label={gt("{program}: working copy or master", { program: profile.name })}
                aria-expanded={flyout === profile.id}
                onClick={() => setFlyout(flyout === profile.id ? null : profile.id)}
                className={cn(
                  "absolute top-1/2 -right-2 flex h-5 w-3 -translate-y-1/2 cursor-pointer items-center justify-center rounded-sm border bg-background text-muted-foreground hover:text-foreground",
                  flyout === profile.id && "text-foreground",
                )}
              >
                <ChevronRightIcon
                  className={cn("size-3 transition-transform", flyout === profile.id && "rotate-180")}
                />
              </button>
            ) : null}
            </div>
          );
        })}
        <div className="mt-auto">
          <Menu>
            <MenuTrigger
              render={
                <Button size="icon-sm" variant="ghost-muted" aria-label={gt("Open a program")} />
              }
            >
              <PlusIcon />
            </MenuTrigger>
            <MenuPopup side="right" align="end">
              <MenuGroup>
                <MenuGroupLabel>{gt("Open as")}</MenuGroupLabel>
                <MenuRadioGroup
                  value={openMode}
                  onValueChange={(value) => setOpenMode(value as typeof openMode)}
                >
                  <MenuRadioItem value="default" closeOnClick={false}>
                    {gt("Profile default")}
                  </MenuRadioItem>
                  <MenuRadioItem value="direct" closeOnClick={false}>
                    {gt("The original file")}
                  </MenuRadioItem>
                  <MenuRadioItem value="working-copy" closeOnClick={false}>
                    {gt("A working copy")}
                  </MenuRadioItem>
                </MenuRadioGroup>
              </MenuGroup>
              <MenuSeparator />
              {profiles.map((profile) => {
                const availability = availabilityOf(profile, running);
                return (
                  <MenuItem
                    key={profile.id}
                    onClick={() =>
                      availability === "ready" || availability === "running"
                        ? requestOpen(
                            profile.id,
                            openMode === "default" ? undefined : openMode === "working-copy",
                          )
                        : goToSettings("C")
                    }
                  >
                    <ProfileIcon icon={profile.icon} className="size-4" />
                    {profile.name}
                    <MenuItemDetail>
                      {availability === "ready"
                        ? formatGb(profile.expectedMemoryGb)
                        : availability === "running"
                          ? gt("Running")
                          : availability === "unconfirmed"
                            ? gt("Confirm…")
                            : gt("Install…")}
                    </MenuItemDetail>
                  </MenuItem>
                );
              })}
              <MenuSeparator />
              <MenuItem onClick={() => setCreateDialogOpen(true)}>
                <BotIcon />
                {gt("Create with agent…")}
              </MenuItem>
            </MenuPopup>
          </Menu>
        </div>
      </nav>
      {flyoutProgram && flyoutProgram.master !== null ? (
        <div className="absolute top-2 left-12 z-10 w-64 space-y-1 rounded-md border bg-popover p-1.5 text-xs shadow-md">
          {(["working", "master"] as const).map((role) => {
            const current = (roles[flyoutProgram.profileId] ?? "working") === role;
            return (
              <button
                key={role}
                type="button"
                onClick={() => {
                  setRoles({ ...roles, [flyoutProgram.profileId]: role });
                  showPane(flyoutProgram.profileId);
                  setFlyout(null);
                }}
                className={cn(
                  "flex w-full cursor-pointer flex-col items-start gap-0.5 rounded-sm px-2 py-1.5 text-left",
                  current ? "bg-accent" : "hover:bg-accent/60",
                )}
              >
                <span className="font-medium">
                  {role === "working" ? gt("Working copy") : gt("Master")}
                </span>
                <span className="font-mono text-muted-foreground">
                  {role === "working" ? flyoutProgram.file : flyoutProgram.master}
                </span>
                {role === "master" ? (
                  <span className="text-muted-foreground">{gt("Shared with threads working on it")}</span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}
      {active ? (
        <ProgramViewC
          program={
            (roles[active.program.profileId] ?? "working") === "master" && active.program.master
              ? { ...active.program, file: active.program.master, unsaved: "no" }
              : active.program
          }
          role={active.program.master === null ? null : (roles[active.program.profileId] ?? "working")}
          profile={active.profile}
          locked={agentId === active.profile.id}
        />
      ) : (
        <div className="flex flex-1 items-center justify-center p-6 text-center text-muted-foreground text-sm">
          {gt("Nothing running. Use + at the bottom of the rail.")}
        </div>
      )}
    </div>
  );
}

function ProgramViewC(props: {
  program: RunningProgram;
  profile: ProgramProfile;
  role: "working" | "master" | null;
  locked: boolean;
}) {
  const gt = useGT();
  const { program, profile, locked, role } = props;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1.5 p-1.5">
      <div className="flex min-h-8 shrink-0 items-center gap-2 px-1.5 text-xs">
        <span className="font-medium">{profile.name}</span>
        <span className="truncate text-muted-foreground">
          {role === "master" ? (
            gt("Master: {file}", { file: program.file })
          ) : (
            <OpenModeText program={program} />
          )}
        </span>
        {program.unsaved === "yes" ? (
          <span className="size-1.5 shrink-0 rounded-full bg-warning" aria-hidden />
        ) : null}
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {locked ? (
            <>
              <span className="flex items-center gap-1 text-info-foreground">
                <LockIcon className="size-3" />
                {gt("Agent is working: input refused")}
              </span>
              <Button size="xs" variant="outline" onClick={() => takeScreenshot(profile.id)}>
                <CameraIcon />
                {gt("Screenshot")}
              </Button>
            </>
          ) : null}
          <Popover>
            <PopoverTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="outline"
                  aria-label={gt("{program} details", { program: profile.name })}
                />
              }
            >
              <InfoIcon />
            </PopoverTrigger>
            <PopoverPopup align="end" className="w-72">
              <div className="space-y-3 text-xs">
                <div className="space-y-1">
                  <p className="font-mono">{program.file}</p>
                  <p className="text-muted-foreground">
                    <OpenModeText program={program} />
                  </p>
                </div>
                <div className="flex items-center justify-between">
                  <UnsavedBadge unsaved={program.unsaved} />
                  <UsageText program={program} className="text-muted-foreground" />
                </div>
                {program.waitingAtSavePrompt ? (
                  <p className="text-warning-foreground">{gt("Waiting at a save prompt")}</p>
                ) : null}
                <AllowAgentsControl program={program} profile={profile} layout="stacked" />
                <Button
                  size="xs"
                  variant="outline"
                  disabled={locked}
                  onClick={() => requestQuit(profile.id)}
                >
                  <PowerIcon />
                  {gt("Quit {program}", { program: profile.name })}
                </Button>
              </div>
            </PopoverPopup>
          </Popover>
        </div>
      </div>
      <StreamPlaceholder profile={profile} program={program} locked={locked} hideLockStrip />
    </div>
  );
}
