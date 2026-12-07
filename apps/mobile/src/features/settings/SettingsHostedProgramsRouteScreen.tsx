import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { servesHostedPrograms } from "@t3tools/client-runtime/state/hosted-blender";
import { launchText } from "@t3tools/client-runtime/state/hosted-programs";
import {
  EnvironmentId,
  HostedProgramProfileDraft,
  HostedProgramProfileOverride,
  type HostedProgramListing,
  type HostedProgramProfile,
  hostedProgramAllowsAgents,
  hostedProgramBuiltIn,
  hostedProgramListingConfirmed,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { NavigationRow } from "../../components/ui/NavigationRow";
import { Notice } from "../../components/ui/Notice";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SheetCloseButton } from "../../components/ui/SheetHeader";
import { cn } from "../../lib/cn";
import { hostedBlenderEnvironment, useHostedProgramProfiles } from "../../state/hostedBlender";
import { formatEnvironmentQueryError } from "../../state/query";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAdaptiveWorkspaceLayout } from "../layout/adaptive-workspace-context";
import { profilesArrangement } from "../programs/programsLayout";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

const decodeDraft = Schema.decodeUnknownResult(HostedProgramProfileDraft);
const decodeOverride = Schema.decodeUnknownResult(HostedProgramProfileOverride);

/** What a person edits: a made profile without what T3 sets, or a shipped one's override. */
const editableText = (listing: HostedProgramListing) => {
  if (listing.profile.origin === "shipped") return JSON.stringify(listing.override ?? {}, null, 2);
  const { origin: _origin, confirmed: _confirmed, madeBy: _madeBy, ...draft } = listing.profile;
  return JSON.stringify(draft, null, 2);
};

/** The revision and program a person reviewed in a preview, which a save sends back. */
const reviewedIn = (listing: HostedProgramListing) =>
  listing.revision === undefined
    ? undefined
    : {
        revision: listing.revision,
        ...(listing.program === undefined ? {} : { program: listing.program }),
      };

function useHostedProgramsSettings(environmentId: EnvironmentId) {
  const config = useAtomValue(environmentServerConfigsAtom).get(environmentId);
  const update = useAtomCommand(serverEnvironment.updateSettings, {
    label: "hosted programs settings update",
    reportFailure: true,
  });
  const canWrite = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  return {
    config,
    canWrite,
    write: (patch: ServerSettingsPatch) => void update({ environmentId, input: { patch } }),
  };
}

/**
 * Settings › Hosted programs for one environment: the switch, then its profiles as a list whose
 * rows open full screen on a phone, or web's table and details drawer where there is room.
 */
