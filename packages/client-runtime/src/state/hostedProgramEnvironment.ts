import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  HostedBlenderSetupError,
  HOSTED_BLENDER_STREAM_PATH,
  HostedBlenderError,
  type HostedBlenderKeptFile,
  type HostedBlenderSetupState,
  type HostedBlenderSubscribeInput,
  type HostedBlenderThreadState,
  type HostedProgramState,
} from "@t3tools/contracts/hostedBlender";
import {
  BLENDER_PROFILE_ID,
  type HostedProgramsSettings,
  type HostedProgramProfileId,
  HostedProgramUnknownProfileError,
  hostedProgramStreamPath,
} from "@t3tools/contracts/hostedProgram";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { type ServerSettings, type ServerSettingsPatch } from "@t3tools/contracts/settings";
import { hostedProgramsFromLegacy } from "@t3tools/shared/serverSettings";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { currentSession, requestGuarded, subscribe } from "../rpc/client.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentSubscriptionAtomFamily,
} from "./runtime.ts";

// Unwatched Blender state lets go at once, as a conversion's does: a thread opened and left
// holds no stream.
const STATE_IDLE_TTL_MS = 1_000;

/**
 * Whether a server serves `hostedProgram.*` and the hosted-program stream route. A server from
 * before hosted programs serves only `hostedBlender.*`, as newer ones still do, so a config not
 * known yet reads as an older server's.
 */
export const servesHostedPrograms = (
  config:
    | {
        readonly environment?: {
          readonly capabilities: { readonly hostedPrograms?: boolean | undefined };
        };
      }
    | null
    | undefined,
) => config?.environment?.capabilities.hostedPrograms === true;

/** Whether the server has hosted Blender on, under the key that server keeps. */
const hostedBlenderOn = (
  config: Parameters<typeof servesHostedPrograms>[0] & {
    readonly settings: {
      /** Absent from configs made by hand; decoded ones always have both. */
      readonly hostedPrograms?: { readonly enabled: boolean };
      readonly hostedBlenderEnabled?: boolean;
    };
  },
) =>
  servesHostedPrograms(config)
    ? config.settings.hostedPrograms?.enabled === true
    : config.settings.hostedBlenderEnabled === true;

/** Whether hosted Blenders show the Timeline strip; shown until the server says otherwise. */
export const blenderTimelineShown = (
  config:
    | (Parameters<typeof servesHostedPrograms>[0] & {
        readonly settings: Pick<ServerSettings, "hostedPrograms" | "hostedBlenderTimeline">;
      })
    | null
    | undefined,
) =>
  config === null || config === undefined
    ? true
    : servesHostedPrograms(config)
      ? config.settings.hostedPrograms.extensions.blender.timeline
      : config.settings.hostedBlenderTimeline;

/** The Blender profile's name: a product name, the same in every language. */
export const BLENDER_NAME = "Blender";

/** Unsaved changes: `unknown` for a program that can't say, or hasn't yet. */
export type ProgramUnsaved = "yes" | "no" | "unknown";

/**
 * Whether a running Blender has unsaved changes: unknown until its add-on has reported, while
 * `dirty` is only the server's default. Every place that shows it reads this.
 */
export const blenderUnsaved = (state: {
  readonly dirty: boolean;
  readonly unsavedUnknown?: boolean | undefined;
}): ProgramUnsaved => (state.unsavedUnknown === true ? "unknown" : state.dirty ? "yes" : "no");

