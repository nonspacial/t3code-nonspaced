import { blenderHosting } from "@t3tools/client-runtime/state/hosted-program-environment";
import {
  blenderInstallCheck,
  launchArgs,
  launchPartsText,
  launchValueToken,
  profileInstalled,
  unifiedMemory,
} from "@t3tools/client-runtime/state/hosted-programs";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type HostedBlenderRunningList,
  type HostedBlenderSetupCheck,
  type HostedBlenderSetupState,
} from "@t3tools/contracts/hostedBlender";
import {
  BLENDER_PROFILE_ID,
  FREECAD_PROFILE_ID,
  TOUCHDESIGNER_PROFILE_ID,
  type HostedProgramLaunchCondition,
  type HostedProgramLaunchPreview,
  type HostedProgramLaunchValue,
  type HostedProgramGpu,
  type HostedProgramGpuMemoryPart,
  type HostedProgramListing,
  type HostedProgramMemoryReport,
  type HostedProgramProfile,
  hostedProgramAllowsAgents,
  hostedProgramBuiltIn,
  hostedProgramListingConfirmed,
  hostedProgramMcpServers,
} from "@t3tools/contracts/hostedProgram";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, Var } from "gt-react";
import { BotIcon, MicIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { formatBytes } from "~/lib/formatBytes";
import {
  hostedProgramEnvironment,
  useHostedBlenderSetupState,
  useHostedProgramMemory,
  useHostedProgramProfiles,
  useRunningHostedBlenders,
} from "~/state/hostedProgram";
import { ProfileIcon as ProgramIcon } from "../programs/ProfileIcon";
import {
  FoundProgram,
  NEW_PROFILE_TEMPLATE,
  ProfileActions,
  ProfileAgents,
  ProfileEditor,
  ProfileReview,
  useProfileDrafts,
} from "./HostedProgramProfileActions";
import { CreateWithAgentForm, InstallWithAgent, TestedDetails } from "./HostedProgramSetup";
import { installOffer } from "./hostedProgramSetup.logic";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Sheet, SheetDescription, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useScopedSettings } from "./useScopedSettings";

function ProfileIcon(props: { readonly profile: HostedProgramProfile }) {
  return (
    <ProgramIcon icon={props.profile.icon} className="size-4 shrink-0 text-muted-foreground" />
  );
}

/** Whether agents may use the program: Blender's switch, or the profile's own. */
const agentsAllowed = (profile: HostedProgramProfile, settings: UnifiedSettings) =>
  hostedProgramBuiltIn(profile)
    ? blenderHosting(settings, true).allowAgents
    : hostedProgramAllowsAgents(settings, profile.id);

const sum = (values: ReadonlyArray<number>) =>
  values.length === 0 ? null : values.reduce((total, bytes) => total + bytes, 0);

/** What a profile's running programs use now; a program several threads share counts once. */
const runningUse = (running: HostedBlenderRunningList) => ({
  memory: sum(
    running.flatMap((program) => (program.memoryBytes === null ? [] : [program.memoryBytes])),
  ),
  gpu: sum(
    running.flatMap((program) =>
      program.gpuMemoryBytes === undefined ? [] : [program.gpuMemoryBytes],
    ),
  ),
});

type ProfileBudget = HostedProgramMemoryReport["profiles"][number];

