import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { createCanvasFrameSink } from "@t3tools/client-runtime/device/frame";
import {
  detectKeymap,
  HOSTED_BLENDER_KEYBOARD_LAYOUTS,
  type HostedBlenderKeyboardLayout,
  type HostedBlenderScrollPreference,
  keymapForLayout,
} from "@t3tools/client-runtime/hosted-blender/input";
import {
  createHostedBlenderStreamClient,
  refusedStreamRetry,
  unreachableRetryDelay,
  type HostedBlenderControl,
  type HostedBlenderStreamClient,
  type HostedBlenderStreamStatus,
  VIEW_ONLY,
} from "@t3tools/client-runtime/hosted-blender/stream";
import {
  AuthOrchestrationReadScope,
  BLENDER_PROFILE_ID,
  type EnvironmentId,
  type HostedBlenderKeptCopy,
  type HostedBlenderMasterState,
  type HostedBlenderRequirement,
  type HostedBlenderRunningState,
  type ProjectId,
  type HostedBlenderThreadState,
  type HostedProgram,
  type HostedProgramProfileId,
  type HostedProgramState,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { shownCopyTarget, streamAccessState } from "@t3tools/client-runtime/state/hosted-programs";
import {
  BLENDER_NAME,
  blenderUnsaved,
  blendFileName,
  type ProgramUnsaved,
  blenderTimelineShown,
  programOfThread,
  quitFileOf,
  servesHostedPrograms,
  stillSavingText,
} from "@t3tools/client-runtime/state/hosted-program-environment";
import { useNavigate } from "@tanstack/react-router";
import { useEnvironmentScopeDenied } from "~/state/session";
import * as Schema from "effect/Schema";
import { CameraIcon, HandIcon, LockIcon, MaximizeIcon, MoreVertical } from "lucide-react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
  use,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Button } from "~/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "~/components/ui/empty";
import {
  Menu,
  MenuCheckboxItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "~/components/ui/menu";
import { Spinner } from "~/components/ui/spinner";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import type { ComposerThreadTarget } from "~/composerDraftStore";
import { isElectron } from "~/env";
import { getLocalStorageItem, useLocalStorage } from "~/hooks/useLocalStorage";
import { resolveShortcutCommand } from "~/keybindings";
import { getKeyboardLayoutMap } from "~/keyboardLayout";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { formatBytes } from "~/lib/formatBytes";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import {
  hostedProgramEnvironment,
  refreshHostedBlenderStreamAccess,
  useHostedBlenderMasterState,
  useHostedBlenderSetupState,
  useHostedProgramState,
  useHostedBlenderStreamAccess,
} from "~/state/hostedProgram";
import { formatEnvironmentQueryError } from "~/state/query";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { useRightPanelStore } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";

import { useServerConfigs } from "~/state/entities";

import { useCopyBack } from "./useCopyBack";

import { HiddenThreadContext } from "../chat/backgroundThread";

import { useBlenderAnnotation } from "../blender/BlenderAnnotationEditor";
import {
  DesktopUncheckedNotice,
  MasterCard,
  ReloadBlockedNotice,
  ReloadedNotice,
} from "../blender/BlenderMaster";
import { useOpenAnyway } from "../blender/OpenAnyway";
import { useProgramRoleStore } from "../blender/blenderRole";
import {
  attachBlenderInput,
  type BlenderInput,
  type TakePress,
  type TakeScroll,
  wheelScroll,
} from "../blender/blenderInput";
import { BlenderDetails, type ShownCopy, WaitingAtPrompt } from "../blender/BlenderDetails";
import { HeldCopiesNotice } from "../blender/HeldCopiesNotice";
import { createStatsFeed, type StatsFeed, type StatsUpdate } from "../blender/streamStats";
import { reloadKey, selectionKey, useKeptCopySelection } from "../blender/keptCopies";
import { fileName, useQuitHostedBlender } from "../blender/useQuitHostedBlender";

// Per device: the keyboard and mouse belong to the device, not the account.
const KEYBOARD_LAYOUT_KEY = "t3code:hosted-blender:keyboard-layout";
const SCROLLING_KEY = "t3code:hosted-blender:scrolling";
const KeyboardLayoutSetting = Schema.Literals(["auto", ...HOSTED_BLENDER_KEYBOARD_LAYOUTS]);
type KeyboardLayoutSetting = typeof KeyboardLayoutSetting.Type;
const ScrollingSetting = Schema.Literals(["auto", "wheel", "trackpad"]);

const readSetting = <T,>(key: string, schema: Schema.Codec<T, T>, fallback: T): T => {
  try {
    return getLocalStorageItem(key, schema) ?? fallback;
  } catch {
    return fallback;
  }
};

/** The device's layout, or the one the browser reports, falling back to US. */
const currentKeymap = () => {
  const setting = readSetting(KEYBOARD_LAYOUT_KEY, KeyboardLayoutSetting, "auto");
  if (setting !== "auto") return keymapForLayout(setting);
  return detectKeymap(getKeyboardLayoutMap()) ?? keymapForLayout("us");
};

const isPlainShiftF6 = (event: KeyboardEvent) =>
  event.code === "F6" && event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey;

/** T3's focus shortcuts leave Blender; Shift+F6 is Blender's own, so it goes there. */
const leavesBlender = (event: KeyboardEvent) => {
  if (event.type !== "keydown" || isPlainShiftF6(event)) return false;
  const command = resolveShortcutCommand(event, appAtomRegistry.get(primaryServerKeybindingsAtom));
  return command === "workspace.focusNext" || command === "workspace.focusPrevious";
};

interface BlenderStreamHandle {
  readonly takeControl: (takeOver: boolean) => void;
  readonly fullscreen: () => void;
  readonly focus: () => void;
}

const canUseFullscreen = () =>
  !isElectron && typeof document !== "undefined" && document.fullscreenEnabled;

/** The thread's hosted Blender, live; clicking it takes control. Closing the pane leaves Blender running. */
interface BlenderPanelProps {
  readonly threadRef: ScopedThreadRef;
  readonly visible: boolean;
  /** Where Screenshot & annotate puts what it captures. */
  readonly composerTarget: ComposerThreadTarget;
  readonly projectId?: ProjectId | undefined;
  /** Which of the thread's programs, by profile; Blender's by default. */
  readonly program?: HostedProgramProfileId | undefined;
}

/**
 * The thread's working Blender, or, once the thread has a master, whichever of the two the
 * Programs rail's copies menu chose. Another program the thread runs shows on its own.
 */
export function ProgramPanel(props: BlenderPanelProps) {
  const thread = useHostedProgramState(props.threadRef);
  // Asked above whichever program shows, until it is answered.
  const heldBehind = thread !== null && "heldBehind" in thread ? thread.heldBehind : undefined;
  if (heldBehind === undefined) return <ShownProgram {...props} thread={thread} />;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <HeldCopiesNotice threadRef={props.threadRef} behind={heldBehind} />
      <div className="min-h-0 flex-1">
        <ShownProgram {...props} thread={thread} />
      </div>
    </div>
  );
}

function ShownProgram(
  props: BlenderPanelProps & { readonly thread: HostedBlenderThreadState | null },
) {
  const thread = props.thread;
  if (props.program === undefined || props.program === BLENDER_PROFILE_ID) {
    return <BlenderSide {...props} working={thread} />;
  }
  const other = programOfThread(thread, props.program);
  if (other === null) return <StateCard title={<T>Nothing running</T>} />;
  switch (other.status) {
    case "starting":
    case "running":
      return (
        <RunningBlender
          {...props}
          state={other}
          copy={programCopy(thread, other)}
          shownProgram={other.program}
        />
      );
    case "closed":
    case "crashed":
      return <ProgramReopenCard threadRef={props.threadRef} state={other} />;
    case "failed":
      return (
        <ProgramFailedCard
          threadRef={props.threadRef}
          program={other.program}
          lastOutput={other.lastOutput}
        />
      );
  }
}

/** The thread's working copy, when another program has it open: that program has no master. */
const programCopy = (
  thread: HostedBlenderThreadState | null,
  state: Extract<HostedProgramState, { readonly relativePath: string }>,
): ShownCopy | null => {
  const target = shownCopyTarget(thread, state.program.id, state.relativePath);
  return target === undefined ? null : { shown: "working", masterPath: target.master };
};

function BlenderSide(
  props: BlenderPanelProps & { readonly working: HostedBlenderThreadState | null },
) {
  const working = props.working;
  const master = useHostedBlenderMasterState(props.threadRef);
  // A link to the master's file picks the Master side, so the choice lives outside the pane.
  const role = useProgramRoleStore(
    (store) => store.roles[scopedThreadKey(props.threadRef)] ?? "working",
  );
  const copy: ShownCopy | null =
    master !== null && master.status !== "none"
      ? { shown: role, masterPath: master.relativePath }
      : null;
  const shown = copy?.shown ?? "working";
  const shownState = shown === "master" ? master : working;
  const running = shownState?.status === "running" || shownState?.status === "starting";
  const card =
    shown === "working" ? (
      <WorkingBlender {...props} state={working} copy={copy} />
    ) : master?.status === "running" || master?.status === "starting" ? (
      <RunningBlender
        {...props}
        state={master}
        copy={copy}
        master
        notice={master.desktopUnchecked === true ? <DesktopUncheckedNotice /> : null}
      />
    ) : master?.status === "closed" || master?.status === "crashed" ? (
      <ReopenCard threadRef={props.threadRef} state={master} master />
    ) : master?.status === "notOpen" || master?.status === "failed" ? (
      <MasterCard threadRef={props.threadRef} state={master} />
    ) : (
      <StateCard title={<Spinner />} />
    );
  // A running Blender has the full row; a card gets the same row's program, copy and file.
  return running ? (
    card
  ) : (
    <div className="flex h-full min-h-0 flex-col">
      <StatusRow program={BLENDER_NAME}>
        <StatusRowLead
          program={BLENDER_NAME}
          copy={copy}
          file={shown === "master" && copy !== null ? fileName(copy.masterPath) : null}
          unsaved="no"
        />
      </StatusRow>
      <div className="min-h-0 flex-1">{card}</div>
    </div>
  );
}