/** Blender's switches and MCP path, under the keys the server keeps. */
export const blenderHosting = (
  settings: Pick<
    ServerSettings,
    | "hostedPrograms"
    | "hostedBlenderEnabled"
    | "hostedBlenderAllowAgents"
    | "hostedBlenderTimeline"
    | "blenderMcpPath"
  >,
  servesPrograms: boolean,
) => {
  if (!servesPrograms) {
    return {
      enabled: settings.hostedBlenderEnabled,
      allowAgents: settings.hostedBlenderAllowAgents,
      timeline: settings.hostedBlenderTimeline,
      mcpPath: settings.blenderMcpPath,
    };
  }
  const blender = settings.hostedPrograms.programs[BLENDER_PROFILE_ID];
  return {
    enabled: settings.hostedPrograms.enabled,
    allowAgents: blender?.allowAgents ?? false,
    timeline: settings.hostedPrograms.extensions.blender.timeline,
    mcpPath: blender?.mcpPath ?? "",
  };
};

/** A change to Blender's switches or MCP path, under the keys the server keeps. */
export const blenderHostingPatch = (
  change: {
    readonly enabled?: boolean;
    readonly allowAgents?: boolean;
    readonly mcpPath?: string;
  },
  servesPrograms: boolean,
): ServerSettingsPatch => {
  const legacy = {
    ...(change.enabled === undefined ? {} : { hostedBlenderEnabled: change.enabled }),
    ...(change.allowAgents === undefined ? {} : { hostedBlenderAllowAgents: change.allowAgents }),
    ...(change.mcpPath === undefined ? {} : { blenderMcpPath: change.mcpPath }),
  };
  return servesPrograms ? { hostedPrograms: hostedProgramsFromLegacy(legacy) } : legacy;
};

/**
 * Where the server streams a thread's `profile` program. A server from before hosted programs
 * runs only Blender, on the old route.
 */
export const hostedBlenderStreamPath = (
  config: Parameters<typeof servesHostedPrograms>[0],
  profile: HostedProgramProfileId = BLENDER_PROFILE_ID,
) => (servesHostedPrograms(config) ? hostedProgramStreamPath(profile) : HOSTED_BLENDER_STREAM_PATH);

/** The thread's programs other than Blender, each with its own state; Blender's is the state. */
export const otherPrograms = (
  state: HostedBlenderThreadState | null,
): ReadonlyArray<HostedProgramState> =>
  state === null || state.status === "unavailable" ? [] : (state.others ?? []);

/** One of the thread's programs other than Blender, by profile, while it has something to show. */
export const programOfThread = (
  state: HostedBlenderThreadState | null,
  profile: HostedProgramProfileId,
): HostedProgramState | null =>
  otherPrograms(state).find((other) => other.program.id === profile) ?? null;

/** Whether the connected server serves `hostedProgram.*`; the older names until it is known. */
/**
 * Install and Create with agent can start a setup thread: the host serves hosted programs and has
 * them on, since a setup thread's agent works through the program tools that off withholds.
 */
export const hostedProgramSetupAvailable = (
  config:
    | (Parameters<typeof servesHostedPrograms>[0] & {
        readonly settings?: { readonly hostedPrograms: { readonly enabled: boolean } };
      })
    | null
    | undefined,
) => servesHostedPrograms(config) && config?.settings?.hostedPrograms.enabled === true;

export const servesHostedProgramsNow = currentSession().pipe(
  Effect.flatMap((session) => session.initialConfig),
  Effect.map(servesHostedPrograms),
  Effect.orElseSucceed(() => false),
);

/**
 * The thread a chat view watches for a hosted Blender: none where the environment hasn't
 * switched hosted Blender on, or before its settings are known, so nobody who never uses
 * Blender pays for a stream per thread opened.
 */
export const chatHostedBlenderThread = <T>(
  serverConfig: Parameters<typeof hostedBlenderOn>[0] | null | undefined,
  thread: T | null,
): T | null =>
  serverConfig !== null && serverConfig !== undefined && hostedBlenderOn(serverConfig)
    ? thread
    : null;

/** Whether the environment's server has hosted Blender on. */
export const environmentHostedBlenderOn = (
  serverConfig: Parameters<typeof hostedBlenderOn>[0] | null | undefined,
) => serverConfig !== null && serverConfig !== undefined && hostedBlenderOn(serverConfig);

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

