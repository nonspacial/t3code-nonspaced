import {
  blenderUnsaved,
  otherPrograms,
  quitFileOf,
} from "@t3tools/client-runtime/state/hosted-program-environment";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  type HostedBlenderRole,
  type HostedBlenderRunningState,
} from "@t3tools/contracts/hostedBlender";
import { BLENDER_PROFILE_ID, type HostedProgram } from "@t3tools/contracts/hostedProgram";
import { useNavigate } from "@tanstack/react-router";
import { CopyCheckIcon, InfoIcon, PictureInPicture2Icon, PowerIcon } from "lucide-react";
import { T, useGT, Var } from "gt-react";
import { useSyncExternalStore } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { formatBytes } from "~/lib/formatBytes";
import { usePreviewMiniPlayerStore } from "~/previewMiniPlayerStore";
import {
  useHostedBlenderSetupState,
  useHostedProgramState,
  useProgramAgentsAllowed,
} from "~/state/hostedProgram";

import { useProgramRoleStore } from "./blenderRole";
import { fileName } from "./useQuitHostedBlender";

import type { StatsFeed } from "./streamStats";
import type { useQuitHostedBlender } from "./useQuitHostedBlender";

/** The program stays open at its own save prompt, after T3 asked it to close. */
export function WaitingAtPrompt(props: { readonly program: string }) {
  return (
    <T>
      <Var>{props.program}</Var> is waiting for you to save or discard.
    </T>
  );
}

/** Which copy the pane shows, once the thread has a working copy and a master. */
export interface ShownCopy {
  readonly shown: HostedBlenderRole;
  readonly masterPath: string;
}

interface BlenderDetailsProps {
  readonly threadRef: ScopedThreadRef;
  readonly state: HostedBlenderRunningState;
  readonly copy: ShownCopy | null;
  readonly feed: StatsFeed;
  readonly canQuit: boolean;
  readonly quit: ReturnType<typeof useQuitHostedBlender>;
  /** The program shown: Blender, or another of the thread's programs. */
  readonly program: HostedProgram;
  /** Copies the program's working copy back over `master`; absent where it can't. */
  readonly copyBack?: { readonly master: string; readonly run: () => void };
}

/**
 * Behind ⓘ: what the status row has no room for, and Quit. What it reads is watched only while it
 * is open, so the stream's figures never re-render a closed one.
 */
export function BlenderDetails(props: BlenderDetailsProps) {
  const gt = useGT();
  const blenderLabel = gt`Blender details`;
  const label =
    props.program.id === BLENDER_PROFILE_ID
      ? blenderLabel
      : gt`${{ program: props.program.name }} details`;
  return (
    <Popover>
      <PopoverTrigger
        render={<Button variant="ghost" size="icon-xs" type="button" aria-label={label} />}
      >
        <InfoIcon />
      </PopoverTrigger>
      <PopoverPopup aria-label={label} align="end" width="sm">
        <BlenderDetailsContent {...props} />
      </PopoverPopup>
    </Popover>
  );
}