export function SettingsHostedProgramsRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: string }>) {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const { layout } = useAdaptiveWorkspaceLayout();
  const arrangement = profilesArrangement(layout.variant);
  const settings = useHostedProgramsSettings(environmentId);
  const serves = servesHostedPrograms(settings.config);
  const profiles = useHostedProgramProfiles(serves ? environmentId : null);
  const [shownId, setShownId] = useState<string | null>(null);
  const listings = profiles.data ?? [];
  const shown =
    arrangement === "table"
      ? (listings.find((listing) => listing.profile.id === shownId) ?? null)
      : null;
  const enabled = settings.config?.settings.hostedPrograms.enabled === true;
  const open = (listing: HostedProgramListing) =>
    arrangement === "table"
      ? setShownId(listing.profile.id)
      : navigation.navigate("SettingsHostedProgramProfile", {
          environmentId: String(environmentId),
          profileId: listing.profile.id,
        });
  const body = !serves ? (
    <Text className="px-2 text-sm text-foreground-muted">
      {gt`Update T3 Code on this server to see its program profiles.`}
    </Text>
  ) : (
    <>
      <SettingsSection>
        <SettingsSwitchRow
          label={gt`Hosted programs`}
          subtitle={gt`Programs run on a hidden display on this server, beside their thread.`}
          value={enabled}
          disabled={!settings.canWrite}
          onValueChange={(value) => settings.write({ hostedPrograms: { enabled: value } })}
        />
      </SettingsSection>
      {profiles.data === null ? (
        profiles.error === null ? null : (
          <View className="gap-2 px-2">
            <Text selectable className="text-sm text-danger-foreground">
              {profiles.error}
            </Text>
            <View className="items-start">
              <Button
                label={gt({ context: "tries loading again" })`Retry`}
                tone="secondary"
                onPress={profiles.refresh}
              />
            </View>
          </View>
        )
      ) : arrangement === "list" ? (
        <SettingsSection title={gt`Profiles`}>
          {listings.map((listing) => (
            <NavigationRow
              key={listing.profile.id}
              title={listing.profile.name}
              subtitle={profileSummary(listing, settings.config?.settings, gt)}
              trailing={
                hostedProgramListingConfirmed(listing) ? undefined : (
                  <Text className="text-xs font-t3-medium text-warning-foreground">
                    {gt({ context: "the person still has to review a program profile" })`Review`}
                  </Text>
                )
              }
              onPress={() => open(listing)}
            />
          ))}
        </SettingsSection>
      ) : (
        <ProfilesTable
          listings={listings}
          settings={settings.config?.settings}
          shownId={shown?.profile.id ?? null}
          onOpen={open}
        />
      )}
    </>
  );
  return (
    <SettingsScreen title={gt`Hosted programs`}>
      <View className="flex-1 flex-row">
        <ScreenScrollView
          contentInsetAdjustmentBehavior="automatic"
          className="flex-1"
          contentContainerClassName="gap-6 px-5 pt-4"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
        >
          {body}
        </ScreenScrollView>
        {shown === null ? null : (
          // Web's details drawer, beside the table rather than over it.
          <View className="w-[420px] border-l border-border-subtle">
            <View className="flex-row justify-end px-2 pt-2">
              <SheetCloseButton onClose={() => setShownId(null)} />
            </View>
            <ScreenScrollView className="flex-1" contentContainerClassName="gap-5 px-5 pb-8">
              <ProfileDetails
                environmentId={environmentId}
                listing={shown}
                onChanged={profiles.refresh}
                onDeleted={() => setShownId(null)}
              />
            </ScreenScrollView>
          </View>
        )}
      </View>
    </SettingsScreen>
  );
}

