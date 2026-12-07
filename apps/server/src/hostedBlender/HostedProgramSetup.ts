import {
  BLENDER_PROFILE_ID,
  CommandId,
  type HostedBlenderInstallResult,
  HostedBlenderSetupError,
  type HostedProgramCreateWithAgentInput,
  type HostedProgramProfileId,
  type HostedProgramSetupThread,
  HostedProgramUnknownProfileError,
  MessageId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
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
import { launchSetupThread } from "./setupThreadLaunch.ts";

// A setup agent may wait on the person's password card or their answer for a long time.
const TURN_WAIT_MS = 6 * 60 * 60 * 1000;

/**
 * Install with agent and Create with agent for any profile: each starts a thread in T3's managed
 * scratch project with the person's default model and runtime mode. One per profile, which a
 * second request from any device reopens while the thread lasts; T3 checks the program again as
 * each turn it starts there ends. Blender's install keeps its own setup check.
 */
export class HostedProgramSetup extends Context.Service<
  HostedProgramSetup,
  {
    readonly installWithAgent: (
      profile: HostedProgramProfileId,
    ) => Effect.Effect<
      HostedBlenderInstallResult,
      HostedBlenderSetupError | HostedProgramUnknownProfileError
    >;
    readonly createWithAgent: (
      input: HostedProgramCreateWithAgentInput,
    ) => Effect.Effect<HostedBlenderInstallResult, HostedBlenderSetupError>;
    /**
     * A person confirmed `profile`: its Create with agent thread, which handed back to wait for
     * that, goes on to test it.
     */
    readonly confirmed: (profile: HostedProgramProfileId) => Effect.Effect<void>;
  }
>()("t3/hostedBlender/HostedProgramSetup") {}

const failLaunch = () => new HostedBlenderSetupError({ reason: "launchFailed" });

/** `krita-2` is `krita`'s: the id Create with agent gives when `krita` is taken. */
const isNumbered = (id: string, base: string) =>
  id.startsWith(`${base}-`) && /^\d+$/.test(id.slice(base.length + 1));

/** `systemRoot` is where `/etc/os-release` is read from; tests point it elsewhere. */
export const makeWith = Effect.fn("HostedProgramSetup.make")(function* (options: {
  readonly systemRoot: string;
}) {
  const profiles = yield* HostedProgramProfiles;
  const settings = yield* ServerSettings.ServerSettingsService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const blenderSetup = yield* Effect.serviceOption(HostedBlenderSetup.HostedBlenderSetup);
  const random = yield* SecureRandom.SecureRandom;
  const launchContext = yield* Effect.context<
    | ManagedProjectFolders.ManagedProjectFolders
    | ProjectService.ProjectService
    | ProviderRegistry.ProviderRegistry
    | ThreadLaunch.ThreadLaunchService
    | ServerSettings.ServerSettingsService
    | SecureRandom.SecureRandom
  >();
  const serviceScope = yield* Effect.scope;
  // Starting setup threads one at a time, so two devices' requests get one thread.
  const lock = yield* Semaphore.make(1);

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
    Effect.mapError(failLaunch),
  );

  const writeThread = (
    id: HostedProgramProfileId,
    change: (entry: HostedProgramSetupThread | undefined) => HostedProgramSetupThread | undefined,
  ) =>
    settings.updateHostedProgramProfiles((current) => {
      const entry = change(current.setupThreads?.[id]);
      const { [id]: _earlier, ...others } = current.setupThreads ?? {};
      return Effect.succeed({
        setupThreads: entry === undefined ? others : { ...others, [id]: entry },
      });
    });

  /** The profile's setup thread, while it is still there to reopen. */
  const liveThread = Effect.fnUntraced(function* (id: HostedProgramProfileId) {
    const entry = (yield* recorded)[id];
    if (entry === undefined) return undefined;
    const shell = yield* threads
      .getThreadShell(entry.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    return shell === null || shell.archivedAt !== null || shell.deletedAt !== null
      ? undefined
      : { entry, projectId: shell.projectId };
  });

  /**
   * When the turn T3 started ends, however it ends, T3 checks the program again: Blender by its
   * setup check, any other by whether its `find` resolves, which the next listing reads; the
   * `checkedAt` written makes every client read it again.
   */
  const checkAfterTurn = Effect.fn("HostedProgramSetup.checkAfterTurn")(function* (input: {
    readonly id: HostedProgramProfileId;
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
  }) {
    yield* threads
      .waitForThread({
        projectId: input.projectId,
        threadId: input.threadId,
        timeoutMs: TURN_WAIT_MS,
      })
      .pipe(Effect.ignore);
    if (input.id === BLENDER_PROFILE_ID && Option.isSome(blenderSetup)) {
      yield* blenderSetup.value.check;
    }
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    yield* writeThread(input.id, (entry) =>
      entry?.threadId === input.threadId ? { ...entry, checkedAt } : entry,
    ).pipe(Effect.ignore);
  });

  const start = Effect.fnUntraced(function* (input: {
    readonly id: HostedProgramProfileId;
    readonly kind: HostedProgramSetupThread["kind"];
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
    yield* writeThread(input.id, () => ({ threadId: launched.threadId, kind: input.kind })).pipe(
      Effect.mapError(failLaunch),
    );
    yield* checkAfterTurn({ id: input.id, ...launched }).pipe(Effect.forkIn(serviceScope));
    return { threadId: launched.threadId };
  });

  const installWithAgent: HostedProgramSetup["Service"]["installWithAgent"] = Effect.fn(
    "HostedProgramSetup.installWithAgent",
  )(function* (id) {
    // Blender's setup checks far more than its program, and keeps its own install thread.
    if (id === BLENDER_PROFILE_ID && Option.isSome(blenderSetup)) {
      return yield* blenderSetup.value.installWithAgent;
    }
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const live = yield* liveThread(id);
        if (live !== undefined) return { threadId: live.entry.threadId };
        const resolved = yield* profiles.get(id).pipe(Effect.mapError(failLaunch));
        if (resolved === undefined)
          return yield* new HostedProgramUnknownProfileError({ profile: id });
        // Checked again now: installed since the person looked is nothing to install.
        if (resolved.program !== undefined) {
          return yield* new HostedBlenderSetupError({ reason: "programInstalled" });
        }
        return yield* start({
          id,
          kind: "install",
          title: `Install ${resolved.profile.name}`,
          text: programInstallPrompt(resolved.profile, yield* readOsRelease),
        });
      }),
    );
  });

  const createWithAgent: HostedProgramSetup["Service"]["createWithAgent"] = Effect.fn(
    "HostedProgramSetup.createWithAgent",
  )(function* (input) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const base = profileIdFor(input.name);
        // The same program asked for again: its thread, under whichever id it was given.
        for (const [id, entry] of Object.entries(yield* recorded)) {
          if (entry.kind !== "create" || (id !== base && !isNumbered(id, base))) continue;
          const live = yield* liveThread(id);
          if (live !== undefined) return { threadId: live.entry.threadId };
        }
        // Never a profile that is already there: the agent couldn't save over it.
        const taken = new Set(
          (yield* profiles.list.pipe(Effect.mapError(failLaunch))).map(
            (resolved) => resolved.profile.id,
          ),
        );
        let id = base;
        for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
        return yield* start({
          id,
          kind: "create",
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

  const confirmed: HostedProgramSetup["Service"]["confirmed"] = Effect.fn(
    "HostedProgramSetup.confirmed",
  )(
    function* (id) {
      const live = yield* liveThread(id);
      if (live === undefined || live.entry.kind !== "create") return;
      const resolved = yield* profiles.get(id);
      if (resolved === undefined || !resolved.confirmed) return;
      const key = yield* random.uuidV4();
      yield* threads.sendToThread({
        projectId: live.projectId,
        commandId: CommandId.make(`hosted-program-confirmed:${key}`),
        threadId: live.entry.threadId,
        messageId: MessageId.make(`hosted-program-confirmed:${key}`),
        text: programConfirmedPrompt(resolved.profile),
        attachments: [],
        // Steers a running turn and starts an idle one.
        mode: "auto",
        createdBy: "system",
        creationSource: "server",
      });
      yield* checkAfterTurn({ id, projectId: live.projectId, threadId: live.entry.threadId }).pipe(
        Effect.forkIn(serviceScope),
      );
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not tell a setup thread its profile was confirmed", { cause }),
    ),
  );

  return HostedProgramSetup.of({ installWithAgent, createWithAgent, confirmed });
});

export const layer = Layer.effect(HostedProgramSetup, makeWith({ systemRoot: "/" }));