function WorkingBlender(
  props: BlenderPanelProps & {
    readonly state: HostedBlenderThreadState | null;
    readonly copy: ShownCopy | null;
  },
) {
  const state = props.state;
  if (state === null) return <StateCard title={<Spinner />} />;
  switch (state.status) {
    case "unavailable":
      return (
        <StateCard
          title={<T>Not available on this host</T>}
          description={<UnavailableReason reason={state.reason ?? "platform"} />}
          action={<OpenBlenderSettings environmentId={props.threadRef.environmentId} />}
        />
      );
    case "notSetUp":
      return (
        <StateCard
          title={<T>Setup needed</T>}
          description={
            <MissingRequirements
              missing={state.missing}
              environmentId={props.threadRef.environmentId}
            />
          }
          action={
            <>
              {state.missing.includes("enabled") ? null : (
                <CheckSetupAgain environmentId={props.threadRef.environmentId} />
              )}
              <OpenBlenderSettings environmentId={props.threadRef.environmentId} />
            </>
          }
        />
      );
    case "stopped":
      return (
        <StateCard
          title={<T>Nothing running</T>}
          description={
            <T>
              Use + at the foot of the rail to open a program, or open a .blend file in the file
              preview and choose Open in hosted Blender.
            </T>
          }
          action={
            props.projectId === undefined ? null : (
              <Button
                variant="outline"
                size="sm"
                onClick={() => useRightPanelStore.getState().open(props.threadRef, "files")}
              >
                <T>Open Files</T>
              </Button>
            )
          }
        />
      );
    case "failed":
      return (
        <StateCard
          title={<T>Blender didn't start</T>}
          description={
            <T>
              Blender couldn't open the file on the hidden display. Check that Blender opens it and
              that GStreamer has an H.264 encoder, then open it in hosted Blender again.
            </T>
          }
        />
      );
    case "closed":
    case "crashed":
      return <ReopenCard threadRef={props.threadRef} state={state} />;
    case "starting":
    case "running":
      return <RunningBlender {...props} state={state} copy={props.copy} />;
  }
}

/** The pane floating over chat while the agent works: watch-only, scaled to fit. */
export function FloatingProgram(props: {
  readonly threadRef: ScopedThreadRef;
  /** Which of the thread's programs; Blender's by default. */
  readonly program?: HostedProgramProfileId;
  readonly onFrameSize: (size: { readonly width: number; readonly height: number }) => void;
}) {
  const thread = useHostedProgramState(props.threadRef);
  const handleRef = useRef<BlenderStreamHandle | null>(null);
  const program = props.program ?? BLENDER_PROFILE_ID;
  const state = program === BLENDER_PROFILE_ID ? thread : programOfThread(thread, program);
  if (state?.status !== "running") {
    return (
      <div className="flex size-full items-center justify-center bg-black">
        {state?.status === "starting" || thread === null ? <Spinner /> : null}
      </div>
    );
  }
  return (
    <BlenderStream
      key={program}
      environmentId={props.threadRef.environmentId}
      threadId={props.threadRef.threadId}
      program={program}
      name={"program" in state ? state.program.name : BLENDER_NAME}
      onStats={ignoreStats}
      onControl={ignoreControl}
      onFrameSize={props.onFrameSize}
      handleRef={handleRef}
      floating
    />
  );
}

const ignoreStats = () => {};
const ignoreControl = () => {};

function StateCard(props: {
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly action?: ReactNode;
  readonly footer?: ReactNode;
}) {
  return (
    <Empty className="h-full">
      <EmptyHeader>
        <EmptyTitle>{props.title}</EmptyTitle>
        {props.description ? (
          // A kept copy's path has no place to break, so it may break anywhere.
          <EmptyDescription className="wrap-anywhere">{props.description}</EmptyDescription>
        ) : null}
      </EmptyHeader>
      {props.action ? (
        <EmptyContent className="flex-row flex-wrap justify-center">{props.action}</EmptyContent>
      ) : null}
      {props.footer ? (
        <EmptyContent>
          <div className="flex flex-wrap items-center justify-center gap-1 text-muted-foreground text-xs">
            {props.footer}
          </div>
        </EmptyContent>
      ) : null}
    </Empty>
  );
}

const keptName = (copy: HostedBlenderKeptCopy, untitled: string) =>
  copy.file.kind === "workspace"
    ? fileName(copy.file.relativePath)
    : copy.file.kind === "outside"
      ? fileName(copy.file.path)
      : untitled;

/**
 * What a closed or crashed Blender left for one file: it stays stopped until someone reopens
 * it. The thread's copies of other files are a click away, so none is out of reach.
 */
function ReopenCard(props: {
  readonly threadRef: ScopedThreadRef;
  readonly state:
    | Extract<HostedBlenderThreadState, { status: "closed" | "crashed" }>
    | Extract<HostedBlenderMasterState, { status: "closed" | "crashed" }>;
  /** The master's one copy, which Reopen restores in the master Blender. */
  readonly master?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const environmentId = props.threadRef.environmentId;
  const canOperate = useAtomValue(hostedProgramEnvironment.reopen.permissionAtom(environmentId));
  const reopen = useAtomCommand(hostedProgramEnvironment.reopen, { reportFailure: false });
  const dismiss = useAtomCommand(hostedProgramEnvironment.dismiss, { reportFailure: false });
  const canOpenMaster = useAtomValue(
    hostedProgramEnvironment.openMaster.permissionAtom(environmentId),
  );
  const openMaster = useAtomCommand(hostedProgramEnvironment.openMaster, { reportFailure: false });
  const memory = useOpenAnyway();
  const [pending, setPending] = useState(false);
  // The copy the open Discard dialog shows: a copy kept since is never discarded with it.
  const [confirmingDiscard, setConfirmingDiscard] = useState<{
    readonly keptAt: number | undefined;
  } | null>(null);
  const selected = useKeptCopySelection(
    (selection) => selection.byThread[scopedThreadKey(props.threadRef)],
  );
  const select = useKeptCopySelection((selection) => selection.select);
  const { copies } = props.state;
  const copy = copies.find((kept) => kept.key === selected) ?? copies[0];
  const untitled = gt`Untitled scene`;
  const name = keptName(copy, untitled);
  const crashed = copy.kind === "crashed";
  // T3 opens only workspace files, so only there can it check where a restore would save.
  const reopenable = copy.file.kind === "workspace";
  // Older than the file on disk, which Open as last saved shows; Restore puts these back over it.
  const reloaded = copy.reloaded === true && copy.recovery && !crashed;
  const missing = copy.missing === true;
  const { copyToClipboard, isCopied } = useCopyToClipboard<void>({
    onError: () =>
      toastManager.add(stackedThreadToast({ type: "error", title: gt`Couldn't copy the path` })),
  });
  const run = async (action: "restore" | "fresh" | "dismiss", shown?: number) => {
    setPending(true);
    const keptAt = shown ?? copy.keptAt;
    const input = {
      threadId: props.threadRef.threadId,
      key: copy.key,
      profile: BLENDER_PROFILE_ID,
      ...(props.master ? { role: "master" as const } : {}),
    };
    const result =
      action === "dismiss"
        ? await dismiss({
            environmentId,
            input: { ...input, ...(keptAt === undefined ? {} : { keptAt }) },
          })
        : await reopen({ environmentId, input: { ...input, restore: action === "restore" } });
    setPending(false);
    setConfirmingDiscard(null);
    if (result._tag === "Failure") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: crashed ? gt`Couldn't restart Blender` : gt`Couldn't reopen Blender`,
          description:
            stillSavingText(result.cause, name, m) ?? formatEnvironmentQueryError(result.cause, m),
        }),
      );
    }
  };
  const { recovery, restoreFailed, copyPath } = copy;
  const others = copies.filter((kept) => kept !== copy);
  // A copy of another file leaves the master file itself free to open, the copy kept meanwhile.
  const masterName =
    props.master && !reopenable && "relativePath" in props.state
      ? fileName(props.state.relativePath)
      : undefined;
  const openTheMaster = async (openAnyway = false) => {
    setPending(true);
    const result = await openMaster({
      environmentId,
      input: { threadId: props.threadRef.threadId, ...(openAnyway ? { openAnyway } : {}) },
    });
    setPending(false);
    if (
      result._tag === "Failure" &&
      memory.ask(squashAtomCommandFailure(result), () => void openTheMaster(true))
    ) {
      return;
    }
    if (result._tag === "Failure") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Couldn't open the master`,
          description:
            stillSavingText(result.cause, masterName ?? name, m) ??
            formatEnvironmentQueryError(result.cause, m),
        }),
      );
    }
  };
  return (
    <>
      <StateCard
        title={crashed ? <T>Blender crashed</T> : <T>Blender was closed</T>}
        description={
          // A master's copy is of its master file, unless Blender had another file open.
          props.master && copy.file.kind === "outside" ? (
            recovery ? (
              <T>
                Blender had <Var>{name}</Var> open instead of the master file, so T3 Code can't
                reopen it here. Its unsaved changes are kept at <Var>{copyPath}</Var>.
              </T>
            ) : (
              <T>
                Blender had <Var>{name}</Var> open instead of the master file, so T3 Code can't
                reopen it here.
              </T>
            )
          ) : copy.file.kind === "outside" ? (
            recovery ? (
              <T>
                <Var>{name}</Var> is outside this project, so T3 Code can't reopen it. Its unsaved
                changes are kept at <Var>{copyPath}</Var>.
              </T>
            ) : (
              <T>
                <Var>{name}</Var> is outside this project, so T3 Code can't reopen it.
              </T>
            )
          ) : copy.file.kind === "untitled" ? (
            recovery ? (
              <T>
                T3 Code kept the unsaved changes to an untitled scene at <Var>{copyPath}</Var>.
              </T>
            ) : (
              <T>Blender had an untitled scene open, which T3 Code can't reopen.</T>
            )
          ) : missing ? (
            recovery ? (
              <T>
                <Var>{name}</Var> is no longer in this project, so T3 Code can't reopen it. Its
                unsaved changes are kept at <Var>{copyPath}</Var>.
              </T>
            ) : (
              <T>
                <Var>{name}</Var> is no longer in this project, so T3 Code can't reopen it.
              </T>
            )
          ) : restoreFailed ? (
            <T>
              Blender couldn't restore the copy of <Var>{name}</Var>. The copy is kept: try again,
              open the file as last saved, or discard the copy.
            </T>
          ) : crashed ? (
            recovery ? (
              <T>
                <Var>{name}</Var> stopped unexpectedly. Restart opens the file as last saved, or
                restore its newest autosave.
              </T>
            ) : (
              <T>
                <Var>{name}</Var> stopped unexpectedly. Restart opens the file as last saved.
              </T>
            )
          ) : reloaded ? (
            <T>
              T3 Code kept these unsaved changes to <Var>{name}</Var> when Blender reloaded the file
              after it changed on disk. The file on disk is newer than them.
            </T>
          ) : recovery ? (
            <T>
              T3 Code closed <Var>{name}</Var> when this thread settled or T3 Code stopped, and kept
              its unsaved changes. Reopen restores them.
            </T>
          ) : copy.held === true ? (
            <T>
              T3 Code moved <Var>{name}</Var> out of this project when the thread finished, and
              holds it for up to 30 days. Reopen puts it back and opens it.
            </T>
          ) : (
            <T>
              T3 Code closed <Var>{name}</Var> when this thread settled or T3 Code stopped.
            </T>
          )
        }
        action={
          canOperate ? (
            <>
              {copyPath === undefined ? null : (
                <Button
                  size="sm"
                  variant={missing ? "default" : "outline"}
                  onClick={() => copyToClipboard(copyPath, undefined)}
                >
                  {isCopied ? <T>Copied</T> : <T>Copy path</T>}
                </Button>
              )}
              {masterName === undefined || !canOpenMaster ? null : (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={pending}
                  onClick={() => void openTheMaster()}
                >
                  <T>
                    Open <Var>{masterName}</Var>
                  </T>
                </Button>
              )}
              {!reopenable ? null : missing ? (
                recovery ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={pending}
                    onClick={() => void run("restore")}
                  >
                    {crashed ? <T>Restore autosave</T> : <T>Reopen</T>}
                  </Button>
                ) : null
              ) : reloaded ? (
                <>
                  <Button size="sm" disabled={pending} onClick={() => void run("fresh")}>
                    <T>Open as last saved</T>
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={pending}
                    onClick={() => void run("restore")}
                  >
                    <T>Restore changes</T>
                  </Button>
                </>
              ) : crashed ? (
                <>
                  <Button size="sm" disabled={pending} onClick={() => void run("fresh")}>
                    <T>Restart</T>
                  </Button>
                  {recovery ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={pending}
                      onClick={() => void run("restore")}
                    >
                      <T>Restore autosave</T>
                    </Button>
                  ) : null}
                </>
              ) : (
                <>
                  <Button size="sm" disabled={pending} onClick={() => void run("restore")}>
                    <T>Reopen</T>
                  </Button>
                  {recovery ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={pending}
                      onClick={() => void run("fresh")}
                    >
                      <T>Open as last saved</T>
                    </Button>
                  ) : null}
                </>
              )}
              {/* A held copy is deleted from Settings › Hosted programs, never dismissed here. */}
              {copy.held === true && !recovery ? null : (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={pending}
                  onClick={() =>
                    recovery ? setConfirmingDiscard({ keptAt: copy.keptAt }) : void run("dismiss")
                  }
                >
                  {recovery ? <T>Discard</T> : <T>Dismiss</T>}
                </Button>
              )}
            </>
          ) : null
        }
        footer={
          <OtherKeptCopies
            others={others}
            untitled={untitled}
            onSelect={(other) => select(props.threadRef, other.key)}
          />
        }
      />
      <DiscardDialog
        name={name}
        crashed={crashed}
        open={confirmingDiscard !== null}
        pending={pending}
        onCancel={() => setConfirmingDiscard(null)}
        onDiscard={() => void run("dismiss", confirmingDiscard?.keptAt)}
      />
      {memory.dialog}
    </>
  );
}

