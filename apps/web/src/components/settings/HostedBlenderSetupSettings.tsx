import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type HostedBlenderSetupCheck,
  type HostedBlenderSetupItem,
  type HostedBlenderSetupResult,
} from "@t3tools/contracts/hostedBlender";
import { BLENDER_PROFILE_ID } from "@t3tools/contracts/hostedProgram";
import {
  blenderHosting,
  blenderHostingPatch,
} from "@t3tools/client-runtime/state/hosted-program-environment";
import { resolvePastedPath } from "@t3tools/shared/path";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import { type ReactNode, useRef, useState } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import {
  hostedProgramEnvironment,
  useHostedBlenderSetupState,
  useHostedProgramProfiles,
} from "~/state/hostedProgram";
import { formatEnvironmentQueryError } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { AllowAgentsCutOff } from "./HostedProgramProfiles";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

type CheckedSetup = Extract<HostedBlenderSetupResult, { status: "checked" }>;

const canInstall = (result: CheckedSetup) =>
  result.checks.some(
    (check) =>
      check.status === "missing" ||
      check.status === "outdated" ||
      check.status === "unrecognized" ||
      // An encoder that failed its test encode, as on a busy GPU, is installed already.
      (check.status === "failed" && check.item !== "encoder"),
  );

/**
 * The hosted programs switch and what this server has for them, with how to install the rest.
 * T3 shows commands; it never runs them itself.
 */
