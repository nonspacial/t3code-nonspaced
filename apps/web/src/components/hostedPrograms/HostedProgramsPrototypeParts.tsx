/**
 * PROTOTYPE for hosted programs (throwaway). Small pieces every variant shows: the stream stand-in,
 * the agent lock, unsaved state, memory, the Allow agents switch, and the global dialogs.
 */
import { T, useGT, Var } from "gt-react";
import {
  AppWindowIcon,
  BoxIcon,
  BrushIcon,
  CameraIcon,
  LockIcon,
  type LucideIcon,
  MusicIcon,
  RulerIcon,
  WorkflowIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import {
  AlertDialog,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import {
  type ProfileAvailability,
  type ProfileIconKey,
  type ProgramProfile,
  type RunningProgram,
  type Unsaved,
  cancelOpen,
  createWithAgent,
  finishQuit,
  formatGb,
  openAnyway,
  profileById,
  setAllowAgents,
  setCreateDialogOpen,
  takeScreenshot,
  useHostedProgramsPrototype,
} from "./hostedProgramsPrototypeStore";

const ICONS: Record<ProfileIconKey, LucideIcon> = {
  box: BoxIcon,
  workflow: WorkflowIcon,
  ruler: RulerIcon,
  brush: BrushIcon,
  music: MusicIcon,
  app: AppWindowIcon,
};

export function ProfileIcon(props: { icon: ProfileIconKey; className?: string }) {
  const Icon = ICONS[props.icon];
  return <Icon className={cn("size-3.5 shrink-0", props.className)} aria-hidden />;
}

export function UnsavedBadge(props: { unsaved: Unsaved }) {
  const gt = useGT();
  if (props.unsaved === "yes") return <Badge variant="warning">{gt("Unsaved changes")}</Badge>;
  if (props.unsaved === "no") return <Badge variant="success">{gt("Saved")}</Badge>;
  return <Badge variant="outline">{gt("Unsaved: can't tell")}</Badge>;
}

export function OpenModeText(props: { program: RunningProgram }) {
  const { program } = props;
  return program.openMode === "working-copy" ? (
    <T>
      Working copy of <Var>{program.master}</Var>
    </T>
  ) : (
    <T>Working on the original</T>
  );
}

export function UsageText(props: { program: RunningProgram; className?: string }) {
  const gt = useGT();
  return (
    <span className={cn("tabular-nums", props.className)}>
      {gt("{ram} RAM · {gpu} GPU", {
        ram: formatGb(props.program.memoryGb),
        gpu: formatGb(props.program.gpuGb),
      })}
    </span>
  );
}

export function AvailabilityBadge(props: { availability: ProfileAvailability }) {
  const gt = useGT();
  switch (props.availability) {
    case "running":
      return <Badge variant="success">{gt("Running")}</Badge>;
    case "ready":
      return <Badge variant="outline">{gt("Ready")}</Badge>;
    case "unconfirmed":
      return <Badge variant="warning">{gt("Needs confirmation")}</Badge>;
    case "not-installed":
      return <Badge variant="secondary">{gt("Not installed")}</Badge>;
  }
}

/** The Allow agents switch, with the note that an MCP the agent wired itself is not covered. */
export function AllowAgentsControl(props: {
  program: RunningProgram;
  profile: ProgramProfile;
  layout?: "row" | "stacked";
}) {
  const gt = useGT();
  const { program, profile } = props;
  const id = `allow-agents-${profile.id}`;
  return (
    <div className={cn("flex gap-2", props.layout === "stacked" ? "flex-col" : "items-start")}>
      <div className="flex items-center gap-2">
        <Switch
          id={id}
          size="sm"
          checked={program.allowAgents}
          onCheckedChange={(checked) => setAllowAgents(profile.id, checked)}
        />
        <Label htmlFor={id}>{gt("Allow agents")}</Label>
      </div>
      <p className="text-muted-foreground text-xs">
        {profile.mcp
          ? gt(
              "Cuts off {mcp} and the program tools. An MCP the agent wired up itself is not covered.",
              { mcp: profile.mcp.name },
            )
          : gt("Cuts off the program tools. An MCP the agent wired up itself is not covered.")}
      </p>
    </div>
  );
}

/** What the pane shows while an agent's call holds the program. */
export function AgentLockBanner(props: { profile: ProgramProfile; compact?: boolean }) {
  const gt = useGT();
  return (
    <Alert variant="info">
      <LockIcon />
      <AlertTitle>{gt("{program}: agent is working", { program: props.profile.name })}</AlertTitle>
      {props.compact ? null : (
        <AlertDescription>
          {gt(
            "Your clicks and keys are refused until the agent's call ends. Watching and screenshots still work.",
          )}
        </AlertDescription>
      )}
      <Button size="xs" variant="outline" onClick={() => takeScreenshot(props.profile.id)}>
        <CameraIcon />
        {gt("Screenshot")}
      </Button>
    </Alert>
  );
}

/**
 * Stand-in for the stream: a neutral box with the program name and size. Shows the refused-input
 * state and, for a program without a hook, its own save prompt inside the stream.
 */
export function StreamPlaceholder(props: {
  profile: ProgramProfile;
  program: RunningProgram;
  locked: boolean;
  className?: string;
  hideLockStrip?: boolean;
}) {
  const gt = useGT();
  const { profile, program } = props;
  const fileName = program.file.split("/").pop() ?? program.file;
  return (
    <div
      className={cn(
        "relative flex min-h-40 flex-1 items-center justify-center overflow-hidden rounded-md border border-dashed bg-muted/40",
        props.locked && "cursor-not-allowed",
        props.className,
      )}
      data-prototype-stream={profile.id}
    >
      <div className="flex flex-col items-center gap-1 text-center text-muted-foreground">
        <ProfileIcon icon={profile.icon} className="size-8" />
        <span className="font-medium text-foreground text-sm">{profile.name}</span>
        <span className="font-mono text-xs">{profile.resolution}</span>
        <span className="font-mono text-xs">{fileName}</span>
      </div>
      {props.locked && !props.hideLockStrip ? (
        <div className="absolute inset-x-0 top-0 flex items-center justify-center gap-1.5 bg-info/10 py-1 text-info-foreground text-xs">
          <LockIcon className="size-3" />
          {gt("Input refused: agent is working")}
        </div>
      ) : null}
      {program.waitingAtSavePrompt ? (
        <div className="absolute inset-0 flex items-center justify-center bg-background/40">
          <div className="w-64 space-y-2 rounded-md border bg-popover p-3 text-xs shadow-md">
            <p className="font-medium">
              {gt("Save changes to {file} before closing?", { file: fileName })}
            </p>
            <p className="text-muted-foreground">
              {gt("{program}'s own prompt, inside the stream. T3 Code waits for your answer.", {
                program: profile.name,
              })}
            </p>
            <div className="flex justify-end gap-1.5">
              <Button size="xs" variant="outline" onClick={() => finishQuit(profile.id, "cancel")}>
                {gt("Cancel")}
              </Button>
              <Button size="xs" variant="outline" onClick={() => finishQuit(profile.id, "discard")}>
                {gt("Don't save")}
              </Button>
              <Button size="xs" onClick={() => finishQuit(profile.id, "save")}>
                {gt("Save")}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function SavePromptNotice(props: { profile: ProgramProfile }) {
  const gt = useGT();
  return (
    <Alert variant="warning">
      <AlertTitle>
        {gt("{program} is waiting at a save prompt", { program: props.profile.name })}
      </AlertTitle>
      <AlertDescription>
        {gt(
          "Answer it in the stream. T3 Code never force-quits a program that still has a window.",
        )}
      </AlertDescription>
    </Alert>
  );
}

/** The not-enough-memory prompt and the hooked quit dialog, mounted once beside the switcher. */
export function HostedProgramsPrototypeDialogs() {
  const gt = useGT();
  const pending = useHostedProgramsPrototype((state) => state.pendingOpen);
  const quitId = useHostedProgramsPrototype((state) => state.quitDialogProfileId);
  const createOpen = useHostedProgramsPrototype((state) => state.createDialogOpen);
  const pendingProfile = pending ? profileById(pending.profileId) : undefined;
  const quitProfile = quitId ? profileById(quitId) : undefined;
  return (
    <>
      <AlertDialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open) cancelOpen();
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {gt("Open {program} anyway?", { program: pendingProfile?.name ?? "" })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pending
                ? gt(
                    "It has used up to {needRam} of memory and {needGpu} of GPU memory before. This machine has {freeRam} and {freeGpu} free. Opening anyway may slow everything down; nothing else is stopped to make room.",
                    {
                      needRam: formatGb(pending.needRamGb),
                      needGpu: formatGb(pending.needGpuGb),
                      freeRam: formatGb(pending.freeRamGb),
                      freeGpu: formatGb(pending.freeGpuGb),
                    },
                  )
                : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button variant="outline" onClick={cancelOpen}>
              {gt("Cancel")}
            </Button>
            <Button onClick={openAnyway}>{gt("Open anyway")}</Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
      <AlertDialog
        open={quitProfile !== undefined}
        onOpenChange={(open) => {
          if (!open && quitId) finishQuit(quitId, "cancel");
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {gt("Quit {program}?", { program: quitProfile?.name ?? "" })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {gt("It has unsaved changes. Its control hook can save before it quits.")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button variant="outline" onClick={() => quitId && finishQuit(quitId, "cancel")}>
              {gt("Cancel")}
            </Button>
            <Button
              variant="destructive-outline"
              onClick={() => quitId && finishQuit(quitId, "discard")}
            >
              {gt("Discard and quit")}
            </Button>
            <Button onClick={() => quitId && finishQuit(quitId, "save")}>
              {gt("Save and quit")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
      <Dialog open={createOpen} onOpenChange={setCreateDialogOpen}>
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>{gt("Create a program profile with an agent")}</DialogTitle>
          </DialogHeader>
          <CreateWithAgentForm />
        </DialogPopup>
      </Dialog>
    </>
  );
}

/** The short form behind Create with agent: a name and notes, then a setup thread does the rest. */
export function CreateWithAgentForm(props: { onDone?: () => void }) {
  const gt = useGT();
  const [name, setName] = useState("");
  const [notes, setNotes] = useState("");
  return (
    <>
      <DialogPanel>
        <div className="space-y-1.5">
          <Label htmlFor="prototype-create-name">{gt("Program")}</Label>
          <Input
            id="prototype-create-name"
            // oxlint-disable-next-line t3code/no-untranslated-copy -- a product name
            placeholder="Inkscape"
            value={name}
            onChange={(event) => setName(event.currentTarget.value)}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="prototype-create-notes">{gt("Notes for the agent")}</Label>
          <Textarea
            id="prototype-create-notes"
            placeholder={gt("Installed from Flatpak. Open .svg files. No audio.")}
            value={notes}
            onChange={(event) => setNotes(event.currentTarget.value)}
          />
        </div>
        <p className="text-muted-foreground text-xs">
          {gt(
            "A setup thread finds the program, writes the profile, test-launches it, takes a screenshot and checks it closes. The profile then waits here for your confirmation.",
          )}
        </p>
      </DialogPanel>
      <DialogFooter>
        <Button
          disabled={name.trim() === ""}
          onClick={() => {
            createWithAgent(name.trim(), notes.trim());
            setName("");
            setNotes("");
            props.onDone?.();
          }}
        >
          {gt("Start setup thread")}
        </Button>
      </DialogFooter>
    </>
  );
}