/** A card's other kept copies, each a click from being the one it shows. */
function OtherKeptCopies(props: {
  readonly others: ReadonlyArray<HostedBlenderKeptCopy>;
  readonly untitled: string;
  readonly onSelect: (copy: HostedBlenderKeptCopy) => void;
}) {
  if (props.others.length === 0) return null;
  return (
    <>
      <T>Also kept:</T>
      {props.others.map((other) => (
        <Button key={other.key} size="xs" variant="link" onClick={() => props.onSelect(other)}>
          {keptName(other, props.untitled)}
        </Button>
      ))}
    </>
  );
}

/** Asks before a card lets go of work it kept: its copy, or the program's own recovery. */
function DiscardDialog(props: {
  readonly name: string;
  readonly crashed: boolean;
  readonly open: boolean;
  readonly pending: boolean;
  readonly onCancel: () => void;
  readonly onDiscard: () => void;
}) {
  const gt = useGT();
  const { name } = props;
  return (
    <AlertDialog
      open={props.open}
      onOpenChange={(open) => {
        if (!open) props.onCancel();
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {props.crashed
              ? gt`Discard the autosave of ${{ name }}?`
              : gt`Discard the unsaved changes to ${{ name }}?`}
          </AlertDialogTitle>
          <AlertDialogDescription>
            <T>The file as last saved is kept. This can't be undone.</T>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" size="sm" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button
            variant="destructive"
            size="sm"
            disabled={props.pending}
            onClick={props.onDiscard}
          >
            <T>Discard</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

function OpenBlenderSettings(props: { readonly environmentId: EnvironmentId }) {
  const navigate = useNavigate();
  return (
    <Button
      variant="outline"
      size="sm"
      onClick={() =>
        void navigate({
          to: "/settings/hosted-programs",
          search: { machine: props.environmentId },
        })
      }
    >
      <T>Open Blender settings</T>
    </Button>
  );
}

function UnavailableReason(props: {
  readonly reason: NonNullable<
    Extract<HostedBlenderThreadState, { status: "unavailable" }>["reason"]
  >;
}) {
  switch (props.reason) {
    case "platform":
      return (
        <T>Hosted Blender needs a Linux server. You can still open 3D files in the file preview.</T>
      );
    case "distro":
      return (
        <T>
          This server's Linux release ships labwc and GStreamer too old for hosted Blender. You can
          still open 3D files in the file preview.
        </T>
      );
    case "sandboxedBlender":
      return (
        <T>
          Flatpak and Snap builds of Blender aren't supported yet. Settings › Hosted programs says
          how to use another Blender.
        </T>
      );
  }
}

/** The setup check again, as Settings › Hosted programs': after installing, or a busy GPU. */
function CheckSetupAgain(props: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const canCheck = useAtomValue(
    hostedProgramEnvironment.checkSetup.permissionAtom(props.environmentId),
  );
  const check = useAtomCommand(hostedProgramEnvironment.checkSetup, { reportFailure: false });
  const checking = useHostedBlenderSetupState(props.environmentId)?.checking === true;
  if (!canCheck) return null;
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
    <Button size="sm" disabled={checking} onClick={() => void run()}>
      {checking ? <Spinner /> : null}
      <T>Check again</T>
    </Button>
  );
}

function MissingRequirements(props: {
  readonly missing: ReadonlyArray<HostedBlenderRequirement>;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const setup = useHostedBlenderSetupState(props.environmentId)?.result;
  // Installed, but no encoder passed the test encode: nothing to install, and a busy GPU does it.
  const encoderFailed =
    setup?.status === "checked" &&
    setup.checks.some((check) => check.item === "encoder" && check.status === "failed");
  if (props.missing.includes("enabled")) {
    return (
      <T>
        Switch on Hosted programs in Settings › Hosted programs to watch and steer Blender here.
      </T>
    );
  }
  if (props.missing.includes("check")) {
    return (
      <T>
        T3 Code hasn't checked this server yet. Open a .blend in hosted Blender, or check it in
        Settings › Hosted programs.
      </T>
    );
  }
  const names: Record<Exclude<HostedBlenderRequirement, "enabled" | "check">, string> = {
    blender: "Blender",
    labwc: "labwc",
    helper: gt`T3 Code's hidden display helper`,
    gstreamer: "GStreamer",
    encoder: gt`an H.264 encoder`,
    glupload: gt`GStreamer's OpenGL plugin`,
  };
  const missing = props.missing.filter(
    (requirement): requirement is keyof typeof names =>
      requirement !== "enabled" &&
      requirement !== "check" &&
      !(encoderFailed && requirement === "encoder"),
  );
  const list = missing.map((requirement) => names[requirement]).join(", ");
  const failed = encoderFailed ? (
    <T>
      An H.264 encoder is installed, but none passed the test encode. If the GPU was busy, check
      again.
    </T>
  ) : null;
  if (missing.length === 0) return failed;
  return (
    <>
      <T>
        This server is missing: <Var>{list}</Var>. Settings › Hosted programs can install them with
        an agent or show you the commands.
      </T>
      {failed === null ? null : <> {failed}</>}
    </>
  );
}

function RunningBlender(
  props: BlenderPanelProps & {
    readonly state: HostedBlenderRunningState;
    readonly copy: ShownCopy | null;
    /** The thread's master Blender rather than its working Blender. */
    readonly master?: boolean;
    /** Shown under the toolbar. */
    readonly notice?: ReactNode;
    /** Another of the thread's programs than Blender. */
    readonly shownProgram?: HostedProgram;
  },
) {
  const gt = useGT();
  const master = props.master === true;
  const program = props.shownProgram;
  const [statsFeed] = useState(createStatsFeed);
  const hasFrame = useSyncExternalStore(statsFeed.subscribe, statsFeed.hasFrame);
  const [control, setControl] = useState<HostedBlenderControl>(VIEW_ONLY);
  // Control and its actions only while the stream plays: a replacement socket can say who
  // controls before its first frame, while the pane says it can't reach the stream.
  const [streamLive, setStreamLive] = useState(false);
  const playing = streamLive && props.visible;
  const shownControl = playing ? control : VIEW_ONLY;
  const streamRef = useRef<BlenderStreamHandle | null>(null);
  const annotation = useBlenderAnnotation({
    threadRef: props.threadRef,
    openFile: quitFileOf(props.state),
    composerTarget: props.composerTarget,
    projectId: props.projectId,
    master,
    onClose: () => streamRef.current?.focus(),
  });
  const live = props.state.status === "running" && props.visible && hasFrame;
  // Hidden until the next reload keeps a copy; the copy itself stays as any kept copy does.
  const dismissedReload = useKeptCopySelection(
    (selection) => selection.dismissedReloads[reloadKey(props.threadRef, master)],
  );
  const reloadKept = props.state.reloadKept;
  const quit = useQuitHostedBlender(
    props.threadRef,
    props.state,
    master ? { role: "master" } : program === undefined ? {} : { program },
  );
  return (
    <div className="flex h-full min-h-0 flex-col">
      <BlenderToolbar
        threadRef={props.threadRef}
        state={props.state}
        control={shownControl}
        streamRef={streamRef}
        // Marks are cast into Blender's scene; other programs have none to cast into.
        onAnnotate={live && program === undefined ? annotation.start : null}
        copy={props.copy}
        feed={statsFeed}
        quit={quit}
        program={program ?? BLENDER_PROGRAM}
      />
      {props.notice}
      {props.state.quitHeld === undefined ? null : (
        <QuitHeldNotice
          environmentId={props.threadRef.environmentId}
          edits={props.state.quitHeld}
          quitting={quit.quitting}
          onQuit={() => quit.request(props.state.dirty)}
        />
      )}
      {props.state.reloadBlocked === undefined ? null : (
        <ReloadBlockedNotice
          name={blendFileName(
            quitFileOf(props.state),
            program === undefined ? gt`Untitled scene` : gt`Untitled`,
          )}
          blocker={props.state.reloadBlocked}
        />
      )}
      {reloadKept !== undefined && reloadKept.at !== dismissedReload ? (
        <ReloadedNotice
          threadRef={props.threadRef}
          copyKey={reloadKept.key}
          master={master}
          onDismiss={() =>
            useKeptCopySelection.getState().dismissReload(props.threadRef, master, reloadKept.at)
          }
        />
      ) : null}
      {props.state.status === "starting" ? (
        <StateCard
          title={
            program === undefined ? (
              <T>Starting Blender…</T>
            ) : (
              <T>
                Starting <Var>{program.name}</Var>…
              </T>
            )
          }
          description={
            <T>
              Opening <Var>{fileName(props.state.relativePath)}</Var> on the hidden display.
            </T>
          }
        />
      ) : props.visible ? (
        // With nobody watching, the server stops capturing, so a hidden pane disconnects.
        <BlenderStream
          // A new stream for the other Blender or program, not a reconnect of this one.
          key={master ? "master" : (program?.id ?? "working")}
          environmentId={props.threadRef.environmentId}
          threadId={props.threadRef.threadId}
          master={master}
          {...(program === undefined ? {} : { program: program.id })}
          name={program?.name ?? BLENDER_NAME}
          onStats={statsFeed.update}
          onControl={setControl}
          onLive={setStreamLive}
          handleRef={streamRef}
          canvasRef={annotation.canvasRef}
          paused={annotation.editor !== null}
          blocked={props.state.agentActing === true}
          overlay={annotation.editor}
        />
      ) : (
        <div className="min-h-0 flex-1" />
      )}
      <BlenderStatusStrip
        live={playing}
        feed={statsFeed}
        control={shownControl}
        environmentId={props.threadRef.environmentId}
        program={program?.name ?? BLENDER_NAME}
      />
    </div>
  );
}

/**
 * A quit Blender held for edits a recovery copy can't keep, until they're saved or dropped. A
 * settle that left it running says nothing else.
 */
function QuitHeldNotice(props: {
  readonly environmentId: EnvironmentId;
  readonly edits: "images" | "catalogs";
  readonly quitting: boolean;
  readonly onQuit: () => void;
}) {
  const canQuit = useAtomValue(hostedProgramEnvironment.quit.permissionAtom(props.environmentId));
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border bg-warning/8 px-3 py-1.5 text-warning-foreground text-xs">
      <span className="min-w-0 flex-1">
        {props.edits === "images" ? (
          <T>
            Blender stayed open: quitting would lose its unsaved image edits, which a recovery copy
            can't keep. Save or pack them in Blender (Image › Save All Images, or Image › Pack), or
            quit without saving.
          </T>
        ) : (
          <T>
            Blender stayed open: quitting would lose its unsaved asset catalog edits, which a
            recovery copy can't keep. Save them in Blender's asset browser, or quit without saving.
          </T>
        )}
      </span>
      {canQuit ? (
        <Button size="xs" variant="outline" disabled={props.quitting} onClick={props.onQuit}>
          <T context="opens the dialog to quit Blender">Quit…</T>
        </Button>
      ) : null}
    </div>
  );
}

/**
 * The one status row above the stream: the program, which copy shows, unsaved, the agent's lock
 * with Screenshot, and the rest behind details. Nothing about the program lies over the stream.
 */
function BlenderToolbar(props: {
  readonly threadRef: ScopedThreadRef;
  readonly state: HostedBlenderRunningState;
  readonly control: HostedBlenderControl;
  readonly streamRef: RefObject<BlenderStreamHandle | null>;
  /** Null while there's no live frame to freeze. */
  readonly onAnnotate: (() => void) | null;
  readonly copy: ShownCopy | null;
  readonly feed: StatsFeed;
  readonly quit: ReturnType<typeof useQuitHostedBlender>;
  readonly program: HostedProgram;
}) {
  const gt = useGT();
  const canQuit = useAtomValue(
    hostedProgramEnvironment.quit.permissionAtom(props.threadRef.environmentId),
  );
  const canSetTimeline = useAtomValue(
    hostedProgramEnvironment.setTimeline.permissionAtom(props.threadRef.environmentId),
  );
  // A server setting, not this device's: the strip is part of the window every viewer sees.
  const config = useServerConfigs().get(props.threadRef.environmentId);
  const timeline = blenderTimelineShown(config);
  const setTimeline = useAtomCommand(hostedProgramEnvironment.setTimeline);
  // Blender's animation editor: no other program has one.
  const showTimeline = canSetTimeline && props.program.id === BLENDER_PROFILE_ID;
  const canCopyBack = useAtomValue(
    hostedProgramEnvironment.copyBack.permissionAtom(props.threadRef.environmentId),
  );
  const copyBack = useCopyBack(props.threadRef);
  const target = shownCopyTarget(
    useHostedProgramState(props.threadRef),
    props.program.id,
    props.state.relativePath,
  );
  const copyBackTarget = servesHostedPrograms(config) && canCopyBack ? target : undefined;
  const m = useMessages();
  const [keyboardLayout, setKeyboardLayout] = useLocalStorage<KeyboardLayoutSetting, string>(
    KEYBOARD_LAYOUT_KEY,
    "auto",
    KeyboardLayoutSetting,
  );
  const [scrolling, setScrolling] = useLocalStorage<HostedBlenderScrollPreference, string>(
    SCROLLING_KEY,
    "auto",
    ScrollingSetting,
  );
  // The file Blender has open, which File > Open can have changed since it started.
  const name = blendFileName(
    quitFileOf(props.state),
    props.program.id === BLENDER_PROFILE_ID ? gt`Untitled scene` : gt`Untitled`,
  );
  const { canOperate, controller } = props.control;
  const locked = props.state.agentActing === true;
  const quit = props.quit;
  return (
    <StatusRow program={props.program.name}>
      <StatusRowLead
        program={props.program.name}
        copy={props.copy}
        file={name}
        unsaved={blenderUnsaved(props.state)}
      />
      {props.state.waitingAtPrompt === undefined ? null : (
        <span className="min-w-0 truncate text-warning-foreground text-xs">
          <WaitingAtPrompt program={props.state.waitingAtPrompt.program} />
        </span>
      )}
      {/* Always there, so the lock is announced when it comes. */}
      <span role="status" className="flex min-w-0 items-center gap-1 text-info-foreground text-xs">
        {locked ? (
          <>
            <LockIcon className="size-3 shrink-0" />
            <span className="truncate">
              <T>Agent is working: input refused</T>
            </span>
          </>
        ) : null}
      </span>
      <span className="hidden flex-1 @max-[30rem]/blender-toolbar:block" />
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant={locked ? "outline" : "ghost"}
              size={locked ? "xs" : "icon-xs"}
              type="button"
              aria-label={gt`Screenshot & annotate`}
              disabled={props.onAnnotate === null}
              // Pressing it must not move focus off the stream, which would give control back.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => props.onAnnotate?.()}
            />
          }
        >
          <CameraIcon />
          {locked ? (
            <span className="@max-[30rem]/blender-toolbar:hidden">
              <T context="button, freezes the stream to mark it up">Screenshot</T>
            </span>
          ) : null}
        </TooltipTrigger>
        <TooltipPopup side="bottom">{gt`Screenshot & annotate`}</TooltipPopup>
      </Tooltip>
      {!canOperate || locked ? null : controller !== "you" ? (
        <ToolbarAction
          label={controller === "another-viewer" ? gt`Take over` : gt`Take control`}
          icon={<HandIcon />}
          onClick={() => props.streamRef.current?.takeControl(controller === "another-viewer")}
        />
      ) : canUseFullscreen() ? (
        <ToolbarAction
          label={gt`Fullscreen`}
          icon={<MaximizeIcon />}
          // Pressing it must not move focus off the stream, which would give control back.
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => props.streamRef.current?.fullscreen()}
        />
      ) : null}
      {canOperate || showTimeline ? (
        <Menu>
          <MenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon-xs"
                type="button"
                aria-label={gt`${{ program: props.program.name }} menu`}
              />
            }
          >
            <MoreVertical />
          </MenuTrigger>
          <MenuPopup align="end" sideOffset={6}>
            {showTimeline ? (
              <MenuCheckboxItem
                checked={timeline}
                onCheckedChange={(shown) =>
                  void setTimeline({
                    environmentId: props.threadRef.environmentId,
                    input: { shown },
                  })
                }
              >
                <T context="Blender's animation editor, shown under the 3D view">Timeline</T>
              </MenuCheckboxItem>
            ) : null}
            {showTimeline && canOperate ? <MenuSeparator /> : null}
            {canOperate ? (
              <>
                <MenuSub>
                  <MenuSubTrigger>
                    <T>Keyboard layout</T>
                  </MenuSubTrigger>
                  <MenuSubPopup>
                    <MenuRadioGroup
                      value={keyboardLayout}
                      onValueChange={(value) => setKeyboardLayout(value as KeyboardLayoutSetting)}
                    >
                      <MenuRadioItem value="auto" closeOnClick>
                        <T context="keyboard layout setting">Automatic</T>
                      </MenuRadioItem>
                      {HOSTED_BLENDER_KEYBOARD_LAYOUTS.map((layout) => (
                        <MenuRadioItem key={layout} value={layout} closeOnClick>
                          {m(KEYBOARD_LAYOUT_NAMES[layout])}
                        </MenuRadioItem>
                      ))}
                    </MenuRadioGroup>
                  </MenuSubPopup>
                </MenuSub>
                <MenuSub>
                  <MenuSubTrigger>
                    <T>Scrolling</T>
                  </MenuSubTrigger>
                  <MenuSubPopup>
                    <MenuRadioGroup
                      value={scrolling}
                      onValueChange={(value) =>
                        setScrolling(value as HostedBlenderScrollPreference)
                      }
                    >
                      <MenuRadioItem value="auto" closeOnClick>
                        <T context="scrolling setting">Automatic</T>
                      </MenuRadioItem>
                      <MenuRadioItem value="wheel" closeOnClick>
                        <T>Mouse wheel</T>
                      </MenuRadioItem>
                      <MenuRadioItem value="trackpad" closeOnClick>
                        <T>Trackpad</T>
                      </MenuRadioItem>
                    </MenuRadioGroup>
                  </MenuSubPopup>
                </MenuSub>
              </>
            ) : null}
          </MenuPopup>
        </Menu>
      ) : null}
      <BlenderDetails
        threadRef={props.threadRef}
        state={props.state}
        copy={props.copy}
        feed={props.feed}
        canQuit={canQuit}
        quit={quit}
        program={props.program}
        {...(copyBackTarget === undefined
          ? {}
          : {
              copyBack: {
                master: copyBackTarget.master,
                run: () => void copyBack.copyBack(copyBackTarget),
              },
            })}
      />
      {quit.dialog}
      {copyBack.dialog}
    </StatusRow>
  );
}