export function HostedBlenderSetupSettings(props: {
  readonly environmentId: EnvironmentId;
  /** The server keeps `hostedPrograms`; one from before keeps Blender's old keys. */
  readonly servesHostedPrograms: boolean;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { enabled } = blenderHosting(settings, props.servesHostedPrograms);
  const canOperate = useAtomValue(
    hostedProgramEnvironment.checkSetup.permissionAtom(props.environmentId),
  );
  // Only switched-on hosted programs are checked, so the subscription waits for the switch.
  const state = useHostedBlenderSetupState(enabled ? props.environmentId : null);

  return (
    <>
      <SettingsRow
        {...setting("hosted-programs")}
        serverScoped
        // The old key, which every server sends, marks the row; a policy may lock either.
        settingKeys={["hostedBlenderEnabled"]}
        managedPaths={["hostedPrograms.enabled"]}
        description={gt`Let T3 Code run desktop programs on this server on a hidden display, one of each per thread, so you can watch and steer them in a pane beside the chat. Linux only. Programs on your own desktop are never touched.`}
        control={
          <ScopedSwitch
            settingKeys={["hostedBlenderEnabled"]}
            checked={enabled}
            // Switching on runs the setup check, so it needs what Check again needs; off never does.
            disabled={!enabled && !canOperate}
            onCheckedChange={(checked) =>
              updateSettings(
                blenderHostingPatch({ enabled: Boolean(checked) }, props.servesHostedPrograms),
              )
            }
            aria-label={gt`Hosted programs`}
          />
        }
      />
      {enabled ? <SetupStatus environmentId={props.environmentId} state={state} /> : null}
    </>
  );
}

/** Blender's own settings, while hosted programs are on: agents, its Timeline and its MCP. */
export function BlenderProgramSettings(props: {
  readonly environmentId: EnvironmentId;
  readonly servesHostedPrograms: boolean;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const hosting = blenderHosting(settings, props.servesHostedPrograms);
  // The same command as the pane's menu, gated the same way: it changes every running Blender.
  const canSetTimeline = useAtomValue(
    hostedProgramEnvironment.setTimeline.permissionAtom(props.environmentId),
  );
  const setTimeline = useAtomCommand(hostedProgramEnvironment.setTimeline);
  const state = useHostedBlenderSetupState(hosting.enabled ? props.environmentId : null);
  const blenderProfile = useHostedProgramProfiles(
    hosting.enabled ? props.environmentId : null,
  ).listings?.find((listing) => listing.profile.id === BLENDER_PROFILE_ID)?.profile;
  const result = state?.result ?? null;
  const ready = result?.status === "checked" && result.ready;
  const mcpFound =
    result?.status === "checked" &&
    result.checks.some((check) => check.item === "blenderMcp" && check.status === "ok");
  if (!hosting.enabled) return null;

  return (
    <SettingsSection id="blender" title={gt`Blender`}>
      <SettingsRow
        {...setting("hosted-blender-allow-agents")}
        serverScoped
        settingKeys={["hostedBlenderAllowAgents"]}
        managedPaths={[`hostedPrograms.programs.${BLENDER_PROFILE_ID}.allowAgents`]}
        description={
          ready && mcpFound ? (
            <>
              {gt`Agents may start this server's hosted Blenders, from their next session.`}{" "}
              {blenderProfile === undefined ? null : <AllowAgentsCutOff profile={blenderProfile} />}
            </>
          ) : (
            gt`Finish setup first, including the official Blender MCP server. Agents use it to work in hosted Blenders.`
          )
        }
        control={
          <ScopedSwitch
            settingKeys={["hostedBlenderAllowAgents"]}
            checked={hosting.allowAgents}
            // Turning it off is always allowed.
            disabled={!hosting.allowAgents && !(ready && mcpFound)}
            onCheckedChange={(checked) =>
              updateSettings(
                blenderHostingPatch({ allowAgents: Boolean(checked) }, props.servesHostedPrograms),
              )
            }
            aria-label={gt`Allow agents to start hosted Blenders`}
          />
        }
      />
      <SettingsRow
        {...setting("hosted-blender-timeline")}
        serverScoped
        // The pane's command writes it, so operating hosted Blender is what it takes.
        writeScope={AuthOrchestrationOperateScope}
        settingKeys={["hostedBlenderTimeline"]}
        managedPaths={[`hostedPrograms.extensions.${BLENDER_PROFILE_ID}.timeline`]}
        description={gt`Show Blender's Timeline under the 3D view in the Blender pane, for every hosted Blender on this server.`}
        control={
          <ScopedSwitch
            settingKeys={["hostedBlenderTimeline"]}
            checked={hosting.timeline}
            disabled={!canSetTimeline}
            onCheckedChange={(checked) =>
              void setTimeline({
                environmentId: props.environmentId,
                input: { shown: Boolean(checked) },
              })
            }
            aria-label={gt`Timeline in the Blender pane`}
          />
        }
      />
      <BlenderMcpPathRow
        mcpPath={hosting.mcpPath}
        onChange={(mcpPath) =>
          updateSettings(blenderHostingPatch({ mcpPath }, props.servesHostedPrograms))
        }
      />
    </SettingsSection>
  );
}

function SetupStatus(props: {
  readonly environmentId: EnvironmentId;
  readonly state: ReturnType<typeof useHostedBlenderSetupState>;
}) {
  const result = props.state?.result ?? null;
  if (result === null && props.state?.checking !== false) {
    return (
      <SettingsRow
        title={<T>Checking this server…</T>}
        description={
          <T>T3 Code looks for Blender, labwc, GStreamer and the GPU, and runs a test encode.</T>
        }
        control={<Spinner />}
      />
    );
  }
  if (result === null) {
    // Nobody allowed to run programs here has checked yet; watching never starts a check.
    return (
      <CheckAgainRow
        environmentId={props.environmentId}
        checking={false}
        title={<T>Not checked yet</T>}
        description={
          <T>Check this server for Blender, labwc, GStreamer and the GPU, with a test encode.</T>
        }
      />
    );
  }
  if (result.status === "unavailable") {
    return (
      <>
        <SettingsRow
          title={<T>Not available on this host</T>}
          description={<UnavailableReason result={result} />}
        />
        <CheckAgainRow environmentId={props.environmentId} checking={props.state!.checking} />
      </>
    );
  }
  return (
    <>
      {result.checks.map((check) => (
        <CheckRow key={check.item} check={check} capture={result.capture} />
      ))}
      <CheckAgainRow environmentId={props.environmentId} checking={props.state!.checking} />
      {canInstall(result) || props.state!.installThreadId !== null ? (
        <InstallRow
          environmentId={props.environmentId}
          result={result}
          installThreadId={props.state!.installThreadId}
        />
      ) : null}
    </>
  );
}

function UnavailableReason(props: {
  readonly result: Extract<HostedBlenderSetupResult, { status: "unavailable" }>;
}) {
  switch (props.result.reason) {
    case "platform":
      return <T>Hosted Blender needs a Linux server. 3D file previews still work on this one.</T>;
    case "distro":
      return (
        <T>
          <Var>{props.result.distro ?? ""}</Var> ships labwc and GStreamer too old for hosted
          Blender. Ubuntu 24.04, Debian 13, Fedora 43 and Arch work.
        </T>
      );
    case "sandboxedBlender":
      return (
        <T>
          Flatpak and Snap builds of Blender aren't supported yet. Install Blender from blender.org
          or your distro, or set its path in Settings › General › 3D previews, then check again.
        </T>
      );
  }
}

function CheckRow(props: {
  readonly check: HostedBlenderSetupCheck;
  readonly capture: CheckedSetup["capture"];
}) {
  const gt = useGT();
  const { check } = props;
  const names: Record<HostedBlenderSetupItem, string> = {
    helper: gt`Hidden display helper`,
    blender: "Blender",
    labwc: "labwc",
    gstreamer: "GStreamer",
    encoder: gt`H.264 encoder`,
    glupload: gt`GStreamer OpenGL upload (NVIDIA)`,
    gpu: gt`GPU`,
    blenderMcp: gt`Blender MCP server`,
  };
  return (
    <SettingsRow
      title={names[check.item]}
      description={<CheckDescription check={check} capture={props.capture} />}
      control={<CheckBadge check={check} />}
    />
  );
}

function CheckBadge(props: { readonly check: HostedBlenderSetupCheck }) {
  switch (props.check.status) {
    case "ok":
      return (
        <Badge variant="success">
          <T>Found</T>
        </Badge>
      );
    case "missing":
      return (
        <Badge variant={props.check.item === "blenderMcp" ? "warning" : "error"}>
          <T>Missing</T>
        </Badge>
      );
    case "outdated":
      return (
        <Badge variant="error">
          <T>Too old</T>
        </Badge>
      );
    case "warning":
      return (
        <Badge variant="warning">
          <T>Slow</T>
        </Badge>
      );
    case "unrecognized":
      return (
        <Badge variant="warning">
          <T>Not Blender Lab's</T>
        </Badge>
      );
    case "failed":
      return (
        <Badge variant="warning">
          {props.check.item === "encoder" ? (
            <T context="the setup check's one-second test encode">Test failed</T>
          ) : (
            <T>Didn't start</T>
          )}
        </Badge>
      );
  }
}

function CheckDescription(props: {
  readonly check: HostedBlenderSetupCheck;
  readonly capture: CheckedSetup["capture"];
}) {
  const { check } = props;
  const found = check.found ?? "";
  switch (check.item) {
    case "helper":
      return check.status === "ok" ? (
        <T>Runs hosted programs on the hidden display and streams them.</T>
      ) : (
        <T>T3 Code's own helper is missing from this install. Update or reinstall T3 Code.</T>
      );
    case "blender":
      return check.status === "ok" ? (
        <T>
          Version <Var>{found}</Var>.
        </T>
      ) : check.status === "outdated" ? (
        <T>
          Version <Var>{found}</Var>. Hosted Blender needs Blender 4.5 or later.
        </T>
      ) : (
        <T>Install Blender 4.5 or later, or set its path in Settings › General › 3D previews.</T>
      );
    case "labwc":
      return check.status !== "ok" ? (
        <T>The compositor behind the hidden display.</T>
      ) : props.capture === "wlr-screencopy" ? (
        <T>
          Version <Var>{found}</Var>, captured with wlr-screencopy. labwc 0.9 or later captures the
          program's window alone.
        </T>
      ) : (
        <T>
          Version <Var>{found}</Var>.
        </T>
      );
    case "gstreamer":
      return check.status === "ok" ? (
        <T>
          Version <Var>{found}</Var>.
        </T>
      ) : check.status === "outdated" ? (
        <T>
          Version <Var>{found}</Var>. Hosted programs need GStreamer 1.24 or later.
        </T>
      ) : (
        <T>GStreamer 1.24 or later encodes the stream.</T>
      );
    case "encoder":
      return check.status === "ok" ? (
        <T>
          The one-second test encode used <Var>{found}</Var>.
        </T>
      ) : check.status === "failed" ? (
        <T>
          An H.264 encoder is installed, but none passed the one-second test encode. If the GPU was
          busy, check again.
        </T>
      ) : (
        <T>
          No H.264 encoder passed the test encode. Install GStreamer's plugins: one of nvh264enc,
          vah264enc, x264enc or openh264enc.
        </T>
      );
    case "glupload":
      return check.status === "ok" ? (
        <T>NVIDIA's encoder reads each program's frames straight from the GPU.</T>
      ) : (
        <T>NVIDIA's encoder needs GStreamer's OpenGL plugin.</T>
      );
    case "gpu":
      return check.status === "ok" ? (
        <T>Hosted programs draw with the GPU.</T>
      ) : check.status === "missing" ? (
        <T>
          This server has a GPU, but T3 Code can't open it. Add your user to the render and video
          groups. Until then, hosted programs will be slow.
        </T>
      ) : (
        <T>No GPU found. Hosted programs still work, but slowly.</T>
      );
    case "blenderMcp":
      return check.status === "ok" ? (
        <T>
          <Var>{found}</Var>
        </T>
      ) : check.status === "unrecognized" ? (
        <T>
          <Var>{found}</Var> is a different project with the same name, not the Blender Lab MCP.
          Install the official one, or set its path below.
        </T>
      ) : check.status === "failed" ? (
        <T>
          <Var>{found}</Var> didn't answer when T3 Code started it, so agents get no Blender tools.
          Reinstall it, then check again.
        </T>
      ) : (
        <T>Agents need the official Blender Lab MCP server. The pane works without it.</T>
      );
  }
}

function CheckAgainRow(props: {
  readonly environmentId: EnvironmentId;
  readonly checking: boolean;
  /** A row that says something besides offering the button, shown even without permission. */
  readonly title?: ReactNode;
  readonly description?: ReactNode;
}) {
  const m = useMessages();
  const gt = useGT();
  const canCheck = useAtomValue(
    hostedProgramEnvironment.checkSetup.permissionAtom(props.environmentId),
  );
  const check = useAtomCommand(hostedProgramEnvironment.checkSetup, { reportFailure: false });
  if (!canCheck && props.title === undefined) return null;
  const run = async () => {
    const result = await check({ environmentId: props.environmentId, input: {} });
    if (result._tag === "Failure") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Couldn't check hosted Blender's setup`,
          description: formatEnvironmentQueryError(result.cause, m),
        }),
      );
    }
  };
  return (
    <SettingsRow
      title={props.title ?? <T>Check again</T>}
      description={
        props.description ?? (
          <T>The result is kept until you check again, such as after installing something.</T>
        )
      }
      control={
        canCheck ? (
          <Button variant="outline" size="sm" disabled={props.checking} onClick={() => void run()}>
            {props.checking ? <Spinner /> : null}
            <T>Check again</T>
          </Button>
        ) : null
      }
    />
  );
}

function InstallRow(props: {
  readonly environmentId: EnvironmentId;
  readonly result: CheckedSetup;
  readonly installThreadId: ThreadId | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const [showCommands, setShowCommands] = useState(false);
  const canInstall = useAtomValue(
    hostedProgramEnvironment.installWithAgent.permissionAtom(props.environmentId),
  );
  const install = useAtomCommand(hostedProgramEnvironment.installWithAgent, {
    reportFailure: false,
  });
  const [starting, setStarting] = useState(false);
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const commands = props.result.commands.join("\n");

  const openThread = (threadId: ThreadId) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(props.environmentId, threadId)),
    });
  const startInstall = async () => {
    setStarting(true);
    const result = await install({ environmentId: props.environmentId, input: {} });
    setStarting(false);
    if (result._tag === "Success") return openThread(result.value.threadId);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Couldn't start the setup thread`,
        description: formatEnvironmentQueryError(result.cause, m),
      }),
    );
  };

  return (
    <SettingsRow
      title={
        props.installThreadId === null ? (
          <T>Install what's missing</T>
        ) : (
          <T>An agent is installing what's missing</T>
        )
      }
      description={
        props.installThreadId === null ? (
          <T>
            An agent can install it in a new thread, asking for your password in a private card,
            never in chat. Or run the commands yourself. T3 Code never installs system packages
            itself.
          </T>
        ) : (
          <T>T3 Code checks again when the agent finishes.</T>
        )
      }
      control={
        <div className="flex flex-wrap justify-end gap-2">
          {props.installThreadId !== null ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => props.installThreadId && openThread(props.installThreadId)}
            >
              <T>Open thread</T>
            </Button>
          ) : canInstall ? (
            <Button size="sm" disabled={starting} onClick={() => void startInstall()}>
              {starting ? <Spinner /> : null}
              <T>Install with an agent</T>
            </Button>
          ) : null}
          {commands !== "" ? (
            <Button variant="outline" size="sm" onClick={() => setShowCommands((shown) => !shown)}>
              {showCommands ? <T>Hide the commands</T> : <T>Show me the commands</T>}
            </Button>
          ) : null}
        </div>
      }
    >
      {showCommands ? (
        <div className="mt-3 flex flex-col gap-2">
          <pre
            aria-label={gt`Install commands`}
            className="max-h-64 overflow-auto rounded-md bg-muted p-3 font-mono text-xs whitespace-pre-wrap break-all"
          >
            {commands}
          </pre>
          <div className="flex justify-end">
            <Button variant="outline" size="sm" onClick={() => copyToClipboard(commands)}>
              {isCopied ? <T>Copied</T> : <T>Copy commands</T>}
            </Button>
          </div>
        </div>
      ) : null}
    </SettingsRow>
  );
}

