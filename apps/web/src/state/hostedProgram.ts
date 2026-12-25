import { useAtomValue } from "@effect/atom-react";
import {
  type DeviceHubAccess,
  resolveDeviceHubAccess,
} from "@t3tools/client-runtime/state/deviceHubAccess";
import {
  blenderHosting,
  createHostedProgramEnvironmentAtoms,
  hostedProgramProfilesKey,
  hostedBlenderStreamPath,
  servesHostedPrograms,
} from "@t3tools/client-runtime/state/hosted-program-environment";
import { blenderMasterOf } from "@t3tools/client-runtime/state/hosted-programs";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  type HostedBlenderHeldList,
  type HostedBlenderRunningList,
  HostedBlenderError,
  type HostedBlenderMasterState,
  type HostedBlenderRole,
  type HostedBlenderSetupState,
  type HostedBlenderThreadState,
} from "@t3tools/contracts/hostedBlender";
import {
  BLENDER_PROFILE_ID,
  hostedProgramAllowsAgents,
  type HostedProgramProfileId,
  type HostedProgramListing,
  type HostedProgramMemoryReport,
} from "@t3tools/contracts/hostedProgram";
import type { ModelView } from "@t3tools/shared/modelView";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useMessages } from "gt-react";
import type * as Duration from "effect/Duration";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useEnvironmentQuery } from "./query";
import { environmentServerConfigsAtom } from "./server";
import { environmentSession } from "./session";

const profilesKeyAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    hostedProgramProfilesKey(
      get(environmentServerConfigsAtom).get(environmentId)?.settings.hostedPrograms,
    ),
  ),
);

export const hostedProgramEnvironment = createHostedProgramEnvironmentAtoms(connectionAtomRuntime, {
  profilesKey: profilesKeyAtom,
});

/** The thread's hosted Blender, or null until the server answers. */
export function useHostedProgramState(
  threadRef: ScopedThreadRef | null,
): HostedBlenderThreadState | null {
  const resolve = useMessages();
  return useEnvironmentQuery(
    threadRef === null
      ? null
      : hostedProgramEnvironment.threadState({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId },
        }),
    resolve,
  ).data;
}

/** Every hosted Blender on the environment, or null until the server answers. */
export function useRunningHostedBlenders(
  environmentId: EnvironmentId | null,
): HostedBlenderRunningList | null {
  const resolve = useMessages();
  return useEnvironmentQuery(
    environmentId === null
      ? null
      : hostedProgramEnvironment.runningBlenders({ environmentId, input: {} }),
    resolve,
  ).data;
}

/** Every working copy held on the environment, or null until the server answers. */
export function useHeldWorkingCopies(
  environmentId: EnvironmentId | null,
): HostedBlenderHeldList | null {
  const resolve = useMessages();
  return useEnvironmentQuery(
    environmentId === null
      ? null
      : hostedProgramEnvironment.heldCopies({ environmentId, input: {} }),
    resolve,
  ).data;
}

/** The thread's master file and where it is open, or null until the server answers. */
export function useHostedBlenderMasterState(
  threadRef: ScopedThreadRef | null,
): HostedBlenderMasterState | null {
  const resolve = useMessages();
  return blenderMasterOf(
    useEnvironmentQuery(
      threadRef === null
        ? null
        : hostedProgramEnvironment.masterState({
            environmentId: threadRef.environmentId,
            input: { threadId: threadRef.threadId },
          }),
      resolve,
    ).data,
  );
}

/** The environment's hosted Blender setup. Watching it runs no check. */
export function useHostedBlenderSetupState(
  environmentId: EnvironmentId | null,
): HostedBlenderSetupState | null {
  const resolve = useMessages();
  return useEnvironmentQuery(
    environmentId === null
      ? null
      : hostedProgramEnvironment.setupState({ environmentId, input: {} }),
    resolve,
  ).data;
}

/** The programs the environment can host, with what each runs; `null` until it answers. */
export function useHostedProgramProfiles(environmentId: EnvironmentId | null): {
  readonly listings: ReadonlyArray<HostedProgramListing> | null;
  readonly error: string | null;
  readonly refresh: () => void;
} {
  const resolve = useMessages();
  const query = useEnvironmentQuery(
    environmentId === null ? null : hostedProgramEnvironment.profiles({ environmentId, input: {} }),
    resolve,
  );
  return { listings: query.data, error: query.error, refresh: query.refresh };
}

/** The screenshot T3 kept with a profile's tested mark; asked only while `profile` is given. */
export function useHostedProgramTestScreenshot(
  environmentId: EnvironmentId,
  profile: HostedProgramProfileId | null,
) {
  const resolve = useMessages();
  return useEnvironmentQuery(
    profile === null
      ? null
      : hostedProgramEnvironment.testScreenshot({ environmentId, input: { profile } }),
    resolve,
  ).data?.screenshot;
}

/**
 * GPUs and each profile's memory budget; null until read, or from a server without memory
 * budgets, which answers nothing.
 */
export function useHostedProgramMemory(
  environmentId: EnvironmentId | null,
): HostedProgramMemoryReport | null {
  const resolve = useMessages();
  const query = useEnvironmentQuery(
    environmentId === null ? null : hostedProgramEnvironment.memory({ environmentId, input: {} }),
    resolve,
  );
  return query.data;
}