/**
 * The pane's one row above the stream or a card. A container, so a narrow pane drops the buttons'
 * words before anything leaves its edge, and wraps the row: the file's name takes a line of its
 * own under the buttons, rather than being squeezed between them.
 */
function StatusRow(props: { readonly program: string; readonly children: ReactNode }) {
  const gt = useGT();
  return (
    <div
      role="group"
      aria-label={gt`${{ program: props.program }} status`}
      className="@container/blender-toolbar shrink-0 border-b border-border"
    >
      <div className="flex h-9 items-center gap-2 px-3 @max-[30rem]/blender-toolbar:h-auto @max-[30rem]/blender-toolbar:flex-wrap @max-[30rem]/blender-toolbar:gap-x-1.5 @max-[30rem]/blender-toolbar:gap-y-0.5 @max-[30rem]/blender-toolbar:px-2 @max-[30rem]/blender-toolbar:py-1.5">
        {props.children}
      </div>
    </div>
  );
}

/** The program, which copy shows, its file and whether it has unsaved changes. */
function StatusRowLead(props: {
  readonly program: string;
  readonly copy: ShownCopy | null;
  readonly file: string | null;
  readonly unsaved: ProgramUnsaved;
}) {
  const gt = useGT();
  return (
    <>
      <span className="shrink-0 font-semibold text-xs">{props.program}</span>
      {props.copy === null ? null : (
        <span className="shrink-0 text-muted-foreground text-xs">
          {props.copy.shown === "master" ? (
            <T context="the master .blend file">Master</T>
          ) : (
            <T>Working copy</T>
          )}
        </span>
      )}
      <span className="flex min-w-14 flex-1 items-center gap-1.5 @max-[30rem]/blender-toolbar:order-last @max-[30rem]/blender-toolbar:basis-full">
        {props.file === null ? null : (
          <Tooltip>
            <TooltipTrigger render={<span className="min-w-0 truncate font-mono text-xs" />}>
              {props.file}
            </TooltipTrigger>
            <TooltipPopup side="bottom">{props.file}</TooltipPopup>
          </Tooltip>
        )}
        {props.unsaved === "no" ? null : (
          // Filled for unsaved changes, hollow while Blender can't say yet.
          <span
            role="img"
            aria-label={props.unsaved === "yes" ? gt`Unsaved changes` : gt`Can't tell if unsaved`}
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              props.unsaved === "yes" ? "bg-warning" : "border border-warning",
            )}
          />
        )}
      </span>
    </>
  );
}

