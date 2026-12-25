import {
  type HostedBlenderControl,
  type HostedBlenderFrameRate,
  VIEW_ONLY,
} from "@t3tools/client-runtime/hosted-blender/stream";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import {
  blendFileName,
  isRestoreReplacingUnsaved,
  quitFileOf,
  stillSavingText,
} from "@t3tools/client-runtime/state/hosted-program-environment";
import { unreachableRetryDelay } from "@t3tools/client-runtime/hosted-blender/stream";
import { streamAccessState } from "@t3tools/client-runtime/state/hosted-programs";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type HostedBlenderHeldBehind,
  type HostedBlenderKeptCopy,
  type HostedBlenderRunningState,
  type HostedBlenderThreadState,
} from "@t3tools/contracts/hostedBlender";
import { BLENDER_PROFILE_ID, type HostedProgram } from "@t3tools/contracts/hostedProgram";
import { useAtom, useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { msg, part, plural, useGT, useMessages } from "gt-react-native";
import {
  type ReactNode,
  type RefObject,
  useEffect,
  useEffectEvent,
  useReducer,
  useRef,
  useState,
} from "react";
import { Image, Pressable, StyleSheet, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { Button } from "../../components/ui/Button";
import { Notice } from "../../components/ui/Notice";
import { cn } from "../../lib/cn";
import { uuidv4 } from "../../lib/uuid";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { hostedProgramEnvironment, useHostedBlenderStreamAccess } from "../../state/hostedBlender";
import { useEnvironmentScopeDenied } from "../../state/session";
import { formatEnvironmentQueryError } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  type BlenderStreamMessage,
  type BlenderStreamStats,
  blenderViewerReducer,
  initialBlenderViewer,
} from "./blender-stream-document";
import { BlenderStreamWebView, type BlenderStreamRef } from "./BlenderStreamWebView";
import { notSetUpDetail } from "./hostedBlenderSetupText";

const fileName = (relativePath: string) => relativePath.slice(relativePath.lastIndexOf("/") + 1);

// The reload notice each thread's Blender last dismissed, by when that reload kept its copy, for
// the session: leaving the screen unmounts it.
const dismissedReloadFamily = Atom.family((_thread: string) =>
  Atom.make<number | null>(null).pipe(Atom.keepAlive),
);
const keptName = (copy: HostedBlenderKeptCopy, untitled: string) =>
  copy.file.kind === "workspace"
    ? fileName(copy.file.relativePath)
    : copy.file.kind === "outside"
      ? fileName(copy.file.path)
      : untitled;

/** A card's other kept copies, each a tap from being the one it shows. */
export function OtherKeptCopies(props: {
  readonly others: ReadonlyArray<HostedBlenderKeptCopy>;
  readonly untitled: string;
  readonly disabled: boolean;
  readonly onSelect: (copy: HostedBlenderKeptCopy) => void;
}) {
  const gt = useGT();
  if (props.others.length === 0) return null;
  return (
    <View className="flex-row flex-wrap items-center justify-center gap-x-1">
      <AppText className="text-sm text-foreground-muted">{gt`Also kept:`}</AppText>
      {props.others.map((other) => (
        <Button
          key={other.key}
          label={keptName(other, props.untitled)}
          tone="text"
          size="compact"
          disabled={props.disabled}
          onPress={() => props.onSelect(other)}
        />
      ))}
    </View>
  );
}

/** A reload that kept Blender's unsaved changes, which Restore changes puts back, or one held. */
export function ReloadNotices(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly state: HostedBlenderRunningState;
}) {
  const gt = useGT();
  const m = useMessages();
  const canRestore = useAtomValue(
    hostedProgramEnvironment.reopen.permissionAtom(props.environmentId),
  );
  const reopen = useAtomCommand(hostedProgramEnvironment.reopen, { reportFailure: false });
  const [pending, setPending] = useState(false);
  // Hidden until the next reload keeps a copy; the copy itself stays as any kept copy does.
  const [dismissed, setDismissed] = useAtom(
    dismissedReloadFamily(`${props.environmentId}:${props.threadId}`),
  );
  const name = blendFileName(quitFileOf(props.state), gt`Untitled scene`);
  const kept = props.state.reloadKept;
  const blocked = props.state.reloadBlocked;
  const held = props.state.quitHeld;
  const restore = async (key: string, replaceUnsaved: boolean) => {
    setPending(true);
    const result = await reopen({
      environmentId: props.environmentId,
      input: {
        threadId: props.threadId,
        profile: BLENDER_PROFILE_ID,
        key,
        restore: true,
        ...(replaceUnsaved ? { replaceUnsaved: true } : {}),
      },
    }).finally(() => setPending(false));
    if (result._tag === "Success") return;
    // Unsaved work since the reload is replaced only once the person agrees; it becomes the copy.
    if (!replaceUnsaved && isRestoreReplacingUnsaved(result.cause)) {
      Dialog.alert(
        gt`Replace the unsaved changes to ${{ name }}?`,
        gt`Blender has changes since it reloaded the file. Restoring puts the kept changes back and keeps these as the recovery copy instead, so you can restore them again.`,
        [
          { text: gt`Cancel`, style: "cancel" },
          { text: gt`Restore changes`, onPress: () => void restore(key, true) },
        ],
      );
      return;
    }
    Dialog.alert(
      m(msg("Couldn't restore the changes")),
      formatEnvironmentQueryError(result.cause, m),
    );
  };
  const blockedText =
    blocked === undefined
      ? null
      : blocked === "agentWork"
        ? gt`${{ name }} changed on disk. Blender loads it once the agent's work running in it has finished.`
        : blocked === "images"
          ? gt`${{ name }} changed on disk. Blender loads it once its unsaved image edits are saved or discarded, since a recovery copy can't keep them.`
          : blocked === "catalogs"
            ? gt`${{ name }} changed on disk. Blender loads it once its unsaved asset catalog edits are saved or discarded, since a recovery copy can't keep them.`
            : blocked === "copyFailed"
              ? gt`${{ name }} changed on disk, but Blender couldn't keep its unsaved changes first, so it hasn't loaded the new version.`
              : gt`${{ name }} changed on disk, but Blender couldn't load the new version. It tries again when the file changes.`;
  const heldText =
    held === undefined
      ? null
      : held === "images"
        ? gt`Blender stayed open: quitting would lose its unsaved image edits, which a recovery copy can't keep. Save or pack them in Blender (Image › Save All Images, or Image › Pack), or quit without saving.`
        : gt`Blender stayed open: quitting would lose its unsaved asset catalog edits, which a recovery copy can't keep. Save them in Blender's asset browser, or quit without saving.`;
  const program = props.state.waitingAtPrompt?.program;
  const waitingText =
    program === undefined ? null : gt`${{ program }} is waiting for you to save or discard.`;
  const showKept = kept !== undefined && kept.at !== dismissed;
  if (blockedText === null && heldText === null && waitingText === null && !showKept) return null;
  return (
    <View className="gap-2 px-3 pt-2">
      {waitingText === null ? null : <Notice message={waitingText} />}
      {heldText === null ? null : <Notice message={heldText} />}
      {blockedText === null ? null : <Notice message={blockedText} />}
      {kept !== undefined && showKept ? (
        <>
          <Notice
            message={gt`${{ name }} changed on disk, so Blender reloaded it. Its unsaved changes are kept as a recovery copy.`}
            onDismiss={() => setDismissed(kept.at)}
            dismissLabel={gt`Dismiss`}
          />
          {canRestore ? (
            <View className="items-start">
              <Button
                label={gt`Restore changes`}
                tone="secondary"
                disabled={pending}
                onPress={() => void restore(kept.key, false)}
              />
            </View>
          ) : null}
        </>
      ) : null}
    </View>
  );
}

