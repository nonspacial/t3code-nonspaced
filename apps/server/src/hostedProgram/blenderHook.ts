import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type HostedBlenderError as HostedBlenderErrorType,
  HostedBlenderError,
  HostedBlenderHits,
  type HostedBlenderRole,
  HostedBlenderViewCapture,
} from "@t3tools/contracts/hostedBlender";
import { type HostedProgramProfile } from "@t3tools/contracts/hostedProgram";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { HOSTED_STARTUP_GATE_SOURCE } from "./agentGuard.ts";
import type { AgentListenerState } from "./agentListenerWait.ts";
import { helperArguments, newestBlenderConfigVersion } from "./BlenderLaunch.ts";
import { BLENDER_PROFILE } from "./blenderProfile.ts";
import { CONTROL_ADDON_SOURCE } from "./controlAddon.ts";
import * as DesktopBlender from "./DesktopBlender.ts";
import {
  CONTROL_REPLY_TIMEOUT,
  type ControlRequestBody,
  encodeQuitRequest,
  extensionOf,
  type HookExtension,
  type ProgramHook,
} from "./controlHook.ts";
import type { HostedProgram } from "./HostedProgram.ts";
import * as HostedBlenderAgents from "./HostedBlenderAgents.ts";
import * as HostedBlenderSetup from "./HostedBlenderSetup.ts";
import { isPng } from "./HelperProtocol.ts";
import {
  type CheckedFile,
  type Instance,
  type KnownMaster,
  START_TIMEOUT,
} from "./programInstance.ts";
import { type KeptFile, keptFileOf } from "./Recovery.ts";
import { legacyStateRootOf, stateRootOf } from "./stateDirs.ts";

/**
 * Blender's own extension: its viewport window and Timeline, views and hits, its launch with
 * Blender Lab's checked copy, and the desktop Blender's checks and Move into T3. Only the shipped
 * Blender profile has it.
 */
export const hasBlenderExtension = (profile: HostedProgramProfile) =>
  extensionOf(profile) === "blender";

/** Blender's add-on reads a quit's kind from `save`, and only a quit that may leave it open expires. */
const encodeBlenderQuit = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("quit"),
      id: Schema.Int,
      save: Schema.Boolean,
      filepath: Schema.optionalKey(Schema.String),
      hold: Schema.optionalKey(Schema.Boolean),
      deadline: Schema.optionalKey(Schema.Number),
    }),
  ),
);

// Words that shape Blender's viewport window.
const encodeTimeline = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ type: Schema.Literal("timeline"), shown: Schema.Boolean })),
);
const encodeViewportWord = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literals(["viewportExpected", "viewportShown"]),
      generation: Schema.Int,
    }),
  ),
);
const encodeDisplay = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("display"),
      width: Schema.NullOr(Schema.Number),
      height: Schema.NullOr(Schema.Number),
    }),
  ),
);

/**
 * Blender's control hook: T3's add-on, which was the only hook before hosted programs and keeps
 * every rule it had then.
 */
export const BLENDER_HOOK: ProgramHook = {
  // Taken as unsaved until it first reports, and its last report stands once it goes.
  stateForWholeRun: true,
  reportsLoads: true,
  // A large file takes as long as it takes in Blender.
  untimedAnswers: true,
  stopsOnItsWord: true,
  // It saves, quits and switches files for one thread.
  sharesDirectOpens: false,
  restoresAtLaunch: true,
  legacyRecords: true,
  // The helper streams the viewport window; Blender's main window never shows.
  hidesMainWindow: true,
  // Blender Lab's listener, which agents reach as `blender-hosted` and `blender-master`.
  ownsAgentListener: true,
  quitsIfClean: true,
  requests: ["view", "hits", "setView"],
  stateOf: (_profile, state) => state,
  quitLine: (quit) => {
    const filepath = quit.filepath === undefined ? {} : { filepath: quit.filepath };
    if (quit.kind === "ifClean") {
      return `${encodeQuitRequest({ type: "quitIfClean", id: quit.id })}\n`;
    }
    if (quit.kind === "save") {
      return `${encodeBlenderQuit({ type: "quit", id: quit.id, save: true, ...filepath, hold: true })}\n`;
    }
    return `${encodeBlenderQuit({
      type: "quit",
      id: quit.id,
      save: false,
      ...filepath,
      ...(quit.hold ? { hold: true } : {}),
      ...(quit.kind === "discard" || quit.hold ? { deadline: quit.deadline } : {}),
    })}\n`;
  },
};

/** Holds back T3's words to the add-on, on connecting or when a viewport shows; tests use it. */
export const HeldWords = Context.Reference<
  (word: "connected" | "viewportShown") => Effect.Effect<void>
>("t3/hostedProgram/HeldWords", { defaultValue: () => () => Effect.void });

/** What the add-on renders; the server reads the PNG it wrote. */
const AddonViewCapture = Schema.Struct({
  ...HostedBlenderViewCapture.fields,
  /** Null when Blender can't render this view (an external engine's rendered shading). */
  screenshot: Schema.NullOr(Schema.Struct({ width: Schema.Int, height: Schema.Int })),
  /** The file Blender has open, as it names it; `openFile` once T3 has placed it. */
  filepath: Schema.optional(Schema.String),
});
/** A capture as Blender rendered it, with the file it had open as it names it. */
type RenderedCapture = HostedBlenderViewCapture & { readonly filepath?: string | undefined };
/** Above what the add-on's pixel cap can produce; anything larger is not sent. */
const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;

