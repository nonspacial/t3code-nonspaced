import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type HostedBlenderHeldCopy,
  type HostedBlenderRunningBlender,
} from "@t3tools/contracts/hostedBlender";
import { BLENDER_PROFILE_ID } from "@t3tools/contracts/hostedProgram";
import {
  BLENDER_NAME,
  servesHostedPrograms,
} from "@t3tools/client-runtime/state/hosted-program-environment";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import {
  ConfirmHeldDelete,
  type HeldDeleteTarget,
  heldExpiryDate,
} from "~/components/blender/HeldCopiesNotice";
import { fileName, useQuitHostedBlender } from "~/components/blender/useQuitHostedBlender";
import { ProfileIcon } from "~/components/programs/ProfileIcon";
import { Button } from "~/components/ui/button";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { formatBytes } from "~/lib/formatBytes";
import { useThreadShell } from "~/state/entities";
import {
  hostedProgramEnvironment,
  useHeldWorkingCopies,
  useRunningHostedBlenders,
} from "~/state/hostedProgram";
import { formatEnvironmentQueryError } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { BlenderProgramSettings, HostedBlenderSetupSettings } from "./HostedBlenderSetupSettings";
import { HostedProgramProfiles } from "./HostedProgramProfiles";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";

export function HostedProgramsSettingsPanel() {
  const gt = useGT();
  // Not strict: tests render the panel outside the route tree.
  const search = useSearch({ strict: false });
  const navigate = useNavigate();
  const { environment } = useSettingsScope();
  const connected = environment?.connection.phase === "connected" ? environment : null;
  const servesPrograms = servesHostedPrograms(connected?.serverConfig);
  const setupEnvironmentId =
    connected?.serverConfig?.environment.capabilities.hostedBlenderSetup === true
      ? connected.environmentId
      : null;
  return (
    <SettingsPageContainer>
      <SettingsSection id="hosted-programs-setup" title={gt`Hosted programs`}>
        {setupEnvironmentId === null ? null : (
          <HostedBlenderSetupSettings
            environmentId={setupEnvironmentId}
            servesHostedPrograms={servesPrograms}
          />
        )}
      </SettingsSection>
      <HostedProgramProfiles
        environmentId={connected?.environmentId ?? null}
        servesHostedPrograms={servesPrograms}
        creating={search.create === true}
        onCreatingChange={(open) =>
          void navigate({
            to: "/settings/hosted-programs",
            search: (previous) => ({ ...previous, create: open ? true : undefined }),
            replace: true,
          })
        }
      />
      {setupEnvironmentId === null ? null : (
        <BlenderProgramSettings
          environmentId={setupEnvironmentId}
          servesHostedPrograms={servesPrograms}
        />
      )}
      <RunningPrograms environmentId={connected?.environmentId ?? null} />
      <HeldWorkingCopies environmentId={connected?.environmentId ?? null} />
    </SettingsPageContainer>
  );
}

