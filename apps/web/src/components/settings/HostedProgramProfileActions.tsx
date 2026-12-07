import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  HostedProgramProfileDraft,
  HostedProgramProfileOverride,
  type HostedProgramListing,
  type HostedProgramProfile,
  hostedProgramAllowsAgents,
  hostedProgramBuiltIn,
  hostedProgramListingConfirmed,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages, Var } from "gt-react";
import { ShieldAlertIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { hostedBlenderEnvironment } from "~/state/hostedBlender";
import { formatEnvironmentQueryError } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

const decodeDraft = Schema.decodeUnknownResult(HostedProgramProfileDraft);
const decodeOverride = Schema.decodeUnknownResult(HostedProgramProfileOverride);

type CommandResult =
  | { readonly _tag: "Success" }
  | { readonly _tag: "Failure"; readonly cause: Cause.Cause<unknown> };

/** What a person edits: a made profile without what T3 sets, or a shipped one's override. */
const editableText = (listing: HostedProgramListing) => {
  if (listing.profile.origin === "shipped") return JSON.stringify(listing.override ?? {}, null, 2);
  const { origin: _origin, confirmed: _confirmed, madeBy: _madeBy, ...draft } = listing.profile;
  return JSON.stringify(draft, null, 2);
};

/** Where a new profile starts: the fields every profile needs, to fill in. */
export const NEW_PROFILE_TEMPLATE = JSON.stringify(
  {
    schemaVersion: 1,
    id: "my-program",
    name: "My program",
    find: ["my-program"],
    launch: {
      command: ["my-program", "{file}"],
      display: "wayland",
      audio: false,
      sessionBus: "user",
    },
    window: { fullscreen: "afterAppear", hideFirstWindow: false },
    project: { kind: "file", extensions: [".ext"], defaultOpen: "direct" },
    recovery: { files: [], note: "" },
  },
  null,
  2,
);

/** The programs `find` tries, and the one it resolves to on this server now. */
export function FoundProgram(props: { readonly listing: HostedProgramListing }) {
  const { profile, program } = props.listing;
  return (
    <span className="block text-xs">
      <T>
        Looks for <Var>{profile.find.join(", ")}</Var>.
      </T>{" "}
      {program === undefined ? (
        <T>None of them is on this server now.</T>
      ) : (
        <T>
          On this server that is <Var>{program}</Var>.
        </T>
      )}
    </span>
  );
}

/**
 * An unconfirmed profile's confirm screen: the program its `find` resolves to now, and below it
 * the launch and MCP it runs. Confirming approves exactly that revision and program.
 */
export function ProfileReview(props: {
  readonly environmentId: EnvironmentId;
  readonly listing: HostedProgramListing;
  readonly onChanged: () => void;
}) {
  const m = useMessages();
  const canConfirm = useAtomValue(
    hostedBlenderEnvironment.confirmProfile.permissionAtom(props.environmentId),
  );
  const confirm = useAtomCommand(hostedBlenderEnvironment.confirmProfile, {
    reportFailure: false,
  });
  const [error, setError] = useState<string | null>(null);
  const { profile, revision, program } = props.listing;
  if (hostedProgramListingConfirmed(props.listing)) return null;

  const run = async () => {
    if (revision === undefined) return;
    setError(null);
    const result = await confirm({
      environmentId: props.environmentId,
      input: { profile: profile.id, revision, ...(program === undefined ? {} : { program }) },
    });
    if (result._tag === "Failure") setError(formatEnvironmentQueryError(result.cause, m));
    props.onChanged();
  };

  return (
    <Alert variant="warning" className="mx-6 mb-3 w-auto">
      <ShieldAlertIcon aria-hidden />
      <AlertTitle>
        {props.listing.changedSinceConfirmed === true ? (
          <T>Changed since you confirmed it</T>
        ) : (
          <T>Review what this profile runs</T>
        )}
      </AlertTitle>
      <AlertDescription>
        <p>
          {props.listing.changedSinceConfirmed === true ? (
            <T>
              The profile, or the program it finds, is no longer what you confirmed. The program,
              command and environment below run as you on this server whenever it opens. Until you
              confirm them again, agents open it only in Full-access threads.
            </T>
          ) : (
            <T>
              No one has confirmed it since it was made or last changed. The program, command and
              environment below run as you on this server whenever it opens. Until you confirm them,
              agents open it only in Full-access threads.
            </T>
          )}
        </p>
        <FoundProgram listing={props.listing} />
        {canConfirm && revision !== undefined ? (
          <Button size="sm" className="mt-2" onClick={run}>
            <T context="approve exactly what a program profile runs">Confirm</T>
          </Button>
        ) : (
          <p className="mt-1">
            <T>Confirming needs terminal access on this server.</T>
          </p>
        )}
        {error === null ? null : (
          <p role="alert" className="mt-1">
            {error}
          </p>
        )}
      </AlertDescription>
    </Alert>
  );
}

/** Whether agents may use the program: the person's switch, one per profile. */
export function ProfileAgents(props: { readonly profile: HostedProgramProfile }) {
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { profile } = props;
  // Blender's switch is in its own section, beside what its MCP needs.
  if (hostedProgramBuiltIn(profile)) return null;
  const allowed = settings.hostedPrograms.programs[profile.id]?.allowAgents === true;
  return (
    <label className="flex items-start justify-between gap-3 px-6 pb-3 text-sm">
      <span>
        <span className="block font-medium">
          <T>Allow agents</T>
        </span>
        <span className="block text-muted-foreground text-xs">
          {hostedProgramAllowsAgents(settings, profile.id) ? (
            <T>Agents may open and drive this program with T3 Code's program tools.</T>
          ) : (
            <T>Agents can't open or drive this program; T3 Code refuses its program tools.</T>
          )}
        </span>
      </span>
      <Switch
        checked={allowed}
        onCheckedChange={(checked) =>
          updateSettings({
            hostedPrograms: { programs: { [profile.id]: { allowAgents: Boolean(checked) } } },
          })
        }
        aria-label={gt`Allow agents to use ${{ program: profile.name }}`}
      />
    </label>
  );
}

/** Asks once more before a step that can't be undone from here. */
function ConfirmStep(props: {
  readonly label: string;
  readonly question: string;
  readonly onConfirm: () => void;
}) {
  const [asking, setAsking] = useState(false);
  if (!asking) {
    return (
      <Button size="sm" variant="outline" onClick={() => setAsking(true)}>
        {props.label}
      </Button>
    );
  }
  return (
    <span className="flex flex-wrap items-center gap-2">
      <span className="text-sm">{props.question}</span>
      <Button size="sm" variant="destructive" onClick={props.onConfirm}>
        {props.label}
      </Button>
      <Button size="sm" variant="ghost" onClick={() => setAsking(false)}>
        <T>Cancel</T>
      </Button>
    </span>
  );
}

/**
 * A profile as JSON, saved whole by `onSave`, which answers an error to show or null once saved.
 * Saving confirms what the saved profile runs.
 */
export function ProfileEditor(props: {
  readonly id: string;
  readonly heading: ReactNode;
  readonly initial: string;
  readonly onSave: (parsed: unknown) => Promise<string | null>;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const [text, setText] = useState(props.initial);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      setError(gt`That isn't valid JSON.`);
      return;
    }
    setError(await props.onSave(parsed));
  };
  return (
    <div className="flex flex-col gap-2 px-6 pb-6">
      <label className="font-medium text-sm" htmlFor={`profile-edit-${props.id}`}>
        {props.heading}
      </label>
      <Textarea
        id={`profile-edit-${props.id}`}
        size="sm"
        spellCheck={false}
        value={text}
        onChange={(event) => setText(event.currentTarget.value)}
        aria-invalid={error !== null}
      />
      <p className="text-muted-foreground text-xs">
        <T>Saving confirms what it runs, as the drawer shows it once saved.</T>
      </p>
      {error === null ? null : (
        <p role="alert" className="text-destructive-foreground text-xs">
          {error}
        </p>
      )}
      <span className="flex gap-2">
        <Button size="sm" onClick={submit}>
          <T context="store a program profile">Save</T>
        </Button>
        <Button size="sm" variant="ghost" onClick={props.onCancel}>
          <T>Cancel</T>
        </Button>
      </span>
    </div>
  );
}