/**
 * Asked once the master has changed since other threads' working copies of it were held: T3 Code
 * can't tell whether their work reached the master. As on web: Delete asks first; Keep stops it.
 */
export function HeldCopiesNotice(props: {
  readonly environmentId: EnvironmentId;
  readonly behind: HostedBlenderHeldBehind;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const canAnswer = useAtomValue(
    hostedProgramEnvironment.deleteHeld.permissionAtom(props.environmentId),
  );
  const deleteHeld = useAtomCommand(hostedProgramEnvironment.deleteHeld, { reportFailure: false });
  const keepHeld = useAtomCommand(hostedProgramEnvironment.keepHeld, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const answer = async (keep: boolean) => {
    setPending(true);
    const input = { environmentId: props.environmentId, input: { copies: props.behind.copies } };
    const result = await (keep ? keepHeld(input) : deleteHeld(input)).finally(() =>
      setPending(false),
    );
    if (result._tag === "Failure") {
      Dialog.alert(
        messages(msg("Couldn't change the held working copies")),
        formatEnvironmentQueryError(result.cause, messages),
      );
    }
  };
  const threads =
    props.behind.threadTitles.length > 0
      ? props.behind.threadTitles.join(", ")
      : gt`Unknown thread`;
  const count = props.behind.copies.length;
  const master = fileName(props.behind.master);
  const confirmDelete = () =>
    Dialog.confirm({
      title: gt`${plural({ count }, { "=1": part`Delete the working copy from ${{ threads }}?`, other: part`Delete ${{ count }} working copies from ${{ threads }}?` })}`,
      message: gt`${plural({ count }, { "=1": part`${{ master }} has changed since T3 Code held this copy, but T3 Code can't tell whether that thread's work reached it. Deleting the copy can't be undone.`, other: part`${{ master }} has changed since T3 Code held these copies, but T3 Code can't tell whether those threads' work reached it. Deleting them can't be undone.` })}`,
      confirmText: gt({ context: "deletes held working copies" })`Delete`,
      destructive: true,
      onConfirm: () => void answer(false),
    });
  return (
    <View className="gap-2 px-3 pt-2">
      <Notice
        message={gt`${plural(
          { count },
          {
            "=1": part`${{ master }} has changed since T3 Code held the working copy of it from ${{ threads }} (${{ size: formatAttachmentSize(props.behind.bytes, messages, locale) }}). T3 Code can't tell whether that thread's work reached the master. Delete it, or keep it until ${{
              date: new Date(props.behind.expiresAt).toLocaleDateString(undefined, {
                dateStyle: "medium",
              }),
            }}.`,
            other: part`${{ master }} has changed since T3 Code held ${{ count }} working copies of it from ${{ threads }} (${{ size: formatAttachmentSize(props.behind.bytes, messages, locale) }}). T3 Code can't tell whether those threads' work reached the master. Delete them, or keep them until ${{
              date: new Date(props.behind.expiresAt).toLocaleDateString(undefined, {
                dateStyle: "medium",
              }),
            }}.`,
          },
        )}`}
      />
      {canAnswer ? (
        <View className="flex-row gap-2">
          <Button
            label={gt({ context: "deletes held working copies" })`Delete`}
            tone="secondary"
            disabled={pending}
            onPress={confirmDelete}
          />
          <Button
            label={gt({ context: "keeps held working copies" })`Keep`}
            tone="secondary"
            disabled={pending}
            onPress={() => void answer(true)}
          />
        </View>
      ) : null}
    </View>
  );
}

export function StateMessage(props: { readonly children: ReactNode }) {
  return <View className="flex-1 items-center justify-center gap-4 px-6">{props.children}</View>;
}

export function BlenderStateCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly state: HostedBlenderThreadState;
}) {
  const gt = useGT();
  const messages = useMessages();
  if (props.state.status === "closed" || props.state.status === "crashed") {
    return (
      <KeptCopyCard
        environmentId={props.environmentId}
        threadId={props.threadId}
        copies={props.state.copies}
      />
    );
  }
  const [title, detail] = ((): readonly [string, string] => {
    switch (props.state.status) {
      case "unavailable":
        return [
          gt`Not available on this host`,
          gt`Hosted Blender needs a Linux server. You can still open 3D files in the file preview.`,
        ];
      case "notSetUp":
        return [gt`Hosted Blender isn't set up`, notSetUpDetail(props.state.missing, messages)];
      case "stopped":
        return [
          gt`No hosted Blender running`,
          gt`Open a .blend file in the file preview and choose Open in hosted Blender.`,
        ];
      case "failed":
        return [
          gt`Blender didn't start`,
          gt`Blender couldn't open the file on the hidden display. Check that Blender opens it, then open it in hosted Blender again.`,
        ];
      case "starting":
      case "running":
        return [
          gt`Starting Blender…`,
          gt`Opening ${{ name: fileName(props.state.relativePath) }} on the hidden display.`,
        ];
    }
  })();
  return (
    <StateMessage>
      {props.state.status === "starting" || props.state.status === "running" ? (
        <AppActivityIndicator colorClassName="accent-icon" />
      ) : null}
      <AppText className="text-center font-t3-medium text-base">{title}</AppText>
      <AppText className="text-center text-sm text-foreground-muted">{detail}</AppText>
    </StateMessage>
  );
}

