import {
  blenderUnsaved,
  programIdOf,
  quitFileOf,
  threadPrograms,
} from "@t3tools/client-runtime/state/hosted-blender";
import {
  BLENDER_PROFILE_ID,
  type HostedBlenderRole,
  type HostedBlenderRunningState,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { InfoIcon, PictureInPicture2Icon, PowerIcon } from "lucide-react";
import { T, useGT, Var } from "gt-react";
import { useSyncExternalStore } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { formatBytes } from "~/lib/formatBytes";
import { usePreviewMiniPlayerStore } from "~/previewMiniPlayerStore";
import {
  useBlenderAgentsAllowed,
  useHostedBlenderSetupState,
  useHostedBlenderState,
} from "~/state/hostedBlender";

import { useBlenderRoleStore } from "./blenderRole";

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
  readonly program: { readonly id: string; readonly name: string };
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
  const softwareEncode = useSyncExternalStore(
    props.feed.subscribe,
    () => props.feed.get().server?.softwareEncode === true,
  );
  const blender = props.program.id === BLENDER_PROFILE_ID;
  // Another program the thread runs, which the pane shows while this one floats.
  const other = threadPrograms(useHostedBlenderState(props.threadRef))
    .map(programIdOf)
    .find((id) => id !== props.program.id);
  const setup = useHostedBlenderSetupState(props.threadRef.environmentId)?.result;
  const gpu =
    setup?.status === "checked"
      ? setup.checks.find((check) => check.item === "gpu")?.status
      : undefined;
  const agentsAllowed = useBlenderAgentsAllowed(props.threadRef.environmentId);
  const unsaved = blenderUnsaved(props.state);
  const file = quitFileOf(props.state);
  const path =
    file.kind === "workspace"
      ? file.relativePath
      : file.kind === "outside"
        ? file.path
        : gt`Untitled scene`;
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
            {gt`Blender memory ${{ size: formatBytes(memoryBytes) }}`}
          </span>
        )}
        {gpu === "warning" || gpu === "missing" ? (
          <span className="text-warning-foreground">
            {gpu === "warning" ? (
              <T>No GPU: Blender will be slow</T>
            ) : (
              <T>No GPU access: Blender will be slow</T>
            )}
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
              useBlenderRoleStore.getState().setProgram(props.threadRef, other);
            }}
          >
            <PictureInPicture2Icon />
            <T>Watch in mini-player</T>
          </Button>
        </div>
      )}
      <div className="flex flex-col gap-1">
        <p>{agentsAllowed ? <T>Agents can use Blender</T> : <T>Agents can't use Blender</T>}</p>
        <p className="text-muted-foreground">
          <T>
            Allow agents covers T3 Code's Blender tools. An MCP an agent wired up itself isn't
            covered.
          </T>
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