/** A quit or discard refused because the program has another file open than the dialog named. */
export const isOpenFileChanged = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return isHostedBlenderError(error) && error.reason === "openFileChanged";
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
  resolve: M = mSource,
): string | null => {
  const error = Cause.squash(cause);
  return isHostedBlenderError(error) && error.reason === "stillSaving"
    ? resolve(
        msg`Blender is still saving its last copy of ${{ name }} from before T3 Code restarted. Try again in a moment.`,
      )
    : null;
};

/**
 * An open refused because the machine can't fit the program: "Not enough memory: <holders>. Open
 * anyway?", worded in the person's language from the server's figures; null for any other
 * failure. `list` joins the holders as the language does.
 */
export const notEnoughMemoryQuestion = (
  error: unknown,
  formatSize: (bytes: number) => string,
  resolve: M = mSource,
  list: (items: ReadonlyArray<string>) => string = (items) => items.join(", "),
): string | null => {
  if (!isHostedBlenderError(error) || error.reason !== "notEnoughMemory") return null;
  const gpu = error.memoryShort === "gpuMemory";
  const items = (error.memoryHolders ?? []).map((holder) =>
    gpu
      ? resolve(
          msg`${{ name: holder.name }} holds ${{ size: formatSize(holder.gpuBytes ?? 0) }} of GPU memory`,
        )
      : resolve(msg`${{ name: holder.name }} holds ${{ size: formatSize(holder.bytes ?? 0) }}`),
  );
  const holders = items.length === 0 ? resolve(msg("other programs")) : list(items);
  return gpu
    ? resolve(msg`Not enough GPU memory: ${{ holders }}. Open anyway?`)
    : resolve(msg`Not enough memory: ${{ holders }}. Open anyway?`);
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
const isUnknownProfile = Schema.is(HostedProgramUnknownProfileError);

/** The hosted-program stream on a server that serves it, the older one otherwise. */
const blenderStream = <A, E, R, A2, E2, R2>(
  current: () => Stream.Stream<A, E, R>,
  older: () => Stream.Stream<A2, E2, R2>,
) =>
  Stream.unwrap(
    Effect.map(servesHostedProgramsNow, (serves): Stream.Stream<A | A2, E | E2, R | R2> =>
      serves ? current() : older(),
    ),
  );

/**
 * The hosted-program request on a server that serves it, the older one otherwise. Only Blender's
 * profile is ever named, so no server answers it as unknown.
 */
const blenderRequest = <A, E, R, A2, E2, R2>(
  current: () => Effect.Effect<A, E | HostedProgramUnknownProfileError, R>,
  older: () => Effect.Effect<A2, E2, R2>,
) =>
  Effect.flatMap(servesHostedProgramsNow, (serves): Effect.Effect<A | A2, E | E2, R | R2> =>
    serves ? current().pipe(Effect.catchIf(isUnknownProfile, Effect.die)) : older(),
  );

/**
 * What changes when a setup check finishes, never while one only runs: the profiles' MCP is
 * resolved by the check, so its listing is read again on each new key.
 */
export const setupResultKey = (state: HostedBlenderSetupState | null) =>
  state?.result == null ? "none" : JSON.stringify(state.result);

/**
 * What changes when anyone saves, overrides, resets, deletes or confirms a profile, when T3 marks
 * one tested, and as a setup thread's turn ends, which settings sync brings every client: the
 * listing is read again on each new key.
 */
export const hostedProgramProfilesKey = (
  hostedPrograms:
    | Pick<HostedProgramsSettings, "profiles" | "overrides" | "tested" | "setupThreads">
    | undefined,
) =>
  hostedPrograms === undefined
    ? "none"
    : JSON.stringify([
        hostedPrograms.profiles,
        hostedPrograms.overrides,
        hostedPrograms.tested,
        hostedPrograms.setupThreads,
      ]);

/** Blender's atoms: inputs as before hosted programs, sent as the server it reaches takes them. */
export function createHostedProgramEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  options: {
    /** The environment's `hostedProgramProfilesKey`, as the client's settings hold it. */
    readonly profilesKey?: (environmentId: EnvironmentId) => Atom.Atom<string>;
  } = {},
) {
  const scheduler = createAtomCommandScheduler();
  const concurrency = { mode: "serial" as const, key: hostedBlenderLane };
  const setupState = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "environment-data:hosted-blender:setup-state",
    subscribe: (input: NoInput) =>
      blenderStream(
        () => subscribe(WS_METHODS.hostedProgramSubscribeSetup, asBlender(input)),
        () => subscribe(WS_METHODS.hostedBlenderSubscribeSetup, input),
      ),
  });
  const setupResultSignal = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      setupResultKey(
        AsyncResult.getOrElse(get(setupState({ environmentId, input: {} })), () => null),
      ),
    ),
  );
  const profilesSignal = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) =>
        `${get(setupResultSignal(environmentId))}\n${
          options.profilesKey === undefined ? "" : get(options.profilesKey(environmentId))
        }`,
    ),
  );
  return {
    threadState: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:hosted-blender:thread-state",
      idleTtlMs: STATE_IDLE_TTL_MS,
      subscribe: (input: HostedBlenderSubscribeInput) =>
        blenderStream(
          () => subscribe(WS_METHODS.hostedProgramSubscribeThread, asBlender(input)),
          () => subscribe(WS_METHODS.hostedBlenderSubscribeThread, input),
        ),
    }),
    open: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hosted-blender:open",
      tag: WS_METHODS.hostedBlenderOpen,
      execute: (input) =>
        blenderRequest(
          () => requestGuarded(WS_METHODS.hostedProgramOpen, asBlender(input)),
          () => requestGuarded(WS_METHODS.hostedBlenderOpen, input),
        ),
      scheduler,
      concurrency,
    }),
    // Quit, Reopen and Discard name the program; a server from before hosted programs runs only
    // Blender, which its `hostedBlender.*` means.
    quit: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hosted-blender:quit",
      tag: WS_METHODS.hostedProgramQuit,
      execute: ({ profile, ...input }) =>
        blenderRequest(
          () => requestGuarded(WS_METHODS.hostedProgramQuit, { ...input, profile }),
          () => requestGuarded(WS_METHODS.hostedBlenderQuit, input),
        ),
      scheduler,
      concurrency,
    }),
    reopen: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hosted-blender:reopen",
      tag: WS_METHODS.hostedProgramReopen,
      execute: ({ profile, ...input }) =>
        blenderRequest(
          () => requestGuarded(WS_METHODS.hostedProgramReopen, { ...input, profile }),
          () => requestGuarded(WS_METHODS.hostedBlenderReopen, input),
        ),
      scheduler,
      concurrency,
    }),
    dismiss: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hosted-blender:dismiss",
      tag: WS_METHODS.hostedProgramDismiss,
      execute: ({ profile, ...input }) =>
        blenderRequest(
          () => requestGuarded(WS_METHODS.hostedProgramDismiss, { ...input, profile }),
          () => requestGuarded(WS_METHODS.hostedBlenderDismiss, input),
        ),
      scheduler,
      concurrency,
    }),
    runningBlenders: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:hosted-blender:running",
      idleTtlMs: STATE_IDLE_TTL_MS,
      subscribe: (input: NoInput) =>
        blenderStream(
          // Every program's, each row naming its own; a server from before runs only Blender.
          () =>
            subscribe(WS_METHODS.hostedProgramSubscribeRunning, {
              ...asBlender(input),
              every: true,
            }),
          () => subscribe(WS_METHODS.hostedBlenderSubscribeRunning, input),
        ),
    }),
    heldCopies: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:hosted-blender:held",
      idleTtlMs: STATE_IDLE_TTL_MS,
      subscribe: (input: NoInput) =>
        blenderStream(
          () => subscribe(WS_METHODS.hostedProgramSubscribeHeld, asBlender(input)),
          () => subscribe(WS_METHODS.hostedBlenderSubscribeHeld, input),
        ),
    }),
    deleteHeld: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hosted-blender:delete-held",
      tag: WS_METHODS.hostedBlenderDeleteHeld,
      execute: (input) =>
        blenderRequest(
          () => requestGuarded(WS_METHODS.hostedProgramDeleteHeld, asBlender(input)),
          () => requestGuarded(WS_METHODS.hostedBlenderDeleteHeld, input),
        ),
    }),
    keepHeld: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hosted-blender:keep-held",
      tag: WS_METHODS.hostedBlenderKeepHeld,
      execute: (input) =>
        blenderRequest(
          () => requestGuarded(WS_METHODS.hostedProgramKeepHeld, asBlender(input)),
          () => requestGuarded(WS_METHODS.hostedBlenderKeepHeld, input),
        ),
    }),
    masterState: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:hosted-blender:master-state",
      idleTtlMs: STATE_IDLE_TTL_MS,
      subscribe: (input: HostedBlenderSubscribeInput) =>
        blenderStream(
          () => subscribe(WS_METHODS.hostedProgramSubscribeMaster, asBlender(input)),
          () => subscribe(WS_METHODS.hostedBlenderSubscribeMaster, input),
        ),
    }),
    openMaster: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hosted-blender:open-master",
      tag: WS_METHODS.hostedBlenderOpenMaster,
      execute: (input) =>
        blenderRequest(
          () => requestGuarded(WS_METHODS.hostedProgramOpenMaster, asBlender(input)),
          () => requestGuarded(WS_METHODS.hostedBlenderOpenMaster, input),
        ),
      scheduler,
      concurrency,
    }),
    moveIntoT3: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hosted-blender:move-into-t3",
      tag: WS_METHODS.hostedBlenderMoveIntoT3,
      execute: (input) =>
        blenderRequest(
          () => requestGuarded(WS_METHODS.hostedProgramMoveIntoT3, asBlender(input)),
          () => requestGuarded(WS_METHODS.hostedBlenderMoveIntoT3, input),
        ),
      scheduler,
      concurrency,
    }),
    captureView: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hosted-blender:capture-view",
      tag: WS_METHODS.hostedBlenderCaptureView,
      execute: (input) =>
        blenderRequest(
          () => requestGuarded(WS_METHODS.hostedProgramCaptureView, asBlender(input)),
          () => requestGuarded(WS_METHODS.hostedBlenderCaptureView, input),
        ),
    }),
    findHits: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hosted-blender:find-hits",
      tag: WS_METHODS.hostedBlenderFindHits,
      execute: (input) =>
        blenderRequest(
          () => requestGuarded(WS_METHODS.hostedProgramFindHits, asBlender(input)),
          () => requestGuarded(WS_METHODS.hostedBlenderFindHits, input),
        ),
    }),
    setView: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hosted-blender:set-view",
      tag: WS_METHODS.hostedBlenderSetView,
      execute: (input) =>
        blenderRequest(
          () => requestGuarded(WS_METHODS.hostedProgramSetView, asBlender(input)),
          () => requestGuarded(WS_METHODS.hostedBlenderSetView, input),
        ),
    }),
    setTimeline: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hosted-blender:set-timeline",
      tag: WS_METHODS.hostedBlenderSetTimeline,
      execute: (input) =>
        blenderRequest(
          () => requestGuarded(WS_METHODS.hostedProgramSetTimeline, asBlender(input)),
          () => requestGuarded(WS_METHODS.hostedBlenderSetTimeline, input),
        ),
    }),
    setupState,
    checkSetup: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hosted-blender:check-setup",
      tag: WS_METHODS.hostedBlenderCheckSetup,
      execute: (input) =>
        blenderRequest(
          () => requestGuarded(WS_METHODS.hostedProgramCheckSetup, asBlender(input)),
          () => requestGuarded(WS_METHODS.hostedBlenderCheckSetup, input),
        ),
    }),
    /**
     * Whole-file copy-back from the thread's working copy, in the thread's lane. Only a server
     * that serves hosted programs has it; a `masterChanged` answer is asked of the person.
     */
    copyBack: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hosted-program:copy-back",
      tag: WS_METHODS.hostedProgramCopyBack,
      scheduler,
      concurrency,
    }),
    /**
     * Opens a file in another profile's program, in the thread's lane. Only a server that lists
     * profiles has any other.
     */
    openProgram: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hosted-program:open",
      tag: WS_METHODS.hostedProgramOpen,
      scheduler,
      concurrency,
    }),
    /** Only a server that serves hosted programs answers. */
    profiles: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:hosted-program:profiles",
      tag: WS_METHODS.hostedProgramListProfiles,
      refreshTrigger: ({ environmentId }) => profilesSignal(environmentId),
    }),
    /**
     * What saving a draft or a shipped profile's override would run, unsaved: its launch, the
     * program its `find` resolves to and its revision, which the save then sends back.
     */
    previewProfile: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hosted-program:preview-profile",
      tag: WS_METHODS.hostedProgramPreviewProfile,
    }),
    /** A person saves the profile they previewed, which confirms it as previewed. */
    saveProfile: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hosted-program:save-profile",
      tag: WS_METHODS.hostedProgramSaveProfile,
    }),
    overrideProfile: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hosted-program:override-profile",
      tag: WS_METHODS.hostedProgramOverrideProfile,
    }),
    resetProfile: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hosted-program:reset-profile",
      tag: WS_METHODS.hostedProgramResetProfile,
    }),
    deleteProfile: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hosted-program:delete-profile",
      tag: WS_METHODS.hostedProgramDeleteProfile,
    }),
    /** Approves the profile as the person read it: the listing's `revision`. */
    confirmProfile: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hosted-program:confirm-profile",
      tag: WS_METHODS.hostedProgramConfirmProfile,
    }),
    /**
     * GPUs and each profile's memory budget, for Settings. Only a server with memory budgets
     * answers; read again as setup's result changes, as profiles are.
     */
    memory: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:hosted-program:memory",
      tag: WS_METHODS.hostedProgramMemory,
      refreshTrigger: ({ environmentId }) => setupResultSignal(environmentId),
    }),
    /** Install with agent for a profile whose program is missing; Blender's goes to its setup. */
    installProgramWithAgent: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hosted-program:install-with-agent",
      tag: WS_METHODS.hostedProgramInstallWithAgent,
    }),
    /** Create with agent: starts, or reopens, the setup thread that writes and tests a profile. */
    createWithAgent: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hosted-program:create-with-agent",
      tag: WS_METHODS.hostedProgramCreateWithAgent,
    }),
    /** The screenshot T3 kept with a profile's tested mark, read again as the mark changes. */
    testScreenshot: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:hosted-program:test-screenshot",
      tag: WS_METHODS.hostedProgramTestScreenshot,
      refreshTrigger: ({ environmentId }) => profilesSignal(environmentId),
    }),
    installWithAgent: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hosted-blender:install-with-agent",
      tag: WS_METHODS.hostedBlenderInstallWithAgent,
      execute: (input) =>
        blenderRequest(
          () =>
            requestGuarded(WS_METHODS.hostedProgramInstallWithAgent, asBlender(input)).pipe(
              // Blender's install goes to its own setup, which answers in its own errors.
              Effect.catchTags({
                HostedProgramSetupError: () =>
                  Effect.fail(new HostedBlenderSetupError({ reason: "launchFailed" })),
              }),
            ),
          () => requestGuarded(WS_METHODS.hostedBlenderInstallWithAgent, input),
        ),
    }),
  };
}