/** A toolbar button that shows only its icon, its label as a tooltip, in a narrow pane. */
function ToolbarAction(props: {
  readonly label: string;
  readonly icon: ReactNode;
  readonly onClick: () => void;
  readonly onMouseDown?: (event: ReactMouseEvent) => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="outline"
            size="xs"
            type="button"
            aria-label={props.label}
            onMouseDown={props.onMouseDown}
            onClick={props.onClick}
          />
        }
      >
        <span className="hidden @max-[30rem]/blender-toolbar:contents">{props.icon}</span>
        <span className="@max-[30rem]/blender-toolbar:hidden">{props.label}</span>
      </TooltipTrigger>
      <TooltipPopup side="bottom">{props.label}</TooltipPopup>
    </Tooltip>
  );
}

const KEYBOARD_LAYOUT_NAMES: Record<HostedBlenderKeyboardLayout, string> = {
  us: msg("English (US)"),
  gb: msg("English (UK)"),
  de: msg("German"),
  fr: msg("French"),
  es: msg("Spanish"),
  it: msg("Italian"),
  pt: msg("Portuguese"),
  br: msg("Portuguese (Brazil)"),
  se: msg("Swedish"),
  no: msg("Norwegian"),
  dk: msg("Danish"),
  ch: msg("Swiss German"),
  ru: msg("Russian"),
  jp: msg("Japanese"),
  "us-dvorak": msg("English (Dvorak)"),
  "us-colemak": msg("English (Colemak)"),
};

