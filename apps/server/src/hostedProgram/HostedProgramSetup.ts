import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type HostedBlenderInstallResult,
  type HostedBlenderSetupError,
} from "@t3tools/contracts/hostedBlender";
import {
  BLENDER_PROFILE_ID,
  type HostedProgramCreateWithAgentInput,
  type HostedProgramProfileId,
  HostedProgramSetupError,
  type HostedProgramSetupThread,
  HostedProgramUnknownProfileError,
  hostedProgramAllowsAgents,
} from "@t3tools/contracts/hostedProgram";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as HostedBlenderSetup from "./HostedBlenderSetup.ts";
import { HostedProgramProfiles } from "./HostedProgramProfiles.ts";
import {
  profileIdFor,
  programConfirmedPrompt,
  programCreatePrompt,
  programInstallPrompt,
} from "./programSetupPrompts.ts";
import { parseOsRelease } from "./setupChecks.ts";
import { SetupGates } from "./setupGates.ts";
import { launchSetupThread } from "./setupThreadLaunch.ts";

/**
 * Install with agent and Create with agent for any profile: each starts a thread in T3's managed
 * scratch project with the person's default model and runtime mode. One per profile, which a
 * second request from any device reopens while the thread lasts. T3 checks the program again as
 * each of the thread's turns ends, whoever started it. Blender's install keeps its own setup.
 */
export class HostedProgramSetup extends Context.Service<
  HostedProgramSetup,
  {
    readonly installWithAgent: (
      profile: HostedProgramProfileId,
    ) => Effect.Effect<
      HostedBlenderInstallResult,
      HostedBlenderSetupError | HostedProgramSetupError | HostedProgramUnknownProfileError
    >;
    readonly createWithAgent: (
      input: HostedProgramCreateWithAgentInput,
    ) => Effect.Effect<HostedBlenderInstallResult, HostedProgramSetupError>;
    /**
     * A person confirmed `profile`. A Create with agent thread that handed back to wait for that
     * goes on to test it, once per revision confirmed; any other thread hears nothing.
     */
    readonly confirmed: (profile: HostedProgramProfileId) => Effect.Effect<void>;
  }
>()("t3/hostedProgram/HostedProgramSetup") {}

/** Settings or the profiles couldn't be read: the cause stays in the server log. */
const failLaunch = (cause: unknown) =>
  new HostedProgramSetupError({ reason: "launchFailed", cause });

/** A program's name as Create with agent compares it: "Krita" and " krita " are one program. */
const normalizedName = (name: string) =>
  name.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();