/** Every profile the environment can host, as a table whose rows open their details. */
export function HostedProgramProfiles(props: {
  readonly environmentId: EnvironmentId | null;
  readonly servesHostedPrograms: boolean;
  /** Create with agent's form is open: the route says, as the rail's `+` and the palette open it. */
  readonly creating: boolean;
  readonly onCreatingChange: (open: boolean) => void;
}) {
  const gt = useGT();
  const settings = useScopedSettings();
  const profiles = useHostedProgramProfiles(
    props.servesHostedPrograms ? props.environmentId : null,
  );
  const hostingOn = blenderHosting(settings, props.servesHostedPrograms).enabled;
  // Watching never runs a check, so the last result shows even while hosting is off.
  const setup = useHostedBlenderSetupState(props.environmentId);
  const running = useRunningHostedBlenders(props.environmentId) ?? [];
  const memory = useHostedProgramMemory(props.servesHostedPrograms ? props.environmentId : null);
  const [shownId, setShownId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const canAdd = useAtomValue(
    hostedProgramEnvironment.saveProfile.permissionAtom(props.environmentId),
  );
  const canCreate = useAtomValue(
    hostedProgramEnvironment.createWithAgent.permissionAtom(props.environmentId),
  );
  const { creating, onCreatingChange: setCreating } = props;
  const drafts = useProfileDrafts(props.environmentId);
  const shown = profiles.listings?.find((listing) => listing.profile.id === shownId) ?? null;

  if (props.environmentId === null) return null;
  if (!props.servesHostedPrograms) {
    return (
      <SettingsSection id="hosted-program-profiles" title={gt`Profiles`}>
        <SettingsRow
          title={<T>Update T3 Code on this server to see its program profiles.</T>}
          description={<T>This server runs hosted Blender only.</T>}
        />
      </SettingsSection>
    );
  }
  if (profiles.listings === null) {
    if (profiles.error === null) return null;
    return (
      <SettingsSection id="hosted-program-profiles" title={gt`Profiles`}>
        <SettingsRow
          title={<T>Couldn't load this server's program profiles</T>}
          description={profiles.error}
          control={
            <Button variant="outline" size="sm" onClick={profiles.refresh}>
              <T context="tries loading again">Retry</T>
            </Button>
          }
        />
      </SettingsSection>
    );
  }

  const listings = profiles.listings;
  const previewNew = (parsed: unknown) =>
    drafts.previewDraft(parsed, (id) =>
      listings.some((listing) => listing.profile.id === id)
        ? gt`A profile already has the id ${{ id }}: choose another.`
        : null,
    );
  const addProfile = async (parsed: unknown, previewed: HostedProgramListing) => {
    const refused = await drafts.saveDraft(parsed, previewed);
    profiles.refresh();
    if (refused === null) {
      setAdding(false);
      setShownId(previewed.profile.id);
    }
    return refused;
  };

  return (
    <SettingsSection id="hosted-program-profiles" title={gt`Profiles`} variant="plain">
      {canAdd || canCreate ? (
        <div className="mb-2 flex justify-end gap-2">
          {canCreate && hostingOn ? (
            <Button size="sm" variant="outline" onClick={() => setCreating(true)}>
              <BotIcon />
              <T context="an agent makes a program profile">Create with agent</T>
            </Button>
          ) : null}
          {canAdd ? (
            <Button size="sm" variant="outline" onClick={() => setAdding(true)}>
              <T context="create a new program profile">Add profile</T>
            </Button>
          ) : null}
        </div>
      ) : null}
      <div className="rounded-xl border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>
                <T>Program</T>
              </TableHead>
              <TableHead>
                <T context="a program is installed on this server">Installed</T>
              </TableHead>
              <TableHead>
                <T context="a person approved what the program runs">Confirmed</T>
              </TableHead>
              <TableHead>
                <T context="T3 Code test-launched the program">Tested</T>
              </TableHead>
              <TableHead>
                <T context="whether coding agents may use the program">Agents</T>
              </TableHead>
              <TableHead className="text-right">
                <T context="computer memory (RAM)">Memory</T>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {profiles.listings.map((listing) => {
              const { profile } = listing;
              const own = running.filter(
                (row) => (row.program?.id ?? BLENDER_PROFILE_ID) === profile.id,
              );
              return (
                <ProfileRow
                  key={profile.id}
                  profile={profile}
                  confirmed={hostedProgramListingConfirmed(listing)}
                  tested={listing.tested !== undefined}
                  installed={profileInstalled(listing, setup)}
                  agents={hostingOn && agentsAllowed(profile, settings)}
                  running={own.length > 0}
                  use={runningUse(own)}
                  budget={budgetOf(memory, profile)}
                  onOpen={() => setShownId(profile.id)}
                />
              );
            })}
          </TableBody>
        </Table>
      </div>
      <Sheet open={shown !== null} onOpenChange={(open) => !open && setShownId(null)}>
        {/* Settings is itself a dialog: its drawer goes on the dialogs' layer, above it. */}
        <SheetPopup side="right" layer="dialog" className="max-w-lg">
          {shown === null ? null : (
            <ProfileDetails
              environmentId={props.environmentId}
              listing={shown}
              installed={blenderInstallCheck(shown.profile, setup)}
              hostingOn={hostingOn}
              setup={setup}
              onChanged={profiles.refresh}
              onDeleted={() => setShownId(null)}
              budget={budgetOf(memory, shown.profile)}
              unified={memory !== null && unifiedMemory(memory)}
            />
          )}
        </SheetPopup>
      </Sheet>
      <Sheet open={creating && canCreate} onOpenChange={(open) => !open && setCreating(false)}>
        <SheetPopup side="right" layer="dialog" className="max-w-lg">
          <SheetHeader>
            <SheetTitle>
              <T context="an agent makes a program profile">Create with agent</T>
            </SheetTitle>
            <SheetDescription>
              <T>Name a program no profile covers yet, and an agent sets it up in a new thread.</T>
            </SheetDescription>
          </SheetHeader>
          {!creating || !canCreate ? null : hostingOn ? (
            <CreateWithAgentForm
              environmentId={props.environmentId}
              onCancel={() => setCreating(false)}
            />
          ) : (
            <p className="px-6 pb-6 text-sm">
              <T>
                Turn on Hosted programs first: the agent sets the program up with T3 Code's program
                tools, which agents only get while it is on.
              </T>
            </p>
          )}
        </SheetPopup>
      </Sheet>
      <Sheet open={adding} onOpenChange={(open) => !open && setAdding(false)}>
        <SheetPopup side="right" layer="dialog" className="max-w-lg">
          <SheetHeader>
            <SheetTitle>
              <T>New profile</T>
            </SheetTitle>
            <SheetDescription>
              <T>
                Say how to find the program, what to run and what it opens. Saving confirms what it
                runs.
              </T>
            </SheetDescription>
          </SheetHeader>
          {adding ? (
            <ProfileEditor
              id="new"
              heading={<T>The whole profile, as JSON.</T>}
              initial={NEW_PROFILE_TEMPLATE}
              onPreview={previewNew}
              onSave={addProfile}
              renderPreview={(listing) => <DraftPreview listing={listing} />}
              onCancel={() => setAdding(false)}
            />
          ) : null}
        </SheetPopup>
      </Sheet>
      {memory === null ? null : <GpuMemory report={memory} />}
    </SettingsSection>
  );
}

function OriginLabel(props: { readonly origin: HostedProgramProfile["origin"] }) {
  switch (props.origin) {
    case "shipped":
      return <T context="a program profile that comes with T3 Code">Shipped</T>;
    case "user":
      return <T context="a program profile the person made">Yours</T>;
    case "agent":
      return <T context="a program profile an agent made">Agent-made</T>;
  }
}

function ProfileRow(props: {
  readonly profile: HostedProgramProfile;
  readonly confirmed: boolean;
  readonly tested: boolean;
  readonly installed: HostedBlenderSetupCheck["status"] | null;
  readonly agents: boolean;
  readonly running: boolean;
  readonly use: ReturnType<typeof runningUse>;
  readonly budget: ProfileBudget | null;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const { profile, use, budget } = props;
  const expected =
    budget?.measured === true ? budget.memoryBytes : profile.resources?.expectedMemory;
  return (
    // The whole row opens the details; the name is its button for keyboards, whose click bubbles.
    <TableRow className="cursor-pointer" onClick={props.onOpen}>
      <TableCell>
        <div className="flex items-center gap-2">
          <ProfileIcon profile={profile} />
          <Button size="xs" variant="link">
            {profile.name}
          </Button>
          <span className="text-muted-foreground">
            <OriginLabel origin={profile.origin} />
          </span>
          {props.running ? (
            <span
              role="img"
              aria-label={gt`Running`}
              className="size-1.5 shrink-0 rounded-full bg-success"
            />
          ) : null}
        </div>
      </TableCell>
      <TableCell>
        {props.installed === null ? (
          <T context="a server's setup has not been checked">Not checked</T>
        ) : props.installed === "ok" ? (
          <Badge variant="success">
            <T>Yes</T>
          </Badge>
        ) : props.installed === "outdated" ? (
          <Badge variant="warning">
            <T>Too old</T>
          </Badge>
        ) : (
          <Badge variant="secondary">
            <T>No</T>
          </Badge>
        )}
      </TableCell>
      <TableCell>
        {props.confirmed ? (
          <Badge variant="success">
            <T>Yes</T>
          </Badge>
        ) : (
          <Badge variant="warning">
            <T context="the person still has to review a program profile">Review</T>
          </Badge>
        )}
      </TableCell>
      <TableCell>
        {props.tested ? (
          <Badge variant="success">
            <T>Yes</T>
          </Badge>
        ) : (
          <T context="the program has not been tested">Not yet</T>
        )}
      </TableCell>
      <TableCell>
        <span className="flex items-center gap-1">
          {profile.mcp === undefined ? (
            <T>Program tools only</T>
          ) : (
            <span className="font-mono">{hostedProgramMcpServers(profile.id).hosted}</span>
          )}
          {props.agents ? null : (
            <Badge variant="secondary">
              <T context="agents may not use the program">Off</T>
            </Badge>
          )}
        </span>
      </TableCell>
      <TableCell className="text-right">
        <span className="tabular-nums">
          {use.memory !== null ? (
            use.gpu === null ? (
              formatBytes(use.memory)
            ) : (
              gt`${{ memory: formatBytes(use.memory) }} · GPU ${{ gpu: formatBytes(use.gpu) }}`
            )
          ) : expected !== undefined ? (
            gt`~${{ memory: formatBytes(expected) }}`
          ) : (
            <T context="memory use not measured">Not measured</T>
          )}
        </span>
      </TableCell>
    </TableRow>
  );
}

/**
 * What switching "Allow agents" off cuts off for the program, and what it can't: the program's
 * own port stays open unless its hook closes it, and so does any MCP an agent wired to it.
 */
export function AllowAgentsCutOff(props: { readonly profile: HostedProgramProfile }) {
  const { profile } = props;
  const servers = hostedProgramMcpServers(profile.id);
  const closesOwnPort = profile.hook?.supports.includes("agentAccess") === true;
  return (
    <>
      {profile.mcp === undefined ? (
        <T>Off cuts off T3 Code's program tools for it.</T>
      ) : (
        <T>
          Off cuts off T3 Code's program tools for it and its <Var>{servers.hosted}</Var> and{" "}
          <Var>{servers.master}</Var> MCP servers.
        </T>
      )}{" "}
      {closesOwnPort ? (
        <T>
          Its plugin also stops listening for agents, so an MCP an agent wired to it itself is cut
          off too.
        </T>
      ) : profile.mcp === undefined ? (
        <T>An MCP an agent wired to the program itself stays connected while the program runs.</T>
      ) : (
        <T>
          The program's own port stays open while it runs, so an MCP an agent wired to it itself
          still reaches it.
        </T>
      )}
      {!closesOwnPort && profile.mcp?.portStaysOpenWarning === true ? (
        <>
          {" "}
          <T>Other accounts on this computer could reach that port too.</T>
        </>
      ) : null}
    </>
  );
}

function Fact(props: { readonly label: ReactNode; readonly children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{props.label}</dt>
      <dd className="min-w-0">{props.children}</dd>
    </>
  );
}

/** A program's or its MCP's launch: arguments and the variables set beyond the person's own. */
type LaunchShape = Pick<HostedProgramLaunchPreview, "command" | "env">;

const launchValues = (preview: LaunchShape) => [
  ...new Set(
    [...preview.command, ...preview.env].flatMap((entry) =>
      entry.parts.flatMap((part) => (typeof part === "string" ? [] : [part.value])),
    ),
  ),
];

function LaunchValueText(props: {
  readonly value: HostedProgramLaunchValue;
  readonly program: string;
  readonly path: string | undefined;
}) {
  switch (props.value) {
    case "program":
      return props.path === undefined ? (
        <T>
          the <Var>{props.program}</Var> T3 Code finds
        </T>
      ) : (
        <T>
          <Var>{props.path}</Var>, where T3 Code found <Var>{props.program}</Var>
        </T>
      );
    case "file":
      return <T>the file it opens</T>;
    case "folder":
      return <T>the folder it opens</T>;
    case "port":
      return <T>a free port for this launch</T>;
    case "instanceId":
      return <T>this launch's own id</T>;
    case "plugin":
      return <T>T3 Code's control add-on, written for this launch</T>;
    case "controlSocket":
      return <T>T3 Code's private control socket for this launch</T>;
    case "mcpPort":
      return <T>a free port for the agent's MCP connection</T>;
    case "revision":
      return <T>the file's revision as it opens, to notice later changes on disk</T>;
    case "recoveryCopy":
      return <T>the recovery copy being restored</T>;
    case "mcpSnapshot":
      return <T>this launch's own copy of the Blender MCP add-on</T>;
    case "privateRuntime":
      return <T>a private runtime folder for this launch</T>;
    case "privateTemp":
      return <T>a private temporary folder for this launch</T>;
    case "threadTemp":
      return (
        <T>
          this thread's own temporary folder for <Var>{props.program}</Var>, kept after a crash so
          its own recovery finds it
        </T>
      );
    case "userResources":
      return <T>T3 Code's copy of your Blender settings</T>;
    case "waylandDisplay":
      return <T>the hidden display</T>;
    case "x11Display":
      return <T>the hidden display's X11 server</T>;
    case "pipewire":
      return <T>your PipeWire socket, when there is one</T>;
    case "pulse":
      return <T>your PulseAudio socket, when there is one</T>;
    case "mcpProgram":
      return <T>the MCP server T3 Code's setup check finds</T>;
    case "mcpTemp":
      return <T>a private temporary folder for the MCP server</T>;
    case "wineDesktop":
      return (
        <T>
          this launch's own Wine desktop: its name, then the size the last pane asked for (1280x720
          before any has)
        </T>
      );
    case "wineFit":
      return (
        <T>
          T3 Code's program that keeps the main window filling the Wine desktop, when this install
          has it
        </T>
      );
  }
}

function ConditionText(props: {
  readonly condition: HostedProgramLaunchCondition;
  readonly args: string;
}) {
  switch (props.condition) {
    case "embeddedScriptsOff":
      return (
        <T>
          Added except for a thread's own working copy in Full access outside Plan mode:{" "}
          <Var>{props.args}</Var>
        </T>
      );
    case "agentListening":
      return (
        <T>
          Added to a working copy an agent opened, while its thread's session holds the MCP and
          agents are allowed, and to a master while agents are allowed: <Var>{props.args}</Var>
        </T>
      );
    case "mcpSnapshot":
      return (
        <T>
          Added when T3 Code could copy the Blender MCP add-on for this launch:{" "}
          <Var>{props.args}</Var>
        </T>
      );
    case "timelineShown":
      return (
        <T>
          Added while the Timeline is shown: <Var>{props.args}</Var>
        </T>
      );
    case "recovering":
      return (
        <T>
          Added when restoring a recovery copy: <Var>{props.args}</Var>
        </T>
      );
  }
}

/** The argv as it runs, breaking only between arguments; what only some launches add is dimmed. */
function LaunchCommand(props: { readonly preview: LaunchShape }) {
  const seen = new Map<string, number>();
  const args = launchArgs(props.preview.command).map((arg) => {
    const count = (seen.get(arg.text) ?? 0) + 1;
    seen.set(arg.text, count);
    return { ...arg, key: `${arg.text}#${count}` };
  });
  return (
    <code className="block font-mono text-xs">
      {args.map((arg, position) => (
        <span key={arg.key}>
          {position === 0 ? null : " "}
          <span
            className={
              arg.conditional ? "whitespace-nowrap text-muted-foreground" : "whitespace-nowrap"
            }
          >
            {arg.text}
          </span>
        </span>
      ))}
    </code>
  );
}

function LaunchNotes(props: {
  readonly preview: LaunchShape;
  readonly program: string;
  readonly path: string | undefined;
}) {
  const conditions = [
    ...new Set(props.preview.command.flatMap((arg) => (arg.when ? [arg.when] : []))),
  ];
  return (
    <ul className="mt-2 space-y-1 text-muted-foreground text-xs">
      {launchValues(props.preview).map((value) => (
        <li key={value}>
          <span className="font-mono">{launchValueToken(value)}</span>{" "}
          <LaunchValueText value={value} program={props.program} path={props.path} />
        </li>
      ))}
      {conditions.map((condition) => (
        <li key={condition}>
          <ConditionText
            condition={condition}
            args={props.preview.command
              .filter((arg) => arg.when === condition)
              .map((arg) => launchPartsText(arg.parts))
              .join(" ")}
          />
        </li>
      ))}
    </ul>
  );
}

/** Why sessions run no MCP: hosting off, no check yet, or what the last check found. */
function McpUnresolved(props: {
  readonly name: string;
  readonly hostingOn: boolean;
  readonly setup: HostedBlenderSetupState | null;
}) {
  const { name } = props;
  const result = props.setup?.result ?? null;
  if (!props.hostingOn) {
    return (
      <T>
        Hosted programs are off, so sessions get no <Var>{name}</Var>.
      </T>
    );
  }
  if (result === null) {
    return (
      <T>
        Not checked yet: sessions run the <Var>{name}</Var> setup finds once it has checked.
      </T>
    );
  }
  if (result.status !== "checked") {
    return (
      <T>
        This server can't host programs, so sessions get no <Var>{name}</Var>.
      </T>
    );
  }
  switch (result.checks.find((check) => check.item === "blenderMcp")?.status) {
    case "missing":
      return (
        // A wrong or non-executable path set in Settings is missing too.
        <T>
          Checked: setup couldn't find an executable <Var>{name}</Var>, so sessions get none.
        </T>
      );
    case "unrecognized":
      return (
        <T>
          Checked: sessions get no <Var>{name}</Var>, because the one found isn't Blender Lab's.
        </T>
      );
    case "failed":
      return (
        <T>
          Checked: sessions get no <Var>{name}</Var>, because it didn't answer when T3 Code started
          it.
        </T>
      );
  }
  if (!result.ready) {
    return (
      <T>
        Checked: sessions get no <Var>{name}</Var> until the rest of setup is done.
      </T>
    );
  }
  // A check just found it; the listing is read again with it.
  return (
    <T>
      Not checked yet: sessions run the <Var>{name}</Var> setup finds once it has checked.
    </T>
  );
}

/** A shipped profile's own recovery note in the person's language; any other as its author wrote it. */
function RecoveryNote(props: { readonly listing: HostedProgramListing }) {
  const { profile, override } = props.listing;
  if (profile.origin === "shipped" && override?.recovery?.note === undefined) {
    switch (profile.id) {
      case BLENDER_PROFILE_ID:
        return (
          <T>
            Blender writes quit.blend as it quits and autosaves every few minutes. T3 Code keeps the
            newest as the thread's recovery copy.
          </T>
        );
      case TOUCHDESIGNER_PROFILE_ID:
        return (
          <>
            <T>
              TouchDesigner has no timed autosave. If it crashes it writes{" "}
              <Var>{"CrashAutoSave.<name>.toe"}</Var> beside the project, which opens in safe mode,
              and T3 Code keeps a copy as the thread's recovery copy. That location is from
              TouchDesigner's documentation and hasn't been checked under Wine.
            </T>{" "}
            <T>
              Wine draws TouchDesigner 22 px short of the window, so a thin strip shows at the
              bottom of the pane.
            </T>
          </>
        );
      case FREECAD_PROFILE_ID:
        return (
          <T>
            FreeCAD autosaves recovery files into this thread's own temporary folder for it, apart
            from your desktop FreeCAD's. After a crash or a stop, FreeCAD offers to recover them
            when you open it again in this thread; a clean close or a discard removes them.
          </T>
        );
    }
  }
  return profile.recovery.note;
}

/** What saving a draft would run, as the server previewed it: the program, launch and MCP. */
function DraftPreview(props: { readonly listing: HostedProgramListing }) {
  const { profile, launch, mcp, program } = props.listing;
  return (
    <dl className="grid grid-cols-[6rem_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm">
      <Fact label={<T context="the program a profile runs">Program</T>}>
        <FoundProgram listing={props.listing} />
      </Fact>
      <Fact label={<T>Command</T>}>
        <LaunchCommand preview={launch} />
        <LaunchNotes preview={launch} program={profile.name} path={program} />
      </Fact>
      <Fact label={<T context="environment variables">Environment</T>}>
        {launch.env.length === 0 ? (
          <T>Nothing added</T>
        ) : (
          launch.env.map((variable) => (
            <code key={variable.name} className="block font-mono text-xs break-all">
              {`${variable.name}=${launchPartsText(variable.parts)}`}
            </code>
          ))
        )}
      </Fact>
      <Fact label="MCP">
        {mcp === undefined ? (
          <T>None registered</T>
        ) : (
          <>
            <LaunchCommand preview={mcp} />
            {mcp.env.map((variable) => (
              <code key={variable.name} className="block font-mono text-xs break-all">
                {`${variable.name}=${launchPartsText(variable.parts)}`}
              </code>
            ))}
          </>
        )}
      </Fact>
    </dl>
  );
}

/** Exactly what the profile runs and how T3 Code treats it. */
function ProfileDetails(props: {
  readonly environmentId: EnvironmentId;
  readonly listing: HostedProgramListing;
  readonly onChanged: () => void;
  readonly onDeleted: () => void;
  readonly installed: HostedBlenderSetupCheck | null;
  readonly hostingOn: boolean;
  readonly setup: HostedBlenderSetupState | null;
  readonly budget: ProfileBudget | null;
  readonly unified: boolean;
}) {
  const { profile, launch, mcp } = props.listing;
  const learned = props.budget?.measured === true ? props.budget : null;
  const { installed } = props;
  const builtIn = hostedProgramBuiltIn(profile);
  const memory = profile.resources?.expectedMemory;
  const gpuMemory = profile.resources?.expectedGpuMemory;
  const path = builtIn
    ? installed?.status === "ok"
      ? installed.path
      : undefined
    : props.listing.program;
  return (
    <>
      <SheetHeader>
        <div className="flex items-center gap-2">
          <ProfileIcon profile={profile} />
          <SheetTitle>{profile.name}</SheetTitle>
        </div>
        <SheetDescription render={<div />}>
          <span className="flex flex-wrap items-center gap-1">
            <Badge variant="outline">
              <OriginLabel origin={profile.origin} />
            </Badge>
            {installed !== null && installed.status !== "ok" ? (
              <Badge variant="secondary">
                <T>Not installed</T>
              </Badge>
            ) : null}
            {hostedProgramListingConfirmed(props.listing) ? null : (
              <Badge variant="warning">
                <T>Unconfirmed</T>
              </Badge>
            )}
            {props.listing.override === undefined ? null : (
              <Badge variant="outline">
                <T context="a shipped program profile the person changed">Changed by you</T>
              </Badge>
            )}
            {props.listing.tested === undefined ? (
              <Badge variant="outline">
                <T>Not tested yet</T>
              </Badge>
            ) : (
              <Badge variant="success">
                <T context="T3 Code test-launched the program">Tested</T>
              </Badge>
            )}
          </span>
          {path === undefined ? null : (
            <span className="mt-2 block text-xs">
              <T>
                Found at <Var>{path}</Var>.
              </T>
            </span>
          )}
        </SheetDescription>
      </SheetHeader>
      {installOffer(props.listing) === null ? null : (
        <InstallWithAgent
          environmentId={props.environmentId}
          listing={props.listing}
          hostingOn={props.hostingOn}
        />
      )}
      <ProfileReview
        environmentId={props.environmentId}
        listing={props.listing}
        onChanged={props.onChanged}
      />
      <ProfileAgents profile={profile} />
      <dl className="grid grid-cols-[8rem_minmax(0,1fr)] gap-x-3 gap-y-3 overflow-y-auto px-6 pb-6 text-sm">
        {builtIn ? null : (
          <Fact label={<T context="the program a profile runs">Program</T>}>
            <FoundProgram listing={props.listing} />
          </Fact>
        )}
        <Fact label={<T>Command</T>}>
          <LaunchCommand preview={launch} />
          <LaunchNotes preview={launch} program={profile.name} path={path} />
        </Fact>
        <Fact label={<T context="environment variables">Environment</T>}>
          {launch.env.length === 0 ? (
            <T>Nothing added</T>
          ) : (
            <>
              {launch.env.map((variable) => (
                <code key={variable.name} className="block font-mono text-xs break-all">
                  {`${variable.name}=${launchPartsText(variable.parts)}`}
                </code>
              ))}
              <p className="mt-1 text-muted-foreground text-xs">
                <T>
                  Added to your own environment, without T3 Code's own variables or the ones that
                  point at your desktop's display, audio or Blender settings.
                </T>
              </p>
            </>
          )}
        </Fact>
        <Fact label="MCP">
          {mcp === undefined ? (
            <T>None registered</T>
          ) : (
            <>
              {/* Off, no session gets it, whatever the last check resolved. */}
              {!builtIn || (mcp.resolved && props.hostingOn) ? null : (
                <p className="mb-1 text-xs">
                  <McpUnresolved
                    name={profile.mcp?.command[0] ?? "MCP"}
                    hostingOn={props.hostingOn}
                    setup={props.setup}
                  />
                </p>
              )}
              <LaunchCommand preview={mcp} />
              {mcp.env.map((variable) => (
                <code key={variable.name} className="block font-mono text-xs break-all">
                  {`${variable.name}=${launchPartsText(variable.parts)}`}
                </code>
              ))}
              {builtIn ? (
                <p className="mt-1 text-muted-foreground text-xs">
                  <T>
                    Added to your own environment, without T3 Code's own variables or any other
                    BLENDER_ ones.
                  </T>
                </p>
              ) : (
                <p className="mt-1 text-muted-foreground text-xs">
                  {profile.mcp === undefined || profile.mcp.readOnlyTools.length === 0 ? (
                    <T>No tool is allowed in Plan mode: every one counts as writing.</T>
                  ) : (
                    <T>
                      Allowed in Plan mode: <Var>{profile.mcp.readOnlyTools.join(", ")}</Var>. Every
                      other tool counts as writing.
                    </T>
                  )}
                </p>
              )}
              <LaunchNotes preview={mcp} program={profile.name} path={path} />
            </>
          )}
        </Fact>
        <Fact label={<T context="whether coding agents may use the program">Agents</T>}>
          <AllowAgentsCutOff profile={profile} />
        </Fact>
        <Fact label={<T context="sound">Audio</T>}>
          {profile.launch.audio ? (
            <span className="flex items-start gap-1">
              <MicIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              <T>
                On. Its sound reaches your PipeWire, which also gives it your microphone. Turning
                audio off is not a barrier to the microphone.
              </T>
            </span>
          ) : (
            <T>
              Off. T3 Code doesn't pass your PipeWire or PulseAudio sockets to it, so it gets
              neither your sound nor your microphone through them. A profile with audio on gets
              both.
            </T>
          )}
        </Fact>
        <Fact label={<T context="what opening the program opens">Opens</T>}>
          {profile.project.kind === "folder" ? (
            <T>A folder, worked on in place</T>
          ) : profile.project.kind === "none" ? (
            <T>Empty, with no file</T>
          ) : profile.project.defaultOpen === "workingCopy" ? (
            <T>A working copy of the file</T>
          ) : (
            <T>The file itself</T>
          )}
        </Fact>
        <Fact label={<T>Unsaved changes</T>}>
          {profile.hook?.supports.includes("state") === true ? (
            <T>From its control hook</T>
          ) : profile.window.unsavedTitleMarker !== undefined ? (
            <T>
              From the window title, which shows <Var>{profile.window.unsavedTitleMarker}</Var>{" "}
              while there are unsaved changes
            </T>
          ) : (
            <T>Unknown: T3 Code can't read it, so it never assumes the file is saved</T>
          )}
        </Fact>
        <Fact label={<T>Recovery</T>}>
          <RecoveryNote listing={props.listing} />
        </Fact>
        {profile.origin === "shipped" && profile.id === TOUCHDESIGNER_PROFILE_ID ? (
          <Fact
            label={
              <T context="what a hosted program shares with the person's own install">Shared</T>
            }
          >
            <T>
              It runs in your own Wine prefix, so it shares your TouchDesigner's preferences, recent
              files, licence and startup components. An MCP server inside it, such as twozero's, can
              be reached by any local process, outside T3 Code's agent lock and Allow agents.
            </T>
          </Fact>
        ) : null}
        <Fact label={<T context="computer memory (RAM)">Memory</T>}>
          {learned !== null ? (
            <>
              <span className="block">
                <T>
                  Budgets <Var>{formatBytes(learned.memoryBytes ?? 0)}</Var> of RAM, learned from
                  its runs
                </T>
              </span>
              {learned.gpuMemoryBytes === undefined || learned.gpuMemoryBytes === 0 ? null : (
                <span className="block">
                  <T>
                    Budgets <Var>{formatBytes(learned.gpuMemoryBytes)}</Var> of GPU memory, learned
                    from its runs
                  </T>
                </span>
              )}
              <span className="block text-muted-foreground">
                <T>
                  Opening it waits or asks when the computer can't fit that. T3 Code never stops a
                  running program to free memory.
                </T>
              </span>
            </>
          ) : memory === undefined && gpuMemory === undefined ? (
            <T>Not measured yet</T>
          ) : (
            <>
              {memory === undefined ? null : (
                <span className="block">
                  <T>
                    Expects about <Var>{formatBytes(memory)}</Var> of RAM
                  </T>
                </span>
              )}
              {gpuMemory === undefined ? null : (
                <span className="block">
                  <T>
                    Expects about <Var>{formatBytes(gpuMemory)}</Var> of GPU memory
                  </T>
                </span>
              )}
            </>
          )}
          {props.unified ? (
            <span className="block text-muted-foreground">
              <T>
                The GPU shares this computer's memory, so RAM and GPU memory come out of one pool.
              </T>
            </span>
          ) : null}
        </Fact>
        <Fact label={<T context="T3 Code test-launched the program">Tested</T>}>
          <TestedDetails environmentId={props.environmentId} listing={props.listing} />
        </Fact>
      </dl>
      <ProfileActions
        environmentId={props.environmentId}
        listing={props.listing}
        onChanged={props.onChanged}
        onDeleted={props.onDeleted}
        renderPreview={(listing) => <DraftPreview listing={listing} />}
      />
    </>
  );
}

/** Budgets read once per profile from the report; none from a server without budgets. */
function budgetOf(
  report: HostedProgramMemoryReport | null,
  profile: HostedProgramProfile,
): ProfileBudget | null {
  return report?.profiles.find((budget) => budget.profile === profile.id) ?? null;
}

function GpuSource(props: { readonly gpu: HostedProgramGpu }) {
  const { gpu } = props;
  if (gpu.integrated) {
    return <T>Integrated: its memory is system memory, counted there</T>;
  }
  switch (gpu.source) {
    case "nvidiaSmi":
      return <T>NVIDIA (nvidia-smi)</T>;
    case "drmFdinfo":
      return <T>Kernel (DRM fdinfo)</T>;
    case undefined:
      return <T>Can't be read: only system memory counts</T>;
  }
}

/** What T3 Code can't read of a GPU, and what that means for opening programs. */
function GpuUnreadable(props: {
  readonly reason: NonNullable<HostedProgramGpu["unreadable"]>;
  readonly driver: string;
}) {
  switch (props.reason) {
    case "nvidiaSmiFailed":
      return <T>nvidia-smi didn't answer, so only system memory counts.</T>;
    case "driverUnsupported":
      return (
        <T>
          T3 Code can't read <Var>{props.driver}</Var>'s memory, so only system memory counts.
        </T>
      );
    case "cardSizeUnknown":
      return (
        <T>
          <Var>{props.driver}</Var> doesn't report the card's memory size, so opening isn't checked
          against this card.
        </T>
      );
    case "cardUseUnknown":
      return (
        <T>
          <Var>{props.driver}</Var> doesn't report the card's total use, so opening isn't checked
          against this card.
        </T>
      );
  }
}

/** A size, with what is used of it where the driver says. */
function MemoryUse(props: HostedProgramGpuMemoryPart) {
  const total = formatBytes(props.totalBytes);
  const used = props.usedBytes === undefined ? null : formatBytes(props.usedBytes);
  return (
    <span className="text-muted-foreground tabular-nums">
      {used === null ? (
        total
      ) : (
        <T>
          <Var>{used}</Var> of <Var>{total}</Var> used
        </T>
      )}
    </span>
  );
}

/** What an integrated GPU draws on, on a unified machine whose driver says. */
function SharedMemory(props: Pick<HostedProgramGpu, "reserved" | "borrowable">) {
  return (
    <span className="flex flex-col gap-0.5 text-muted-foreground">
      <T>Integrated: shares the computer's memory</T>
      {props.reserved === undefined ? null : (
        <span className="flex flex-wrap gap-x-2">
          <T>Reserved for the GPU:</T>
          <MemoryUse {...props.reserved} />
        </span>
      )}
      {props.borrowable === undefined ? null : (
        <span className="flex flex-wrap gap-x-2">
          <T>Most RAM it may borrow:</T>
          <MemoryUse {...props.borrowable} />
        </span>
      )}
    </span>
  );
}

/** Each GPU opening a program is checked against, and what T3 Code can't read of it. */
function GpuMemory(props: { readonly report: HostedProgramMemoryReport }) {
  const { report } = props;
  const unified = unifiedMemory(report);
  return (
    <div className="mt-4 flex flex-col gap-2 text-sm">
      <h3 className="font-medium">
        <T context="heading, memory on graphics cards">GPU memory</T>
      </h3>
      {!report.budgets ? (
        <p className="text-muted-foreground">
          <T>
            This server has no heavy-run queue, so opening a program isn't checked against its
            memory.
          </T>
        </p>
      ) : null}
      {report.gpus.length === 0 ? (
        <p className="text-muted-foreground">
          <T>No GPU found: only system memory counts.</T>
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {report.gpus.map((gpu) => (
            <li key={gpu.name} className="flex flex-col gap-0.5">
              <span className="flex flex-wrap items-baseline gap-x-2">
                <span>{gpu.name}</span>
                {gpu.totalBytes === undefined ? null : (
                  <MemoryUse
                    totalBytes={gpu.totalBytes}
                    {...(gpu.usedBytes === undefined ? {} : { usedBytes: gpu.usedBytes })}
                  />
                )}
              </span>
              {unified && (gpu.reserved ?? gpu.borrowable) !== undefined ? (
                <SharedMemory {...gpu} />
              ) : (
                <span className="text-muted-foreground">
                  <GpuSource gpu={gpu} />
                </span>
              )}
              {gpu.unreadable === undefined ? null : (
                <span className="text-warning-foreground">
                  <GpuUnreadable reason={gpu.unreadable} driver={gpu.driver} />
                </span>
              )}
              {gpu.note === undefined ? null : (
                <span className="text-muted-foreground">
                  <T>
                    This GPU's driver doesn't say whether it's integrated, so T3 Code goes by its
                    own memory. With under 2 GB it counts as integrated, with more as a separate
                    card.
                  </T>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