// A desktop Blender that doesn't answer by then counts as one T3 couldn't ask.
const DESKTOP_PROBE_DEADLINE = Duration.seconds(8);

const timelineCommand = (shown: boolean) => `${encodeTimeline({ type: "timeline", shown })}\n`;

/** What Blender's extension keeps of one launch, beside the service's own record of it. */
interface BlenderRun {
  /**
   * The viewport window Blender announced last: whether the hidden display captured a window
   * since T3 told the add-on to open it, and whether the add-on has been told so.
   */
  shownViewport: { readonly generation: number; captured: boolean; shown: boolean } | null;
  /** The Timeline switch as Blender last heard it, from its launch or T3's last word. */
  sentTimeline: boolean;
  /** Words that shape Blender's window go out one at a time, and none once a quit is queued. */
  readonly words: Semaphore.Semaphore;
  /** The screenshot being rendered, shared by every caller until Blender is done with it. */
  capture: Deferred.Deferred<RenderedCapture, HostedBlenderErrorType> | null;
  /** Casting blocks Blender's UI thread, so one hit request reaches the add-on at a time. */
  readonly hitsLock: Semaphore.Semaphore;
}

/** What Blender's extension asks of the hosted-program service it plugs into. */
export interface BlenderHookHost {
  /** The service's own scope, which outlives any one call. */
  readonly serviceScope: Scope.Scope;
  /** Every program running now. */
  readonly instances: () => Iterable<Instance>;
  /** The thread's program of `profile` in `role`, as the service finds it for a call. */
  readonly instanceFor: (
    threadId: string,
    role: HostedBlenderRole | undefined,
    profileId: string,
  ) => Instance | undefined;
  /** A quit is being asked: nothing that reshapes the window may go out now. */
  readonly wordsClosed: (instance: Instance) => boolean;
  /** A request answered by the hook's `reply`, decoded as `result`. */
  readonly ask: <A>(
    instance: Instance | undefined,
    body: ControlRequestBody,
    result: Schema.Decoder<A>,
    options?: { readonly slot?: Semaphore.Semaphore; readonly untimed?: boolean },
  ) => Effect.Effect<A, HostedBlenderErrorType>;
  /** The thread's master in the profile, as it last chose it. */
  readonly masterOf: (threadId: ThreadId, profileId: string) => KnownMaster | undefined;
  readonly threadRoot: (threadId: ThreadId) => Effect.Effect<string | null | undefined>;
  readonly realPathOr: (file: string) => Effect.Effect<string>;
  /** Records the agent listener's state, telling whoever waits on it. */
  readonly setAgentListener: (instance: Instance, state: AgentListenerState) => Effect.Effect<void>;
  /** Hosted programs were switched off in Settings: nothing starts. */
  readonly switchedOff: () => boolean;
  /** The hosted program launching on this file or with it open now, by any name for it. */
  readonly claimedBy: (blendPath: string) => Effect.Effect<Instance | string | undefined>;
  /** The same file, by device and inode where they can be read. */
  readonly sameFile: (a: string, b: string) => Effect.Effect<boolean>;
  /** Every thread's known master, in every program. */
  readonly masters: () => Iterable<KnownMaster>;
  readonly publishNow: () => Effect.Effect<void>;
  /** Runs `effect` in turn with everything else done to the master on this file. */
  readonly inMasterQueue: (
    blendPath: string,
  ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /** A file of the thread's workspace the profile may open, and what its launch runs. */
  readonly checkedFile: (
    threadId: ThreadId,
    relativePath: string,
    profile: HostedProgramProfile,
  ) => Effect.Effect<CheckedFile, HostedBlenderErrorType>;
  /** Joins the thread to the master program on `file`, starting one unless the desktop has it. */
  readonly joinMaster: (
    threadId: ThreadId,
    file: CheckedFile,
  ) => Effect.Effect<{ readonly _tag: "desktop" | "hosted" }, HostedBlenderErrorType>;
  /** Opens the thread's master as `openMaster` does; `desktopOnly` only while the desktop has it. */
  readonly openMasterFile: (
    input: { readonly threadId: ThreadId; readonly relativePath: string },
    options: { readonly desktopOnly: true },
  ) => Effect.Effect<unknown, HostedBlenderErrorType>;
  /** Runs `effect` without the memory check a person's open makes, as a Move is agreed to. */
  readonly skipMemoryCheck: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

/** Blender's extension as the service holds it: its hook, and the service methods only it serves. */
export interface BlenderExtension {
  readonly hook: ProgramHook;
  readonly captureView: HostedProgram["Service"]["captureView"];
  readonly findHits: HostedProgram["Service"]["findHits"];
  readonly setView: HostedProgram["Service"]["setView"];
  readonly setTimeline: HostedProgram["Service"]["setTimeline"];
  readonly moveIntoT3: HostedProgram["Service"]["moveIntoT3"];
  /** The preview's Move may go ahead: the desktop Blender has the file, and no hosted program. */
  readonly desktopMoveTarget: (blendPath: string) => Effect.Effect<void, HostedBlenderErrorType>;
  /** Move into T3 for a file the thread hasn't made its master yet. */
  readonly openByMove: (
    threadId: ThreadId,
    relativePath: string,
  ) => Effect.Effect<void, HostedBlenderErrorType>;
}

/**
 * Blender's extension, which plugs into the service it is made in: T3's add-on handshake and the
 * words that shape the viewport window, Blender's launch with its settings copy and Blender Lab,
 * and the add-on's view requests. Every method runs for Blender's programs alone.
 */
export const make: (
  host: BlenderHookHost,
) => Effect.Effect<
  BlenderExtension,
  never,
  | ServerConfig.ServerConfig
  | FileSystem.FileSystem
  | Path.Path
  | NetService.NetService
  | ServerSettings.ServerSettingsService
  | HostedBlenderSetup.HostedBlenderSetup
  | Scope.Scope
> = Effect.fnUntraced(function* (host: BlenderHookHost) {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const net = yield* NetService.NetService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const setup = yield* HostedBlenderSetup.HostedBlenderSetup;
  const environment = yield* HostProcess.Environment;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const agents = yield* Effect.serviceOption(HostedBlenderAgents.HostedBlenderAgents);
  const heldWords = yield* HeldWords;
  const rootDir = stateRootOf(path, config.stateDir, BLENDER_PROFILE.id);
  const legacyRootDir = legacyStateRootOf(path, config.stateDir, BLENDER_PROFILE.id) ?? rootDir;
  // Unreadable settings show the strip, as it is by default.
  const timelineShown = settings.getSettings.pipe(
    Effect.map((value) => value.hostedPrograms.extensions.blender.timeline),
    Effect.orElseSucceed(() => true),
  );
  let screenshots = 0;

  const runs = new WeakMap<Instance, BlenderRun>();
  const runOf = (instance: Instance) => {
    let run = runs.get(instance);
    if (run === undefined) {
      run = {
        shownViewport: null,
        sentTimeline: true,
        words: Semaphore.makeUnsafe(1),
        capture: null,
        hitsLock: Semaphore.makeUnsafe(1),
      };
      runs.set(instance, run);
    }
    return run;
  };

  /**
   * A word that shapes Blender's window (Timeline, display, viewport), made when it is written.
   * One at a time, so a stale one can't follow a newer one; never once a quit is queued, which a
   * Blender that closes with it unread answers by dropping its last report.
   */
  const sendWord = (
    instance: Instance,
    make: Effect.Effect<string | null>,
    onSent: () => void = () => undefined,
  ) =>
    runOf(instance).words.withPermits(1)(
      Effect.gen(function* () {
        const line = yield* make;
        const control = instance.control;
        if (line === null || control === null || host.wordsClosed(instance)) return false;
        yield* control.write(line);
        onSent();
        return true;
      }),
    );

  // The setting as it is when written, only if Blender last heard otherwise on this connection.
  const sendTimeline = (instance: Instance) => {
    let shown = runOf(instance).sentTimeline;
    return sendWord(
      instance,
      Effect.map(timelineShown, (current) => {
        shown = current;
        return current === runOf(instance).sentTimeline ? null : timelineCommand(current);
      }),
      () => {
        runOf(instance).sentTimeline = shown;
      },
    );
  };

  const sendDisplay = (instance: Instance) =>
    sendWord(
      instance,
      Effect.sync(() => {
        if (instance.stats === null) return null;
        const output = instance.stats.target === "window" ? instance.output : null;
        return `${encodeDisplay({ type: "display", width: output?.width ?? null, height: output?.height ?? null })}\n`;
      }),
    );

  // While connected, the add-on opens a viewport window only once T3 expects it, so the capture
  // T3 hears next is that window's: every window with its title is made fullscreen, so the
  // window's size alone can't say which one the helper selected.
  const expectViewport = Effect.fnUntraced(function* (
    instance: Instance,
    generation: number,
    opened: boolean,
  ) {
    runOf(instance).shownViewport = {
      generation,
      // Streaming the whole output, there's no capture to wait for; a window opened before T3
      // could expect it is the one a capture live now holds.
      captured: instance.stats?.target === "output" || (opened && instance.captureLive),
      shown: false,
    };
    if (!opened) {
      yield* sendWord(
        instance,
        Effect.succeed(`${encodeViewportWord({ type: "viewportExpected", generation })}\n`),
      );
    }
    yield* viewportShown(instance);
  });

  const viewportShown = Effect.fnUntraced(function* (instance: Instance, again = false) {
    const shown = runOf(instance).shownViewport;
    if (shown === null || !shown.captured || (shown.shown && !again)) return;
    yield* heldWords("viewportShown").pipe(
      Effect.andThen(
        sendWord(
          instance,
          Effect.succeed(
            `${encodeViewportWord({ type: "viewportShown", generation: shown.generation })}\n`,
          ),
        ),
      ),
      Effect.tap((sent) =>
        Effect.sync(() => {
          if (sent) shown.shown = true;
        }),
      ),
      Effect.forkIn(host.serviceScope),
    );
  });

  /**
   * The words that shape the window, as they are now: on a new connection, which may lack any
   * of them, or once a quit that held them back leaves Blender open.
   */
  const resendWords = Effect.fnUntraced(function* (instance: Instance, connected: boolean) {
    yield* sendTimeline(instance);
    yield* sendDisplay(instance);
    const viewport = runOf(instance).shownViewport;
    if (viewport !== null && (connected || !viewport.shown)) {
      yield* sendWord(
        instance,
        Effect.succeed(
          `${encodeViewportWord({ type: "viewportExpected", generation: viewport.generation })}\n`,
        ),
      );
      yield* viewportShown(instance, true);
    }
  });

  // Links are skipped, so nothing in the copy leads back to the desktop Blender's files.
  // Each folder level shares the first-use copy's span.
  const copyWithoutLinks: (
    from: string,
    to: string,
  ) => Effect.Effect<void, PlatformError.PlatformError> = Effect.fnUntraced(function* (
    from: string,
    to: string,
  ) {
    yield* fileSystem.makeDirectory(to, { recursive: true });
    for (const entry of yield* fileSystem.readDirectory(from)) {
      const source = path.join(from, entry);
      const info = yield* fileSystem.lstat(source);
      if (info.type === "Directory") yield* copyWithoutLinks(source, path.join(to, entry));
      else if (info.type === "File") yield* fileSystem.copyFile(source, path.join(to, entry));
    }
  });

  const userBlenderSettings = Effect.fnUntraced(function* () {
    const configHome = environment.XDG_CONFIG_HOME || path.join(homeDirectory, ".config");
    const source = path.join(configHome, "blender");
    const version = newestBlenderConfigVersion(
      yield* fileSystem.readDirectory(source).pipe(Effect.orElseSucceed(() => [])),
    );
    return version === undefined ? undefined : path.join(source, version);
  });

  // Blender Lab is never kept in the settings copy, where Blender could load it at startup.
  const removeBlenderLab = Effect.fnUntraced(function* (userResources: string) {
    const extensions = path.join(userResources, "extensions");
    const repos = yield* fileSystem.readDirectory(extensions).pipe(Effect.orElseSucceed(() => []));
    for (const repo of repos) {
      yield* fileSystem.remove(path.join(extensions, repo, "mcp"), {
        recursive: true,
        force: true,
      });
    }
  });

  // What a folder holds, links left out as copyWithoutLinks leaves them, to tell a whole copy.
  // Each folder level shares the snapshot's span.
  const listFolder: (
    dir: string,
    relative?: string,
  ) => Effect.Effect<ReadonlyArray<string>, PlatformError.PlatformError> = Effect.fnUntraced(
    function* (dir: string, relative = "") {
      const entries: Array<string> = [];
      for (const entry of (yield* fileSystem.readDirectory(path.join(dir, relative))).toSorted()) {
        const child = path.join(relative, entry);
        const info = yield* fileSystem.lstat(path.join(dir, child));
        if (info.type === "Directory")
          entries.push(`${child}/`, ...(yield* listFolder(dir, child)));
        else if (info.type === "File") {
          const mtime = Option.getOrUndefined(info.mtime)?.getTime() ?? 0;
          entries.push(`${child} ${String(info.size)} ${mtime}`);
        }
      }
      return entries;
    },
  );
  const withoutTimes = (entries: ReadonlyArray<string>) =>
    entries.map((entry) => entry.replace(/ \d+$/, ""));

  /**
   * The user's Blender Lab, copied into a launch's private folder for that Blender alone, or
   * null with none installed or none that holds still while it is copied.
   */
  const snapshotBlenderLab = Effect.fnUntraced(function* (stateDir: string) {
    const settings = yield* userBlenderSettings();
    if (settings === undefined) return null;
    const extensions = path.join(settings, "extensions");
    const repos = (yield* fileSystem
      .readDirectory(extensions)
      .pipe(Effect.orElseSucceed(() => []))).toSorted(
      (a, b) =>
        Number(b === "lab_blender_org") - Number(a === "lab_blender_org") ||
        (a < b ? -1 : a > b ? 1 : 0),
    );
    let installed: string | undefined;
    for (const repo of repos) {
      const candidate = path.join(extensions, repo, "mcp");
      const info = yield* fileSystem.lstat(candidate).pipe(Effect.option);
      const manifest = path.join(candidate, "blender_manifest.toml");
      if (
        Option.isSome(info) &&
        info.value.type === "Directory" &&
        (yield* fileSystem.exists(manifest))
      ) {
        installed = candidate;
        break;
      }
    }
    if (installed === undefined) return null;
    const snapshot = path.join(stateDir, "blender-lab");
    const copy = path.join(snapshot, "mcp");
    for (let attempt = 0; attempt < 3; attempt++) {
      yield* fileSystem.remove(snapshot, { recursive: true, force: true });
      yield* fileSystem.makeDirectory(snapshot, { recursive: true });
      const before = yield* listFolder(installed);
      yield* copyWithoutLinks(installed, copy);
      const after = yield* listFolder(installed);
      const copied = yield* listFolder(copy);
      // Unchanged while it was copied, and all of it copied: one version, whole.
      if (
        before.join("\n") === after.join("\n") &&
        withoutTimes(before).join("\n") === withoutTimes(copied).join("\n")
      ) {
        return snapshot;
      }
    }
    yield* Effect.logWarning("hosted Blender's copy of Blender Lab's MCP kept changing");
    return null;
  });

  // Runs before Blender enables add-ons, so Blender Lab never registers from these settings.
  const writeStartupGate = Effect.fnUntraced(function* (userResources: string) {
    const startup = path.join(userResources, "scripts", "startup");
    yield* fileSystem.makeDirectory(startup, { recursive: true });
    const gate = path.join(startup, "t3_hosted_gate.py");
    yield* fileSystem.writeFileString(`${gate}.partial`, HOSTED_STARTUP_GATE_SOURCE);
    yield* fileSystem.rename(`${gate}.partial`, gate);
  });

  const userResourcesLock = yield* Semaphore.make(1);
  /** T3's own copy of the user's newest Blender settings, made on first use. */
  const ensureUserResources = userResourcesLock.withPermits(1)(
    Effect.gen(function* () {
      const legacy = path.join(legacyRootDir, "user-resources");
      // The copy an earlier build made keeps the preferences the person set in it since.
      const target =
        !(yield* fileSystem.exists(path.join(rootDir, "user-resources"))) &&
        (yield* fileSystem.exists(legacy))
          ? legacy
          : path.join(rootDir, "user-resources");
      if (!(yield* fileSystem.exists(target))) {
        const settings = yield* userBlenderSettings();
        const partial = `${target}.partial`;
        yield* fileSystem.remove(partial, { recursive: true, force: true });
        if (settings === undefined) {
          yield* fileSystem.makeDirectory(partial, { recursive: true });
        } else {
          yield* copyWithoutLinks(settings, partial);
        }
        yield* removeBlenderLab(partial);
        yield* fileSystem.rename(partial, target);
      }
      // Copies made before T3 kept Blender Lab out still hold it.
      yield* removeBlenderLab(target);
      yield* writeStartupGate(target);
      return target;
    }),
  );

  const captureView: HostedProgram["Service"]["captureView"] = Effect.fn(
    "HostedBlender.captureView",
  )(function* (threadId, role) {
    yield* Effect.annotateCurrentSpan({ threadId, role });
    // Blender's own: only its add-on captures a view.
    const instance = host.instanceFor(threadId, role, BLENDER_PROFILE.id);
    if (instance === undefined || instance.controlDir === null) {
      return yield* new HostedBlenderError({ reason: "notRunning" });
    }
    // Rendering blocks Blender, so one screenshot renders at a time; callers meanwhile share it.
    const run = runOf(instance);
    if (run.capture === null) {
      const capture = yield* Deferred.make<RenderedCapture, HostedBlenderError>();
      run.capture = capture;
      yield* renderScreenshot(instance, instance.controlDir, capture).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (run.capture === capture) run.capture = null;
          }),
        ),
        Effect.forkIn(host.serviceScope),
      );
    }
    const captured = yield* Deferred.await(run.capture).pipe(
      Effect.timeoutOption(CONTROL_REPLY_TIMEOUT),
    );
    if (Option.isNone(captured)) return yield* new HostedBlenderError({ reason: "noReply" });
    const { filepath, ...view } = captured.value;
    if (filepath === undefined) return view;
    // The master file goes by each thread's own name for it.
    const known =
      instance.role === "master" ? host.masterOf(threadId, instance.profile.id) : undefined;
    const openFile: KeptFile =
      known !== undefined && filepath === instance.filePath
        ? { kind: "workspace", relativePath: known.relativePath }
        : keptFileOf(filepath, instance.workspaceRoot, path.relative);
    return { ...view, openFile };
  });

  /**
   * Has the add-on render the viewport into the private control folder and answers `capture`.
   * It waits for Blender however long the render takes, so the file is removed only once
   * Blender is done with it, whoever stopped waiting.
   */
  const renderScreenshot = Effect.fnUntraced(function* (
    instance: Instance,
    controlDir: string,
    capture: Deferred.Deferred<RenderedCapture, HostedBlenderError>,
  ) {
    screenshots += 1;
    const file = path.join(controlDir, `view-${screenshots}.png`);
    const noScreenshot = new HostedBlenderError({ reason: "noScreenshot" });
    const outcome = yield* Effect.gen(function* () {
      // Blender renders the viewport region with the camera it reports, so the two always agree.
      const view = yield* host.ask(
        instance,
        { type: "view", screenshot: path.basename(file) },
        AddonViewCapture,
        { untimed: true },
      );
      if (view.screenshot === null) return yield* noScreenshot;
      // Only Blender writes in that folder; a link or anything odd there is refused.
      const info = yield* fileSystem.lstat(file).pipe(Effect.mapError(() => noScreenshot));
      if (info.type !== "File" || Number(info.size) > MAX_SCREENSHOT_BYTES) {
        return yield* noScreenshot;
      }
      const png = yield* fileSystem.readFile(file).pipe(Effect.mapError(() => noScreenshot));
      if (!isPng(png)) return yield* noScreenshot;
      return {
        ...view,
        screenshot: {
          ...view.screenshot,
          dataUrl: `data:image/png;base64,${Buffer.from(png).toString("base64")}`,
        },
      };
    }).pipe(Effect.exit);
    yield* Effect.forEach(
      [file, `${file}.part`],
      (leftover) => fileSystem.remove(leftover, { force: true }).pipe(Effect.ignore),
      { discard: true },
    );
    yield* Deferred.done(capture, outcome);
  });

  const findHits: HostedProgram["Service"]["findHits"] = Effect.fn("HostedBlender.findHits")(
    function* ({ threadId, projection, marks, role, scene }) {
      yield* Effect.annotateCurrentSpan({ threadId, marks: marks.length, role });
      const instance = host.instanceFor(threadId, role, BLENDER_PROFILE.id);
      if (instance === undefined) return yield* new HostedBlenderError({ reason: "notRunning" });
      const hits = yield* host.ask(
        instance,
        { type: "hits", ...projection, scene, marks },
        Schema.Union([HostedBlenderHits, Schema.Literal("sceneChanged")]),
        { slot: runOf(instance).hitsLock },
      );
      if (hits === "sceneChanged") return yield* new HostedBlenderError({ reason: "sceneChanged" });
      return hits;
    },
  );

  const setView: HostedProgram["Service"]["setView"] = Effect.fn("HostedBlender.setView")(
    function* ({ threadId, relativePath, view, role }) {
      yield* Effect.annotateCurrentSpan({ threadId, role });
      // The link was routed here on the client's last word on the file; Blender may have moved on,
      // so the add-on compares the file it has open now as it moves the camera.
      const instance = host.instanceFor(threadId, role, BLENDER_PROFILE.id);
      const root = yield* host.threadRoot(threadId);
      const filepath = yield* host.realPathOr(path.resolve(root ?? "/", relativePath));
      const moved = yield* host.ask(
        instance,
        { type: "setView", ...view, filepath },
        Schema.Union([Schema.Literal(true), Schema.Literal("otherFile")]),
      );
      if (moved === "otherFile") return yield* new HostedBlenderError({ reason: "otherFileOpen" });
    },
  );

  const desktop = yield* Effect.serviceOption(DesktopBlender.DesktopBlender);

  /**
   * The desktop Blender has this file open, by any name: a second Blender on it would lose
   * whichever's work saves first, so the person chooses. One T3 can't ask opens as before.
   */
  // Runs inside open's span.
  const refuseOnDesktop = Effect.fnUntraced(function* (threadId: ThreadId, blendPath: string) {
    // The thread's Blender already has a file open: opening starts nothing new.
    if (Option.isNone(desktop) || host.instanceFor(threadId, undefined, BLENDER_PROFILE.id)) {
      return;
    }
    const probe = yield* desktop.value.probe.pipe(Effect.timeoutOption(DESKTOP_PROBE_DEADLINE));
    if (
      Option.isSome(probe) &&
      probe.value._tag === "open" &&
      (yield* host.sameFile(probe.value.filepath, blendPath))
    ) {
      return yield* new HostedBlenderError({
        reason: probe.value.dirty ? "desktopUnsaved" : "desktopOpen",
      });
    }
  });

  /**
   * The preview's Move may go ahead: the desktop Blender has the file, and no hosted Blender does,
   * whose saved work the desktop Blender's save would replace. Checked again as the master opens.
   */
  // Runs in the thread's queue, inside open's span.
  const desktopMoveTarget = Effect.fnUntraced(function* (blendPath: string) {
    // By any name for the file, as joinMaster checks it.
    const claim = yield* host.claimedBy(blendPath);
    if (claim === "released") return yield* new HostedBlenderError({ reason: "stillSaving" });
    if (claim !== undefined) {
      return yield* new HostedBlenderError({ reason: "openInAnotherThread" });
    }
    const probe = Option.isNone(desktop)
      ? Option.none<DesktopBlender.DesktopBlenderProbe>()
      : yield* desktop.value.probe.pipe(Effect.timeoutOption(DESKTOP_PROBE_DEADLINE));
    if (
      Option.isSome(probe) &&
      probe.value._tag === "open" &&
      (yield* host.sameFile(probe.value.filepath, blendPath))
    ) {
      return;
    }
    return yield* new HostedBlenderError({ reason: DesktopBlender.desktopGone(probe) });
  });

  /** What the desktop Blender has now, for every thread that chose this master. */
  // Runs in the master's queue, inside moveIntoT3's span.
  const recheckDesktop = Effect.fnUntraced(function* (blendPath: string) {
    if (Option.isNone(desktop)) return undefined;
    const probe = yield* desktop.value.probe.pipe(Effect.timeoutOption(DESKTOP_PROBE_DEADLINE));
    const open =
      Option.isSome(probe) &&
      probe.value._tag === "open" &&
      (yield* host.sameFile(probe.value.filepath, blendPath))
        ? probe.value
        : undefined;
    // Its path and unsaved changes go together, and both go when it no longer has the file.
    for (const known of host.masters()) {
      if (known.filePath !== blendPath) continue;
      known.desktop =
        open !== undefined
          ? "open"
          : Option.isSome(probe) && probe.value._tag === "noAddon"
            ? "noAddon"
            : null;
      known.desktopPath = open?.filepath ?? null;
      known.desktopDirty = open?.dirty ?? false;
    }
    yield* host.publishNow();
    return open;
  });

  const moveIntoT3: HostedProgram["Service"]["moveIntoT3"] = Effect.fn("HostedBlender.moveIntoT3")(
    function* ({ threadId, relativePath }) {
      yield* Effect.annotateCurrentSpan({ threadId });
      const known = host.masterOf(threadId, BLENDER_PROFILE.id);
      if (known === undefined) return yield* new HostedBlenderError({ reason: "noMaster" });
      // The user clicked Move for the master they saw; a different one since is refused.
      if (known.relativePath !== relativePath) {
        return yield* new HostedBlenderError({ reason: "masterChanged" });
      }
      if (Option.isNone(desktop)) {
        return yield* new HostedBlenderError({ reason: "desktopUnreachable" });
      }
      const blendPath = known.filePath;
      yield* host.inMasterQueue(blendPath)(
        Effect.gen(function* () {
          // Checked in its turn: a leave queued first may have dropped the thread's choice.
          const current = host.masterOf(threadId, BLENDER_PROFILE.id);
          if (current !== known || current.relativePath !== relativePath) {
            return yield* new HostedBlenderError({ reason: "masterChanged" });
          }
          // What the desktop Blender has right now, not what T3 saw when it offered the move.
          const open = yield* recheckDesktop(blendPath);
          if (open === undefined) {
            return yield* new HostedBlenderError({
              reason: known.desktop === "noAddon" ? "desktopUnreachable" : "desktopOtherFile",
            });
          }
          // Blender saves by replacing the entry it opened, so under another name for the
          // master, a symlink included, its save would land beside the master rather than in
          // it. The entry is its folder, resolved, and its own name, not resolved.
          const target = path.join(
            yield* host.realPathOr(path.dirname(open.filepath)),
            path.basename(open.filepath),
          );
          if (target !== blendPath) {
            return yield* new HostedBlenderError({ reason: "desktopAlias" });
          }
          yield* desktop.value.saveAndQuit(target).pipe(
            Effect.tapError(() => recheckDesktop(blendPath)),
            Effect.mapError(
              (error) =>
                new HostedBlenderError({
                  reason:
                    error.reason === "otherFile"
                      ? "desktopOtherFile"
                      : error.reason === "didNotQuit"
                        ? "desktopDidNotQuit"
                        : "desktopUnreachable",
                }),
            ),
          );
          for (const other of host.masters()) {
            if (other.filePath !== blendPath) continue;
            other.desktop = null;
            other.desktopPath = null;
            other.desktopDirty = false;
          }
          // Handed off: what's at the master's name now is the file Blender saved.
          const saved = yield* fileSystem.stat(blendPath).pipe(Effect.option);
          if (Option.isNone(saved) || saved.value.type !== "File") {
            yield* host.publishNow();
            return yield* new HostedBlenderError({ reason: "desktopDidNotQuit" });
          }
          // Published first, so a hosted open that fails leaves the pane offering to try again.
          yield* host.publishNow();
          // The threads that still chose this master go with it, the mover first if it did.
          const mover = host.masterOf(threadId, BLENDER_PROFILE.id);
          if (mover?.filePath === blendPath) mover.chosen = true;
          const movers = [...host.masters()]
            .filter(
              (other) =>
                other.filePath === blendPath &&
                other.chosen &&
                other.profile.id === BLENDER_PROFILE.id,
            )
            .toSorted((a) => (a.threadId === threadId ? -1 : 0));
          const first = movers[0];
          if (first === undefined) return;
          const file = yield* host.checkedFile(first.threadId, first.relativePath, BLENDER_PROFILE);
          const opened = yield* host.joinMaster(first.threadId, file);
          if (opened._tag === "desktop") {
            return yield* new HostedBlenderError({ reason: "desktopDidNotQuit" });
          }
          // The person moved it from the Master side, which shows it from now on.
          if (mover?.filePath === blendPath) mover.shown = true;
        }),
      );
    },
    // Moving was agreed as the exception: the desktop Blender's memory only moves across.
    host.skipMemoryCheck,
  );

  /**
   * Move into T3 for a file the thread hasn't made its master yet: opening it as the master finds
   * it on the desktop, and the Move hands it over from there.
   */
  const openByMove = Effect.fnUntraced(function* (threadId: ThreadId, relativePath: string) {
    // The master is stored by the path the workspace check gives, which the Move must name.
    const chosen = (yield* host.checkedFile(threadId, relativePath, BLENDER_PROFILE)).relativePath;
    // Moving was agreed as the exception: never asked about memory, before or after the desktop
    // Blender saves and quits.
    return yield* Effect.gen(function* () {
      yield* host.openMasterFile({ threadId, relativePath: chosen }, { desktopOnly: true });
      return yield* moveIntoT3({ threadId, relativePath: chosen });
    }).pipe(host.skipMemoryCheck);
  });

  /** What Blender's launches need here, or why none can start: never anything about the file. */
  const tools = Effect.gen(function* () {
    yield* setup.ensureCheckedForOpen;
    const ready = yield* setup.readiness.pipe(Stream.runHead, Effect.map(Option.getOrNull));
    if (host.switchedOff()) return yield* new HostedBlenderError({ reason: "notSetUp" });
    if (ready?.status !== "ok") {
      return yield* new HostedBlenderError({ reason: ready?.status ?? "notSetUp" });
    }
    return { helper: ready.helper, program: ready.blender };
  });

  /** The version Blender's setup check found, as the readiness a launch reads gives it. */
  const version = Stream.runHead(setup.readiness).pipe(
    Effect.map((readiness) => {
      const ready = Option.getOrNull(readiness);
      return ready?.status === "ok" ? ready.blenderVersion : undefined;
    }),
  );

  /**
   * T3's control add-on and the settings copy Blender starts with, and Blender Lab's listener
   * when an agent may reach this launch.
   */
  const launch: HookExtension["launch"] = Effect.fnUntraced(function* (instance, input) {
    const addonPath = path.join(input.stateDir, "t3_control.py");
    yield* fileSystem.writeFileString(addonPath, CONTROL_ADDON_SOURCE);
    const userResources = yield* ensureUserResources;
    // A master is shared, so its listener gets a private port its agents' ports relay to.
    const agentPort = Option.isNone(agents)
      ? null
      : instance.role === "master"
        ? (yield* agents.value.agentsAllowed)
          ? yield* agents.value.reservePrivatePort
          : null
        : instance.agentWorkingCopy
          ? yield* agents.value.listenerPort(instance.threadId)
          : null;
    if (agentPort === null) yield* host.setAgentListener(instance, "off");
    const mcpSnapshot =
      agentPort === null
        ? null
        : yield* snapshotBlenderLab(input.stateDir).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("hosted Blender could not copy Blender Lab's MCP", {
                cause,
              }).pipe(Effect.as(null)),
            ),
          );
    instance.agentListenerGranted = agentPort !== null;
    // Blender's add-on always takes a port; one nobody granted is never listened on.
    const addonPort = agentPort ?? (yield* net.reserveLoopbackPort());
    instance.mcpPort = agentPort;
    return {
      startWithin: START_TIMEOUT,
      // The add-on is handed its socket as its own `--t3-control` argument.
      env: {},
      args: Effect.fnUntraced(function* ({ revision, shell }) {
        return helperArguments(
          {
            stateDir: input.stateDir,
            userResources,
            blender: input.program,
            addonPath,
            blendPath: instance.filePath,
            controlSocket: input.controlSocket,
            mcpPort: addonPort,
            recover: instance.recover,
            revision,
            mcpListen: agentPort !== null,
            timeline: (runOf(instance).sentTimeline = yield* timelineShown),
            ...(mcpSnapshot === null ? {} : { mcpSnapshot }),
            // Plan mode is read-only, whatever the runtime mode. A master serves threads of
            // any mode, so its embedded scripts never run.
            autoRun:
              instance.role === "working" &&
              shell?.runtimeMode === "full-access" &&
              shell.interactionMode !== "plan",
            ...input.size,
          },
          instance.profile,
        );
      }),
    };
  });

  const extension: HookExtension = {
    tools,
    version,
    launch,
    // Beside the reader, which a write to a Blender already gone must not hold up.
    connected: (instance) =>
      heldWords("connected").pipe(
        Effect.andThen(resendWords(instance, true)),
        Effect.forkIn(host.serviceScope),
        Effect.asVoid,
      ),
    stateReported: Effect.fnUntraced(function* (instance, state) {
      const generation = state.viewport ?? 0;
      if (generation > 0 && runOf(instance).shownViewport?.generation !== generation) {
        yield* expectViewport(instance, generation, state.viewportAlone === true);
      } else if (state.viewportWaiting === true) {
        // Still whole and waiting: T3's word may not have reached it.
        yield* viewportShown(instance, true);
      }
    }),
    outputChanged: sendDisplay,
    captured: (instance) =>
      Effect.suspend(() => {
        const shown = runOf(instance).shownViewport;
        if (shown !== null) shown.captured = true;
        return viewportShown(instance);
      }),
    captureLost: (instance) => {
      const shown = runOf(instance).shownViewport;
      if (shown?.shown === false) shown.captured = false;
    },
    stayedOpen: (instance) => resendWords(instance, false).pipe(Effect.forkIn(host.serviceScope)),
    probeDesktop: Option.isNone(desktop)
      ? Effect.succeedSome<DesktopBlender.DesktopBlenderProbe>({ _tag: "none" })
      : desktop.value.probe.pipe(Effect.timeoutOption(DESKTOP_PROBE_DEADLINE)),
    refuseOnDesktop,
    // The desktop Blender's next save of the master would undo a copy-back.
    refuseDesktopMaster: Effect.fnUntraced(function* (master) {
      if (Option.isNone(desktop)) return;
      const probe = yield* desktop.value.probe.pipe(Effect.timeoutOption(DESKTOP_PROBE_DEADLINE));
      if (
        Option.isSome(probe) &&
        probe.value._tag === "open" &&
        (yield* host.sameFile(probe.value.filepath, master))
      ) {
        return yield* new HostedBlenderError({ reason: "masterOpen" });
      }
    }),
  };

  // The Timeline switch reaches every running Blender at once, without a restart.
  const settingsChanges = yield* settings.subscribeChanges;
  yield* settingsChanges.pipe(
    Stream.map((value) => value.hostedPrograms.extensions.blender.timeline),
    Stream.changes,
    Stream.runForEach(() =>
      Effect.forEach(
        [...host.instances()].filter((instance) => hasBlenderExtension(instance.profile)),
        sendTimeline,
        { discard: true },
      ),
    ),
    Effect.forkIn(host.serviceScope),
  );

  const setTimeline: HostedProgram["Service"]["setTimeline"] = Effect.fn(
    "HostedBlender.setTimeline",
  )(function* (shown) {
    yield* settings.updateSettings({
      hostedPrograms: { extensions: { blender: { timeline: shown } } },
    });
  });

  const hook: ProgramHook = { ...BLENDER_HOOK, extension };
  return {
    hook,
    captureView,
    findHits,
    setView,
    setTimeline,
    moveIntoT3,
    desktopMoveTarget,
    openByMove,
  };
});
