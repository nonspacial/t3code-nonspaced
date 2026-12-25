import { resolveDeviceHubAccess } from "@t3tools/client-runtime/state/deviceHubAccess";
import {
  createHostedProgramEnvironmentAtoms,
  hostedBlenderStreamPath,
  hostedProgramProfilesKey,
} from "@t3tools/client-runtime/state/hosted-program-environment";
import { blenderMasterOf } from "@t3tools/client-runtime/state/hosted-programs";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { BLENDER_PROFILE_ID, type HostedProgramProfileId } from "@t3tools/contracts/hostedProgram";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironmentQuery } from "./query";
import { environmentServerConfigsAtom } from "./server";
import { environmentSession, usePreparedConnection } from "./session";

// Saving, confirming or deleting a profile anywhere syncs settings, which reads the listing again.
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

/** The environment's program profiles, or null until the server answers. */
export function useHostedProgramProfiles(environmentId: EnvironmentId | null) {
  return useEnvironmentQuery(
    environmentId === null ? null : hostedProgramEnvironment.profiles({ environmentId, input: {} }),
  );
}

/** The screenshot T3 kept with a profile's tested mark; asked only while `profile` is given. */
export function useHostedProgramTestScreenshot(
  environmentId: EnvironmentId,
  profile: HostedProgramProfileId | null,
) {
  return useEnvironmentQuery(
    profile === null
      ? null
      : hostedProgramEnvironment.testScreenshot({ environmentId, input: { profile } }),
  );
}

/** The thread's hosted Blender, or null until the server answers. */
export function useHostedProgramState(
  thread: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId } | null,
) {
  return useEnvironmentQuery(
    thread === null
      ? null
      : hostedProgramEnvironment.threadState({
          environmentId: thread.environmentId,
          input: { threadId: thread.threadId },
        }),
  );
}

/** The thread's master Blender, `none` without one, or null until the server answers. */
export function useHostedBlenderMasterState(
  thread: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId } | null,
) {
  const query = useEnvironmentQuery(
    thread === null
      ? null
      : hostedProgramEnvironment.masterState({
          environmentId: thread.environmentId,
          input: { threadId: thread.threadId },
        }),
  );
  return { ...query, data: blenderMasterOf(query.data) };
}

// As the device hub's: each viewer resolves its own ticket, so a return to the screen never
// reuses one an earlier connection already spent. Each program streams on its own route.
const streamAccessAtom = Atom.family(
  (key: {
    readonly environmentId: EnvironmentId;
    readonly profile: HostedProgramProfileId;
    readonly viewer: string;
  }) =>
    connectionAtomRuntime
      .atom((get) => {
        const prepared = Option.getOrNull(
          get(environmentSession.preparedConnectionValueAtom(key.environmentId)),
        );
        return prepared === null
          ? Effect.never
          : resolveDeviceHubAccess({
              prepared, // Read once: a settings change must not mint a new ticket and reconnect the stream.
              hubBasePath: hostedBlenderStreamPath(
                get.once(environmentServerConfigsAtom).get(key.environmentId),
                key.profile,
              ),
            });
      })
      .pipe(Atom.withLabel(`mobile-hosted-blender-stream-access:${key.environmentId}`)),
);

/** The viewer's ticket to its program's stream; none is minted while `enabled` is false. */
export function useHostedBlenderStreamAccess(
  environmentId: EnvironmentId,
  viewer: string,
  program: HostedProgramProfileId = BLENDER_PROFILE_ID,
  enabled = true,
) {
  const prepared = usePreparedConnection(environmentId);
  const query = useEnvironmentQuery(
    enabled ? streamAccessAtom({ environmentId, profile: program, viewer }) : null,
  );
  const access = query.data && query.error === null && Option.isSome(prepared) ? query.data : null;
  return { access, error: query.error, failure: query.failure, refresh: query.refresh };
}

/** Every program running on the environment, each row naming its profile; null until read. */
export function useRunningHostedPrograms(environmentId: EnvironmentId | null) {
  return useEnvironmentQuery(
    environmentId === null
      ? null
      : hostedProgramEnvironment.runningBlenders({ environmentId, input: {} }),
  );
}

/** GPUs and each profile's memory budget; null until read, or from a server without budgets. */
export function useHostedProgramMemory(environmentId: EnvironmentId | null) {
  return useEnvironmentQuery(
    environmentId === null ? null : hostedProgramEnvironment.memory({ environmentId, input: {} }),
  );
}

/** The environment's last hosted-program setup check, which says whether Blender is installed. */
export function useHostedProgramsSetup(environmentId: EnvironmentId | null) {
  return useEnvironmentQuery(
    environmentId === null
      ? null
      : hostedProgramEnvironment.setupState({ environmentId, input: {} }),
  );
}
