import {
  BLENDER_PROFILE_ID,
  type HostedBlenderDismissInput,
  HostedBlenderError,
  type HostedBlenderFindHitsInput,
  type HostedBlenderHeldInput,
  type HostedBlenderKeptFile,
  type HostedBlenderOpenFileInput,
  type HostedBlenderOpenInput,
  type HostedBlenderQuitInput,
  type HostedBlenderReopenInput,
  type HostedBlenderSetTimelineInput,
  type HostedBlenderSetViewInput,
  type HostedBlenderSubscribeInput,
  type HostedBlenderThreadInput,
  type HostedBlenderThreadState,
  hostedProgramsOn,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import type { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { subscribe } from "../rpc/client.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommandWithPayload,
  createEnvironmentSubscriptionAtomFamily,
} from "./runtime.ts";

// Unwatched Blender state lets go at once, as a conversion's does: a thread opened and left
// holds no stream.
const STATE_IDLE_TTL_MS = 1_000;

/**
 * The thread a chat view watches for a hosted Blender: none where the environment hasn't
 * switched hosted programs on, or before its settings are known, so nobody who never uses
 * Blender pays for a stream per thread opened.
 */
export const chatHostedBlenderThread = <T>(
  serverConfig: { readonly settings: Parameters<typeof hostedProgramsOn>[0] } | null | undefined,
  thread: T | null,
): T | null =>
  serverConfig !== null && serverConfig !== undefined && hostedProgramsOn(serverConfig.settings)
    ? thread
    : null;

/** The thread's hosted Blender, when there is one to watch; watching needs only read access. */
export function watchableHostedBlender(
  state: HostedBlenderThreadState | null,
): { readonly fileName: string } | null {
  if (state?.status !== "running" && state?.status !== "starting") return null;
  return { fileName: state.relativePath.slice(state.relativePath.lastIndexOf("/") + 1) };
}

const isHostedBlenderError = Schema.is(HostedBlenderError);

/** A restore in place refused because it would replace unsaved changes nobody agreed to lose. */
export const isRestoreReplacingUnsaved = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return isHostedBlenderError(error) && error.reason === "restoreReplacesUnsaved";
};

/** A discard Blender didn't answer: it stays open, and the same discard again stops it. */
export const isDiscardUnconfirmed = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return isHostedBlenderError(error) && error.reason === "discardUnconfirmed";
};

/** A quit Blender didn't answer: it stays open, and the quit won't run later on its own. */
export const isQuitUnanswered = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return isHostedBlenderError(error) && error.reason === "quitUnanswered";
};

/**
 * An open refused while a Blender released before T3 Code restarted still writes its last copy of
 * that file, named as the person knows it; null for any other failure.
 */
export const stillSavingText = (
  cause: Cause.Cause<unknown>,
  name: string,
  resolve: M = mFallback,
): string | null => {
  const error = Cause.squash(cause);
  return isHostedBlenderError(error) && error.reason === "stillSaving"
    ? resolve(
        msg`Blender is still saving its last copy of ${{ name }} from before T3 Code restarted. Try again in a moment.`,
      )
    : null;
};

/** The scene changed since an annotation's picture, so its marks name no objects. */
export const isSceneChanged = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return isHostedBlenderError(error) && error.reason === "sceneChanged";
};

/** Unsaved edits outside the .blend held a quit; `images` names those a save couldn't write. */
export interface HeldQuit {
  readonly edits: "images" | "catalogs";
  readonly images: ReadonlyArray<string>;
}

export const heldQuitOf = (cause: Cause.Cause<unknown>): HeldQuit | null => {
  const error = Cause.squash(cause);
  if (!isHostedBlenderError(error)) return null;
  if (error.reason === "unsavedImages") return { edits: "images", images: error.images ?? [] };
  if (error.reason === "unsavedCatalogs") return { edits: "catalogs", images: [] };
  return null;
};

/** A file's name as the pane shows it; `untitled` for an unsaved scene. */
export const blendFileName = (file: HostedBlenderKeptFile, untitled: string): string => {
  if (file.kind === "untitled") return untitled;
  const path = file.kind === "workspace" ? file.relativePath : file.path;
  return path.slice(path.lastIndexOf("/") + 1);
};

/** The file a running hosted Blender has open now, which its quit names: once Blender has said. */
export const quitFileOf = (state: {
  readonly relativePath: string;
  readonly openFile?: HostedBlenderKeptFile | undefined;
}): HostedBlenderKeptFile =>
  state.openFile ?? { kind: "workspace", relativePath: state.relativePath };

/**
 * Opening and quitting one thread's Blender run in order; other threads don't wait. Quit without
 * saving must reach a Blender whose Save and quit is stuck in it, so a discard runs beside that
 * lane rather than behind it.
 */
export const hostedBlenderLane = ({
  environmentId,
  input,
}: {
  environmentId: string;
  input: { readonly threadId: string; readonly discard?: boolean | undefined };
}) =>
  JSON.stringify([environmentId, input.threadId, ...(input.discard === true ? ["discard"] : [])]);

/** Blender's profile on an input of the `hostedBlender.*` shape, as `hostedProgram.*` takes it. */
const asBlender = <Input extends object>(input: Input) => ({
  ...input,
  profile: BLENDER_PROFILE_ID,
});
type NoInput = Readonly<Record<never, never>>;