/** `systemRoot` is where `/etc/os-release` is read from; tests point it elsewhere. */
export const makeWith = Effect.fn("HostedProgramSetup.make")(function* (options: {
  readonly systemRoot: string;
}) {
  const profiles = yield* HostedProgramProfiles;
  const settings = yield* ServerSettings.ServerSettingsService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const blenderSetup = yield* Effect.serviceOption(HostedBlenderSetup.HostedBlenderSetup);
  const setupGates = yield* SetupGates;
  const launchContext = yield* Effect.context<
    | ManagedProjectFolders.ManagedProjectFolders
    | ProjectService.ProjectService
    | ProviderRegistry.ProviderRegistry
    | ThreadLaunch.ThreadLaunchService
    | ServerSettings.ServerSettingsService
    | SecureRandom.SecureRandom
  >();
  // Starting setup threads one at a time, so two devices' requests get one thread.
  const lock = yield* Semaphore.make(1);
  /** Create threads that handed back to wait for a person's confirmation, by profile. */
  const awaiting = new Map<HostedProgramProfileId, ThreadId>();
  /** Confirmations a thread was already told of, as `profile:revision`. */
  const told = new Set<string>();

  const readOsRelease = Effect.gen(function* () {
    for (const candidate of [
      path.join(options.systemRoot, "etc", "os-release"),
      path.join(options.systemRoot, "usr", "lib", "os-release"),
    ]) {
      const text = yield* fileSystem.readFileString(candidate).pipe(Effect.option);
      if (Option.isSome(text)) return parseOsRelease(text.value);
    }
    return null;
  });

  const recorded = settings.getSettings.pipe(
    Effect.map((current) => current.hostedPrograms.setupThreads ?? {}),
  );

  /**
   * Writes the profile's entry, or drops it with `undefined`. With `of`, only while the stored
   * entry still names that thread: a late prune or check never touches a newer thread's record.
   */
  const writeThread = (
    id: HostedProgramProfileId,
    entry: HostedProgramSetupThread | undefined,
    of?: ThreadId,
  ) =>
    settings.updateHostedProgramProfiles((current) => {
      if (of !== undefined && current.setupThreads?.[id]?.threadId !== of) {
        return Effect.succeed({});
      }
      const { [id]: _earlier, ...others } = current.setupThreads ?? {};
      return Effect.succeed({
        setupThreads: entry === undefined ? others : { ...others, [id]: entry },
      });
    });

  /** The thread's record goes, wherever it is, and nothing waits on it any more. */
  const forget = Effect.fnUntraced(function* (threadId: ThreadId) {
    for (const [id, entry] of Object.entries(yield* recorded)) {
      if (entry.threadId !== threadId) continue;
      yield* writeThread(id, undefined, threadId);
      if (awaiting.get(id) === threadId) awaiting.delete(id);
    }
  });

  const threadGone = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(
      Effect.map(
        (shell) => shell === null || shell.archivedAt !== null || shell.deletedAt !== null,
      ),
      Effect.orElseSucceed(() => false),
    );

  /** The profile's setup thread, while it is still there to reopen; a gone one is dropped. */
  const liveThread = Effect.fnUntraced(function* (id: HostedProgramProfileId) {
    const entry = (yield* recorded)[id];
    if (entry === undefined) return undefined;
    if (!(yield* threadGone(entry.threadId))) return entry;
    yield* writeThread(id, undefined, entry.threadId);
    return undefined;
  });

  /** A person stands behind the profile and lets agents use it: what its test needs. */
  const ready = Effect.fnUntraced(function* (id: HostedProgramProfileId) {
    const resolved = yield* profiles.get(id);
    const current = yield* settings.getSettings;
    return resolved !== undefined && resolved.confirmed && hostedProgramAllowsAgents(current, id)
      ? resolved
      : undefined;
  });

  /**
   * Any turn's end in a setup thread checks the program again: Blender by its setup check, any
   * other by its `find`, written only when what it found changes, which has clients read the
   * listing again. A Create thread whose own profile still waits on a person, untested, has
   * handed back.
   */
  const turnEnded = Effect.fn("HostedProgramSetup.turnEnded")(function* (threadId: ThreadId) {
    const found = Object.entries(yield* recorded).find(([, entry]) => entry.threadId === threadId);
    if (found === undefined) return;
    const [id, entry] = found;
    if (id === BLENDER_PROFILE_ID) {
      if (Option.isSome(blenderSetup)) yield* blenderSetup.value.check;
      return;
    }
    const resolved = yield* profiles.get(id);
    if (entry.kind === "install") {
      const programFound = resolved?.program !== undefined;
      if (programFound !== (entry.found === true)) {
        const { found: _earlier, ...rest } = entry;
        yield* writeThread(id, programFound ? { ...rest, found: true } : rest, threadId);
      }
      return;
    }
    if (
      resolved === undefined ||
      resolved.tested !== undefined ||
      resolved.profile.madeBy?.threadId !== threadId
    ) {
      return;
    }
    // Handed back for a person's confirmation or Allow agents, or refused at that gate during
    // the turn: it waits, and goes on now if the person already did both while it worked.
    const gated = yield* setupGates.has(threadId, id);
    if ((yield* ready(id)) === undefined || gated) {
      awaiting.set(id, threadId);
      yield* resume(id);
    }
  });

  const start = Effect.fnUntraced(function* (input: {
    readonly id: HostedProgramProfileId;
    readonly entry: {
      readonly kind: HostedProgramSetupThread["kind"];
      readonly name?: string;
    };
    readonly title: string;
    readonly text: string;
  }) {
    const launched = yield* launchSetupThread({ title: input.title, text: input.text }).pipe(
      Effect.provideContext(launchContext),
      // The browser gets only the reason; the cause stays in the server log.
      Effect.tapCause((cause) =>
        Effect.logWarning("Could not start a hosted program setup thread", { cause }),
      ),
    );
    yield* writeThread(input.id, { threadId: launched.threadId, ...input.entry }).pipe(
      Effect.mapError(failLaunch),
    );
    return { threadId: launched.threadId };
  });

  /** A setup thread's agent works through the program tools, which hosting off withholds. */
  const refuseHostingOff = settings.getSettings.pipe(
    Effect.mapError(failLaunch),
    Effect.flatMap((current) =>
      current.hostedPrograms.enabled
        ? Effect.void
        : Effect.fail(new HostedProgramSetupError({ reason: "hostingOff" })),
    ),
  );

  const installWithAgent: HostedProgramSetup["Service"]["installWithAgent"] = Effect.fn(
    "HostedProgramSetup.installWithAgent",
  )(function* (id) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        // Off, even an existing thread's agent has no program tools to go on with.
        if (id !== BLENDER_PROFILE_ID) yield* refuseHostingOff;
        const live = yield* liveThread(id).pipe(Effect.mapError(failLaunch));
        if (live !== undefined) return { threadId: live.threadId };
        // Blender's setup checks far more than its program and writes its own prompt; its thread
        // is the profile's setup thread all the same.
        if (id === BLENDER_PROFILE_ID && Option.isSome(blenderSetup)) {
          const launched = yield* blenderSetup.value.installWithAgent;
          yield* writeThread(id, { threadId: launched.threadId, kind: "install" }).pipe(
            Effect.mapError(failLaunch),
          );
          return launched;
        }
        const resolved = yield* profiles.get(id).pipe(Effect.mapError(failLaunch));
        if (resolved === undefined) {
          return yield* new HostedProgramUnknownProfileError({ profile: id });
        }
        // Checked again now: installed since the person looked is nothing to install.
        if (resolved.program !== undefined) {
          return yield* new HostedProgramSetupError({ reason: "programInstalled" });
        }
        // Only T3's own profile, as it ships, names steps to run as they are.
        const shipped = resolved.profile.origin === "shipped" && resolved.override === undefined;
        return yield* start({
          id,
          entry: { kind: "install" },
          title: `Install ${resolved.profile.name}`,
          text: programInstallPrompt(resolved.profile, yield* readOsRelease, { shipped }),
        });
      }),
    );
  });

  const createWithAgent: HostedProgramSetup["Service"]["createWithAgent"] = Effect.fn(
    "HostedProgramSetup.createWithAgent",
  )(function* (input) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        yield* refuseHostingOff;
        const name = normalizedName(input.name);
        // The same program asked for again: its thread, under whichever id it was given.
        const threadsNow = yield* recorded.pipe(Effect.mapError(failLaunch));
        for (const [id, entry] of Object.entries(threadsNow)) {
          if (entry.kind !== "create" || entry.name !== name) continue;
          const live = yield* liveThread(id).pipe(Effect.mapError(failLaunch));
          if (live !== undefined) return { threadId: live.threadId };
        }
        // Never a profile that is already there, or one another setup thread is making.
        const listed = yield* profiles.list.pipe(Effect.mapError(failLaunch));
        const taken = new Set([
          ...listed.map((resolved) => resolved.profile.id),
          ...Object.keys(threadsNow),
        ]);
        const base = profileIdFor(input.name);
        let id = base;
        for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
        return yield* start({
          id,
          entry: { kind: "create", name },
          title: `Add ${input.name}`,
          text: programCreatePrompt({
            id,
            name: input.name,
            notes: input.notes,
            release: yield* readOsRelease,
          }),
        });
      }),
    );
  });

  /**
   * Has a handed-back Create thread go on, once per revision, when its profile is ready: confirmed
   * and allowed to agents. Only the thread whose agent made the profile under that id now, and
   * whose Create record it still is: a draft deleted and another saved in its place is no longer
   * its to test. The command id makes a retried send the same one.
   */
  const resume = Effect.fnUntraced(function* (id: HostedProgramProfileId) {
    const threadId = awaiting.get(id);
    if (threadId === undefined) return;
    const resolved = yield* ready(id);
    if (resolved === undefined || told.has(`${id}:${resolved.revision}`)) return;
    const entry = yield* liveThread(id);
    if (
      entry?.kind !== "create" ||
      entry.threadId !== threadId ||
      resolved.profile.madeBy?.threadId !== threadId
    ) {
      return;
    }
    const shell = yield* threads.getThreadShell(threadId);
    if (shell === null) return;
    const key = `hosted-program-confirmed:${id}:${resolved.revision}`;
    told.add(`${id}:${resolved.revision}`);
    awaiting.delete(id);
    yield* setupGates.clear(threadId, id);
    yield* threads.sendToThread({
      projectId: shell.projectId,
      commandId: CommandId.make(key),
      threadId,
      messageId: MessageId.make(key),
      text: programConfirmedPrompt(resolved.profile),
      attachments: [],
      // Steers a running turn and starts an idle one.
      mode: "auto",
      createdBy: "system",
      creationSource: "server",
    });
  });

  const confirmed: HostedProgramSetup["Service"]["confirmed"] = Effect.fn(
    "HostedProgramSetup.confirmed",
  )(
    function* (id) {
      yield* resume(id);
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not tell a setup thread its profile was confirmed", { cause }),
    ),
  );

  // Confirming a profile and switching on its Allow agents both write settings: either may be the
  // last of the two a handed-back thread waits on.
  yield* forkParked(
    Stream.unwrap(settings.subscribeChanges).pipe(
      Stream.runForEach(() =>
        Effect.forEach([...awaiting.keys()], (id) => resume(id), { discard: true }),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("hosted program setup stopped following settings", { cause }),
      ),
    ),
  );

  // Every turn's end, in any thread: one lookup against settings for the setup threads alone.
  yield* forkParked(
    orchestrator.streamDomainEvents.pipe(
      Stream.runForEach((event) =>
        (event.type === "thread.archived" || event.type === "thread.deleted"
          ? forget(event.threadId)
          : event.type === "run.updated" &&
              event.payload.completedAt !== null &&
              event.payload.startedAt !== null
            ? turnEnded(event.threadId)
            : Effect.void
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not check a hosted program after its setup turn", { cause }),
          ),
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("hosted program setup stopped following turns", { cause }),
      ),
    ),
  );

  // Setup threads archived or deleted while the server was down go from settings once.
  yield* forkParked(
    Effect.gen(function* () {
      for (const [id, entry] of Object.entries(yield* recorded)) {
        if (yield* threadGone(entry.threadId)) yield* writeThread(id, undefined, entry.threadId);
      }
    }).pipe(Effect.ignore),
  );

  return HostedProgramSetup.of({ installWithAgent, createWithAgent, confirmed });
});

export const layer = Layer.effect(HostedProgramSetup, makeWith({ systemRoot: "/" }));