/** One per program: each of a thread's programs streams under its own profile's route. */
const streamAccessAtom = Atom.family(
  (key: { readonly environmentId: EnvironmentId; readonly profile: HostedProgramProfileId }) =>
    connectionAtomRuntime
      .atom((get) => {
        const prepared = Option.getOrNull(
          get(environmentSession.preparedConnectionValueAtom(key.environmentId)),
        );
        if (prepared === null) return Effect.never;
        return resolveDeviceHubAccess({
          prepared, // Read once: a settings change must not mint a new ticket and reconnect the stream.
          hubBasePath: hostedBlenderStreamPath(
            get.once(environmentServerConfigsAtom).get(key.environmentId),
            key.profile,
          ),
        });
      })
      .pipe(
        Atom.setIdleTTL(60_000),
        Atom.withLabel(`hosted-blender-stream-access:${key.environmentId}:${key.profile}`),
      ),
);

/** Whether agents may use the environment's hosted Blenders: changes only with that setting. */
const blenderAgentsAllowedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const config = get(environmentServerConfigsAtom).get(environmentId);
    return config === undefined
      ? false
      : blenderHosting(config.settings, servesHostedPrograms(config)).allowAgents;
  }),
);

export function useBlenderAgentsAllowed(environmentId: EnvironmentId): boolean {
  return useAtomValue(blenderAgentsAllowedAtom(environmentId));
}

/** Whether agents may use the environment's hosted `profile` programs. */
const programAgentsAllowedAtom = Atom.family(
  (key: { readonly environmentId: EnvironmentId; readonly profile: HostedProgramProfileId }) =>
    Atom.make((get) => {
      const config = get(environmentServerConfigsAtom).get(key.environmentId);
      return config !== undefined && hostedProgramAllowsAgents(config.settings, key.profile);
    }),
);

/** Blender's switch as the server keeps it, or another program's own Allow agents. */
export function useProgramAgentsAllowed(
  environmentId: EnvironmentId,
  profile: HostedProgramProfileId,
): boolean {
  const blender = useBlenderAgentsAllowed(environmentId);
  const other = useAtomValue(programAgentsAllowedAtom({ environmentId, profile }));
  return profile === BLENDER_PROFILE_ID ? blender : other;
}

/** The stream's access, and why fetching it failed: a refusal, or the network. */
export function useHostedBlenderStreamAccess(
  environmentId: EnvironmentId,
  profile: HostedProgramProfileId = BLENDER_PROFILE_ID,
): { readonly access: DeviceHubAccess | null; readonly failure: unknown } {
  const result = useAtomValue(streamAccessAtom({ environmentId, profile }));
  return {
    access: AsyncResult.isSuccess(result) ? result.value : null,
    failure: AsyncResult.isFailure(result) ? Cause.squash(result.cause) : null,
  };
}

/** A refused upgrade means the ticket expired; this mints a fresh one. */
export function refreshHostedBlenderStreamAccess(
  environmentId: EnvironmentId,
  profile: HostedProgramProfileId = BLENDER_PROFILE_ID,
): void {
  appAtomRegistry.refresh(streamAccessAtom({ environmentId, profile }));
}

/** Reads the thread's hosted Blender once, for a click; null when the server doesn't answer. */
export function readHostedBlenderState(
  threadRef: ScopedThreadRef,
): Promise<HostedBlenderThreadState | null> {
  const atom = hostedProgramEnvironment.threadState({
    environmentId: threadRef.environmentId,
    input: { threadId: threadRef.threadId },
  });
  return readLatest(appAtomRegistry, atom, "5 seconds");
}

/** Reads the thread's master once, for a click; null when the server doesn't answer. */
export function readHostedBlenderMasterState(
  threadRef: ScopedThreadRef,
): Promise<HostedBlenderMasterState | null> {
  const atom = hostedProgramEnvironment.masterState({
    environmentId: threadRef.environmentId,
    input: { threadId: threadRef.threadId },
  });
  return readLatest(appAtomRegistry, atom, "5 seconds");
}

/**
 * An atom's latest value, or null when it fails or none comes in time. A subscription's
 * values stay `waiting` for as long as its stream runs, so waiting values count.
 */
export function readLatest<A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
  timeout: Duration.Input,
): Promise<A | null> {
  return Effect.runPromise(
    AtomRegistry.getResult(registry, atom).pipe(
      Effect.timeout(timeout),
      Effect.orElseSucceed(() => null),
    ),
  );
}

const isHostedBlenderError = Schema.is(HostedBlenderError);

/**
 * Moves the person's viewport window to a view link's camera on `relativePath`. A Blender still
 * starting, or a person who may only watch, leaves the view where it is; `otherFile` means the
 * Blender no longer has that file open.
 */
export async function setHostedBlenderView(
  threadRef: ScopedThreadRef,
  relativePath: string,
  view: ModelView,
  role: HostedBlenderRole = "working",
): Promise<"moved" | "otherFile" | "failed"> {
  const result = await runAtomCommand(
    appAtomRegistry,
    hostedProgramEnvironment.setView,
    {
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        relativePath,
        view,
        ...(role === "master" ? { role } : {}),
      },
    },
    { reportFailure: false },
  );
  if (result._tag === "Success") return "moved";
  const error = Cause.squash(result.cause);
  return isHostedBlenderError(error) && error.reason === "otherFileOpen" ? "otherFile" : "failed";
}
