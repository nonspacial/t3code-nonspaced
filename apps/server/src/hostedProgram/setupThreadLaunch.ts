import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { HostedProgramSetupError } from "@t3tools/contracts/hostedProgram";
import { DEFAULT_PROVIDER_INTERACTION_MODE } from "@t3tools/contracts/providerPolicy";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";

/** The step that failed, with its cause for the server log; clients get the reason. */
const failLaunch = (cause: unknown) =>
  new HostedProgramSetupError({ reason: "launchFailed", cause });

/**
 * Starts a setup thread in T3's managed scratch project, with the person's default model and
 * runtime mode, as a new thread in the composer gets: never raised for setup, so below Full
 * access its agent still asks before running commands and can't start unconfirmed profiles.
 */
export const launchSetupThread = Effect.fn("HostedProgramSetup.launchThread")(function* (input: {
  readonly title: string;
  readonly text: string;
}) {
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const { projectId } = yield* folders.ensureScratchProject.pipe(
    Effect.mapError((cause) => new HostedProgramSetupError({ reason: "noProject", cause })),
  );
  const project = yield* ProjectService.ProjectService.pipe(
    Effect.flatMap((projects) => projects.getById(projectId)),
    Effect.mapError(failLaunch),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(new HostedProgramSetupError({ reason: "noProject" })),
        onSome: Effect.succeed,
      }),
    ),
  );
  const current = yield* ServerSettings.ServerSettingsService.pipe(
    Effect.flatMap((settings) => settings.getSettings),
    Effect.mapError(failLaunch),
  );
  const defaults = resolveProjectSettings(current, projectId, project).settings;
  const modelSelection = resolveNewThreadModelSelection({
    defaultSelection: defaults.defaultModelSelection,
    fallbackSelection: defaults.fallbackModelSelection,
    providers: yield* ProviderRegistry.ProviderRegistry.pipe(
      Effect.flatMap((registry) => registry.getProviders),
    ),
    settings: defaults,
    projectId,
    now: yield* Clock.currentTimeMillis,
  }).selection;
  if (modelSelection === null) {
    return yield* new HostedProgramSetupError({ reason: "noDefaultModel" });
  }
  const random = yield* SecureRandom.SecureRandom;
  const commandId = CommandId.make(
    `hosted-program-setup:${yield* random.uuidV4().pipe(Effect.mapError(failLaunch))}`,
  );
  // Loaded on use: a static import closes a cycle back through ProviderSessionManager.
  const { ThreadLaunchService } = yield* Effect.promise(
    () => import("../orchestration-v2/ThreadLaunchService.ts"),
  );
  const launched = yield* ThreadLaunchService.pipe(
    Effect.flatMap((launches) =>
      launches.launch({
        commandId,
        threadId: ThreadId.make(commandId),
        projectId,
        title: input.title,
        titleRenamed: true,
        modelSelection,
        runtimeMode: defaults.defaultRuntimeMode,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        workspaceStrategy: { type: "root" },
        initialMessage: { text: input.text, attachments: [] },
        createdBy: "user",
        creationSource: "server",
      }),
    ),
    Effect.mapError(failLaunch),
  );
  return { projectId, threadId: launched.threadId };
});
