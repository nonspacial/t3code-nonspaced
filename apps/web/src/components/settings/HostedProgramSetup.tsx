import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { HostedProgramListing } from "@t3tools/contracts/hostedProgram";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { useThreadShell } from "~/state/entities";
import { hostedProgramEnvironment, useHostedProgramTestScreenshot } from "~/state/hostedProgram";
import { formatEnvironmentQueryError } from "~/state/query";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { formatFullTimestamp } from "~/timestampFormat";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { installOffer } from "./hostedProgramSetup.logic";
import { stackedThreadToast, toastManager } from "../ui/toast";

/** Opens a thread of the environment, as a link to it in chat would. */
function useOpenThread(environmentId: EnvironmentId) {
  const navigate = useNavigate();
  return (threadId: ThreadId) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
    });
}

/**
 * Starts a setup thread through `request` and opens it, or says why it couldn't; `starting` while
 * the server answers.
 */
function useStartSetupThread(environmentId: EnvironmentId) {
  const gt = useGT();
  const m = useMessages();
  const openThread = useOpenThread(environmentId);
  const [starting, setStarting] = useState(false);
  const start = async (
    request: () => Promise<AtomCommandResult<{ readonly threadId: ThreadId }, unknown>>,
  ) => {
    setStarting(true);
    const result = await request();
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
  return { starting, start };
}

/**
 * Install with agent for a profile whose program isn't on this server: T3 starts a setup thread
 * in its scratch project, or reopens the profile's own while it lasts.
 */
export function InstallWithAgent(props: {
  readonly environmentId: EnvironmentId;
  readonly listing: HostedProgramListing;
  /** Hosted programs is on: a setup thread's agent works through its program tools. */
  readonly hostingOn: boolean;
}) {
  const canStart = useAtomValue(
    hostedProgramEnvironment.installProgramWithAgent.permissionAtom(props.environmentId),
  );
  const install = useAtomCommand(hostedProgramEnvironment.installProgramWithAgent, {
    reportFailure: false,
  });
  const { starting, start } = useStartSetupThread(props.environmentId);
  const { profile } = props.listing;
  if (!canStart) return null;
  if (!props.hostingOn) {
    return (
      <p className="mx-6 mb-4 rounded-lg border p-3 text-sm">
        <T>
          <Var>{profile.name}</Var> isn't installed here. Turn on Hosted programs above, and an
          agent can install it in a new thread.
        </T>
      </p>
    );
  }
  return (
    <div className="mx-6 mb-4 flex flex-col gap-2 rounded-lg border p-3 text-sm">
      <p>
        <T>
          <Var>{profile.name}</Var> isn't installed here. An agent can install it in a new thread,
          asking for your password in a private card, never in chat, and asking you before it
          installs any other code. T3 Code checks again when the agent's turn ends.
        </T>
      </p>
      <div>
        <Button
          size="sm"
          disabled={starting}
          onClick={() =>
            void start(() =>
              install({ environmentId: props.environmentId, input: { profile: profile.id } }),
            )
          }
        >
          {starting ? <Spinner /> : null}
          {installOffer(props.listing) === "openThread" ? (
            <T>Open setup thread</T>
          ) : (
            <T>Install with agent</T>
          )}
        </Button>
      </div>
    </div>
  );
}

/**
 * Create with agent: the program's name and anything the agent should know. T3 starts a setup
 * thread that finds the program, writes its profile, tests it and reports with a screenshot.
 */
export function CreateWithAgentForm(props: {
  readonly environmentId: EnvironmentId;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const create = useAtomCommand(hostedProgramEnvironment.createWithAgent, {
    reportFailure: false,
  });
  const [name, setName] = useState("");
  const [notes, setNotes] = useState("");
  const { starting, start: startThread } = useStartSetupThread(props.environmentId);
  const start = () =>
    startThread(() =>
      create({
        environmentId: props.environmentId,
        input: { name: name.trim(), notes: notes.trim() },
      }),
    );
  return (
    <form
      className="flex flex-col gap-4 px-6 pb-6"
      onSubmit={(event) => {
        event.preventDefault();
        if (name.trim() !== "") void start();
      }}
    >
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="create-with-agent-name">
          <T context="the program's name">Program</T>
        </Label>
        <Input
          id="create-with-agent-name"
          value={name}
          maxLength={80}
          placeholder={gt`Krita`}
          onChange={(event) => setName(event.target.value)}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="create-with-agent-notes">
          <T>Notes for the agent</T>
        </Label>
        <Textarea
          id="create-with-agent-notes"
          value={notes}
          maxLength={2000}
          placeholder={gt`The Flatpak, or my launcher at ~/bin/krita`}
          onChange={(event) => setNotes(event.target.value)}
        />
      </div>
      <p className="text-muted-foreground text-xs">
        <T>
          The agent works in a new thread with your default model and mode. It writes the profile,
          test-launches the program, closes it and reports back with a screenshot. It proposes an
          existing MCP for the program and asks before installing any other code. Below Full access
          you confirm the profile here before it can test it.
        </T>
      </p>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" size="sm" onClick={props.onCancel}>
          <T>Cancel</T>
        </Button>
        <Button type="submit" size="sm" disabled={starting || name.trim() === ""}>
          {starting ? <Spinner /> : null}
          <T>Start setup thread</T>
        </Button>
      </div>
    </form>
  );
}

/** T3's tested mark: when, the thread whose program it was, and the screenshot it kept. */
export function TestedDetails(props: {
  readonly environmentId: EnvironmentId;
  readonly listing: HostedProgramListing;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const { tested, profile } = props.listing;
  const thread = useThreadShell(
    tested === undefined ? null : scopeThreadRef(props.environmentId, tested.threadId),
  );
  const openThread = useOpenThread(props.environmentId);
  const shot = useHostedProgramTestScreenshot(
    props.environmentId,
    tested?.screenshot === true ? profile.id : null,
  );
  if (tested === undefined) {
    return (
      <T>
        Not tested yet. T3 Code marks it tested once a launch of this version shows the window its
        profile names and answers a close.
      </T>
    );
  }
  const when = formatFullTimestamp(tested.at, timestampFormat);
  return (
    <div className="flex flex-col gap-2">
      <span>
        <T>
          Tested <Var>{when}</Var>: its window matched and it answered a close.
        </T>
      </span>
      <span>
        <Button size="xs" variant="link" onClick={() => openThread(tested.threadId)}>
          {thread?.title ?? gt`Open the thread that tested it`}
        </Button>
      </span>
      {shot === undefined || shot === null ? null : (
        <img
          src={`data:${shot.mimeType};base64,${shot.data}`}
          alt={gt`${{ program: profile.name }} as T3 Code tested it`}
          className="max-h-64 w-full rounded-md border object-contain"
        />
      )}
    </div>
  );
}
