/**
 * PROTOTYPE for hosted programs (throwaway). Settings layouts by `?variant=`: A grouped cards,
 * B master-detail, C a status table with a drawer. Stub data only; nothing reaches the server.
 */
import { useGT } from "gt-react";
import {
  CameraIcon,
  ChevronRightIcon,
  MicIcon,
  PencilIcon,
  PowerIcon,
  RotateCcwIcon,
  ShieldCheckIcon,
  BotIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { cn } from "~/lib/utils";
import {
  AvailabilityBadge,
  CreateWithAgentForm,
  ProfileIcon,
  UsageText,
} from "../hostedPrograms/HostedProgramsPrototypeParts";
import {
  type PrototypeVariant,
  type ProgramProfile,
  availabilityOf,
  confirmProfile,
  deleteHeldCopy,
  deleteProfile,
  editUserProfile,
  formatGb,
  freeMemory,
  installWithAgent,
  noteAction,
  overrideProfile,
  profileById,
  requestQuit,
  resetProfile,
  selectProfile,
  setCreateDialogOpen,
  setEnabled,
  setProfilePath,
  testProfile,
  useHostedProgramsPrototype,
} from "../hostedPrograms/hostedProgramsPrototypeStore";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Input } from "../ui/input";
import { Sheet, SheetDescription, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";

export function HostedProgramsPrototypeSettings(props: { variant: PrototypeVariant }) {
  const gt = useGT();
  const enabled = useHostedProgramsPrototype((state) => state.enabled);
  return (
    <SettingsPageContainer>
      <SettingsSection id="hosted-programs" title={gt("Hosted programs")}>
        <SettingsRow
          title={gt("Hosted programs")}
          description={gt(
            "Run desktop programs on this machine in a pane beside the chat, one of each per thread.",
          )}
          control={<Switch checked={enabled} onCheckedChange={(checked) => setEnabled(checked)} />}
        />
      </SettingsSection>
      {props.variant === "A" ? <SettingsA /> : null}
      {props.variant === "B" ? <SettingsB /> : null}
      {props.variant === "C" ? <SettingsC /> : null}
      <RunningProgramsSection />
      <HeldCopiesSection />
    </SettingsPageContainer>
  );
}

// ─── Pieces every variant arranges differently ────────────────────────────────

function originLabel(profile: ProgramProfile, gt: ReturnType<typeof useGT>) {
  return profile.origin === "shipped"
    ? gt("Shipped")
    : profile.origin === "agent"
      ? gt("Agent-made")
      : gt("Yours");
}

function formatTime(iso: string) {
  return new Date(iso).toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function shellQuote(arg: string) {
  return /[\s"']/.test(arg) ? `"${arg.replaceAll('"', '\\"')}"` : arg;
}

function StatusBadges(props: { profile: ProgramProfile }) {
  const gt = useGT();
  const { profile } = props;
  return (
    <div className="flex flex-wrap items-center gap-1">
      <Badge variant="outline">{originLabel(profile, gt)}</Badge>
      {!profile.installed ? <Badge variant="secondary">{gt("Not installed")}</Badge> : null}
      {!profile.confirmed ? <Badge variant="warning">{gt("Unconfirmed")}</Badge> : null}
      {profile.installed && profile.confirmed && profile.tested === null ? (
        <Badge variant="outline">{gt("Not tested yet")}</Badge>
      ) : null}
      {profile.overriddenFields.length > 0 ? (
        <Badge variant="info">
          {gt("Overridden: {fields}", { fields: profile.overriddenFields.join(", ") })}
        </Badge>
      ) : null}
      {profile.setupThreadRunning ? (
        <Badge variant="info">
          <Spinner size="xs" />
          {gt("Setup thread running")}
        </Badge>
      ) : null}
    </div>
  );
}

function InstallBlock(props: { profile: ProgramProfile }) {
  const gt = useGT();
  const { profile } = props;
  const [path, setPath] = useState("");
  return (
    <div className="space-y-2">
      <p className="font-medium text-sm">
        {gt("{program} was not found on this machine", { program: profile.name })}
      </p>
      <pre className="overflow-x-auto rounded-md bg-muted/50 p-2 font-mono text-xs whitespace-pre-wrap">
        {profile.installInstructions.join("\n")}
      </pre>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          disabled={profile.setupThreadRunning}
          onClick={() => installWithAgent(profile.id)}
        >
          <BotIcon />
          {profile.setupThreadRunning
            ? gt("Installing in a setup thread…")
            : gt("Install with agent")}
        </Button>
        <span className="text-muted-foreground text-xs">{gt("or point T3 Code at it:")}</span>
        <Input
          size="sm"
          className="w-64"
          placeholder={gt("Path to the program or its launcher")}
          value={path}
          onChange={(event) => setPath(event.currentTarget.value)}
        />
        <Button
          size="sm"
          variant="outline"
          disabled={path.trim() === ""}
          onClick={() => setProfilePath(profile.id, path.trim())}
        >
          {gt("Use this path")}
        </Button>
      </div>
    </div>
  );
}

function TestedLine(props: { profile: ProgramProfile }) {
  const gt = useGT();
  const { profile } = props;
  if (profile.tested === null) {
    return (
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-muted-foreground">{gt("Not tested yet.")}</span>
        <Button size="xs" variant="outline" onClick={() => testProfile(profile.id)}>
          {gt("Test launch")}
        </Button>
      </div>
    );
  }
  const { tested } = profile;
  return (
    <div className="space-y-1.5 text-xs">
      <p>
        {gt("Tested by T3 Code on {time} in", { time: formatTime(tested.at) })}{" "}
        <Button
          size="xs"
          variant="link"
          onClick={() => noteAction(`Would open thread "${tested.threadTitle}"`)}
        >
          {tested.threadTitle}
        </Button>
      </p>
      {tested.screenshot ? (
        <div className="flex aspect-video w-56 flex-col items-center justify-center gap-1 rounded-md border border-dashed bg-muted/40 text-muted-foreground">
          <CameraIcon className="size-4" />
          <span>{gt("{program} test screenshot", { program: profile.name })}</span>
        </div>
      ) : null}
    </div>
  );
}

/** The confirm screen: exactly what will run, and the proof it was tested. */
function ConfirmBlock(props: { profile: ProgramProfile }) {
  const gt = useGT();
  const { profile } = props;
  return (
    <div className="space-y-3">
      <p className="text-sm">
        {gt(
          "An agent made this profile. The agent can start it from its own thread, but the pane and command palette need you to confirm exactly what runs.",
        )}
      </p>
      <CommandDetails profile={profile} />
      <TestedLine profile={profile} />
      <div className="flex items-center gap-2">
        <Button size="sm" onClick={() => confirmProfile(profile.id)}>
          <ShieldCheckIcon />
          {gt("Confirm this command")}
        </Button>
        <span className="text-muted-foreground text-xs">
          {gt("Changing the command later asks again.")}
        </span>
      </div>
    </div>
  );
}

function CommandDetails(props: { profile: ProgramProfile }) {
  const gt = useGT();
  const { profile } = props;
  const env = Object.entries(profile.env);
  return (
    <dl className="grid grid-cols-[7rem_1fr] gap-x-3 gap-y-2 text-xs">
      <dt className="text-muted-foreground">{gt("Command")}</dt>
      <dd>
        <code className="block overflow-x-auto rounded bg-muted/50 px-1.5 py-1 font-mono">
          {profile.argv.map(shellQuote).join(" ")}
        </code>
      </dd>
      <dt className="text-muted-foreground">{gt("Environment")}</dt>
      <dd className="font-mono">
        {env.length === 0
          ? gt("Nothing added")
          : env.map(([key, value]) => (
              <div key={key}>
                {key}={value}
              </div>
            ))}
      </dd>
      <dt className="text-muted-foreground">{gt("MCP")}</dt>
      <dd className="font-mono">
        {profile.mcp ? `${profile.mcp.name}: ${profile.mcp.command}` : gt("None registered")}
      </dd>
      <dt className="text-muted-foreground">{gt("Audio")}</dt>
      <dd className="flex items-start gap-1">
        {profile.audio ? (
          <>
            <MicIcon className="mt-0.5 size-3 shrink-0" />
            {gt(
              "On. It reaches your PipeWire, which includes the microphone. Turning audio off is not a barrier.",
            )}
          </>
        ) : (
          gt("Off")
        )}
      </dd>
      <dt className="text-muted-foreground">{gt("Opens")}</dt>
      <dd>
        {profile.projectKind === "folder"
          ? gt("A folder, worked on in place")
          : profile.projectKind === "none"
            ? gt("Empty")
            : profile.defaultOpen === "working-copy"
              ? gt("A working copy of the file")
              : gt("The file itself")}
      </dd>
      <dt className="text-muted-foreground">{gt("Unsaved state")}</dt>
      <dd>
        {profile.hook ? gt("From its control hook") : gt("From the window title, when it shows")}
      </dd>
      <dt className="text-muted-foreground">{gt("Memory")}</dt>
      <dd>
        {gt("Expects about {ram} RAM, {gpu} GPU", {
          ram: formatGb(profile.expectedMemoryGb),
          gpu: formatGb(profile.expectedGpuGb),
        })}
      </dd>
    </dl>
  );
}

function ProfileActions(props: { profile: ProgramProfile }) {
  const gt = useGT();
  const { profile } = props;
  if (profile.origin === "shipped") {
    const overridden = profile.overriddenFields.length > 0 || profile.launcherOverride;
    return (
      <div className="flex flex-wrap gap-1.5">
        <Button size="xs" variant="outline" onClick={() => overrideProfile(profile.id)}>
          <PencilIcon />
          {gt("Edit (saves an override)")}
        </Button>
        <Button
          size="xs"
          variant="outline"
          disabled={!overridden}
          onClick={() => resetProfile(profile.id)}
        >
          <RotateCcwIcon />
          {gt("Reset to shipped")}
        </Button>
      </div>
    );
  }
  return (
    <div className="flex flex-wrap gap-1.5">
      <Button size="xs" variant="outline" onClick={() => editUserProfile(profile.id)}>
        <PencilIcon />
        {gt("Edit")}
      </Button>
      <Button size="xs" variant="destructive-outline" onClick={() => deleteProfile(profile.id)}>
        <Trash2Icon />
        {gt("Delete")}
      </Button>
    </div>
  );
}

/** Everything about one profile, in the order its state makes most urgent. */
function ProfileDetail(props: { profile: ProgramProfile }) {
  const gt = useGT();
  const { profile } = props;
  return (
    <div className="space-y-4">
      {!profile.installed ? <InstallBlock profile={profile} /> : null}
      {profile.installed && !profile.confirmed ? <ConfirmBlock profile={profile} /> : null}
      {profile.installed && profile.confirmed ? (
        <>
          {profile.launcherOverride ? (
            <p className="text-xs">
              {gt("Found through your own launcher at {path}.", { path: profile.path ?? "" })}
            </p>
          ) : profile.path ? (
            <p className="text-muted-foreground text-xs">
              {gt("Found at {path}.", { path: profile.path })}
            </p>
          ) : null}
          <CommandDetails profile={profile} />
          <TestedLine profile={profile} />
        </>
      ) : null}
      {profile.notes ? <p className="text-muted-foreground text-xs">{profile.notes}</p> : null}
      <ProfileActions profile={profile} />
    </div>
  );
}

// ─── A: grouped, expandable cards ─────────────────────────────────────────────

function SettingsA() {
  const gt = useGT();
  const profiles = useHostedProgramsPrototype((state) => state.profiles);
  const waiting = profiles.filter((profile) => !profile.confirmed);
  const shipped = profiles.filter((profile) => profile.origin === "shipped" && profile.confirmed);
  const yours = profiles.filter((profile) => profile.origin !== "shipped" && profile.confirmed);
  return (
    <>
      {waiting.length > 0 ? (
        <SettingsSection title={gt("Waiting for confirmation")}>
          {waiting.map((profile) => (
            <ProfileCardA key={profile.id} profile={profile} defaultOpen />
          ))}
        </SettingsSection>
      ) : null}
      <SettingsSection title={gt("Shipped")}>
        {shipped.map((profile) => (
          <ProfileCardA key={profile.id} profile={profile} />
        ))}
      </SettingsSection>
      <SettingsSection
        title={gt("Yours")}
        headerAction={
          <Button size="xs" variant="outline" onClick={() => setCreateDialogOpen(true)}>
            <BotIcon />
            {gt("Create with agent")}
          </Button>
        }
      >
        {yours.length === 0 ? (
          <SettingsRow
            title={gt("No profiles of your own yet")}
            description={gt("Create with agent sets one up in a new thread.")}
          />
        ) : (
          yours.map((profile) => <ProfileCardA key={profile.id} profile={profile} />)
        )}
      </SettingsSection>
    </>
  );
}

function ProfileCardA(props: { profile: ProgramProfile; defaultOpen?: boolean }) {
  const { profile } = props;
  const running = useHostedProgramsPrototype((state) => state.running);
  const [open, setOpen] = useState(props.defaultOpen === true);
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className="flex w-full cursor-pointer items-center gap-3 px-4 py-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
        <ChevronRightIcon
          className={cn(
            "size-4 shrink-0 text-muted-foreground transition-transform",
            open && "rotate-90",
          )}
        />
        <ProfileIcon icon={profile.icon} className="size-5" />
        <span className="font-medium text-sm">{profile.name}</span>
        <span className="ms-auto">
          <StatusBadges profile={profile} />
        </span>
        {availabilityOf(profile, running) === "running" ? (
          <AvailabilityBadge availability="running" />
        ) : null}
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="border-t border-border/50 px-4 py-3 ps-11">
          <ProfileDetail profile={profile} />
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

// ─── B: master-detail ─────────────────────────────────────────────────────────

function SettingsB() {
  const gt = useGT();
  const profiles = useHostedProgramsPrototype((state) => state.profiles);
  const running = useHostedProgramsPrototype((state) => state.running);
  const selectedId = useHostedProgramsPrototype((state) => state.selectedProfileId);
  const [creating, setCreating] = useState(false);
  const selected = profiles.find((profile) => profile.id === selectedId) ?? null;
  const groups = [
    { label: gt("Shipped"), items: profiles.filter((profile) => profile.origin === "shipped") },
    { label: gt("Yours"), items: profiles.filter((profile) => profile.origin !== "shipped") },
  ];
  return (
    <section className="grid min-h-[28rem] grid-cols-1 overflow-hidden rounded-xl border sm:grid-cols-[14rem_1fr]">
      <nav className="flex flex-col border-b bg-muted/30 p-2 sm:border-e sm:border-b-0">
        {groups.map((group) => (
          <div key={group.label} className="mb-2">
            <p className="px-2 py-1 font-medium text-muted-foreground text-xs">{group.label}</p>
            {group.items.map((profile) => {
              const availability = availabilityOf(profile, running);
              const isSelected = !creating && profile.id === selectedId;
              return (
                <button
                  key={profile.id}
                  type="button"
                  onClick={() => {
                    setCreating(false);
                    selectProfile(profile.id);
                  }}
                  className={cn(
                    "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm",
                    isSelected ? "bg-accent" : "hover:bg-accent/60",
                  )}
                >
                  <ProfileIcon icon={profile.icon} className="size-4" />
                  <span className="min-w-0 flex-1 truncate">{profile.name}</span>
                  {availability === "running" ? (
                    <span className="size-1.5 rounded-full bg-success" aria-hidden />
                  ) : availability === "unconfirmed" ? (
                    <span className="size-1.5 rounded-full bg-warning" aria-hidden />
                  ) : availability === "not-installed" ? (
                    <span
                      className="size-1.5 rounded-full border border-muted-foreground"
                      aria-hidden
                    />
                  ) : null}
                </button>
              );
            })}
          </div>
        ))}
        <Button
          size="sm"
          variant={creating ? "secondary" : "ghost"}
          className="mt-auto justify-start"
          onClick={() => setCreating(true)}
        >
          <BotIcon />
          {gt("Create with agent")}
        </Button>
      </nav>
      <div className="min-w-0 p-4">
        {creating ? (
          <div className="max-w-md space-y-2">
            <h3 className="font-medium text-base">{gt("Create a profile with an agent")}</h3>
            <CreateWithAgentForm onDone={() => setCreating(false)} />
          </div>
        ) : selected ? (
          <div className="space-y-4">
            <header className="flex flex-wrap items-center gap-3">
              <ProfileIcon icon={selected.icon} className="size-7" />
              <div className="space-y-1">
                <h3 className="font-semibold text-base">{selected.name}</h3>
                <StatusBadges profile={selected} />
              </div>
              <span className="ms-auto">
                <AvailabilityBadge availability={availabilityOf(selected, running)} />
              </span>
            </header>
            <ProfileDetail profile={selected} />
          </div>
        ) : (
          <p className="text-muted-foreground text-sm">{gt("Pick a profile.")}</p>
        )}
      </div>
    </section>
  );
}

// ─── C: table and drawer ──────────────────────────────────────────────────────

function YesNo(props: { value: boolean; yes: string; no: string; warn?: boolean }) {
  return props.value ? (
    <Badge variant="success">{props.yes}</Badge>
  ) : (
    <Badge variant={props.warn ? "warning" : "secondary"}>{props.no}</Badge>
  );
}

function SettingsC() {
  const gt = useGT();
  const profiles = useHostedProgramsPrototype((state) => state.profiles);
  const running = useHostedProgramsPrototype((state) => state.running);
  const [drawerId, setDrawerId] = useState<string | null>(null);
  const drawer = profiles.find((profile) => profile.id === drawerId) ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- PROTOTYPE: Settings is itself a z-50 dialog, so the sheet's layer (46) must rise above it while open
  useEffect(() => {
    if (drawer === null) return;
    const root = document.documentElement;
    root.style.setProperty("--z-sheet", "60");
    return () => {
      root.style.removeProperty("--z-sheet");
    };
  }, [drawer]);
  return (
    <section className="space-y-2.5">
      <div className="flex items-center justify-between px-3 sm:px-4">
        <h2 className="font-semibold text-base">{gt("Profiles")}</h2>
        <Button size="xs" variant="outline" onClick={() => setCreateDialogOpen(true)}>
          <BotIcon />
          {gt("Create with agent")}
        </Button>
      </div>
      <div className="overflow-x-auto rounded-xl border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{gt("Program")}</TableHead>
              <TableHead>{gt("Installed")}</TableHead>
              <TableHead>{gt("Confirmed")}</TableHead>
              <TableHead>{gt("Tested")}</TableHead>
              <TableHead>{gt("Agents")}</TableHead>
              <TableHead className="text-right">{gt("Memory")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {profiles.map((profile) => {
              const program = running.find((entry) => entry.profileId === profile.id);
              return (
                <TableRow
                  key={profile.id}
                  className="cursor-pointer"
                  onClick={() => setDrawerId(profile.id)}
                >
                  <TableCell>
                    <div className="flex items-center gap-2">
                      <ProfileIcon icon={profile.icon} className="size-4" />
                      <span className="font-medium">{profile.name}</span>
                      <span className="text-muted-foreground text-xs">
                        {originLabel(profile, gt)}
                      </span>
                      {program ? <span className="size-1.5 rounded-full bg-success" /> : null}
                    </div>
                  </TableCell>
                  <TableCell>
                    <YesNo value={profile.installed} yes={gt("Yes")} no={gt("No")} />
                  </TableCell>
                  <TableCell>
                    <YesNo value={profile.confirmed} yes={gt("Yes")} no={gt("Review")} warn />
                  </TableCell>
                  <TableCell>
                    <span className="text-xs">
                      {profile.tested ? formatTime(profile.tested.at) : gt("Not yet")}
                    </span>
                  </TableCell>
                  <TableCell>
                    <span className="text-xs">
                      {profile.mcp ? (
                        <span className="font-mono">{profile.mcp.name}</span>
                      ) : (
                        gt("Program tools only")
                      )}
                      {program && !program.allowAgents ? (
                        <Badge variant="warning" className="ms-1">
                          {gt("Off")}
                        </Badge>
                      ) : null}
                    </span>
                  </TableCell>
                  <TableCell>
                    <span className="block text-right text-xs tabular-nums">
                      {program ? (
                        <UsageText program={program} />
                      ) : (
                        <span className="text-muted-foreground">
                          {gt("~{ram}", { ram: formatGb(profile.expectedMemoryGb) })}
                        </span>
                      )}
                    </span>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
      <Sheet open={drawer !== null} onOpenChange={(open) => !open && setDrawerId(null)}>
        <SheetPopup side="right" className="w-full max-w-lg">
          {drawer ? (
            <>
              <SheetHeader>
                <div className="flex items-center gap-2">
                  <ProfileIcon icon={drawer.icon} className="size-5" />
                  <SheetTitle>{drawer.name}</SheetTitle>
                </div>
                <SheetDescription render={<div />}>
                  <StatusBadges profile={drawer} />
                </SheetDescription>
              </SheetHeader>
              <div className="overflow-y-auto px-6 pb-6">
                <ProfileDetail profile={drawer} />
              </div>
            </>
          ) : null}
        </SheetPopup>
      </Sheet>
    </section>
  );
}

// ─── Kept in every variant ────────────────────────────────────────────────────

function RunningProgramsSection() {
  const gt = useGT();
  const running = useHostedProgramsPrototype((state) => state.running);
  const free = freeMemory(running);
  return (
    <FoldedSettingsSection
      id="running-programs"
      title={gt("Running programs ({count})", { count: running.length })}
      summary={gt("{ram} RAM and {gpu} GPU left for programs", {
        ram: formatGb(free.ramGb),
        gpu: formatGb(free.gpuGb),
      })}
    >
      {running.length === 0 ? (
        <SettingsRow title={gt("No hosted programs are running")} />
      ) : (
        running.map((program) => {
          const profile = profileById(program.profileId);
          if (!profile) return null;
          return (
            <SettingsRow
              key={program.profileId}
              title={
                <span className="flex items-center gap-2">
                  <ProfileIcon icon={profile.icon} />
                  {gt("{program} in “Hosted programs prototype”", { program: profile.name })}
                </span>
              }
              description={
                <span className="font-mono">
                  {program.file} · <UsageText program={program} />
                </span>
              }
              control={
                <Button size="sm" variant="outline" onClick={() => requestQuit(profile.id)}>
                  <PowerIcon />
                  {gt("Quit")}
                </Button>
              }
            />
          );
        })
      )}
    </FoldedSettingsSection>
  );
}

function HeldCopiesSection() {
  const gt = useGT();
  const held = useHostedProgramsPrototype((state) => state.heldCopies);
  return (
    <FoldedSettingsSection
      id="held-working-copies"
      title={gt("Held working copies ({count})", { count: held.length })}
    >
      {held.length === 0 ? (
        <SettingsRow title={gt("No working copies are held")} />
      ) : (
        held.map((copy) => (
          <SettingsRow
            key={copy.id}
            title={copy.threadTitle}
            description={gt("{program}: copy of {master}, {size} MB. Kept until {until}.", {
              program: profileById(copy.profileId)?.name ?? copy.profileId,
              master: copy.master,
              size: copy.sizeMb,
              until: copy.keptUntil,
            })}
            control={
              <Button size="sm" variant="outline" onClick={() => deleteHeldCopy(copy.id)}>
                {gt("Delete")}
              </Button>
            }
          />
        ))
      )}
    </FoldedSettingsSection>
  );
}