/** Blender's atoms: inputs as before hosted programs, sent as `hostedProgram.*` for its profile. */
export function createHostedBlenderEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const scheduler = createAtomCommandScheduler();
  const concurrency = { mode: "serial" as const, key: hostedBlenderLane };
  return {
    threadState: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:hosted-blender:thread-state",
      idleTtlMs: STATE_IDLE_TTL_MS,
      subscribe: (input: HostedBlenderSubscribeInput) =>
        subscribe(WS_METHODS.hostedProgramSubscribeThread, asBlender(input)),
    }),
    open: createEnvironmentRpcCommandWithPayload(runtime, {
      label: "environment-data:hosted-blender:open",
      tag: WS_METHODS.hostedProgramOpen,
      payload: (input: HostedBlenderOpenFileInput) => asBlender(input),
      scheduler,
      concurrency,
    }),
    quit: createEnvironmentRpcCommandWithPayload(runtime, {
      label: "environment-data:hosted-blender:quit",
      tag: WS_METHODS.hostedProgramQuit,
      payload: (input: HostedBlenderQuitInput) => asBlender(input),
      scheduler,
      concurrency,
    }),
    reopen: createEnvironmentRpcCommandWithPayload(runtime, {
      label: "environment-data:hosted-blender:reopen",
      tag: WS_METHODS.hostedProgramReopen,
      payload: (input: HostedBlenderReopenInput) => asBlender(input),
      scheduler,
      concurrency,
    }),
    dismiss: createEnvironmentRpcCommandWithPayload(runtime, {
      label: "environment-data:hosted-blender:dismiss",
      tag: WS_METHODS.hostedProgramDismiss,
      payload: (input: HostedBlenderDismissInput) => asBlender(input),
      scheduler,
      concurrency,
    }),
    runningBlenders: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:hosted-blender:running",
      idleTtlMs: STATE_IDLE_TTL_MS,
      subscribe: (input: NoInput) =>
        subscribe(WS_METHODS.hostedProgramSubscribeRunning, asBlender(input)),
    }),
    heldCopies: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:hosted-blender:held",
      idleTtlMs: STATE_IDLE_TTL_MS,
      subscribe: (input: NoInput) =>
        subscribe(WS_METHODS.hostedProgramSubscribeHeld, asBlender(input)),
    }),
    deleteHeld: createEnvironmentRpcCommandWithPayload(runtime, {
      label: "environment-data:hosted-blender:delete-held",
      tag: WS_METHODS.hostedProgramDeleteHeld,
      payload: (input: HostedBlenderHeldInput) => asBlender(input),
    }),
    keepHeld: createEnvironmentRpcCommandWithPayload(runtime, {
      label: "environment-data:hosted-blender:keep-held",
      tag: WS_METHODS.hostedProgramKeepHeld,
      payload: (input: HostedBlenderHeldInput) => asBlender(input),
    }),
    masterState: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:hosted-blender:master-state",
      idleTtlMs: STATE_IDLE_TTL_MS,
      subscribe: (input: HostedBlenderSubscribeInput) =>
        subscribe(WS_METHODS.hostedProgramSubscribeMaster, asBlender(input)),
    }),
    openMaster: createEnvironmentRpcCommandWithPayload(runtime, {
      label: "environment-data:hosted-blender:open-master",
      tag: WS_METHODS.hostedProgramOpenMaster,
      payload: (input: HostedBlenderSubscribeInput) => asBlender(input),
      scheduler,
      concurrency,
    }),
    moveIntoT3: createEnvironmentRpcCommandWithPayload(runtime, {
      label: "environment-data:hosted-blender:move-into-t3",
      tag: WS_METHODS.hostedProgramMoveIntoT3,
      payload: (input: HostedBlenderOpenInput) => asBlender(input),
      scheduler,
      concurrency,
    }),
    captureView: createEnvironmentRpcCommandWithPayload(runtime, {
      label: "environment-data:hosted-blender:capture-view",
      tag: WS_METHODS.hostedProgramCaptureView,
      payload: (input: HostedBlenderThreadInput) => asBlender(input),
    }),
    findHits: createEnvironmentRpcCommandWithPayload(runtime, {
      label: "environment-data:hosted-blender:find-hits",
      tag: WS_METHODS.hostedProgramFindHits,
      payload: (input: HostedBlenderFindHitsInput) => asBlender(input),
    }),
    setView: createEnvironmentRpcCommandWithPayload(runtime, {
      label: "environment-data:hosted-blender:set-view",
      tag: WS_METHODS.hostedProgramSetView,
      payload: (input: HostedBlenderSetViewInput) => asBlender(input),
    }),
    setTimeline: createEnvironmentRpcCommandWithPayload(runtime, {
      label: "environment-data:hosted-blender:set-timeline",
      tag: WS_METHODS.hostedProgramSetTimeline,
      payload: (input: HostedBlenderSetTimelineInput) => asBlender(input),
    }),
    setupState: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:hosted-blender:setup-state",
      subscribe: (input: NoInput) =>
        subscribe(WS_METHODS.hostedProgramSubscribeSetup, asBlender(input)),
    }),
    checkSetup: createEnvironmentRpcCommandWithPayload(runtime, {
      label: "environment-data:hosted-blender:check-setup",
      tag: WS_METHODS.hostedProgramCheckSetup,
      payload: (input: NoInput) => asBlender(input),
    }),
    installWithAgent: createEnvironmentRpcCommandWithPayload(runtime, {
      label: "environment-data:hosted-blender:install-with-agent",
      tag: WS_METHODS.hostedProgramInstallWithAgent,
      payload: (input: NoInput) => asBlender(input),
    }),
  };
}