/** Every hosted program on the environment, folded away until asked for. */
function RunningPrograms(props: { readonly environmentId: EnvironmentId | null }) {
  const gt = useGT();
  const { environmentId } = props;
  const blenders = useRunningHostedBlenders(environmentId) ?? [];
  return (
    <FoldedSettingsSection
      id="running-programs"
      title={gt`Running programs (${{ count: blenders.length }})`}
    >
      {environmentId === null || blenders.length === 0 ? (
        <SettingsRow
          title={<T>No hosted programs are running</T>}
          description={<T>Each thread's hosted programs show here while they run.</T>}
        />
      ) : (
        blenders.map((blender) => (
          <RunningBlenderRow
            // A master by its key; a working program by its thread and profile.
            key={
              blender.master ?? `${blender.threadId}:${blender.program?.id ?? BLENDER_PROFILE_ID}`
            }
            environmentId={environmentId}
            blender={blender}
          />
        ))
      )}
    </FoldedSettingsSection>
  );
}

function RunningBlenderRow(props: {
  readonly environmentId: EnvironmentId;
  readonly blender: HostedBlenderRunningBlender;
}) {
  const gt = useGT();
  const threadRef = scopeThreadRef(props.environmentId, props.blender.threadId);
  const thread = useThreadShell(threadRef);
  const canQuit = useAtomValue(hostedProgramEnvironment.quit.permissionAtom(props.environmentId));
  // A master is quit by its own key: it may be kept open with no thread left. Another program is
  // quit by its profile, master or not.
  const { program } = props.blender;
  const byProgram = program === undefined ? {} : { program };
  const quit = useQuitHostedBlender(
    threadRef,
    props.blender,
    props.blender.master !== undefined
      ? { role: "master", master: props.blender.master, ...byProgram }
      : byProgram,
  );
  const details = [
    program?.name ?? BLENDER_NAME,
    props.blender.relativePath,
    props.blender.memoryBytes === null ? null : formatBytes(props.blender.memoryBytes),
    props.blender.gpuMemoryBytes === undefined
      ? null
      : gt`GPU ${{ size: formatBytes(props.blender.gpuMemoryBytes) }}`,
  ].filter((part) => part !== null);
  return (
    <SettingsRow
      title={
        <span className="flex min-w-0 items-center gap-1.5">
          <ProfileIcon icon={program?.icon ?? "box"} className="size-3.5 shrink-0" />
          {props.blender.master !== undefined ? (
            <T context="the master .blend file">Master</T>
          ) : (
            (thread?.title ?? <T>Unknown thread</T>)
          )}
        </span>
      }
      description={<span className="font-mono">{details.join(" · ")}</span>}
      control={
        canQuit ? (
          <>
            <Button
              variant="outline"
              size="sm"
              disabled={quit.quitting}
              onClick={() => quit.request(props.blender.dirty)}
            >
              <T>Quit</T>
            </Button>
            {quit.dialog}
          </>
        ) : null
      }
    />
  );
}

/** Finished threads' working copies T3 Code moved out of their projects, until they expire. */
function HeldWorkingCopies(props: { readonly environmentId: EnvironmentId | null }) {
  const gt = useGT();
  const { environmentId } = props;
  const held = useHeldWorkingCopies(environmentId) ?? [];
  return (
    <FoldedSettingsSection
      id="held-working-copies"
      title={gt`Held working copies (${{ count: held.length }})`}
    >
      {environmentId === null || held.length === 0 ? (
        <SettingsRow
          title={<T>No working copies are held</T>}
          description={
            <T>
              When a thread settles or is archived, T3 Code moves its agent's working copy out of
              the project and holds it here, so the thread can pick it up again, for up to 30 days.
            </T>
          }
        />
      ) : (
        held.map((copy) => (
          <HeldWorkingCopyRow key={copy.id} environmentId={environmentId} copy={copy} />
        ))
      )}
    </FoldedSettingsSection>
  );
}

function HeldWorkingCopyRow(props: {
  readonly environmentId: EnvironmentId;
  readonly copy: HostedBlenderHeldCopy;
}) {
  const gt = useGT();
  const m = useMessages();
  const { copy } = props;
  const canDelete = useAtomValue(
    hostedProgramEnvironment.deleteHeld.permissionAtom(props.environmentId),
  );
  const deleteHeld = useAtomCommand(hostedProgramEnvironment.deleteHeld, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [target, setTarget] = useState<HeldDeleteTarget | null>(null);
  const remove = async (shown: HeldDeleteTarget) => {
    setPending(true);
    const result = await deleteHeld({
      environmentId: props.environmentId,
      input: { copies: shown.copies },
    });
    setPending(false);
    setConfirming(false);
    if (result._tag === "Failure") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Couldn't delete the held working copy`,
          description: formatEnvironmentQueryError(result.cause, m),
        }),
      );
    }
  };
  const threadTitle = copy.threadTitle === "" ? gt`Unknown thread` : copy.threadTitle;
  return (
    <SettingsRow
      title={
        // The thread is where a held copy comes back from: Reopen in its Blender pane.
        <Link
          to="/$environmentId/$threadId"
          params={buildThreadRouteParams(scopeThreadRef(props.environmentId, copy.threadId))}
          className="underline underline-offset-2 hover:text-foreground"
        >
          {threadTitle}
        </Link>
      }
      description={
        copy.setAside !== undefined ? (
          <T>
            A newer save came in while T3 Code was moving this working copy, and another file took
            its place at <Var>{copy.path}</Var>. T3 Code left that save beside it, at{" "}
            <Var>{copy.setAside}</Var>, and moved neither.
          </T>
        ) : copy.leftInProject === true || copy.expiresAt === undefined ? (
          <T>
            Left in the project at <Var>{copy.path}</Var>: T3 Code couldn't be sure it is its own
            working copy, so it didn't move it.
          </T>
        ) : copy.behind === true ? (
          <T>
            Copy of <Var>{fileName(copy.master)}</Var>, <Var>{formatBytes(copy.bytes)}</Var>. The
            master has changed since. Kept until <Var>{heldExpiryDate(copy.expiresAt)}</Var>.
          </T>
        ) : (
          <T>
            Copy of <Var>{fileName(copy.master)}</Var>, <Var>{formatBytes(copy.bytes)}</Var>. Kept
            until <Var>{heldExpiryDate(copy.expiresAt)}</Var>.
          </T>
        )
      }
      control={
        canDelete && copy.leftInProject !== true ? (
          <>
            <Button
              variant="outline"
              size="sm"
              disabled={pending}
              onClick={() => {
                setTarget({
                  copies: [{ id: copy.id, heldAt: copy.heldAt }],
                  threads: threadTitle,
                  master: fileName(copy.master),
                  behind: copy.behind === true,
                });
                setConfirming(true);
              }}
            >
              <T context="deletes a held working copy">Delete</T>
            </Button>
            <ConfirmHeldDelete
              open={confirming}
              onOpenChange={setConfirming}
              target={target}
              pending={pending}
              onDelete={(shown) => void remove(shown)}
            />
          </>
        ) : null
      }
    />
  );
}
