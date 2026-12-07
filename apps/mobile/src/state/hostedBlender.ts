import { resolveDeviceHubAccess } from "@t3tools/client-runtime/state/deviceHubAccess";
import {
  createHostedBlenderEnvironmentAtoms,
  hostedBlenderStreamPath,
  hostedProgramProfilesKey,
} from "@t3tools/client-runtime/state/hosted-blender";
import {
  BLENDER_PROFILE_ID,
  type EnvironmentId,
  type HostedProgramProfileId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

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

export const hostedBlenderEnvironment = createHostedBlenderEnvironmentAtoms(connectionAtomRuntime, {
  profilesKey: profilesKeyAtom,
});

/** The environment's program profiles, or null until the server answers. */
export function useHostedProgramProfiles(environmentId: EnvironmentId | null) {
  return useEnvironmentQuery(
    environmentId === null ? null : hostedBlenderEnvironment.profiles({ environmentId, input: {} }),
  );
}

/** The thread's hosted Blender, or null until the server answers. */
export function useHostedBlenderState(
  thread: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId } | null,
) {
  return useEnvironmentQuery(
    thread === null
      ? null
      : hostedBlenderEnvironment.threadState({
          environmentId: thread.environmentId,
          input: { threadId: thread.threadId },
        }),
  );
}

/** The thread's master Blender, `none` without one, or null until the server answers. */
export function useHostedBlenderMasterState(
  thread: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId } | null,
) {
  return useEnvironmentQuery(
    thread === null
      ? null
      : hostedBlenderEnvironment.masterState({
          environmentId: thread.environmentId,
          input: { threadId: thread.threadId },
        }),
  );
}

// As the device hub's: each viewer resolves its own ticket, so a return to the screen never
// reuses one an earlier connection already spent.
// Keyed by the program and the viewer: each program streams on its own route.
const programOfKey = (key: string): HostedProgramProfileId => key.slice(0, key.indexOf(":"));
const streamAccessAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.family((key: string) =>
    connectionAtomRuntime
      .atom((get) => {
        const prepared = Option.getOrNull(
          get(environmentSession.preparedConnectionValueAtom(environmentId)),
        );
        return prepared === null
          ? Effect.never
          : resolveDeviceHubAccess({
              prepared, // Read once: a settings change must not mint a new ticket and reconnect the stream.
              hubBasePath: hostedBlenderStreamPath(
                get.once(environmentServerConfigsAtom).get(environmentId),
                programOfKey(key),
              ),
            });
      })
      .pipe(Atom.withLabel(`mobile-hosted-blender-stream-access:${environmentId}`)),
  ),
);

export function useHostedBlenderStreamAccess(
  environmentId: EnvironmentId,
  viewer: string,
  program: HostedProgramProfileId = BLENDER_PROFILE_ID,
) {
  const prepared = usePreparedConnection(environmentId);
  const query = useEnvironmentQuery(streamAccessAtom(environmentId)(`${program}:${viewer}`));
  const access = query.data && query.error === null && Option.isSome(prepared) ? query.data : null;
  return { access, error: query.error, refresh: query.refresh };
}