/** Calls `onChange` whenever the screen's device pixel ratio changes, as moving windows does. */
const watchDevicePixelRatio = (onChange: () => void) => {
  let query: MediaQueryList | null = null;
  const listen = () => {
    query?.removeEventListener("change", changed);
    query = globalThis.matchMedia?.(`(resolution: ${globalThis.devicePixelRatio || 1}dppx)`);
    query?.addEventListener("change", changed);
  };
  const changed = () => {
    listen();
    onChange();
  };
  listen();
  return () => query?.removeEventListener("change", changed);
};

/**
 * The stream itself. `floating` is the watch-only player over chat: it never takes control or
 * sizes the display, and just scales what the panel's size gives it.
 */
function BlenderStream(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly master?: boolean;
  readonly onStats: StatsUpdate;
  readonly onControl: (control: HostedBlenderControl) => void;
  /** Whether the stream is playing, for the pane's controls and status strip. */
  readonly onLive?: (live: boolean) => void;
  readonly handleRef: RefObject<BlenderStreamHandle | null>;
  readonly onFrameSize?: (size: { readonly width: number; readonly height: number }) => void;
  readonly floating?: boolean;
  /** The pane's annotation reads the stream's canvas; the floating player has none. */
  readonly canvasRef?: RefObject<HTMLCanvasElement | null>;
  /** The annotation editor needs the keyboard and pointer; control stays with this device. */
  readonly paused?: boolean;
  /** Covers the stream, inside the same focus boundary: focus there hasn't left Blender. */
  readonly overlay?: ReactNode;
  /** An agent is acting in this Blender: the viewer's input waits until it lets go. */
  readonly blocked?: boolean;
  /** Which of the thread's programs, by profile: each streams on its own route. */
  readonly program?: HostedProgramProfileId;
  /** The program's name, which labels its viewport. */
  readonly name: string;
}) {
  const gt = useGT();
  const program = props.program ?? BLENDER_PROFILE_ID;
  const { access, failure } = useHostedBlenderStreamAccess(props.environmentId, program);
  const accessState = streamAccessState({
    watchDenied: useEnvironmentScopeDenied(props.environmentId, AuthOrchestrationReadScope),
    failure,
  });
  // Confirmed by the host: nothing connects, retries or shows a frame for this session.
  const denied = accessState === "denied";
  // Ticket fetches the network failed since the stream was last live.
  const fetchFailuresRef = useRef(0);
  // A refused upgrade's retry, held while nobody can see the pane: its delay, then due once shown.
  const pendingRefreshRef = useRef<number | null>(null);
  const pageVisible = useSyncExternalStore(subscribePageVisibility, pageIsVisible);
  const containerRef = useRef<HTMLDivElement>(null);
  const boundaryRef = useRef<HTMLDivElement>(null);
  const ownCanvasRef = useRef<HTMLCanvasElement>(null);
  const canvasRef = props.canvasRef ?? ownCanvasRef;
  const paused = props.paused === true;
  const blocked = props.blocked === true;
  const clientRef = useRef<HostedBlenderStreamClient | null>(null);
  const inputRef = useRef<BlenderInput | null>(null);
  const capturedRef = useRef(false);
  const [status, setStatus] = useState<HostedBlenderStreamStatus>("connecting");
  const { onLive } = props;
  const playing = status === "live" && !denied;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the toolbar and status strip live in the parent, which shows control only while the stream plays
  useEffect(() => onLive?.(playing), [playing, onLive]);
  // Upgrades refused before the socket opened since the stream was last live.
  const refusalsRef = useRef(0);
  const [control, setControl] = useState<HostedBlenderControl>(VIEW_ONLY);
  const { environmentId, threadId, onStats, onControl, handleRef } = props;
  const master = props.master === true;
  const floating = props.floating === true;
  const canOperate = control.canOperate && !floating;
  const inControl = control.controller === "you";
  const controllerRef = useRef<HostedBlenderControl["controller"]>("unclaimed");
  // A take sent but not yet answered; leaving before the grant arrives must still undo it.
  const takingRef = useRef(false);
  // The middle or right press that took control: Blender gets it once control arrives.
  const takePressRef = useRef<TakePress | null>(null);
  // The scrolls made while control was being taken, all delivered once it arrives.
  const takeScrollsRef = useRef<TakeScroll[]>([]);
  // Settings and Usage keep the thread mounted under them while the window stays visible.
  const hiddenThread = use(HiddenThreadContext);
  const onScreen = useEffectEvent(() => document.visibilityState === "visible" && !hiddenThread);
  const reportFrameSize = useEffectEvent(
    (size: { readonly width: number; readonly height: number }) => props.onFrameSize?.(size),
  );
  const changeControl = useEffectEvent((next: HostedBlenderControl) => {
    if (controllerRef.current === "you" && next.controller === "another-viewer") {
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: gt`Another device took control of ${{ program: props.name }}`,
        }),
      );
    }
    const granted = controllerRef.current !== "you" && next.controller === "you";
    controllerRef.current = next.controller;
    takingRef.current = false;
    // A take that didn't land leaves no press for a later grant.
    if (next.controller !== "you") {
      takePressRef.current = null;
      takeScrollsRef.current = [];
    }
    // A grant that lands after the user moved on in T3 would leave an unfocused pane holding
    // the keyboard; give it straight back. Leaving the window altogether keeps it.
    const boundary = boundaryRef.current;
    if (granted && document.hasFocus() && !boundary?.contains(document.activeElement)) {
      clientRef.current?.send({ type: "releaseControl" });
    }
    setControl(next);
    onControl(next);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the stream is a WebSocket and a WebCodecs decoder, owned by this view
  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (denied || access === null || container === null || canvas === null) return;
    let frameSize = { width: 0, height: 0 };
    const sink = createCanvasFrameSink(canvas, (width, height) => {
      if (width === frameSize.width && height === frameSize.height) return;
      frameSize = { width, height };
      onStats((current) => ({ ...current, frameSize }));
      reportFrameSize(frameSize);
    });
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const client = createHostedBlenderStreamClient(
      { access, threadId, master, visible: onScreen() },
      sink,
      {
        onStatus: (next) => {
          if (next === "live") {
            refusalsRef.current = 0;
            fetchFailuresRef.current = 0;
          }
          // Still unreachable until a fresh ticket's socket opens.
          setStatus((current) =>
            current === "unreachable" && next === "connecting" ? current : next,
          );
        },
        onStats: (server) => onStats((current) => ({ ...current, server })),
        onFrameRate: (rate) => onStats((current) => ({ ...current, rate })),
        onUnauthorized: () => {
          const retry = refusedStreamRetry(++refusalsRef.current);
          if (retry.status === "unreachable") setStatus("unreachable");
          // Covered or in a hidden tab: retried once the pane shows again.
          if (!onScreen()) {
            pendingRefreshRef.current = retry.delayMs;
            return;
          }
          retryTimer = setTimeout(
            () => refreshHostedBlenderStreamAccess(environmentId, program),
            retry.delayMs,
          );
        },
        onControl: changeControl,
        onCursor: (captured) => {
          capturedRef.current = captured;
          inputRef.current?.setCaptured(captured);
        },
      },
    );
    clientRef.current = client;
    handleRef.current = {
      takeControl: (takeOver) => {
        takePressRef.current = null;
        takeScrollsRef.current = [];
        takingRef.current = true;
        client.send({ type: "takeControl", takeOver });
        container.focus();
      },
      fullscreen: () => {
        // No Keyboard Lock: on Wayland it stops the compositor's own shortcuts (Alt+Tab) too.
        void container.requestFullscreen().catch(() => undefined);
      },
      focus: () => container.focus(),
    };
    // A pane in a hidden tab or a minimized window is not on screen.
    const showVisibility = () => client.setVisible(onScreen());
    showVisibility();
    document.addEventListener("visibilitychange", showVisibility);
    // The browser knows the network went before the socket does.
    const showOnline = () => client.setOnline(navigator.onLine);
    showOnline();
    globalThis.addEventListener("online", showOnline);
    globalThis.addEventListener("offline", showOnline);
    // Real pixels, so HiDPI screens get a sharp stream.
    const resize = () => {
      const ratio = globalThis.devicePixelRatio || 1;
      client.resize(container.clientWidth * ratio, container.clientHeight * ratio);
    };
    if (!floating) resize();
    const stopObserving = floating ? () => {} : observeResize(container, resize);
    const stopWatchingRatio = floating ? () => {} : watchDevicePixelRatio(resize);
    return () => {
      if (retryTimer !== null) clearTimeout(retryTimer);
      document.removeEventListener("visibilitychange", showVisibility);
      globalThis.removeEventListener("online", showOnline);
      globalThis.removeEventListener("offline", showOnline);
      stopObserving();
      stopWatchingRatio();
      client.stop();
      clientRef.current = null;
      handleRef.current = null;
      changeControl(VIEW_ONLY);
    };
  }, [
    access,
    denied,
    environmentId,
    threadId,
    master,
    onStats,
    handleRef,
    floating,
    canvasRef,
    program,
  ]);

  // Shown while the window is visible and nothing (Settings, Usage) covers the thread.
  const shown = pageVisible && !hiddenThread;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs a refused upgrade's retry that waited for the pane to show again
  useEffect(() => {
    const delay = pendingRefreshRef.current;
    if (!shown || denied || delay === null) return;
    pendingRefreshRef.current = null;
    const timer = setTimeout(() => refreshHostedBlenderStreamAccess(environmentId, program), delay);
    return () => clearTimeout(timer);
  }, [shown, denied, environmentId, program]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches the ticket again after a backoff once the network failed it, as a refused socket retries
  useEffect(() => {
    // Nobody can see the pane: the ticket is fetched again once somebody can.
    if (accessState !== "retry" || !shown) return;
    fetchFailuresRef.current += 1;
    const timer = setTimeout(
      () => refreshHostedBlenderStreamAccess(environmentId, program),
      unreachableRetryDelay(fetchFailuresRef.current),
    );
    return () => clearTimeout(timer);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- each new failure waits out the next backoff, though the state still says retry
  }, [accessState, failure, shown, environmentId, program]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the server when Settings or Usage cover or uncover the thread, without reconnecting
  useEffect(() => {
    clientRef.current?.setVisible(document.visibilityState === "visible" && !hiddenThread);
  }, [hiddenThread]);

  const onViewportWheel = useEffectEvent((event: WheelEvent) => {
    // Over the stream, a scroll is Blender's or nobody's, never T3's scroll containers'.
    event.preventDefault();
    // In control, the input has its own listener. Before the first frame the canvas is hidden.
    if (inputRef.current !== null || paused || status !== "live") return;
    const client = clientRef.current;
    // A take over still waiting for its grant was the button's, not this scroll's.
    if (!canOperate || client === null || control.controller === "another-viewer") return;
    if (!inControl && !takingRef.current) {
      // Like a middle press, a scroll takes control and reaches Blender once it arrives.
      takingRef.current = true;
      client.send({ type: "takeControl", takeOver: false });
      containerRef.current?.focus();
    }
    // A grant that stalls must not land as minutes of scrolling at once.
    if (takeScrollsRef.current.length >= MAX_TAKE_SCROLLS) return;
    takeScrollsRef.current.push({
      scroll: wheelScroll(event),
      clientX: event.clientX,
      clientY: event.clientY,
    });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- React's wheel listener is passive, so it can't keep the page from scrolling
  useEffect(() => {
    const container = containerRef.current;
    // The floating player only watches; the chat behind it keeps its scrolling.
    if (container === null || floating) return;
    const onWheel = (event: WheelEvent) => onViewportWheel(event);
    container.addEventListener("wheel", onWheel, { passive: false });
    return () => container.removeEventListener("wheel", onWheel);
  }, [floating]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- while in control, the pane owns the DOM's pointer lock, the keyboard and the desktop app's menu shortcuts
  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    const client = clientRef.current;
    if (!inControl || paused || blocked || container === null || canvas === null || client === null)
      return;
    const input = attachBlenderInput({
      surface: container,
      canvas,
      send: client.send,
      keymap: currentKeymap,
      scrollPreference: () => readSetting(SCROLLING_KEY, ScrollingSetting, "auto"),
      passThrough: leavesBlender,
      ...(takePressRef.current === null ? {} : { takePress: takePressRef.current }),
      takeScrolls: takeScrollsRef.current,
    });
    takePressRef.current = null;
    takeScrollsRef.current = [];
    input.setCaptured(capturedRef.current);
    inputRef.current = input;
    void window.desktopBridge?.setMenuShortcutsIgnored?.(true).catch(() => undefined);
    return () => {
      // Losing control (a take over, a disconnect) leaves fullscreen.
      if (document.fullscreenElement === container)
        void document.exitFullscreen().catch(() => undefined);
      void window.desktopBridge?.setMenuShortcutsIgnored?.(false).catch(() => undefined);
      inputRef.current = null;
      input.dispose();
    };
  }, [inControl, paused, blocked, canvasRef]);

  return (
    <div
      ref={boundaryRef}
      className={floating ? "relative size-full" : "relative flex min-h-0 flex-1 flex-col"}
      onBlur={(event) => {
        // Leaving the window keeps control; clicking or tabbing elsewhere in T3 gives it back.
        if (!(inControl || takingRef.current) || !document.hasFocus()) return;
        if (
          event.relatedTarget instanceof Node &&
          event.currentTarget.contains(event.relatedTarget)
        )
          return;
        takingRef.current = false;
        takeScrollsRef.current = [];
        clientRef.current?.send({ type: "releaseControl" });
      }}
    >
      <div
        ref={containerRef}
        tabIndex={canOperate ? 0 : undefined}
        aria-label={gt`${{ program: props.name }} viewport`}
        data-in-control={inControl ? "" : undefined}
        className={cn(
          "relative flex items-center justify-center overflow-hidden bg-black",
          floating
            ? "size-full"
            : "m-2 min-h-0 flex-1 rounded-md outline-none data-[in-control]:ring-2 data-[in-control]:ring-primary",
        )}
        onPointerDown={(event) => {
          const target = event.currentTarget;
          const capture = () => {
            if (target.hasPointerCapture(event.pointerId)) return;
            try {
              target.setPointerCapture(event.pointerId);
            } catch {}
          };
          // Its release comes back here even outside the pane, where it would paste or navigate.
          if (BROWSER_BUTTONS.has(event.button)) capture();
          if (inControl || !canOperate || control.controller !== "unclaimed") return;
          if (event.button > 2 || clientRef.current === null) return;
          // A left press that takes control stays out of Blender, so it selects nothing there; a
          // middle or right one reaches it once control arrives, so a drag navigates at once.
          takePressRef.current =
            event.button === 0
              ? null
              : {
                  bit: event.button === 1 ? MIDDLE_BIT : RIGHT_BIT,
                  clientX: event.clientX,
                  clientY: event.clientY,
                  released: false,
                };
          // A press Blender gets once control arrives: its release must come back here too.
          if (takePressRef.current !== null) capture();
          takingRef.current = true;
          clientRef.current.send({ type: "takeControl", takeOver: false });
          event.currentTarget.focus();
        }}
        onPointerCancel={() => {
          if (takePressRef.current?.released === false) takePressRef.current = null;
        }}
        onLostPointerCapture={() => {
          // Its release can no longer be seen, so Blender never gets a press it can't let go.
          if (takePressRef.current?.released === false) takePressRef.current = null;
        }}
        onPointerUp={(event) => {
          const take = takePressRef.current;
          if (take !== null && event.button === (take.bit === MIDDLE_BIT ? 1 : 2)) {
            takePressRef.current = { ...take, released: true };
          }
          if (BROWSER_BUTTONS.has(event.button)) event.preventDefault();
        }}
        onMouseDown={swallowBrowserButton}
        onMouseUp={swallowBrowserButton}
        onAuxClick={swallowBrowserButton}
        onContextMenu={(event) => {
          // A right press here takes control; in control, the input swallows it.
          if (canOperate) event.preventDefault();
        }}
      >
        <canvas
          ref={canvasRef}
          className={
            denied
              ? "hidden"
              : status === "live"
                ? "max-h-full max-w-full"
                : // A link that died keeps its last frame, dimmed under the notice.
                  status === "unreachable"
                  ? "max-h-full max-w-full opacity-70"
                  : "hidden"
          }
        />
        {accessState === "denied" ? (
          <p role="alert" className="px-4 text-center text-sm text-white/80">
            <T>This session can't watch this program.</T>
          </p>
        ) : accessState === "retry" || status === "unreachable" ? (
          <div className="absolute inset-0 flex items-center justify-center">
            <StreamStatus status="unreachable" program={props.name} />
          </div>
        ) : status === "live" ? null : (
          <StreamStatus status={status} program={props.name} />
        )}
      </div>
      {blocked && !floating && !paused ? <AgentBlockedLayer /> : null}
      {props.overlay}
    </div>
  );
}

/**
 * Over the stream while an agent acts: the viewer's clicks, scrolls and right clicks stop here.
 * The status row says why, so nothing is drawn over the stream.
 */
function AgentBlockedLayer() {
  const refuse = (event: { preventDefault: () => void }) => event.preventDefault();
  // React's wheel listener is passive, so it can't keep the page from scrolling.
  const blockWheel = (node: HTMLDivElement | null) => {
    if (node === null) return;
    node.addEventListener("wheel", refuse, { passive: false });
    return () => node.removeEventListener("wheel", refuse);
  };
  return (
    <div
      ref={blockWheel}
      data-testid="agent-blocked"
      className="absolute inset-0 z-10 cursor-not-allowed"
      onPointerDown={refuse}
      onMouseDown={refuse}
      onAuxClick={refuse}
      onContextMenu={refuse}
    />
  );
}

// The middle button (autoscroll, and on Linux pasting the primary selection on release) and the
// thumb buttons (history) mean something to the browser everywhere on the pane, in control or not.
const BROWSER_BUTTONS = new Set([1, 3, 4]);
const MAX_TAKE_SCROLLS = 120;
const MIDDLE_BIT = 4;
const RIGHT_BIT = 2;
const swallowBrowserButton = (event: ReactMouseEvent) => {
  if (BROWSER_BUTTONS.has(event.button)) event.preventDefault();
};

const subscribePageVisibility = (onChange: () => void) => {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
};
const pageIsVisible = () => document.visibilityState === "visible";

function StreamStatus(props: {
  readonly status: Exclude<HostedBlenderStreamStatus, "live">;
  readonly program: string;
}) {
  switch (props.status) {
    case "connecting":
      return <Spinner />;
    case "stopped":
      return null;
    case "full":
      return (
        <p className="px-4 text-center text-sm text-white/80">
          <T>
            Too many people are watching this <Var>{props.program}</Var>. Try again later.
          </T>
        </p>
      );
    case "unsupported":
      return (
        <p className="px-4 text-center text-sm text-white/80">
          <T>
            This browser can't play the <Var>{props.program}</Var> stream.
          </T>
        </p>
      );
    case "unreachable":
      return (
        <p role="status" className="px-4 text-center text-sm text-white/80">
          <T>Can't reach the stream from this network. Still trying.</T>
        </p>
      );
  }
}

function BlenderStatusStrip(props: {
  /** Whether the stream plays; until it does, the strip says so rather than who controls. */
  readonly live: boolean;
  readonly feed: StatsFeed;
  readonly control: HostedBlenderControl;
  readonly environmentId: EnvironmentId;
  /** The program's name, which the GPU and memory notes give. */
  readonly program: string;
}) {
  const gt = useGT();
  const stats = useSyncExternalStore(props.feed.subscribe, props.feed.get);
  const setup = useHostedBlenderSetupState(props.environmentId)?.result;
  const gpu =
    setup?.status === "checked"
      ? setup.checks.find((check) => check.item === "gpu")?.status
      : undefined;
  const parts = [
    stats.frameSize ? `${stats.frameSize.width}×${stats.frameSize.height}` : null,
    stats.rate ? `${stats.rate.framesPerSecond} fps` : null,
    stats.rate ? `${(stats.rate.bitsPerSecond / 1_000_000).toFixed(1)} Mbps` : null,
    stats.server?.encoder ?? null,
  ].filter((part) => part !== null);
  return (
    <div className="flex h-7 shrink-0 items-center gap-3 overflow-hidden border-t border-border bg-muted/40 px-3 text-xs whitespace-nowrap text-muted-foreground">
      <span className="shrink-0">
        {!props.live ? (
          <T>Not connected</T>
        ) : props.control.controller === "you" ? (
          <T>You're in control</T>
        ) : props.control.controller === "another-viewer" ? (
          <T>Another device is in control</T>
        ) : (
          <T context="hosted Blender pane status, viewing without control">Watching</T>
        )}
      </span>
      {stats.server?.target === "output" ? (
        <span className="min-w-0 truncate text-warning-foreground">
          <T>Showing the whole display</T>
        </span>
      ) : null}
      {stats.server?.softwareEncode === true ? (
        <span className="min-w-0 truncate text-warning-foreground">
          <T context="the stream is encoded on the CPU, the GPU encoder refused it">
            Software encode
          </T>
        </span>
      ) : null}
      {gpu === "warning" ? (
        <span className="min-w-0 truncate text-warning-foreground">
          {gt`No GPU: ${{ program: props.program }} will be slow`}
        </span>
      ) : gpu === "missing" ? (
        <span className="min-w-0 truncate text-warning-foreground">
          {gt`No GPU access: ${{ program: props.program }} will be slow`}
        </span>
      ) : null}
      {/* Who's in control comes first; in a narrow pane the stats shorten instead of wrapping. */}
      {parts.length > 0 ? (
        <span className="ml-auto min-w-0 truncate font-mono">{parts.join(" · ")}</span>
      ) : null}
      {stats.server?.memoryBytes != null ? (
        <span className={`shrink-0 font-mono${parts.length > 0 ? "" : " ml-auto"}`}>
          {gt`${{ program: props.program }} memory ${{ size: formatBytes(stats.server.memoryBytes) }}`}
        </span>
      ) : null}
    </div>
  );
}

/** Blender as the status row and its details name it. */
const BLENDER_PROGRAM: HostedProgram = { id: BLENDER_PROFILE_ID, name: BLENDER_NAME };

/**
 * What another program's last run left: its copies, the newest shown until another is picked,
 * which Reopen opens again or Discard lets go. Stopped, no hook of another program restores.
 */
function ProgramReopenCard(props: {
  readonly threadRef: ScopedThreadRef;
  readonly state: Extract<HostedProgramState, { status: "closed" | "crashed" }>;
}) {
  const gt = useGT();
  const m = useMessages();
  const environmentId = props.threadRef.environmentId;
  const canOperate = useAtomValue(hostedProgramEnvironment.reopen.permissionAtom(environmentId));
  const reopen = useAtomCommand(hostedProgramEnvironment.reopen, { reportFailure: false });
  const dismiss = useAtomCommand(hostedProgramEnvironment.dismiss, { reportFailure: false });
  const [pending, setPending] = useState(false);
  // The copy the open Discard dialog shows: a copy kept since is never discarded with it.
  const [confirmingDiscard, setConfirmingDiscard] = useState<{
    readonly key: string;
    readonly keptAt?: number | undefined;
  } | null>(null);
  const { program, copies } = props.state;
  const selected = useKeptCopySelection(
    (selection) => selection.byThread[selectionKey(props.threadRef, program.id)],
  );
  const select = useKeptCopySelection((selection) => selection.select);
  const copy = copies.find((kept) => kept.key === selected) ?? copies[0];
  const untitled = gt`Untitled`;
  const name = keptName(copy, untitled);
  // Kept work, its copy's or the program's own, goes only once the person agrees.
  const keepsWork = copy.recovery || copy.programRecovery === true;
  const { copyPath } = copy;
  const { copyToClipboard, isCopied } = useCopyToClipboard<void>({
    onError: () =>
      toastManager.add(stackedThreadToast({ type: "error", title: gt`Couldn't copy the path` })),
  });
  const run = async (
    action: "fresh" | "dismiss",
    shown: { readonly key: string; readonly keptAt?: number | undefined } = copy,
  ) => {
    setPending(true);
    const { keptAt } = shown;
    const input = { threadId: props.threadRef.threadId, key: shown.key, profile: program.id };
    const result =
      action === "dismiss"
        ? await dismiss({
            environmentId,
            input: { ...input, ...(keptAt === undefined ? {} : { keptAt }) },
          })
        : await reopen({ environmentId, input: { ...input, restore: false } });
    setPending(false);
    setConfirmingDiscard(null);
    if (result._tag === "Failure") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Couldn't reopen ${{ program: program.name }}`,
          description: formatEnvironmentQueryError(result.cause, m),
        }),
      );
    }
  };
  return (
    <StateCard
      title={
        copy.kind === "crashed"
          ? gt`${{ program: program.name }} crashed`
          : gt`${{ program: program.name }} was closed`
      }
      description={
        <>
          <T>
            It had <Var>{name}</Var> open.
          </T>
          {copy.programRecovery === true ? (
            <>
              {" "}
              <T>
                <Var>{program.name}</Var> will offer its recovery when you reopen.
              </T>
            </>
          ) : null}
        </>
      }
      action={
        canOperate ? (
          <>
            {copy.file.kind === "workspace" || copy.startsEmpty === true ? (
              <Button size="sm" disabled={pending} onClick={() => void run("fresh")}>
                <T>Reopen</T>
              </Button>
            ) : null}
            {copyPath === undefined ? null : (
              <Button size="sm" variant="outline" onClick={() => copyToClipboard(copyPath)}>
                {isCopied ? <T>Copied</T> : <T>Copy path</T>}
              </Button>
            )}
            {/* A held copy is deleted from Settings › Hosted programs, never dismissed here. */}
            {copy.held === true && !keepsWork ? null : (
              <Button
                size="sm"
                variant="outline"
                disabled={pending}
                onClick={() =>
                  keepsWork
                    ? setConfirmingDiscard({ key: copy.key, keptAt: copy.keptAt })
                    : void run("dismiss")
                }
              >
                {keepsWork ? <T>Discard</T> : <T>Dismiss</T>}
              </Button>
            )}
            <DiscardDialog
              name={name}
              crashed={copy.kind === "crashed"}
              open={confirmingDiscard !== null}
              pending={pending}
              onCancel={() => setConfirmingDiscard(null)}
              onDiscard={() => void run("dismiss", confirmingDiscard ?? copy)}
            />
          </>
        ) : null
      }
      footer={
        <OtherKeptCopies
          others={copies.filter((kept) => kept !== copy)}
          untitled={untitled}
          onSelect={(other) => select(props.threadRef, other.key, program.id)}
        />
      }
    />
  );
}

/** Another program's start failed; opening its file again retries, and Dismiss clears it. */
function ProgramFailedCard(props: {
  readonly threadRef: ScopedThreadRef;
  readonly program: HostedProgram;
  /** The program's last lines of output, which usually say why. */
  readonly lastOutput: ReadonlyArray<string> | undefined;
}) {
  const gt = useGT();
  const environmentId = props.threadRef.environmentId;
  const canOperate = useAtomValue(hostedProgramEnvironment.dismiss.permissionAtom(environmentId));
  const dismiss = useAtomCommand(hostedProgramEnvironment.dismiss);
  return (
    <StateCard
      title={gt`${{ program: props.program.name }} didn't start`}
      description={
        props.lastOutput === undefined ? undefined : (
          <>
            <T>Its last output:</T>
            <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap text-left font-mono text-xs">
              {props.lastOutput.join("\n")}
            </pre>
          </>
        )
      }
      action={
        canOperate ? (
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              void dismiss({
                environmentId,
                input: { threadId: props.threadRef.threadId, profile: props.program.id },
              })
            }
          >
            <T>Dismiss</T>
          </Button>
        ) : null
      }
    />
  );
}
