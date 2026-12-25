import { useAtomValue } from "@effect/atom-react";
import { useIsFocused, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  type HostedBlenderControl,
  VIEW_ONLY,
} from "@t3tools/client-runtime/hosted-blender/stream";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import {
  BLENDER_NAME,
  blenderHosting,
  blenderUnsaved,
  blendFileName,
  notEnoughMemoryQuestion,
  programOfThread,
  quitFileOf,
  servesHostedPrograms,
  stillSavingText,
} from "@t3tools/client-runtime/state/hosted-program-environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  activeRailId,
  copyTargetFor,
  masterClosesWhenHidden,
  createMasterSideTracker,
  masterOpensWhenShown,
  shownCopyTarget,
  railItems,
  railTap,
  type RailItem,
} from "@t3tools/client-runtime/state/hosted-programs";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  HostedBlenderError,
  type HostedBlenderKeptCopy,
  type HostedBlenderMasterState,
  type HostedBlenderRole,
  type HostedBlenderRunningState,
  type HostedBlenderThreadState,
  type HostedProgramState,
} from "@t3tools/contracts/hostedBlender";
import {
  BLENDER_PROFILE_ID,
  type HostedProgram,
  hostedProgramAllowsAgents,
} from "@t3tools/contracts/hostedProgram";
import { formatBytes } from "@t3tools/shared/formatBytes";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react-native";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ControlPill } from "../../components/ui/ControlPill";
import * as Dialog from "../../components/ui/Dialog";
import { GlassSurface } from "../../components/ui/GlassSurface";
import { Notice } from "../../components/ui/Notice";
import { PaneSheet } from "../../components/ui/PaneSheet";
import { SheetCloseButton } from "../../components/ui/SheetHeader";
import { useAppForeground } from "../../lib/appState";
import { cn } from "../../lib/cn";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { formSheetDetents } from "../../native/sheet-surface";
import {
  hostedProgramEnvironment,
  useHostedBlenderMasterState,
  useHostedProgramState,
} from "../../state/hostedBlender";
import { formatEnvironmentQueryError } from "../../state/query";
import { environmentServerConfigsAtom } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  BlenderStateCard,
  HeldCopiesNotice,
  KeptCopyCard,
  OtherKeptCopies,
  ProgramStream,
  ReloadNotices,
  StateMessage,
} from "../blender/BlenderPane";
import type { BlenderStreamStats } from "../blender/blender-stream-document";
import type { BlenderStreamRef } from "../blender/BlenderStreamWebView";
import { RailLayout } from "../layout/RailLayout";
import { openSettings } from "../settings/settings-navigation";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { CopiesSheet } from "./CopiesSheet";
import { ProgramRail } from "./ProgramRail";
import { useCopyBack } from "./useCopyBack";
import { type ProgramFrame, useProgramScreenshot } from "./useProgramScreenshot";
import { useQuitProgram } from "./useQuitProgram";

const BLENDER: HostedProgram = { id: BLENDER_PROFILE_ID, name: BLENDER_NAME };
const fileName = (relativePath: string) => relativePath.slice(relativePath.lastIndexOf("/") + 1);