function BlenderDetailsContent(props: BlenderDetailsProps) {
  const gt = useGT();
  const navigate = useNavigate();
  const memoryBytes = useSyncExternalStore(
    props.feed.subscribe,
    () => props.feed.get().server?.memoryBytes ?? null,
  );
  const gpuMemoryBytes = useSyncExternalStore(
    props.feed.subscribe,
    () => props.feed.get().server?.gpuMemoryBytes ?? null,
  );
  const softwareEncode = useSyncExternalStore(
    props.feed.subscribe,
    () => props.feed.get().server?.softwareEncode === true,
  );
  const blender = props.program.id === BLENDER_PROFILE_ID;
  const program = props.program.name;
  // Another program the thread runs, which the pane shows while this one floats.
  const thread = useHostedProgramState(props.threadRef);
  const other = [
    ...(thread?.status === "running" || thread?.status === "starting" ? [BLENDER_PROFILE_ID] : []),
    ...otherPrograms(thread).flatMap((entry) =>
      entry.status === "running" || entry.status === "starting" ? [entry.program.id] : [],
    ),
  ].find((id) => id !== props.program.id);
  const setup = useHostedBlenderSetupState(props.threadRef.environmentId)?.result;
  const gpu =
    setup?.status === "checked"
      ? setup.checks.find((check) => check.item === "gpu")?.status
      : undefined;
  const agentsAllowed = useProgramAgentsAllowed(props.threadRef.environmentId, props.program.id);
  const unsaved = blenderUnsaved(props.state);
  const file = quitFileOf(props.state);
  const path =
    file.kind === "workspace"
      ? file.relativePath
      : file.kind === "outside"
        ? file.path
        : blender
          ? gt`Untitled scene`
          : gt`Untitled`;
  return (
    <div className="flex flex-col gap-3 text-xs">
      <div className="flex flex-col gap-1">
        <p className="font-mono wrap-anywhere">{path}</p>
        <p className="text-muted-foreground">
          {props.copy === null ? (
            <T>Working on the original</T>
          ) : props.copy.shown === "master" ? (
            <T>The master, shared with the threads working on it</T>
          ) : (
            <T>
              Working copy of <Var>{props.copy.masterPath}</Var>
            </T>
          )}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {unsaved === "yes" ? (
          <Badge variant="warning">{gt`Unsaved changes`}</Badge>
        ) : unsaved === "no" ? (
          <Badge variant="success">{gt`Saved`}</Badge>
        ) : (
          <Badge variant="outline">{gt`Unsaved: can't tell`}</Badge>
        )}
        {props.state.waitingAtPrompt === undefined ? null : (
          <span className="text-warning-foreground">
            <WaitingAtPrompt program={props.state.waitingAtPrompt.program} />
          </span>
        )}
        {memoryBytes === null ? null : (
          <span className="font-mono text-muted-foreground">
            {gt`${{ program }} memory ${{ size: formatBytes(memoryBytes) }}`}
          </span>
        )}
        {gpuMemoryBytes === null ? null : (
          <span className="font-mono text-muted-foreground">
            {gt`GPU memory ${{ size: formatBytes(gpuMemoryBytes) }}`}
          </span>
        )}
        {gpu === "warning" || gpu === "missing" ? (
          <span className="text-warning-foreground">
            {gpu === "warning"
              ? gt`No GPU: ${{ program }} will be slow`
              : gt`No GPU access: ${{ program }} will be slow`}
          </span>
        ) : gpu === "ok" ? (
          <span className="text-muted-foreground">
            <T>Uses the GPU</T>
          </span>
        ) : null}
        {softwareEncode ? (
          <span className="text-warning-foreground">
            <T>Software encode: the GPU's encoder refused this stream, so the CPU encodes it</T>
          </span>
        ) : null}
      </div>
      {other === undefined ? null : (
        <div>
          {/* Keeps this program in view while the pane shows the other. */}
          <Button
            variant="outline"
            size="xs"
            onClick={() => {
              usePreviewMiniPlayerStore
                .getState()
                .open(props.threadRef, { kind: "blender", program: props.program.id });
              useProgramRoleStore.getState().setProgram(props.threadRef, other);
            }}
          >
            <PictureInPicture2Icon />
            <T>Watch in mini-player</T>
          </Button>
        </div>
      )}
      <div className="flex flex-col gap-1">
        <p>
          {agentsAllowed ? gt`Agents can use ${{ program }}` : gt`Agents can't use ${{ program }}`}
        </p>
        <p className="text-muted-foreground">
          {gt`Allow agents covers T3 Code's ${{ program }} tools. An MCP an agent wired up itself isn't covered.`}
        </p>
        <div>
          <Button
            variant="outline"
            size="xs"
            onClick={() =>
              void navigate({
                to: "/settings/hosted-programs",
                search: { machine: props.threadRef.environmentId },
              })
            }
          >
            <T>Change in Settings</T>
          </Button>
        </div>
      </div>
      {props.copyBack === undefined ? null : (
        <div>
          <Button variant="outline" size="xs" onClick={props.copyBack.run}>
            <CopyCheckIcon />
            {gt`Copy back to ${{ master: fileName(props.copyBack.master) }}`}
          </Button>
        </div>
      )}
      {props.canQuit ? (
        <div>
          <Button
            variant="outline"
            size="xs"
            disabled={props.quit.quitting}
            onClick={() => props.quit.request(props.state.dirty)}
          >
            <PowerIcon />
            {blender ? <T>Quit Blender</T> : gt`Quit ${{ program: props.program.name }}`}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
