import { blenderUnsaved, quitFileOf } from "@t3tools/client-runtime/state/hosted-blender";
import type {
  HostedBlenderRole,
  HostedBlenderRunningState,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { InfoIcon, PowerIcon } from "lucide-react";
import { T, useGT, Var } from "gt-react";
import { useSyncExternalStore } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { formatBytes } from "~/lib/formatBytes";
import { useBlenderAgentsAllowed, useHostedBlenderSetupState } from "~/state/hostedBlender";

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
}

/**
 * Behind ⓘ: what the status row has no room for, and Quit. What it reads is watched only while it
 * is open, so the stream's figures never re-render a closed one.
 */
export function BlenderDetails(props: BlenderDetailsProps) {
  const gt = useGT();
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button variant="ghost" size="icon-xs" type="button" aria-label={gt`Blender details`} />
        }
      >
        <InfoIcon />
      </PopoverTrigger>
      <PopoverPopup aria-label={gt`Blender details`} align="end" width="sm">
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
        {gpuMemoryBytes === null ? null : (
          <span className="font-mono text-muted-foreground">
            {gt`GPU memory ${{ size: formatBytes(gpuMemoryBytes) }}`}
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
      </div>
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
            <T>Quit Blender</T>
          </Button>
        </div>
      ) : null}
    </div>
  );
}