/**
 * What a closed or crashed Blender left, newest first, with the Blender pane's choices for the
 * copy shown: the newest, until another listed under it is picked.
 */
export function KeptCopyCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly copies: Extract<HostedBlenderThreadState, { status: "closed" | "crashed" }>["copies"];
  /** The master's copy, shared by every thread whose master is that file. */
  readonly role?: "master";
}) {
  const gt = useGT();
  const m = useMessages();
  const canOperate = useAtomValue(
    hostedProgramEnvironment.reopen.permissionAtom(props.environmentId),
  );
  const reopen = useAtomCommand(hostedProgramEnvironment.reopen, { reportFailure: false });
  const dismiss = useAtomCommand(hostedProgramEnvironment.dismiss, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const copy = props.copies.find((kept) => kept.key === selected) ?? props.copies[0];
  const others = props.copies.filter((kept) => kept !== copy);
  const untitled = gt`Untitled scene`;
  const name = keptName(copy, untitled);
  const crashed = copy.kind === "crashed";
  const { recovery } = copy;
  // T3 opens only workspace files, so only there can it check where a restore would save.
  const reopenable = copy.file.kind === "workspace";
  // Older than the file on disk, which Open as last saved shows; Restore puts these back over it.
  const reloaded = copy.reloaded === true && recovery && !crashed;
  const missing = copy.missing === true;
  const run = async (action: "restore" | "fresh" | "dismiss") => {
    setPending(true);
    const input = {
      threadId: props.threadId,
      key: copy.key,
      profile: BLENDER_PROFILE_ID,
      ...(props.role === undefined ? {} : { role: props.role }),
    };
    const result = await (
      action === "dismiss"
        ? // `copy` is the one the confirmation showed: a copy kept since is left alone.
          dismiss({
            environmentId: props.environmentId,
            input: { ...input, ...(copy.keptAt === undefined ? {} : { keptAt: copy.keptAt }) },
          })
        : reopen({
            environmentId: props.environmentId,
            input: { ...input, restore: action === "restore" },
          })
    ).finally(() => setPending(false));
    if (result._tag === "Failure") {
      Dialog.alert(
        crashed ? m(msg("Couldn't restart Blender")) : m(msg("Couldn't reopen Blender")),
        stillSavingText(result.cause, name, m) ?? formatEnvironmentQueryError(result.cause, m),
      );
    }
  };
  const discard = () =>
    Dialog.confirm({
      title: crashed
        ? gt`Discard the autosave of ${{ name }}?`
        : gt`Discard the unsaved changes to ${{ name }}?`,
      message: gt`The file as last saved is kept. This can't be undone.`,
      confirmText: gt`Discard`,
      destructive: true,
      onConfirm: () => void run("dismiss"),
    });
  const path = copy.copyPath ?? "";
  const detail =
    copy.file.kind === "outside"
      ? recovery
        ? gt`${{ name }} is outside this project, so T3 Code can't reopen it. Its unsaved changes are kept at ${{ path }}.`
        : gt`${{ name }} is outside this project, so T3 Code can't reopen it.`
      : copy.file.kind === "untitled"
        ? recovery
          ? gt`T3 Code kept the unsaved changes to an untitled scene at ${{ path }}.`
          : gt`Blender had an untitled scene open, which T3 Code can't reopen.`
        : missing
          ? recovery
            ? gt`${{ name }} is no longer in this project, so T3 Code can't reopen it. Its unsaved changes are kept at ${{ path }}.`
            : gt`${{ name }} is no longer in this project, so T3 Code can't reopen it.`
          : copy.restoreFailed === true
            ? gt`Blender couldn't restore the copy of ${{ name }}. The copy is kept: try again, open the file as last saved, or discard the copy.`
            : crashed
              ? recovery
                ? gt`${{ name }} stopped unexpectedly. Restart opens the file as last saved, or restore its newest autosave.`
                : gt`${{ name }} stopped unexpectedly. Restart opens the file as last saved.`
              : reloaded
                ? gt`T3 Code kept these unsaved changes to ${{ name }} when Blender reloaded the file after it changed on disk. The file on disk is newer than them.`
                : recovery
                  ? gt`T3 Code closed ${{ name }} when this thread settled or T3 Code stopped, and kept its unsaved changes. Reopen restores them.`
                  : copy.held === true
                    ? gt`T3 Code moved ${{ name }} out of this project when the thread finished, and holds it for up to 30 days. Reopen puts it back and opens it.`
                    : gt`T3 Code closed ${{ name }} when this thread settled or T3 Code stopped.`;
  const actions: ReadonlyArray<{ readonly label: string; readonly onPress: () => void }> =
    !reopenable
      ? []
      : missing
        ? recovery
          ? [
              {
                label: crashed ? gt`Restore autosave` : gt`Reopen`,
                onPress: () => void run("restore"),
              },
            ]
          : []
        : reloaded
          ? [
              { label: gt`Open as last saved`, onPress: () => void run("fresh") },
              { label: gt`Restore changes`, onPress: () => void run("restore") },
            ]
          : crashed
            ? [
                { label: gt`Restart`, onPress: () => void run("fresh") },
                ...(recovery
                  ? [{ label: gt`Restore autosave`, onPress: () => void run("restore") }]
                  : []),
              ]
            : [
                { label: gt`Reopen`, onPress: () => void run("restore") },
                ...(recovery
                  ? [{ label: gt`Open as last saved`, onPress: () => void run("fresh") }]
                  : []),
              ];
  return (
    <StateMessage>
      <AppText className="text-center font-t3-medium text-base">
        {crashed ? gt`Blender crashed` : gt`Blender was closed`}
      </AppText>
      <AppText selectable className="text-center text-sm text-foreground-muted">
        {detail}
      </AppText>
      <OtherKeptCopies
        others={others}
        untitled={untitled}
        disabled={pending}
        onSelect={(other) => setSelected(other.key)}
      />
      {canOperate ? (
        <View className="flex-row flex-wrap justify-center gap-2">
          {actions.map((action, index) => (
            <Button
              key={action.label}
              label={action.label}
              tone={index === 0 ? "primary" : "secondary"}
              disabled={pending}
              onPress={action.onPress}
            />
          ))}
          {/* A held copy is deleted from Settings › Blender, never dismissed here. */}
          {copy.held === true && !recovery ? null : (
            <Button
              label={recovery ? gt`Discard` : gt`Dismiss`}
              tone="text"
              disabled={pending}
              onPress={recovery ? discard : () => void run("dismiss")}
            />
          )}
        </View>
      ) : null}
    </StateMessage>
  );
}

/**
 * A thread's program, watched live and controlled by touch once taken: its working Blender, its
 * master Blender, or another of its programs, each on its own route.
 */
export function ProgramStream({
  streamRef,
  onControl,
  onMemory,
  onFrame,
  onLive,
  ...props
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly program: HostedProgram;
  /** The thread's master Blender instead of its working one. */
  readonly master?: boolean;
  readonly muted: string;
  readonly bottomInset: number;
  readonly streamRef: RefObject<BlenderStreamRef | null>;
  readonly onControl: (control: HostedBlenderControl) => void;
  /** What the program uses and how it streams, as the server last said, for its details. */
  readonly onMemory?: (stats: BlenderStreamStats) => void;
  /** The page's answer to a `snapshot` command: the frame on screen, or null without one. */
  readonly onFrame?: (
    frame: { readonly dataUrl: string; readonly width: number; readonly height: number } | null,
  ) => void;
  /** An agent is acting in the program: touches wait until it lets go. */
  readonly agentActing: boolean;
  /** Whether the stream is playing: control and its actions mean nothing until it is. */
  readonly onLive?: (live: boolean) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const blender = props.program.id === BLENDER_PROFILE_ID;
  const programName = props.program.name;
  const [{ viewer, status, retryInMs }, dispatch] = useReducer(blenderViewerReducer, null, () =>
    initialBlenderViewer(uuidv4()),
  );
  // Once the host has said this session may not watch, no viewer mints a ticket or connects.
  const watchDenied = useEnvironmentScopeDenied(props.environmentId, AuthOrchestrationReadScope);
  const { access, failure, refresh } = useHostedBlenderStreamAccess(
    props.environmentId,
    viewer,
    props.program.id,
    !watchDenied,
  );
  // This viewer's access as last fetched: a brief loss of the app's own connection keeps its page,
  // which notices the network itself and hands back its last frame.
  const [held, setHeld] = useState<{
    readonly viewer: string;
    readonly access: NonNullable<typeof access>;
  } | null>(null);
  if (access !== null && (held?.viewer !== viewer || held.access !== access)) {
    setHeld({ viewer, access });
  }
  const pageAccess = access ?? (held?.viewer === viewer ? held.access : null);
  // The frame showing as the link went: kept behind the notice until the stream plays again.
  const [lastFrame, setLastFrame] = useState<string | null>(null);
  const accessState = streamAccessState({ watchDenied, failure });
  const denied = accessState === "denied";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- waits out the backoff after refused upgrades before the next viewer tries
  useEffect(() => {
    if (retryInMs === null || denied) return;
    const timer = setTimeout(() => dispatch({ type: "retry", viewer: uuidv4() }), retryInMs);
    return () => clearTimeout(timer);
  }, [retryInMs, denied]);
  // Ticket fetches the network failed since the stream was last live.
  const fetchFailures = useRef(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches the ticket again after a backoff once the network failed it, as a refused socket retries
  useEffect(() => {
    if (accessState !== "retry") return;
    fetchFailures.current += 1;
    const timer = setTimeout(refresh, unreachableRetryDelay(fetchFailures.current));
    return () => clearTimeout(timer);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- each new failure waits out the next backoff, though the state still says retry
  }, [accessState, failure, refresh]);
  const [control, setControl] = useState<HostedBlenderControl>(VIEW_ONLY);
  const [rate, setRate] = useState<HostedBlenderFrameRate | null>(null);
  const [frameSize, setFrameSize] = useState<{
    readonly width: number;
    readonly height: number;
  } | null>(null);
  const [memoryBytes, setMemoryBytes] = useState<number | null>(null);
  const [softwareEncode, setSoftwareEncode] = useState(false);
  const [takenOver, setTakenOver] = useState(false);
  // A new viewer mints a fresh ticket and starts a new WebView.
  const restart = (cause: "refused" | "reconnect") => {
    changeControl(VIEW_ONLY);
    dispatch({ type: cause, viewer: uuidv4() });
  };
  const changeControl = (next: HostedBlenderControl) => {
    if (control.controller === "you" && next.controller === "another-viewer") setTakenOver(true);
    if (next.controller === "you") setTakenOver(false);
    setControl(next);
    onControl(next);
  };
  const loseControl = useEffectEvent(() => changeControl(VIEW_ONLY));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a denial ends the stream, so the toolbar in the parent goes view-only with it
  useEffect(() => {
    if (denied) loseControl();
  }, [denied]);
  const onMessage = (message: BlenderStreamMessage) => {
    switch (message.type) {
      case "status":
        if (message.status === "live") {
          fetchFailures.current = 0;
          setLastFrame(null);
        }
        return dispatch({ type: "status", status: message.status });
      case "control":
        return changeControl({ canOperate: message.canOperate, controller: message.controller });
      case "rate":
        return setRate(message);
      case "frameSize":
        return setFrameSize({ width: message.width, height: message.height });
      case "stats":
        onMemory?.(message);
        setSoftwareEncode(message.softwareEncode === true);
        return setMemoryBytes(message.memoryBytes);
      case "snapshot":
        return onFrame?.(message.frame);
      case "lastFrame":
        if (message.frame !== null) setLastFrame(message.frame.dataUrl);
        return;
      case "unauthorized":
        return restart("refused");
    }
  };
  const live = status === "live" && accessState === "ready";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the status row lives in the parent, which shows control actions only while the stream plays
  useEffect(() => onLive?.(live), [live, onLive]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the toolbar lives in the parent; leaving the stream leaves this device view-only there
  useEffect(() => () => onControl(VIEW_ONLY), [onControl]);
  // The stream's own state while it isn't live, never the control it had before.
  const statusText =
    status === "connecting"
      ? gt`Connecting…`
      : status !== "live"
        ? gt`Not connected`
        : control.controller === "you"
          ? gt`You're in control`
          : control.controller === "another-viewer"
            ? gt`Another device is in control`
            : control.canOperate
              ? gt`Watching. Tap to take control.`
              : gt({ context: "hosted Blender pane status, viewing without control" })`Watching`;
  const stats = [
    frameSize ? `${frameSize.width}×${frameSize.height}` : null,
    // A rate from before the link died would read as current.
    rate && status === "live" ? `${rate.framesPerSecond} fps` : null,
    memoryBytes !== null ? formatAttachmentSize(memoryBytes, messages, locale) : null,
  ]
    .filter((part) => part !== null)
    .join(" · ");
  const overlay =
    status === "live"
      ? null
      : status === "full"
        ? blender
          ? gt`Too many people are watching this Blender. Try again later.`
          : gt`Too many people are watching ${{ program: programName }}. Try again later.`
        : status === "unsupported"
          ? gt`This device can't play the ${{ program: programName }} stream.`
          : status === "unreachable"
            ? gt`Can't reach the stream from this network. Still trying.`
            : status === "error"
              ? blender
                ? gt`Blender viewer stopped unexpectedly.`
                : gt`The ${{ program: programName }} viewer stopped unexpectedly.`
              : status === "stopped"
                ? ""
                : null;
  return (
    <View className="flex-1">
      <View
        className="m-2 flex-1 overflow-hidden rounded-xl bg-black"
        // A fold changes the view's size; the page sizes the display to it once it settles.
        onLayout={() => streamRef.current?.command({ type: "measure" })}
      >
        {pageAccess && !denied ? (
          <BlenderStreamWebView
            key={viewer}
            ref={streamRef}
            access={pageAccess}
            threadId={props.threadId}
            {...(props.master === true ? { master: true } : {})}
            drag={blender ? "orbit" : "select"}
            viewportLabel={blender ? gt`Blender viewport` : gt`${{ program: programName }} window`}
            colors={{ background: "#000000", muted: props.muted }}
            onMessage={onMessage}
            onFailed={() => {
              // A dead page holds nothing; the server gives control back when it disconnects.
              changeControl(VIEW_ONLY);
              dispatch({ type: "status", status: "error" });
            }}
          />
        ) : null}
        {lastFrame !== null && status !== "live" && !denied ? (
          <Image
            accessibilityIgnoresInvertColors
            source={{ uri: lastFrame }}
            resizeMode="contain"
            style={StyleSheet.absoluteFill}
          />
        ) : null}
        {/* Over any frame a viewer showed before: a denial or a lost ticket outranks it. */}
        {status !== "live" || accessState !== "ready" ? (
          <View
            className={cn(
              "absolute inset-0 items-center justify-center gap-4 px-6",
              // A link that died keeps its last frame, dimmed under the notice.
              status === "unreachable" && accessState === "ready" && lastFrame !== null
                ? "bg-black/40"
                : "bg-black",
            )}
          >
            {accessState === "denied" ? (
              <AppText accessibilityRole="alert" className="text-center text-sm text-white/80">
                {gt`This session can't watch this program.`}
              </AppText>
            ) : accessState === "retry" ? (
              // Retried on its own after a backoff; Reconnect tries at once.
              <>
                <AppText accessibilityRole="alert" className="text-center text-sm text-white/80">
                  {gt`Can't reach the stream from this network. Still trying.`}
                </AppText>
                <View className="self-center">
                  <Button label={gt`Reconnect`} tone="secondary" onPress={refresh} />
                </View>
              </>
            ) : overlay === null ? (
              <AppActivityIndicator color="#ffffff" />
            ) : (
              <>
                <AppText
                  accessibilityRole={status === "unreachable" ? "alert" : undefined}
                  className="text-center text-sm text-white/80"
                >
                  {overlay}
                </AppText>
                {status === "error" || status === "full" || status === "unreachable" ? (
                  <View className="self-center">
                    <Button
                      label={gt`Reconnect`}
                      tone="secondary"
                      onPress={() => restart("reconnect")}
                    />
                  </View>
                ) : null}
              </>
            )}
          </View>
        ) : null}
        {status === "live" && props.agentActing ? <AgentBlockedLayer /> : null}
      </View>
      {takenOver ? (
        <View className="px-3">
          <Notice
            message={gt`Another device took control of ${{ program: programName }}`}
            onDismiss={() => setTakenOver(false)}
            dismissLabel={gt`Dismiss`}
          />
        </View>
      ) : null}
      <View
        className="flex-row items-center gap-3 px-4 pt-1"
        style={{ paddingBottom: Math.max(props.bottomInset, 8) }}
      >
        <AppText numberOfLines={1} className="flex-1 text-xs text-foreground-muted">
          {statusText}
        </AppText>
        {softwareEncode ? (
          <AppText numberOfLines={1} className="text-xs text-warning-foreground">
            {gt({
              context: "the stream is encoded on the CPU, the GPU encoder refused it",
            })`Software encode`}
          </AppText>
        ) : null}
        {stats ? (
          <AppText className="font-mono text-xs text-foreground-muted">{stats}</AppText>
        ) : null}
      </View>
    </View>
  );
}

/** Over the stream while an agent acts: touches stop here, and the first one says why. */
function AgentBlockedLayer() {
  const gt = useGT();
  const [attempted, setAttempted] = useState(false);
  return (
    <Pressable
      className="absolute inset-0 items-center justify-center p-4"
      accessibilityLabel={gt`Agent working: interaction blocked`}
      onPressIn={() => setAttempted(true)}
    >
      {attempted ? (
        <AppText className="rounded-lg bg-black/75 px-5 py-3 text-center font-t3-bold text-lg tracking-wide text-white uppercase">
          {gt`Agent working: interaction blocked`}
        </AppText>
      ) : null}
    </Pressable>
  );
}