/** One profile's details, full screen: what a phone opens from the list. */
export function SettingsHostedProgramProfileRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: string; readonly profileId: string }>) {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const profiles = useHostedProgramProfiles(environmentId);
  const listing =
    profiles.data?.find((entry) => entry.profile.id === route.params.profileId) ?? null;
  return (
    <SettingsScreen title={listing?.profile.name ?? gt`Profile`}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {listing === null ? (
          <Text className="text-sm text-foreground-muted">
            {profiles.data === null ? (profiles.error ?? "") : gt`This profile no longer exists.`}
          </Text>
        ) : (
          <ProfileDetails
            environmentId={environmentId}
            listing={listing}
            onChanged={profiles.refresh}
            onDeleted={() => navigation.goBack()}
          />
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

type GT = ReturnType<typeof useGT>;
type Settings = NonNullable<ReturnType<typeof useHostedProgramsSettings>["config"]>["settings"];

const originText = (origin: HostedProgramProfile["origin"], gt: GT) =>
  origin === "shipped"
    ? gt({ context: "a program profile T3 Code ships" })`Shipped`
    : origin === "agent"
      ? gt({ context: "a program profile an agent made" })`Made by an agent`
      : gt({ context: "a program profile the person made" })`Made by you`;

const installedText = (listing: HostedProgramListing, gt: GT) =>
  hostedProgramBuiltIn(listing.profile)
    ? null
    : listing.program === undefined
      ? gt`Not installed`
      : gt`Installed`;

const agentsText = (listing: HostedProgramListing, settings: Settings | undefined, gt: GT) =>
  settings !== undefined && hostedProgramAllowsAgents(settings, listing.profile.id)
    ? gt`Agents on`
    : gt`Agents off`;

/** A list row's second line: where the profile came from, and what the table's columns say. */
const profileSummary = (listing: HostedProgramListing, settings: Settings | undefined, gt: GT) =>
  [
    originText(listing.profile.origin, gt),
    installedText(listing, gt),
    agentsText(listing, settings, gt),
  ]
    .filter((part) => part !== null)
    .join(" · ");

/** Web's table: one row per profile, each opening its drawer. */
function ProfilesTable(props: {
  readonly listings: ReadonlyArray<HostedProgramListing>;
  readonly settings: Settings | undefined;
  readonly shownId: string | null;
  readonly onOpen: (listing: HostedProgramListing) => void;
}) {
  const gt = useGT();
  const header = (label: string, className?: string) => (
    <Text className={cn("text-xs font-t3-medium text-foreground-muted", className)}>{label}</Text>
  );
  return (
    <SettingsSection title={gt`Profiles`}>
      <View className="flex-row gap-3 px-4 py-2">
        {header(gt`Program`, "flex-[2]")}
        {header(gt({ context: "a program is installed on this server" })`Installed`, "flex-1")}
        {header(gt({ context: "a person approved what the program runs" })`Confirmed`, "flex-1")}
        {header(gt({ context: "whether coding agents may use the program" })`Agents`, "flex-1")}
      </View>
      {props.listings.map((listing) => {
        const confirmed = hostedProgramListingConfirmed(listing);
        return (
          <Pressable
            key={listing.profile.id}
            accessibilityRole="button"
            accessibilityLabel={listing.profile.name}
            accessibilityState={{ selected: props.shownId === listing.profile.id }}
            onPress={() => props.onOpen(listing)}
            className={cn(
              "flex-row items-center gap-3 border-t border-border-subtle px-4 py-3",
              props.shownId === listing.profile.id ? "bg-subtle-strong" : "bg-grouped-card",
            )}
          >
            <View className="flex-[2]">
              <Text className="text-sm font-t3-medium">{listing.profile.name}</Text>
              <Text className="text-xs text-foreground-muted">
                {originText(listing.profile.origin, gt)}
              </Text>
            </View>
            <Text className="flex-1 text-sm">{installedText(listing, gt) ?? gt`Yes`}</Text>
            <Text
              className={cn("flex-1 text-sm", confirmed ? undefined : "text-warning-foreground")}
            >
              {confirmed
                ? gt`Yes`
                : gt({ context: "the person still has to review a program profile" })`Review`}
            </Text>
            <Text className="flex-1 text-sm">{agentsText(listing, props.settings, gt)}</Text>
          </Pressable>
        );
      })}
    </SettingsSection>
  );
}

function Fact(props: { readonly label: string; readonly children: ReactNode }) {
  return (
    <View className="gap-1">
      <Text className="text-xs font-t3-medium text-foreground-muted">{props.label}</Text>
      {props.children}
    </View>
  );
}

function Mono(props: { readonly children: string }) {
  return (
    <Text selectable className="font-mono text-xs">
      {props.children}
    </Text>
  );
}

/** What a launch, or its MCP's, runs: the command and the variables it adds. */
function LaunchFacts(props: { readonly listing: HostedProgramListing }) {
  const gt = useGT();
  const { launch, mcp } = props.listing;
  const program = launchText(launch);
  return (
    <>
      <Fact label={gt`Command`}>
        <Mono>{program.command}</Mono>
      </Fact>
      <Fact label={gt({ context: "environment variables" })`Environment`}>
        {program.env.length === 0 ? (
          <Text className="text-sm">{gt`Nothing added`}</Text>
        ) : (
          program.env.map((variable) => <Mono key={variable}>{variable}</Mono>)
        )}
      </Fact>
      <Fact label="MCP">
        {mcp === undefined ? (
          <Text className="text-sm">{gt`None registered`}</Text>
        ) : (
          <Mono>{launchText(mcp).command}</Mono>
        )}
      </Fact>
    </>
  );
}

/** The programs `find` tries, and the one it resolves to on this server now. */
function foundText(listing: HostedProgramListing, gt: GT) {
  const looks = gt`Looks for ${{ programs: listing.profile.find.join(", ") }}.`;
  return listing.program === undefined
    ? `${looks} ${gt`None of them is on this server now.`}`
    : `${looks} ${gt`On this server that is ${{ program: listing.program }}.`}`;
}

/**
 * Exactly what the profile runs and how T3 Code treats it, as web's drawer shows it: confirming
 * an unconfirmed one, Allow agents, and editing, resetting or deleting it.
 */
function ProfileDetails(props: {
  readonly environmentId: EnvironmentId;
  readonly listing: HostedProgramListing;
  readonly onChanged: () => void;
  readonly onDeleted: () => void;
}) {
  const gt = useGT();
  const { listing } = props;
  const { profile } = listing;
  const builtIn = hostedProgramBuiltIn(profile);
  const settings = useHostedProgramsSettings(props.environmentId);
  const allowed =
    settings.config?.settings.hostedPrograms.programs[profile.id]?.allowAgents === true;
  const badges = [
    originText(profile.origin, gt),
    hostedProgramListingConfirmed(listing) ? null : gt`Unconfirmed`,
    listing.override === undefined
      ? null
      : gt({ context: "a shipped program profile the person changed" })`Changed by you`,
  ].filter((badge) => badge !== null);
  return (
    <>
      <View className="gap-1">
        <Text className="text-lg font-t3-bold">{profile.name}</Text>
        <Text className="text-xs text-foreground-muted">{badges.join(" · ")}</Text>
      </View>
      <ProfileReview {...props} />
      <SettingsSection>
        <SettingsSwitchRow
          label={gt`Allow agents`}
          subtitle={
            settings.config !== undefined &&
            hostedProgramAllowsAgents(settings.config.settings, profile.id)
              ? gt`Agents may open and drive this program with T3 Code's program tools.`
              : gt`Agents can't open or drive this program; T3 Code refuses its program tools.`
          }
          value={allowed}
          disabled={!settings.canWrite}
          onValueChange={(value) =>
            settings.write({
              hostedPrograms: { programs: { [profile.id]: { allowAgents: value } } },
            })
          }
        />
      </SettingsSection>
      {builtIn ? null : (
        <Fact label={gt({ context: "the program a profile runs" })`Program`}>
          <Text className="text-sm">{foundText(listing, gt)}</Text>
        </Fact>
      )}
      <LaunchFacts listing={listing} />
      <Fact label={gt({ context: "sound" })`Audio`}>
        <Text className="text-sm">
          {profile.launch.audio
            ? gt`On. Its sound reaches your PipeWire, which also gives it your microphone. Turning audio off is not a barrier to the microphone.`
            : gt`Off. T3 Code doesn't pass your PipeWire or PulseAudio sockets to it, so it gets neither your sound nor your microphone through them. A profile with audio on gets both.`}
        </Text>
      </Fact>
      <Fact label={gt({ context: "what opening the program opens" })`Opens`}>
        <Text className="text-sm">
          {profile.project.kind === "folder"
            ? gt`A folder, worked on in place`
            : profile.project.kind === "none"
              ? gt`Empty, with no file`
              : profile.project.defaultOpen === "workingCopy"
                ? gt`A working copy of the file`
                : gt`The file itself`}
        </Text>
      </Fact>
      <Fact label={gt`Unsaved changes`}>
        <Text className="text-sm">
          {profile.hook?.supports.includes("state") === true
            ? gt`From its control hook`
            : profile.window.unsavedTitleMarker !== undefined
              ? gt`From the window title, which shows ${{ marker: profile.window.unsavedTitleMarker }} while there are unsaved changes`
              : gt`Unknown: T3 Code can't read it, so it never assumes the file is saved`}
        </Text>
      </Fact>
      {profile.recovery.note.length === 0 ? null : (
        <Fact label={gt`Recovery`}>
          <Text className="text-sm">{profile.recovery.note}</Text>
        </Fact>
      )}
      <ProfileActions {...props} />
    </>
  );
}

/**
 * An unconfirmed profile's confirm step: the program its `find` resolves to now, with the launch
 * shown above it. Confirming approves exactly that revision and program.
 */
function ProfileReview(props: {
  readonly environmentId: EnvironmentId;
  readonly listing: HostedProgramListing;
  readonly onChanged: () => void;
}) {
  const gt = useGT();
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
    if (result._tag === "Failure") setError(formatEnvironmentQueryError(result.cause));
    props.onChanged();
  };
  const changed = props.listing.changedSinceConfirmed === true;
  return (
    <View className="gap-2 rounded-xl border border-warning-border p-4">
      <Text className="text-sm font-t3-bold">
        {changed ? gt`Changed since you confirmed it` : gt`Review what this profile runs`}
      </Text>
      <Text className="text-sm">
        {changed
          ? gt`The profile, or the program it finds, is no longer what you confirmed. The program, command and environment below run as you on this server whenever it opens. Until you confirm them again, agents open it only in Full-access threads.`
          : gt`No one has confirmed it since it was made or last changed. The program, command and environment below run as you on this server whenever it opens. Until you confirm them, agents open it only in Full-access threads.`}
      </Text>
      <Text className="text-xs">{foundText(props.listing, gt)}</Text>
      {canConfirm && revision !== undefined ? (
        <View className="items-start pt-1">
          <Button
            label={gt({ context: "approve exactly what a program profile runs" })`Confirm`}
            onPress={() => void run()}
          />
        </View>
      ) : (
        <Text className="text-xs text-foreground-muted">
          {gt`Confirming needs terminal access on this server.`}
        </Text>
      )}
      {error === null ? null : (
        <Text selectable accessibilityRole="alert" className="text-xs text-danger-foreground">
          {error}
        </Text>
      )}
    </View>
  );
}

/**
 * Edit, reset and delete. A made profile is edited whole and a shipped one by its override, as
 * JSON. Preview asks the server what saving would run, and saving confirms exactly that.
 */
function ProfileActions(props: {
  readonly environmentId: EnvironmentId;
  readonly listing: HostedProgramListing;
  readonly onChanged: () => void;
  readonly onDeleted: () => void;
}) {
  const gt = useGT();
  const { listing, environmentId } = props;
  const { profile } = listing;
  const shipped = profile.origin === "shipped";
  // Every change needs the same grant: settings:write plus terminal:operate.
  const canChange = useAtomValue(
    hostedBlenderEnvironment.saveProfile.permissionAtom(environmentId),
  );
  const previewProfile = useAtomCommand(hostedBlenderEnvironment.previewProfile, {
    reportFailure: false,
  });
  const saveProfile = useAtomCommand(hostedBlenderEnvironment.saveProfile, {
    reportFailure: false,
  });
  const overrideProfile = useAtomCommand(hostedBlenderEnvironment.overrideProfile, {
    reportFailure: false,
  });
  const reset = useAtomCommand(hostedBlenderEnvironment.resetProfile, { reportFailure: false });
  const remove = useAtomCommand(hostedBlenderEnvironment.deleteProfile, { reportFailure: false });
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const [previewed, setPreviewed] = useState<{
    readonly text: string;
    readonly listing: HostedProgramListing;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const current = previewed !== null && previewed.text === text ? previewed.listing : null;

  if (hostedProgramBuiltIn(profile)) {
    return (
      <Text className="text-xs text-foreground-muted">
        {gt`T3 Code builds this program's launch itself, so its profile can't be changed here.`}
      </Text>
    );
  }
  if (!canChange) {
    return (
      <Text className="text-xs text-foreground-muted">
        {gt`Changing profiles needs settings and terminal access on this server.`}
      </Text>
    );
  }

  type Read =
    | { readonly _tag: "refused"; readonly error: string }
    | { readonly _tag: "override"; readonly override: HostedProgramProfileOverride }
    | { readonly _tag: "draft"; readonly draft: HostedProgramProfileDraft };
  const parsed = (): Read => {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return { _tag: "refused", error: gt`That isn't valid JSON.` };
    }
    if (shipped) {
      const decoded = decodeOverride(value);
      return decoded._tag === "Failure"
        ? {
            _tag: "refused",
            error: gt`That isn't a valid override: ${{ detail: decoded.failure.message }}`,
          }
        : { _tag: "override", override: decoded.success };
    }
    const decoded = decodeDraft(value);
    if (decoded._tag === "Failure") {
      return {
        _tag: "refused",
        error: gt`That isn't a valid profile: ${{ detail: decoded.failure.message }}`,
      };
    }
    return decoded.success.id === profile.id
      ? { _tag: "draft", draft: decoded.success }
      : { _tag: "refused", error: gt`Keep its id, ${{ id: profile.id }}.` };
  };
  const preview = async () => {
    const read = parsed();
    if (read._tag === "refused") return setError(read.error);
    const asked = text;
    const result = await previewProfile({
      environmentId,
      input:
        read._tag === "draft"
          ? { profile: read.draft }
          : { shipped: profile.id, override: read.override },
    });
    if (result._tag === "Failure") {
      setPreviewed(null);
      return setError(formatEnvironmentQueryError(result.cause));
    }
    setError(null);
    setPreviewed({ text: asked, listing: result.value });
  };
  const save = async () => {
    if (current === null) return;
    const read = parsed();
    if (read._tag === "refused") return setError(read.error);
    const reviewed = reviewedIn(current);
    if (reviewed === undefined) {
      return setError(gt`The server sent no revision to confirm. Update T3 Code there.`);
    }
    const result = await (read._tag === "draft"
      ? saveProfile({ environmentId, input: { profile: read.draft, ...reviewed } })
      : overrideProfile({
          environmentId,
          input: { profile: profile.id, override: read.override, ...reviewed },
        }));
    props.onChanged();
    if (result._tag === "Failure") {
      // Refused as changed: what it would run now needs another look.
      setPreviewed(null);
      return setError(formatEnvironmentQueryError(result.cause));
    }
    setError(null);
    setEditing(false);
  };
  const failed = (
    result:
      | { readonly _tag: "Success" }
      | { readonly _tag: "Failure"; readonly cause: Cause.Cause<unknown> },
  ) => {
    if (result._tag === "Failure") {
      Dialog.alert(gt`Couldn't change the profile`, formatEnvironmentQueryError(result.cause));
    }
  };

  if (editing) {
    const previewText = current === null ? null : launchText(current.launch);
    return (
      <View className="gap-3">
        <Text className="text-sm font-t3-medium">
          {shipped
            ? gt`Your changes to ${{ program: profile.name }}, as JSON. Fields you leave out follow T3 Code's updates.`
            : gt`The whole profile, as JSON.`}
        </Text>
        <AppTextInput
          accessibilityLabel={gt`Profile JSON`}
          value={text}
          onChangeText={setText}
          multiline
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
          className="min-h-48 rounded-xl border border-border bg-grouped-card p-3 font-mono text-xs"
        />
        {error === null ? null : (
          <Text selectable accessibilityRole="alert" className="text-xs text-danger-foreground">
            {error}
          </Text>
        )}
        {current === null || previewText === null ? (
          <Text className="text-xs text-foreground-muted">
            {gt`Preview it to see what it runs. Saving confirms exactly that.`}
          </Text>
        ) : (
          <View className="gap-2 rounded-xl border border-border-subtle p-3">
            <Text className="text-xs font-t3-medium">
              {gt`Saving confirms that this runs as you on this server whenever it opens:`}
            </Text>
            <Text className="text-xs">{foundText(current, gt)}</Text>
            <Mono>{previewText.command}</Mono>
            {previewText.env.map((variable) => (
              <Mono key={variable}>{variable}</Mono>
            ))}
          </View>
        )}
        <View className="flex-row flex-wrap gap-2">
          <Button
            label={gt({
              context: "see what a program profile would run before saving it",
            })`Preview`}
            tone="secondary"
            onPress={() => void preview()}
          />
          <Button
            label={gt({ context: "store a program profile" })`Save`}
            disabled={current === null}
            onPress={() => void save()}
          />
          <Button label={gt`Cancel`} tone="text" onPress={() => setEditing(false)} />
        </View>
      </View>
    );
  }

  return (
    <View className="flex-row flex-wrap gap-2">
      <Button
        label={gt({ context: "change a program profile" })`Edit`}
        tone="secondary"
        onPress={() => {
          setText(editableText(listing));
          setPreviewed(null);
          setError(null);
          setEditing(true);
        }}
      />
      {shipped && listing.override !== undefined ? (
        <Button
          label={gt({ context: "undo a person's changes to a shipped profile" })`Reset`}
          tone="secondary"
          onPress={() =>
            Dialog.confirm({
              title: gt`Go back to T3 Code's own profile?`,
              confirmText: gt({ context: "undo a person's changes to a shipped profile" })`Reset`,
              destructive: true,
              onConfirm: () =>
                void reset({ environmentId, input: { profile: profile.id } }).then((result) => {
                  failed(result);
                  props.onChanged();
                }),
            })
          }
        />
      ) : null}
      {shipped ? null : (
        <Button
          label={gt({ context: "remove a program profile" })`Delete`}
          tone="danger"
          onPress={() =>
            Dialog.confirm({
              title: gt`Delete this profile? Neither you nor agents can open it after.`,
              confirmText: gt({ context: "remove a program profile" })`Delete`,
              destructive: true,
              onConfirm: () =>
                void remove({ environmentId, input: { profile: profile.id } }).then((result) => {
                  failed(result);
                  if (result._tag === "Success") props.onDeleted();
                  props.onChanged();
                }),
            })
          }
        />
      )}
      {error === null ? null : <Notice tone="danger" message={error} />}
    </View>
  );
}