/** Saves a profile a person wrote, new or edited, answering an error to show or null. */
export function useSaveProfile(environmentId: EnvironmentId | null) {
  const gt = useGT();
  const m = useMessages();
  const save = useAtomCommand(hostedBlenderEnvironment.saveProfile, { reportFailure: false });
  return async (parsed: unknown, check: (id: string) => string | null) => {
    const decoded = decodeDraft(parsed);
    if (decoded._tag === "Failure") {
      return gt`That isn't a valid profile: ${{ detail: decoded.failure.message }}`;
    }
    const refused = check(decoded.success.id);
    if (refused !== null || environmentId === null) return refused;
    const result: CommandResult = await save({
      environmentId,
      input: { profile: decoded.success },
    });
    return result._tag === "Failure" ? formatEnvironmentQueryError(result.cause, m) : null;
  };
}

/**
 * Edit, reset and delete. A made profile is edited whole and a shipped one by its override, as
 * JSON; saving confirms what the edited profile runs.
 */
export function ProfileActions(props: {
  readonly environmentId: EnvironmentId;
  readonly listing: HostedProgramListing;
  readonly onChanged: () => void;
  readonly onDeleted: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { listing, environmentId } = props;
  const { profile } = listing;
  const shipped = profile.origin === "shipped";
  // Every change needs the same grant: settings:write plus terminal:operate.
  const canChange = useAtomValue(
    hostedBlenderEnvironment.saveProfile.permissionAtom(environmentId),
  );
  const saveProfile = useSaveProfile(environmentId);
  const override = useAtomCommand(hostedBlenderEnvironment.overrideProfile, {
    reportFailure: false,
  });
  const reset = useAtomCommand(hostedBlenderEnvironment.resetProfile, { reportFailure: false });
  const remove = useAtomCommand(hostedBlenderEnvironment.deleteProfile, { reportFailure: false });
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (hostedProgramBuiltIn(profile)) {
    return (
      <p className="px-6 pb-6 text-muted-foreground text-xs">
        <T>T3 Code builds this program's launch itself, so its profile can't be changed here.</T>
      </p>
    );
  }
  if (!canChange) {
    return (
      <p className="px-6 pb-6 text-muted-foreground text-xs">
        <T>Changing profiles needs settings and terminal access on this server.</T>
      </p>
    );
  }

  const failed = (result: CommandResult) =>
    result._tag === "Failure" ? formatEnvironmentQueryError(result.cause, m) : null;

  const save = async (parsed: unknown) => {
    if (!shipped) {
      const refused = await saveProfile(parsed, (id) =>
        id === profile.id ? null : gt`Keep its id, ${{ id: profile.id }}.`,
      );
      if (refused === null) setEditing(false);
      props.onChanged();
      return refused;
    }
    const decoded = decodeOverride(parsed);
    if (decoded._tag === "Failure") {
      return gt`That isn't a valid override: ${{ detail: decoded.failure.message }}`;
    }
    const refused = failed(
      await override({ environmentId, input: { profile: profile.id, override: decoded.success } }),
    );
    if (refused === null) setEditing(false);
    props.onChanged();
    return refused;
  };

  if (editing) {
    return (
      <ProfileEditor
        id={profile.id}
        heading={
          shipped ? (
            <T>
              Your changes to <Var>{profile.name}</Var>, as JSON. Fields you leave out follow T3
              Code's updates.
            </T>
          ) : (
            <T>The whole profile, as JSON.</T>
          )
        }
        initial={editableText(listing)}
        onSave={save}
        onCancel={() => setEditing(false)}
      />
    );
  }

  return (
    <div className="flex flex-col gap-2 px-6 pb-6">
      <span className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
          <T context="change a program profile">Edit</T>
        </Button>
        {shipped && listing.override !== undefined ? (
          <ConfirmStep
            label={gt({ context: "undo a person's changes to a shipped profile" })`Reset`}
            question={gt`Go back to T3 Code's own profile?`}
            onConfirm={async () => {
              setError(failed(await reset({ environmentId, input: { profile: profile.id } })));
              props.onChanged();
            }}
          />
        ) : null}
        {shipped ? null : (
          <ConfirmStep
            label={gt({ context: "remove a program profile" })`Delete`}
            question={gt`Delete this profile? Neither you nor agents can open it after.`}
            onConfirm={async () => {
              const refused = failed(
                await remove({ environmentId, input: { profile: profile.id } }),
              );
              setError(refused);
              if (refused === null) props.onDeleted();
              props.onChanged();
            }}
          />
        )}
      </span>
      {error === null ? null : (
        <p role="alert" className="text-destructive-foreground text-xs">
          {error}
        </p>
      )}
    </div>
  );
}
