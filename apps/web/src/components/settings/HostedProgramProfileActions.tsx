import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  HostedProgramProfileDraft,
  HostedProgramProfileOverride,
  type HostedProgramListing,
  hostedProgramBuiltIn,
  hostedProgramListingConfirmed,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages, Var } from "gt-react";
import { ShieldAlertIcon } from "lucide-react";
import { useState } from "react";

import { hostedBlenderEnvironment } from "~/state/hostedBlender";
import { formatEnvironmentQueryError } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";

const decodeDraft = Schema.decodeUnknownResult(HostedProgramProfileDraft);
const decodeOverride = Schema.decodeUnknownResult(HostedProgramProfileOverride);

/** What a person edits: a made profile without what T3 sets, or a shipped one's override. */
const editableText = (listing: HostedProgramListing) => {
  if (listing.profile.origin === "shipped") return JSON.stringify(listing.override ?? {}, null, 2);
  const { origin: _origin, confirmed: _confirmed, ...draft } = listing.profile;
  return JSON.stringify(draft, null, 2);
};

/**
 * An unconfirmed profile's confirm screen: the launch preview above is what it runs, and
 * confirming approves exactly that revision.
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
  const { profile, revision } = props.listing;
  if (hostedProgramListingConfirmed(props.listing)) return null;

  const run = async () => {
    if (revision === undefined) return;
    setError(null);
    const result = await confirm({
      environmentId: props.environmentId,
      input: { profile: profile.id, revision },
    });
    if (result._tag === "Failure") setError(formatEnvironmentQueryError(result.cause, m));
    props.onChanged();
  };

  return (
    <Alert variant="warning" className="mx-6 mb-3 w-auto">
      <ShieldAlertIcon aria-hidden />
      <AlertTitle>
        <T>Review what this profile runs</T>
      </AlertTitle>
      <AlertDescription>
        <p>
          <T>
            No one has confirmed it since it was made or last changed. The command and environment
            below run as you on this server whenever it opens. Until you confirm them, agents open
            it only in Full-access threads.
          </T>
        </p>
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
  const save = useAtomCommand(hostedBlenderEnvironment.saveProfile, { reportFailure: false });
  const override = useAtomCommand(hostedBlenderEnvironment.overrideProfile, {
    reportFailure: false,
  });
  const reset = useAtomCommand(hostedBlenderEnvironment.resetProfile, { reportFailure: false });
  const remove = useAtomCommand(hostedBlenderEnvironment.deleteProfile, { reportFailure: false });
  const [editing, setEditing] = useState<string | null>(null);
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

  const settle = (
    result:
      | { readonly _tag: "Success" }
      | { readonly _tag: "Failure"; readonly cause: Cause.Cause<unknown> },
    after: () => void,
  ) => {
    if (result._tag === "Failure") {
      setError(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    setError(null);
    after();
  };

  const submit = async (text: string) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      setError(gt`That isn't valid JSON.`);
      return;
    }
    if (shipped) {
      const decoded = decodeOverride(parsed);
      if (decoded._tag === "Failure") {
        setError(gt`That isn't a valid override: ${{ detail: decoded.failure.message }}`);
        return;
      }
      const result = await override({
        environmentId,
        input: { profile: profile.id, override: decoded.success },
      });
      settle(result, () => setEditing(null));
    } else {
      const decoded = decodeDraft(parsed);
      if (decoded._tag === "Failure") {
        setError(gt`That isn't a valid profile: ${{ detail: decoded.failure.message }}`);
        return;
      }
      if (decoded.success.id !== profile.id) {
        setError(gt`Keep its id, ${{ id: profile.id }}.`);
        return;
      }
      const result = await save({ environmentId, input: { profile: decoded.success } });
      settle(result, () => setEditing(null));
    }
    props.onChanged();
  };

  if (editing !== null) {
    return (
      <div className="flex flex-col gap-2 px-6 pb-6">
        <label className="font-medium text-sm" htmlFor={`profile-edit-${profile.id}`}>
          {shipped ? (
            <T>
              Your changes to <Var>{profile.name}</Var>, as JSON. Fields you leave out follow T3
              Code's updates.
            </T>
          ) : (
            <T>The whole profile, as JSON.</T>
          )}
        </label>
        <Textarea
          id={`profile-edit-${profile.id}`}
          size="sm"
          spellCheck={false}
          value={editing}
          onChange={(event) => setEditing(event.currentTarget.value)}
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
          <Button size="sm" onClick={() => submit(editing)}>
            <T context="store a program profile">Save</T>
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setEditing(null);
              setError(null);
            }}
          >
            <T>Cancel</T>
          </Button>
        </span>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2 px-6 pb-6">
      <span className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={() => setEditing(editableText(listing))}>
          <T context="change a program profile">Edit</T>
        </Button>
        {shipped && listing.override !== undefined ? (
          <ConfirmStep
            label={gt({ context: "undo a person's changes to a shipped profile" })`Reset`}
            question={gt`Go back to T3 Code's own profile?`}
            onConfirm={async () => {
              const result = await reset({ environmentId, input: { profile: profile.id } });
              settle(result, () => {});
              props.onChanged();
            }}
          />
        ) : null}
        {shipped ? null : (
          <ConfirmStep
            label={gt({ context: "remove a program profile" })`Delete`}
            question={gt`Delete this profile? Neither you nor agents can open it after.`}
            onConfirm={async () => {
              const result = await remove({ environmentId, input: { profile: profile.id } });
              settle(result, props.onDeleted);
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