/** The official `blender-mcp`; empty finds it on PATH and in `~/.local/bin`. */
function BlenderMcpPathRow(props: {
  readonly mcpPath: string;
  readonly onChange: (mcpPath: string) => void;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const mixed = useScopedSettingsMixed(["blenderMcpPath"]);
  const edited = useRef(false);
  const draft = useRef("");
  return (
    <SettingsRow
      {...setting("blender-mcp-path")}
      serverScoped
      settingKeys={["blenderMcpPath"]}
      managedPaths={[`hostedPrograms.programs.${BLENDER_PROFILE_ID}.mcpPath`]}
      description={gt`The official Blender Lab MCP server, such as ~/.local/bin/blender-mcp. Leave empty to find it on PATH or in ~/.local/bin. Check again after changing it.`}
      resetAction={
        mixed || props.mcpPath !== "" ? (
          <SettingResetButton
            ariaLabel={gt`Reset Blender MCP path to default`}
            onClick={() => props.onChange("")}
          />
        ) : null
      }
      control={
        <Input
          key={`${mixed}:${props.mcpPath}`}
          aria-label={gt`Blender MCP path`}
          autoCapitalize="none"
          spellCheck={false}
          placeholder={mixed ? gt`Mixed` : gt`Find automatically`}
          defaultValue={mixed ? "" : props.mcpPath}
          onFocus={(event) => {
            draft.current = event.target.value;
          }}
          onChange={(event) => {
            edited.current = true;
            draft.current = resolvePastedPath(draft.current, event.target.value);
            event.target.value = draft.current;
          }}
          onBlur={(event) => {
            const value = event.target.value.trim();
            if (edited.current && (mixed || value !== props.mcpPath)) props.onChange(value);
            edited.current = false;
          }}
        />
      }
    />
  );
}