interface Thread {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

/** What the Programs screen and its deep link name: the thread, and the program and copy shown. */
export type ProgramsRouteParams = {
  readonly environmentId: string;
  readonly threadId: string;
  readonly program?: string;
  readonly role?: HostedBlenderRole;
};

/** The thread's hosted programs: one stream at a time, chosen from a row or rail of programs. */
export function ProgramsRouteScreen({ route }: StaticScreenProps<ProgramsRouteParams>) {
  const navigation = useNavigation();
  const onClose = () => navigation.goBack();
  const { environmentId, threadId } = route.params;
  const isBlankLink = environmentId.trim().length === 0 || threadId.trim().length === 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pops a deep-linked route with a blank environment or thread off the navigator
  useEffect(() => {
    if (isBlankLink) onClose();
  }, [isBlankLink, onClose]);
  if (isBlankLink) return null;
  return (
    <ProgramsScreen
      environmentId={EnvironmentId.make(environmentId)}
      threadId={ThreadId.make(threadId)}
      program={route.params.program}
      role={route.params.role ?? "working"}
      // The route holds what is shown, so a deep link opens it and Back keeps it.
      onShow={(next) => navigation.setParams(next)}
      onClose={onClose}
    />
  );
}

function ProgramsScreen(
  props: Thread & {
    readonly program: string | undefined;
    readonly role: HostedBlenderRole;
    readonly onShow: (next: {
      readonly program?: string;
      readonly role?: HostedBlenderRole;
    }) => void;
    readonly onClose: () => void;
  },
) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { themeVariables } = useAppearancePreferences();
  const working = useHostedProgramState(props);
  const master = useHostedBlenderMasterState(props).data;
  const items = railItems(working.data, master, props.role);
  const activeId = activeRailId(items, props.program);
  const active = items.find((item) => item.id === activeId) ?? null;
  const [copiesOpen, setCopiesOpen] = useState(false);
  const serves = servesHostedPrograms(
    useAtomValue(environmentServerConfigsAtom).get(props.environmentId),
  );
  const canCopyBack = useAtomValue(
    hostedProgramEnvironment.copyBack.permissionAtom(props.environmentId),
  );
  const copyBack = useCopyBack(props);
  const opener = useOpenMaster(props);
  const releaseMaster = useAtomCommand(hostedProgramEnvironment.quit, { reportFailure: false });
  // Blender's side as the server last heard it, per thread, since a link can move this screen to
  // another thread: a deep link to Master opens it too.
  const [told] = useState(createMasterSideTracker);
  const scope = `${props.environmentId}:${props.threadId}`;
  const backToMaster = () => {
    told.tell(scope, "master");
    props.onShow({ program: BLENDER_PROFILE_ID, role: "master" });
  };
  const masterQuit = useQuitProgram({
    environmentId: props.environmentId,
    threadId: props.threadId,
    program: BLENDER,
    role: "master",
    onCancel: backToMaster,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the server which side the screen shows, once it knows the master, whoever switched it (the copies sheet, a file open, a deep link)
  useEffect(() => {
    const step = told.next(scope, props.role, master);
    if (props.role === "working") opener.dismiss();
    switch (step) {
      case "open":
        if (masterOpensWhenShown(master)) void opener.open(master.relativePath);
        return;
      case "close":
        // Shown on the working copy already; Cancel goes back to the master.
        if (masterClosesWhenHidden(master)) masterQuit.askToQuit(master);
        return;
      case "release":
        // Released whatever its state, so an open on its way can't keep it running for nobody.
        void releaseMaster({
          environmentId: props.environmentId,
          input: {
            threadId: props.threadId,
            save: false,
            role: "master",
            profile: BLENDER_PROFILE_ID,
          },
        });
        return;
      case "none":
        return;
    }
  }, [
    told,
    scope,
    props.role,
    master,
    opener,
    masterQuit,
    releaseMaster,
    props.environmentId,
    props.threadId,
  ]);
  const showCopy = (role: HostedBlenderRole) =>
    props.onShow({ program: activeId ?? BLENDER_PROFILE_ID, role });
  const target = activeId === null ? undefined : copyTargetFor(working.data, activeId);
  const onTap = (item: RailItem) => {
    switch (railTap({ activeId, copiesOpen }, item)) {
      case "switch":
        setCopiesOpen(false);
        return props.onShow({ program: item.id });
      case "openCopies":
        return setCopiesOpen(true);
      case "closeCopies":
        return setCopiesOpen(false);
      case "none":
        return;
    }
  };
  return (
    <View className="flex-1" style={{ backgroundColor: themeVariables["--color-sheet-solid"] }}>
      <RailLayout
        renderBar={(row) => (
          <View className="px-3" style={{ paddingTop: Math.max(insets.top, 12) }}>
            <GlassSurface className="flex-row items-center gap-1 p-1">
              <SheetCloseButton accessibilityLabel={gt`Close programs`} onClose={props.onClose} />
              {row === null ? (
                <AppText numberOfLines={1} className="flex-1 px-1 font-t3-medium text-base">
                  {gt`Programs`}
                </AppText>
              ) : (
                <ScrollView horizontal showsHorizontalScrollIndicator={false} className="flex-1">
                  {row}
                </ScrollView>
              )}
            </GlassSurface>
          </View>
        )}
        renderRail={(orientation) =>
          items.length === 0 ? null : (
            <ProgramRail
              items={items}
              activeId={activeId}
              orientation={orientation}
              onTap={onTap}
            />
          )
        }
      >
        <ProgramContent
          // Each program and copy keeps its own control, details and stream.
          key={`${activeId ?? "none"}:${props.role}`}
          {...props}
          working={working.data}
          workingError={working.error}
          onRetry={working.refresh}
          master={master}
          opener={opener}
          activeId={activeId}
          copies={active?.copies !== null && active?.copies !== undefined}
        />
      </RailLayout>
      <CopiesSheet
        item={active}
        open={copiesOpen}
        onClose={() => setCopiesOpen(false)}
        // Only Blender has a master to show; another program's sheet offers its working copy alone.
        onShowCopy={showCopy}
        {...(serves && canCopyBack && target !== undefined
          ? { onCopyBack: () => copyBack(target) }
          : {})}
      />
    </View>
  );
}

/** The program shown: Blender's working copy or master, or another of the thread's programs. */
function ProgramContent(
  props: Thread & {
    readonly working: HostedBlenderThreadState | null;
    readonly workingError: string | null;
    readonly onRetry: () => void;
    readonly master: HostedBlenderMasterState | null;
    readonly opener: MasterOpener;
    readonly activeId: string | null;
    readonly role: HostedBlenderRole;
    readonly copies: boolean;
  },
) {
  const gt = useGT();
  const { themeVariables } = useAppearancePreferences();
  const working = props.working;
  if (working === null) {
    return (
      <StateMessage>
        {props.workingError ? (
          <>
            <AppText selectable className="text-center text-sm text-foreground-muted">
              {props.workingError}
            </AppText>
            <View className="items-center">
              <Button label={gt`Retry`} tone="secondary" onPress={props.onRetry} />
            </View>
          </>
        ) : (
          <AppActivityIndicator color={themeVariables["--color-icon"]} />
        )}
      </StateMessage>
    );
  }
  // Asked above whichever program shows, until it is answered.
  const heldBehind = "heldBehind" in working ? working.heldBehind : undefined;
  const notice =
    heldBehind === undefined ? null : (
      <HeldCopiesNotice environmentId={props.environmentId} behind={heldBehind} />
    );
  if (props.activeId !== null && props.activeId !== BLENDER_PROFILE_ID) {
    const other = programOfThread(working, props.activeId);
    return (
      <View className="flex-1">
        {notice}
        {other === null ? (
          <BlenderStateCard
            environmentId={props.environmentId}
            threadId={props.threadId}
            state={working}
          />
        ) : (
          <OtherProgram
            environmentId={props.environmentId}
            threadId={props.threadId}
            state={other}
            thread={working}
          />
        )}
      </View>
    );
  }
  const copy = props.copies ? props.role : null;
  return (
    <View className="flex-1">
      {notice}
      {copy === "master" ? (
        <MasterBlender
          environmentId={props.environmentId}
          threadId={props.threadId}
          state={props.master}
          opener={props.opener}
        />
      ) : working.status === "running" ? (
        <RunningProgram
          environmentId={props.environmentId}
          threadId={props.threadId}
          state={working}
          program={BLENDER}
          copy={copy}
        />
      ) : (
        <>
          <StatusLead program={BLENDER} copy={copy} file={null} />
          <BlenderStateCard
            environmentId={props.environmentId}
            threadId={props.threadId}
            state={working}
          />
        </>
      )}
    </View>
  );
}

function MasterBlender(
  props: Thread & {
    readonly state: HostedBlenderMasterState | null;
    readonly opener: MasterOpener;
  },
) {
  const gt = useGT();
  const state = props.state;
  const lead = (
    <StatusLead
      program={BLENDER}
      copy="master"
      file={state === null || state.status === "none" ? null : fileName(state.relativePath)}
    />
  );
  if (state?.status === "running") {
    return (
      <>
        {state.desktopUnchecked === true ? (
          <View className="px-3 pt-2">
            <Notice
              message={gt`A desktop Blender T3 Code couldn't ask was running when the master opened, and may have it open too. Whichever saves second overwrites the other's work.`}
            />
          </View>
        ) : null}
        <RunningProgram {...props} state={state} program={BLENDER} copy="master" role="master" />
      </>
    );
  }
  if (state?.status === "closed" || state?.status === "crashed") {
    return (
      <>
        {lead}
        <KeptCopyCard {...props} copies={state.copies} role="master" />
      </>
    );
  }
  if (state?.status === "notOpen" || state?.status === "failed") {
    return (
      <>
        {lead}
        <MasterCard {...props} state={state} opener={props.opener} />
      </>
    );
  }
  return (
    <>
      {lead}
      <StateMessage>
        <AppActivityIndicator colorClassName="accent-icon" />
        {state?.status === "starting" ? (
          <AppText className="text-center font-t3-medium text-base">{gt`Starting Blender…`}</AppText>
        ) : null}
      </StateMessage>
    </>
  );
}

const isHostedBlenderError = Schema.is(HostedBlenderError);

type MasterOpener = ReturnType<typeof useOpenMaster>;

/**
 * Opens the thread's master, as choosing the Master side does. A refusal stays on that side (memory
 * with who holds it, offering Open anyway), never an alert that goes.
 */
function useOpenMaster(props: Thread) {
  const locale = useFormattingLocale();
  const m = useMessages();
  const openMaster = useAtomCommand(hostedProgramEnvironment.openMaster, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<{
    readonly text: string;
    readonly openAnyway: boolean;
  } | null>(null);
  const open = async (relativePath: string, openAnyway = false) => {
    setBusy(true);
    const result = await openMaster({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, ...(openAnyway ? { openAnyway } : {}) },
    }).finally(() => setBusy(false));
    if (result._tag === "Success") return setRefusal(null);
    const error = squashAtomCommandFailure(result);
    // A kept copy of the master comes first: its card is the answer.
    if (isHostedBlenderError(error) && error.reason === "recoveryPending") return setRefusal(null);
    const list = new Intl.ListFormat(locale, { type: "conjunction" });
    const memory = notEnoughMemoryQuestion(error, formatBytes, m, (items) => list.format(items));
    setRefusal({
      text:
        memory ??
        stillSavingText(result.cause, fileName(relativePath), m) ??
        formatEnvironmentQueryError(result.cause, m),
      openAnyway: memory !== null,
    });
  };
  return { open, busy, refusal, dismiss: () => setRefusal(null) };
}

/** A master T3 Code isn't running: open it here, or move it in from the desktop Blender. */
function MasterCard(
  props: Thread & {
    readonly state: Extract<HostedBlenderMasterState, { status: "notOpen" | "failed" }>;
    readonly opener: MasterOpener;
  },
) {
  const gt = useGT();
  const m = useMessages();
  const canOpen = useAtomValue(
    hostedProgramEnvironment.openMaster.permissionAtom(props.environmentId),
  );
  const canMove = useAtomValue(
    hostedProgramEnvironment.moveIntoT3.permissionAtom(props.environmentId),
  );
  const moveIntoT3 = useAtomCommand(hostedProgramEnvironment.moveIntoT3, { reportFailure: false });
  const [moving, setMoving] = useState(false);
  const { state, opener } = props;
  const busy = moving || opener.busy;
  const name = fileName(state.relativePath);
  const run = async (action: "open" | "move") => {
    if (action === "open") return opener.open(state.relativePath);
    setMoving(true);
    // Move names the master shown, so a stale tap can't move a different one.
    const result = await moveIntoT3({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, relativePath: state.relativePath },
    }).finally(() => setMoving(false));
    if (result._tag === "Success") return;
    Dialog.alert(
      gt`Couldn't move into T3 Code`,
      stillSavingText(result.cause, name, m) ?? formatEnvironmentQueryError(result.cause, m),
    );
  };
  const onDesktop = state.status === "notOpen" && state.desktop === "open";
  const title =
    state.status === "failed"
      ? gt`Blender didn't start`
      : onDesktop
        ? gt`Open in your desktop Blender`
        : gt`Master not open in T3 Code`;
  const detail =
    state.status === "failed"
      ? gt`Blender couldn't open ${{ name }} on the hidden display. Check that Blender opens it, then open it again.`
      : state.desktop === "open"
        ? state.desktopDirty
          ? gt`Move into T3 Code saves ${{ name }} in your desktop Blender, with its unsaved changes, quits that Blender and opens the file here. Its undo history is lost.`
          : gt`Move into T3 Code saves ${{ name }} in your desktop Blender, quits that Blender and opens the file here. Its undo history is lost.`
        : state.desktop === "noAddon"
          ? gt`A desktop Blender is running, but T3 Code can't reach its MCP add-on to see whether it has ${{ name }} open. Save and close the file there before opening it here.`
          : gt`${{ name }} isn't open in a master Blender. Agents copy their proven changes into it there.`;
  const refusal = opener.refusal;
  return (
    <StateMessage>
      {refusal === null ? null : (
        <View className="gap-2 self-stretch">
          <Notice
            tone="danger"
            message={gt`The master didn't open: ${{ reason: refusal.text }}`}
            onDismiss={opener.dismiss}
          />
          {refusal.openAnyway ? (
            <View className="self-center">
              <Button
                label={gt`Open anyway`}
                tone="secondary"
                disabled={busy}
                onPress={() => void opener.open(state.relativePath, true)}
              />
            </View>
          ) : null}
        </View>
      )}
      <AppText className="text-center font-t3-medium text-base">{title}</AppText>
      <AppText className="text-center text-sm text-foreground-muted">{detail}</AppText>
      {state.status === "failed" && state.lastOutput !== undefined ? (
        <LastOutput lines={state.lastOutput} />
      ) : null}
      {/* Android's Button starts itself on its line; a content-wide box centres it. */}
      {onDesktop ? (
        canMove ? (
          <View className="self-center">
            <Button
              label={gt`Move into T3 Code`}
              disabled={busy}
              onPress={() => void run("move")}
            />
          </View>
        ) : null
      ) : canOpen ? (
        <View className="self-center">
          <Button
            label={gt`Open in T3 Code`}
            tone="secondary"
            disabled={busy}
            onPress={() => void run("open")}
          />
        </View>
      ) : null}
    </StateMessage>
  );
}

type EndedProgram = Extract<HostedProgramState, { status: "closed" | "crashed" }>;
const ended = (state: HostedProgramState): state is EndedProgram =>
  state.status === "closed" || state.status === "crashed";

/** Another of the thread's programs: its stream, what its last run left, or a failed start. */
function OtherProgram(
  props: Thread & {
    readonly state: HostedProgramState;
    /** The thread's own state, which names its working copy. */
    readonly thread: HostedBlenderThreadState;
  },
) {
  const gt = useGT();
  const { state } = props;
  const { program } = state;
  if (state.status === "running") {
    // The thread's working copy, when this program has it open; it has no master to show.
    const shown = shownCopyTarget(props.thread, program.id, state.relativePath);
    return (
      <RunningProgram
        environmentId={props.environmentId}
        threadId={props.threadId}
        state={state}
        program={program}
        copy={shown === undefined ? null : "working"}
      />
    );
  }
  return (
    <View className="flex-1">
      <StatusLead program={program} copy={null} file={null} />
      {state.status === "starting" ? (
        <StateMessage>
          <AppActivityIndicator colorClassName="accent-icon" />
          <AppText className="text-center font-t3-medium text-base">
            {gt`Starting ${{ program: program.name }}…`}
          </AppText>
        </StateMessage>
      ) : ended(state) ? (
        <OtherReopenCard
          environmentId={props.environmentId}
          threadId={props.threadId}
          state={state}
        />
      ) : (
        <OtherFailedCard
          environmentId={props.environmentId}
          threadId={props.threadId}
          program={program}
          lastOutput={state.status === "failed" ? state.lastOutput : undefined}
        />
      )}
    </View>
  );
}

/**
 * What another program's last run left: its copies, the newest shown until another is picked,
 * which Reopen opens again or Dismiss lets go. Stopped, no hook of another program restores.
 */
function OtherReopenCard(
  props: Thread & {
    readonly state: EndedProgram;
  },
) {
  const gt = useGT();
  const m = useMessages();
  const canOperate = useAtomValue(
    hostedProgramEnvironment.reopen.permissionAtom(props.environmentId),
  );
  const reopen = useAtomCommand(hostedProgramEnvironment.reopen, { reportFailure: false });
  const dismiss = useAtomCommand(hostedProgramEnvironment.dismiss, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const { program, copies } = props.state;
  const copy = copies.find((kept) => kept.key === selected) ?? copies[0];
  const untitled = gt`Untitled`;
  const name =
    copy.file.kind === "untitled"
      ? untitled
      : fileName(copy.file.kind === "workspace" ? copy.file.relativePath : copy.file.path);
  // Kept work, its copy's or the program's own, goes only once the person agrees.
  const keepsWork = copy.recovery || copy.programRecovery === true;
  const run = async (action: "fresh" | "dismiss", shown: HostedBlenderKeptCopy = copy) => {
    setPending(true);
    const input = { threadId: props.threadId, key: shown.key, profile: program.id };
    const result = await (
      action === "dismiss"
        ? // `shown` is the one the confirmation showed: a copy kept since is left alone.
          dismiss({
            environmentId: props.environmentId,
            input: { ...input, ...(shown.keptAt === undefined ? {} : { keptAt: shown.keptAt }) },
          })
        : reopen({
            environmentId: props.environmentId,
            input: { ...input, restore: false },
          })
    ).finally(() => setPending(false));
    if (result._tag === "Failure") {
      Dialog.alert(
        gt`Couldn't reopen ${{ program: program.name }}`,
        formatEnvironmentQueryError(result.cause, m),
      );
    }
  };
  const discard = (shown: HostedBlenderKeptCopy) =>
    Dialog.confirm({
      title:
        shown.kind === "crashed"
          ? gt`Discard the autosave of ${{ name }}?`
          : gt`Discard the unsaved changes to ${{ name }}?`,
      message: gt`The file as last saved is kept. This can't be undone.`,
      confirmText: gt`Discard`,
      destructive: true,
      onConfirm: () => void run("dismiss", shown),
    });
  return (
    <StateMessage>
      <AppText className="text-center font-t3-medium text-base">
        {copy.kind === "crashed"
          ? gt`${{ program: program.name }} crashed`
          : gt`${{ program: program.name }} was closed`}
      </AppText>
      <AppText className="text-center text-sm text-foreground-muted">
        {gt`It had ${{ name }} open.`}
      </AppText>
      {copy.programRecovery === true ? (
        <AppText className="text-center text-sm text-foreground-muted">
          {gt`${{ program: program.name }} will offer its recovery when you reopen.`}
        </AppText>
      ) : null}
      {copy.copyPath === undefined ? null : (
        <AppText selectable className="text-center font-mono text-xs text-foreground-muted">
          {copy.copyPath}
        </AppText>
      )}
      <OtherKeptCopies
        others={copies.filter((kept) => kept !== copy)}
        untitled={untitled}
        disabled={pending}
        onSelect={(other) => setSelected(other.key)}
      />
      {canOperate ? (
        <View className="flex-row flex-wrap justify-center gap-2">
          {copy.file.kind === "workspace" || copy.startsEmpty === true ? (
            <Button label={gt`Reopen`} disabled={pending} onPress={() => void run("fresh")} />
          ) : null}
          {/* A held copy is deleted from Settings › Hosted programs, never dismissed here. */}
          {copy.held === true && !keepsWork ? null : (
            <Button
              label={keepsWork ? gt`Discard` : gt`Dismiss`}
              tone="text"
              disabled={pending}
              onPress={() => (keepsWork ? discard(copy) : void run("dismiss"))}
            />
          )}
        </View>
      ) : null}
    </StateMessage>
  );
}

/** A program's last lines of output as it exited, which usually say why it didn't start. */
function LastOutput(props: { readonly lines: ReadonlyArray<string> }) {
  const gt = useGT();
  return (
    <View className="gap-1 self-stretch">
      <AppText className="text-center text-sm text-foreground-muted">{gt`Its last output:`}</AppText>
      <AppText selectable className="font-mono text-xs text-foreground-muted">
        {props.lines.join("\n")}
      </AppText>
    </View>
  );
}

/** Another program's start failed; opening its file again retries, and Dismiss clears it. */
function OtherFailedCard(
  props: Thread & {
    readonly program: HostedProgram;
    /** The program's last lines of output, which usually say why. */
    readonly lastOutput: ReadonlyArray<string> | undefined;
  },
) {
  const gt = useGT();
  const canOperate = useAtomValue(
    hostedProgramEnvironment.dismiss.permissionAtom(props.environmentId),
  );
  const dismiss = useAtomCommand(hostedProgramEnvironment.dismiss);
  return (
    <StateMessage>
      <AppText className="text-center font-t3-medium text-base">
        {gt`${{ program: props.program.name }} didn't start`}
      </AppText>
      {props.lastOutput === undefined ? null : <LastOutput lines={props.lastOutput} />}
      {canOperate ? (
        <View className="self-center">
          <Button
            label={gt`Dismiss`}
            tone="text"
            onPress={() =>
              void dismiss({
                environmentId: props.environmentId,
                input: { threadId: props.threadId, profile: props.program.id },
              })
            }
          />
        </View>
      ) : null}
    </StateMessage>
  );
}

/** The program, which copy shows, and its file: the status row's start, alone over a card. */
function StatusLead(props: {
  readonly program: HostedProgram;
  readonly copy: HostedBlenderRole | null;
  readonly file: string | null;
  readonly unsaved?: "yes" | "no" | "unknown";
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  return (
    <View
      accessibilityLabel={gt`${{ program: props.program.name }} status`}
      className="min-h-11 flex-row items-center gap-2 border-b border-border-subtle px-4 py-1"
    >
      <AppText className="font-t3-bold text-sm">{props.program.name}</AppText>
      {props.copy === null ? null : (
        <AppText className="text-xs text-foreground-muted">
          {props.copy === "master"
            ? gt({ context: "the master .blend file" })`Master`
            : gt`Working copy`}
        </AppText>
      )}
      <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
        {props.file === null ? null : (
          <AppText numberOfLines={1} className="shrink font-mono text-xs">
            {props.file}
          </AppText>
        )}
        {props.unsaved === "yes" || props.unsaved === "unknown" ? (
          <View
            accessibilityRole="image"
            accessibilityLabel={
              props.unsaved === "yes" ? gt`Unsaved changes` : gt`Can't tell if unsaved`
            }
            className={cn(
              "h-1.5 w-1.5 rounded-full",
              props.unsaved === "yes" ? "bg-warning" : "border border-warning",
            )}
          />
        ) : null}
      </View>
      {props.children}
    </View>
  );
}

/**
 * A running program: the status row (its file, unsaved, the agent's lock, control and details),
 * what is waiting on it, and its stream while the screen is in front.
 */
function RunningProgram(
  props: Thread & {
    readonly state: HostedBlenderRunningState;
    readonly program: HostedProgram;
    readonly copy: HostedBlenderRole | null;
    readonly role?: "master";
  },
) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { themeVariables } = useAppearancePreferences();
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const [control, setControl] = useState<HostedBlenderControl>(VIEW_ONLY);
  // Control actions only while the stream plays: a replacement socket can say who controls
  // before any frame, while the notice says the stream can't be reached.
  const [streamLive, setStreamLive] = useState(false);
  const [streamStats, setStreamStats] = useState<BlenderStreamStats | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const streamRef = useRef<BlenderStreamRef>(null);
  // The stream's answer to a frame request, which Screenshot waits on.
  const frameRequest = useRef<((frame: ProgramFrame | null) => void) | null>(null);
  const blender = props.program.id === BLENDER_PROFILE_ID;
  const { canOperate, controller } = streamLive && focused && foreground ? control : VIEW_ONLY;
  const locked = props.state.agentActing === true;
  const name = blendFileName(quitFileOf(props.state), blender ? gt`Untitled scene` : gt`Untitled`);
  const screenshot = useProgramScreenshot({
    environmentId: props.environmentId,
    threadId: props.threadId,
    ...(props.role === undefined ? {} : { role: props.role }),
    name,
    streamFrame: () =>
      new Promise((resolve) => {
        const stream = streamRef.current;
        if (stream === null) return resolve(null);
        frameRequest.current?.(null);
        frameRequest.current = resolve;
        stream.command({ type: "snapshot" });
        // A page that never answers leaves no screenshot waiting.
        setTimeout(() => {
          if (frameRequest.current !== resolve) return;
          frameRequest.current = null;
          resolve(null);
        }, 3_000);
      }),
  });
  return (
    <View className="flex-1">
      <StatusLead
        program={props.program}
        copy={props.copy}
        file={name}
        unsaved={blenderUnsaved(props.state)}
      >
        {controller === "you" ? (
          <>
            {blender ? (
              <ControlPill
                variant="pill"
                label="Z"
                accessibilityLabel={gt`Shading pie`}
                onPress={() => streamRef.current?.command({ type: "shadingPie" })}
              />
            ) : null}
            <ControlPill
              variant="pill"
              label={gt({ context: "stops controlling hosted Blender" })`Done`}
              accessibilityLabel={gt`Give back control`}
              onPress={() => streamRef.current?.command({ type: "releaseControl" })}
            />
          </>
        ) : canOperate && !locked ? (
          <ControlPill
            variant="pill"
            label={controller === "another-viewer" ? gt`Take over` : gt`Take control`}
            onPress={() =>
              streamRef.current?.command({
                type: "takeControl",
                takeOver: controller === "another-viewer",
              })
            }
          />
        ) : null}
        {/* Blender's alone, as on web: it renders its own view; it still works while locked. */}
        {blender ? (
          <ControlPill
            icon="camera"
            variant={locked ? "pill" : "circle"}
            {...(locked
              ? {
                  label: gt({
                    context: "button, adds a picture of the program to the message",
                  })`Screenshot`,
                }
              : {})}
            accessibilityLabel={gt`Screenshot`}
            disabled={screenshot.taking}
            onPress={screenshot.take}
          />
        ) : null}
        <ControlPill
          icon="info.circle"
          accessibilityLabel={gt`${{ program: props.program.name }} details`}
          onPress={() => setDetailsOpen(true)}
        />
      </StatusLead>
      {/* Always there, so the lock is announced when it comes. */}
      <View accessibilityLiveRegion="polite" accessibilityRole="text">
        {locked ? (
          <View className="flex-row items-center gap-1.5 px-4 pt-2">
            <SymbolView
              name={{ ios: "lock.fill", android: "lock" }}
              size={12}
              tintColorClassName="accent-icon"
            />
            <AppText className="text-xs text-foreground-muted">
              {gt`Agent is working: input refused`}
            </AppText>
          </View>
        ) : null}
      </View>
      {screenshot.added ? (
        <View className="px-3 pt-2">
          <Notice
            message={gt`Screenshot added to your message.`}
            onDismiss={screenshot.dismiss}
            dismissLabel={gt`Dismiss`}
          />
        </View>
      ) : null}
      {props.state.waitingAtPrompt === undefined ? null : (
        <View className="px-3 pt-2">
          <Notice
            message={gt`${{ program: props.state.waitingAtPrompt.program }} is waiting for you to save or discard.`}
          />
        </View>
      )}
      {blender && props.role === undefined ? (
        <ReloadNotices
          environmentId={props.environmentId}
          threadId={props.threadId}
          state={props.state}
        />
      ) : null}
      {focused && foreground ? (
        // With nobody watching, the server stops capturing, so a hidden screen disconnects.
        <ProgramStream
          key={`${props.environmentId}:${props.threadId}:${props.program.id}:${props.role ?? "working"}`}
          environmentId={props.environmentId}
          threadId={props.threadId}
          program={props.program}
          {...(props.role === "master" ? { master: true } : {})}
          muted={themeVariables["--color-foreground-muted"]}
          bottomInset={insets.bottom}
          streamRef={streamRef}
          onControl={setControl}
          onMemory={setStreamStats}
          onLive={setStreamLive}
          onFrame={(frame) => {
            const resolve = frameRequest.current;
            frameRequest.current = null;
            resolve?.(frame);
          }}
          agentActing={locked}
        />
      ) : (
        <View className="flex-1" />
      )}
      <ProgramDetails
        {...props}
        name={name}
        memoryBytes={streamStats?.memoryBytes ?? null}
        gpuMemoryBytes={streamStats?.gpuMemoryBytes ?? null}
        softwareEncode={streamStats?.softwareEncode === true}
        open={detailsOpen}
        onClose={() => setDetailsOpen(false)}
      />
    </View>
  );
}

/**
 * Behind ⓘ, as on web: the file, which copy, unsaved, what waits on the program, its memory, whether
 * agents may use it, and Quit.
 */
function ProgramDetails(
  props: Thread & {
    readonly state: HostedBlenderRunningState;
    readonly program: HostedProgram;
    readonly copy: HostedBlenderRole | null;
    readonly role?: "master";
    readonly name: string;
    readonly memoryBytes: number | null;
    readonly gpuMemoryBytes: number | null;
    readonly softwareEncode: boolean;
    readonly open: boolean;
    readonly onClose: () => void;
  },
) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const config = useAtomValue(environmentServerConfigsAtom).get(props.environmentId);
  const quit = useQuitProgram({
    environmentId: props.environmentId,
    threadId: props.threadId,
    program: props.program,
    ...(props.role === undefined ? {} : { role: props.role }),
  });
  const blender = props.program.id === BLENDER_PROFILE_ID;
  const program = props.program.name;
  const canCopyBack = useAtomValue(
    hostedProgramEnvironment.copyBack.permissionAtom(props.environmentId),
  );
  const copyBack = useCopyBack(props);
  const target = shownCopyTarget(
    useHostedProgramState(props).data,
    props.program.id,
    props.state.relativePath,
  );
  const copyBackTarget = servesHostedPrograms(config) && canCopyBack ? target : undefined;
  // Navigating or asking over a closing sheet races its dismissal: both wait until it has closed.
  const afterClose = useRef<(() => void) | null>(null);
  const choose = (action: () => void) => {
    afterClose.current = action;
    props.onClose();
  };
  const closed = () => {
    props.onClose();
    const action = afterClose.current;
    afterClose.current = null;
    action?.();
  };
  const agentsAllowed =
    config === undefined
      ? false
      : blender
        ? blenderHosting(config.settings, servesHostedPrograms(config)).allowAgents
        : hostedProgramAllowsAgents(config.settings, props.program.id);
  const file = quitFileOf(props.state);
  const path =
    file.kind === "workspace"
      ? file.relativePath
      : file.kind === "outside"
        ? file.path
        : blender
          ? gt`Untitled scene`
          : gt`Untitled`;
  const unsaved = blenderUnsaved(props.state);
  return (
    <PaneSheet
      isOpen={props.open}
      detents={formSheetDetents(0.55, 0.9)}
      onDismiss={closed}
      onNativeDismiss={closed}
    >
      <ScrollView
        contentContainerClassName="gap-4 px-5 pt-5"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) }}
      >
        <AppText className="font-t3-bold text-lg">{gt`${{ program }} details`}</AppText>
        <View className="gap-1">
          <AppText selectable className="font-mono text-sm">
            {path}
          </AppText>
          <AppText className="text-sm text-foreground-muted">
            {props.copy === null
              ? gt`Working on the original`
              : props.copy === "master"
                ? gt`The master, shared with the threads working on it`
                : gt`Working copy`}
          </AppText>
        </View>
        <View className="gap-1">
          <AppText className="text-sm">
            {unsaved === "yes"
              ? gt`Unsaved changes`
              : unsaved === "no"
                ? gt`Saved`
                : gt`Unsaved: can't tell`}
          </AppText>
          {props.state.waitingAtPrompt === undefined ? null : (
            <AppText className="text-sm text-warning-foreground">
              {gt`${{ program: props.state.waitingAtPrompt.program }} is waiting for you to save or discard.`}
            </AppText>
          )}
          {props.memoryBytes === null ? null : (
            <AppText className="font-mono text-sm text-foreground-muted">
              {gt`${{ program }} memory ${{ size: formatAttachmentSize(props.memoryBytes, messages, locale) }}`}
            </AppText>
          )}
          {props.gpuMemoryBytes === null ? null : (
            <AppText className="font-mono text-sm text-foreground-muted">
              {gt`GPU memory ${{ size: formatAttachmentSize(props.gpuMemoryBytes, messages, locale) }}`}
            </AppText>
          )}
          {props.softwareEncode ? (
            <AppText className="text-sm text-warning-foreground">
              {gt`Software encode: the GPU's encoder refused this stream, so the CPU encodes it`}
            </AppText>
          ) : null}
        </View>
        <View className="gap-1">
          <AppText className="text-sm">
            {agentsAllowed
              ? gt`Agents can use ${{ program }}`
              : gt`Agents can't use ${{ program }}`}
          </AppText>
          <AppText className="text-sm text-foreground-muted">
            {gt`Allow agents covers T3 Code's ${{ program }} tools. An MCP an agent wired up itself isn't covered.`}
          </AppText>
          <View className="items-start pt-1">
            <Button
              label={gt`Change in Settings`}
              tone="secondary"
              size="compact"
              onPress={() =>
                // Through the Settings tab, so Hosted programs is its own workspace page there,
                // not a page left under the Programs overlay, and its inspector can show.
                choose(() =>
                  openSettings(navigation, "SettingsHostedPrograms", {
                    environmentId: String(props.environmentId),
                  }),
                )
              }
            />
          </View>
        </View>
        {copyBackTarget === undefined ? null : (
          <View className="items-start">
            <Button
              label={gt`Copy back to ${{ master: fileName(copyBackTarget.master) }}`}
              tone="secondary"
              onPress={() => choose(() => copyBack(copyBackTarget))}
            />
          </View>
        )}
        {quit.canQuit ? (
          <View className="items-start">
            <Button
              label={gt`Quit ${{ program }}`}
              icon="power"
              tone="danger"
              disabled={quit.quitting}
              onPress={() => choose(() => quit.askToQuit(props.state))}
            />
          </View>
        ) : null}
      </ScrollView>
    </PaneSheet>
  );
}
