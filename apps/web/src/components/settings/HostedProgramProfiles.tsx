import {
  BLENDER_PROFILE_ID,
  type EnvironmentId,
  type HostedBlenderRunningList,
  type HostedBlenderSetupState,
  type HostedProgramProfile,
} from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { T, useGT, Var } from "gt-react";
import { AppWindowIcon, MicIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { formatBytes } from "~/lib/formatBytes";
import {
  useHostedBlenderSetupState,
  useHostedProgramProfiles,
  useRunningHostedBlenders,
} from "~/state/hostedBlender";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Sheet, SheetDescription, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useScopedSettings } from "./useScopedSettings";

type Settings = UnifiedSettings;

/** What a program's command line shows: an argument with a space is quoted, as a shell would. */
const commandLine = (argv: ReadonlyArray<string>) =>
  argv.map((arg) => (/[\s"']/.test(arg) ? `"${arg.replaceAll('"', '\\"')}"` : arg)).join(" ");

const environmentLine = (env: Readonly<Record<string, string>> | undefined) =>
  Object.entries(env ?? {}).map(([key, value]) => `${key}=${value}`);

/** The launch argv as it runs here: a program path set in Settings replaces the one found. */
const launchCommand = (profile: HostedProgramProfile, settings: Settings) => {
  const program =
    profile.id === BLENDER_PROFILE_ID && settings.blenderPath !== ""
      ? settings.blenderPath
      : profile.launch.command[0];
  return [program, ...profile.launch.command.slice(1), ...(profile.hook?.plugin.arguments ?? [])];
};

const mcpCommand = (profile: HostedProgramProfile, settings: Settings) => {
  if (profile.mcp === undefined) return null;
  const override = settings.hostedPrograms.programs[profile.id]?.mcpPath ?? "";
  const [program, ...args] = profile.mcp.command;
  return [
    ...environmentLine(profile.mcp.env),
    commandLine([override === "" ? program : override, ...args]),
  ].join(" ");
};

const agentsAllowed = (profile: HostedProgramProfile, settings: Settings) =>
  settings.hostedPrograms.enabled &&
  settings.hostedPrograms.programs[profile.id]?.allowAgents === true;

/** Only Blender has a setup check; for it, whether the check found a Blender new enough. */
const installedState = (profile: HostedProgramProfile, setup: HostedBlenderSetupState | null) => {
  if (profile.id !== BLENDER_PROFILE_ID || setup?.result?.status !== "checked") return null;
  return setup.result.checks.find((check) => check.item === "blender")?.status ?? null;
};

const runningMemory = (running: HostedBlenderRunningList) => {
  const known = running.flatMap((program) =>
    program.memoryBytes === null ? [] : [program.memoryBytes],
  );
  return known.length === 0 ? null : known.reduce((sum, bytes) => sum + bytes, 0);
};

/** Every profile the environment can host, as a table whose rows open their details. */
export function HostedProgramProfiles(props: {
  readonly environmentId: EnvironmentId | null;
  readonly servesHostedPrograms: boolean;
}) {
  const gt = useGT();
  const settings = useScopedSettings();
  const profiles = useHostedProgramProfiles(
    props.servesHostedPrograms ? props.environmentId : null,
  );
  const hostingOn = settings.hostedPrograms.enabled;
  // Only switched-on hosted programs are checked, as the setup rows above wait for the switch.
  const setup = useHostedBlenderSetupState(hostingOn ? props.environmentId : null);
  const running = useRunningHostedBlenders(props.environmentId) ?? [];
  const [shownId, setShownId] = useState<string | null>(null);
  const shown = profiles?.find((profile) => profile.id === shownId) ?? null;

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
  if (profiles === null) return null;

  return (
    <SettingsSection id="hosted-program-profiles" title={gt`Profiles`} variant="plain">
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
            {profiles.map((profile) => {
              const own = profile.id === BLENDER_PROFILE_ID ? running : [];
              return (
                <ProfileRow
                  key={profile.id}
                  profile={profile}
                  installed={installedState(profile, setup)}
                  agents={agentsAllowed(profile, settings)}
                  running={own.length > 0}
                  memory={runningMemory(own)}
                  onOpen={() => setShownId(profile.id)}
                />
              );
            })}
          </TableBody>
        </Table>
      </div>
      <Sheet open={shown !== null} onOpenChange={(open) => !open && setShownId(null)}>
        {/* Settings is itself a dialog: its drawer goes on the dialogs' layer, above it. */}
        <SheetPopup side="right" layer="dialog">
          {shown === null ? null : <ProfileDetails profile={shown} settings={settings} />}
        </SheetPopup>
      </Sheet>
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
  readonly installed: ReturnType<typeof installedState>;
  readonly agents: boolean;
  readonly running: boolean;
  readonly memory: number | null;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const { profile } = props;
  const expected = profile.resources?.expectedMemory;
  return (
    <TableRow className="cursor-pointer" onClick={props.onOpen}>
      <TableCell>
        <div className="flex items-center gap-2">
          <AppWindowIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <Button size="xs" variant="link" onClick={props.onOpen}>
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
        {profile.origin === "shipped" || profile.confirmed !== undefined ? (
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
        <T context="the program has not been tested">Not yet</T>
      </TableCell>
      <TableCell>
        <span className="flex items-center gap-1">
          {profile.mcp === undefined ? (
            <T>Program tools only</T>
          ) : (
            <span className="font-mono">{`${profile.id}-hosted`}</span>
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
          {props.memory !== null ? (
            formatBytes(props.memory)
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

function Fact(props: { readonly label: ReactNode; readonly children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{props.label}</dt>
      <dd className="min-w-0">{props.children}</dd>
    </>
  );
}

/** Exactly what the profile runs and how T3 Code treats it, read from the profile. */
function ProfileDetails(props: {
  readonly profile: HostedProgramProfile;
  readonly settings: Settings;
}) {
  const { profile, settings } = props;
  const env = environmentLine(profile.launch.env);
  const mcp = mcpCommand(profile, settings);
  const memory = profile.resources?.expectedMemory;
  const gpuMemory = profile.resources?.expectedGpuMemory;
  return (
    <>
      <SheetHeader>
        <SheetTitle>{profile.name}</SheetTitle>
        <SheetDescription>
          <OriginLabel origin={profile.origin} />
        </SheetDescription>
      </SheetHeader>
      <dl className="grid grid-cols-[8rem_minmax(0,1fr)] gap-x-3 gap-y-3 overflow-y-auto px-6 pb-6 text-sm">
        <Fact label={<T>Command</T>}>
          <code className="block font-mono text-xs break-all">
            {commandLine(launchCommand(profile, settings))}
          </code>
        </Fact>
        <Fact label={<T context="environment variables">Environment</T>}>
          {env.length === 0 ? (
            <T>Nothing added</T>
          ) : (
            env.map((line) => (
              <code key={line} className="block font-mono text-xs break-all">
                {line}
              </code>
            ))
          )}
        </Fact>
        <Fact label="MCP">
          {mcp === null ? (
            <T>None registered</T>
          ) : (
            <code className="block font-mono text-xs break-all">{mcp}</code>
          )}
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
            <T context="audio is switched off">Off</T>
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
        <Fact label={<T>Recovery</T>}>{profile.recovery.note}</Fact>
        <Fact label={<T context="computer memory (RAM)">Memory</T>}>
          {memory === undefined && gpuMemory === undefined ? (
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
        </Fact>
        <Fact label={<T context="T3 Code test-launched the program">Tested</T>}>
          <T>Not tested yet</T>
        </Fact>
      </dl>
    </>
  );
}
