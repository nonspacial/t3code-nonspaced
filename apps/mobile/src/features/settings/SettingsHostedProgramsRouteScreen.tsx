import { useAtomValue } from "@effect/atom-react";
import type { StaticScreenProps } from "@react-navigation/native";
import { servesHostedPrograms } from "@t3tools/client-runtime/state/hosted-program-environment";
import {
  launchText,
  profileInstalled,
  unifiedMemory,
} from "@t3tools/client-runtime/state/hosted-programs";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  BLENDER_PROFILE_ID,
  FREECAD_PROFILE_ID,
  HostedProgramProfileDraft,
  HostedProgramProfileOverride,
  type HostedProgramGpuMemoryPart,
  type HostedProgramListing,
  type HostedProgramProfile,
  hostedProgramAllowsAgents,
  hostedProgramBuiltIn,
  hostedProgramListingConfirmed,
  hostedProgramMcpServers,
  TOUCHDESIGNER_PROFILE_ID,
} from "@t3tools/contracts/hostedProgram";
import { type ServerSettingsPatch } from "@t3tools/contracts/settings";
import type * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { Image, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { AppBar } from "../../components/ui/AppBar";
import { NavigationRow } from "../../components/ui/NavigationRow";
import { Notice } from "../../components/ui/Notice";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SheetPane } from "../../components/ui/SheetPane";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useThreadShell } from "../../state/entities";
import { useOpenThread } from "../threads/thread-inspector-navigation";
import {
  hostedProgramEnvironment,
  useHostedProgramTestScreenshot,
  useHostedProgramMemory,
  useHostedProgramProfiles,
  useHostedProgramsSetup,
  useRunningHostedPrograms,
} from "../../state/hostedBlender";
import { formatEnvironmentQueryError } from "../../state/query";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Inspector, useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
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
 * Settings › Hosted programs for one environment: the switch, then its profiles as one list at
 * every width. A profile's details open in the workspace's inspector, which the shell shows as a
 * column where the window has room and as a sheet where it doesn't.
 */
export function SettingsHostedProgramsRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: string }>) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { showInspector } = useAdaptiveWorkspaceLayout();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const settings = useHostedProgramsSettings(environmentId);
  const serves = servesHostedPrograms(settings.config);
  const profiles = useHostedProgramProfiles(serves ? environmentId : null);
  const running = useRunningHostedPrograms(serves ? environmentId : null).data ?? [];
  const memory = useHostedProgramMemory(serves ? environmentId : null).data;
  // Watching never runs a check, so the last result shows even while hosting is off.
  const setup = useHostedProgramsSetup(serves ? environmentId : null).data;
  const [shownId, setShownId] = useState<string | null>(null);
  const listings = profiles.data ?? [];
  const shown = listings.find((listing) => listing.profile.id === shownId) ?? null;
  const enabled = settings.config?.settings.hostedPrograms.enabled === true;
  const memoryOf = (listing: HostedProgramListing) =>
    memoryText(listing, running, memory ?? null, gt);
  return (
    <SettingsScreen title={gt`Hosted programs`}>
      {shown === null ? null : (
        <Inspector
          revealKey={shown.profile.id}
          content={{
            active: "profile",
            resetKeys: [shown.profile.id],
            panes: [
              {
                key: "profile",
                render: () => (
                  <SheetPane>
                    <AppBar title={shown.profile.name} />
                    <ScreenScrollView
                      className="flex-1"
                      contentContainerClassName="gap-5 px-5 pt-4"
                      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
                    >
                      <ProfileDetails
                        environmentId={environmentId}
                        listing={shown}
                        memory={memoryOf(shown)}
                        budget={budgetText(shown, memory ?? null, gt)}
                        installed={installedText(shown, setup ?? null, gt)}
                        onChanged={profiles.refresh}
                        onDeleted={() => setShownId(null)}
                      />
                    </ScreenScrollView>
                  </SheetPane>
                ),
              },
            ],
          }}
        />
      )}
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {!serves ? (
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
            ) : (
              <SettingsSection title={gt`Profiles`}>
                {/* Its agent works through the program tools, which only hosting on gives it. */}
                {enabled ? <CreateWithAgent environmentId={environmentId} /> : null}
                {listings.map((listing) => (
                  <NavigationRow
                    key={listing.profile.id}
                    title={listing.profile.name}
                    subtitle={profileSummary(
                      listing,
                      settings.config?.settings,
                      memoryOf(listing),
                      setup ?? null,
                      gt,
                    )}
                    trailing={
                      hostedProgramListingConfirmed(listing) ? undefined : (
                        <Text className="text-xs font-t3-medium text-warning-foreground">
                          {gt({
                            context: "the person still has to review a program profile",
                          })`Review`}
                        </Text>
                      )
                    }
                    onPress={() => {
                      setShownId(listing.profile.id);
                      showInspector();
                    }}
                  />
                ))}
              </SettingsSection>
            )}
            {memory && unifiedMemory(memory) ? <SharedGpuMemory gpus={memory.gpus} /> : null}
          </>
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

type GT = ReturnType<typeof useGT>;
type Settings = NonNullable<ReturnType<typeof useHostedProgramsSettings>["config"]>["settings"];
type RunningPrograms = NonNullable<ReturnType<typeof useRunningHostedPrograms>["data"]>;
type MemoryReport = NonNullable<ReturnType<typeof useHostedProgramMemory>["data"]>;
type SetupState = NonNullable<ReturnType<typeof useHostedProgramsSetup>["data"]>;

const originText = (origin: HostedProgramProfile["origin"], gt: GT) =>
  origin === "shipped"
    ? gt({ context: "a program profile T3 Code ships" })`Shipped`
    : origin === "agent"
      ? gt({ context: "a program profile an agent made" })`Made by an agent`
      : gt({ context: "a program profile the person made" })`Made by you`;

/** Blender by its setup check, as web's table reads it; any other by its `find`. */
const installedText = (listing: HostedProgramListing, setup: SetupState | null, gt: GT) => {
  switch (profileInstalled(listing, setup)) {
    case null:
      return gt({ context: "a server's setup has not been checked" })`Not checked`;
    case "ok":
    case "warning":
      return gt`Installed`;
    case "outdated":
      return gt`Too old`;
    default:
      return gt`Not installed`;
  }
};

const agentsText = (listing: HostedProgramListing, settings: Settings | undefined, gt: GT) =>
  settings !== undefined && hostedProgramAllowsAgents(settings, listing.profile.id)
    ? gt`Agents on`
    : gt`Agents off`;

const sum = (values: ReadonlyArray<number>) =>
  values.length === 0 ? null : values.reduce((total, bytes) => total + bytes, 0);

/**
 * What the profile's programs use now, as web's table shows it; else its learned or expected
 * size. A program several threads share counts once.
 */
const memoryText = (
  listing: HostedProgramListing,
  running: RunningPrograms,
  report: MemoryReport | null,
  gt: GT,
) => {
  const own = running.filter(
    (row) => (row.program?.id ?? BLENDER_PROFILE_ID) === listing.profile.id,
  );
  const memory = sum(own.flatMap((row) => (row.memoryBytes === null ? [] : [row.memoryBytes])));
  const gpu = sum(
    own.flatMap((row) => (row.gpuMemoryBytes === undefined ? [] : [row.gpuMemoryBytes])),
  );
  if (memory !== null) {
    return gpu === null
      ? formatBytes(memory)
      : gt`${{ memory: formatBytes(memory) }} · GPU ${{ gpu: formatBytes(gpu) }}`;
  }
  const budget = report?.profiles.find((entry) => entry.profile === listing.profile.id);
  const expected =
    budget?.measured === true ? budget.memoryBytes : listing.profile.resources?.expectedMemory;
  return expected === undefined
    ? gt({ context: "memory use not measured" })`Not measured`
    : gt`~${{ memory: formatBytes(expected) }}`;
};

/** What opening it budgets: learned from its runs, else what the profile expects. */
const budgetText = (listing: HostedProgramListing, report: MemoryReport | null, gt: GT) => {
  const learned = report?.profiles.find(
    (entry) => entry.profile === listing.profile.id && entry.measured,
  );
  const memory = learned?.memoryBytes ?? listing.profile.resources?.expectedMemory;
  const gpu = learned?.gpuMemoryBytes ?? listing.profile.resources?.expectedGpuMemory;
  const pool =
    report !== null && unifiedMemory(report)
      ? gt`The GPU shares this computer's memory, so RAM and GPU memory come out of one pool.`
      : null;
  if (memory === undefined && gpu === undefined) {
    return [gt`Not measured yet`, pool].filter((part) => part !== null).join("\n");
  }
  const parts = [
    memory === undefined
      ? null
      : learned !== undefined
        ? gt`Budgets ${{ size: formatBytes(memory) }} of RAM, learned from its runs`
        : gt`Expects about ${{ size: formatBytes(memory) }} of RAM`,
    gpu === undefined || gpu === 0
      ? null
      : learned !== undefined
        ? gt`Budgets ${{ size: formatBytes(gpu) }} of GPU memory, learned from its runs`
        : gt`Expects about ${{ size: formatBytes(gpu) }} of GPU memory`,
    pool,
  ];
  return parts.filter((part) => part !== null).join("\n");
};

const usedOfText = (part: HostedProgramGpuMemoryPart, gt: GT) =>
  part.usedBytes === undefined
    ? formatBytes(part.totalBytes)
    : gt`${{ used: formatBytes(part.usedBytes) }} of ${{ total: formatBytes(part.totalBytes) }} used`;

/** A unified machine's GPUs, and what each draws on where its driver says, as web lists them. */
function SharedGpuMemory(props: { readonly gpus: MemoryReport["gpus"] }) {
  const gt = useGT();
  return (
    <SettingsSection title={gt({ context: "heading, memory on graphics cards" })`GPU memory`}>
      {props.gpus.map((gpu) => (
        <View key={gpu.name} className="gap-3 px-4 py-3">
          <View className="gap-1">
            <Text className="text-sm">{gpu.name}</Text>
            <Text className="text-xs text-foreground-muted">
              {gt`Integrated: shares the computer's memory`}
            </Text>
          </View>
          {gpu.reserved === undefined ? null : (
            <Fact label={gt`Reserved for the GPU`}>
              <Text className="text-sm">{usedOfText(gpu.reserved, gt)}</Text>
            </Fact>
          )}
          {gpu.borrowable === undefined ? null : (
            <Fact label={gt`Most RAM it may borrow`}>
              <Text className="text-sm">{usedOfText(gpu.borrowable, gt)}</Text>
            </Fact>
          )}
          {/* The one reason an integrated GPU can have. */}
          {gpu.unreadable === "nvidiaSmiFailed" ? (
            <Text className="text-xs text-warning-foreground">
              {gt`nvidia-smi didn't answer, so only system memory counts.`}
            </Text>
          ) : null}
          {gpu.note === undefined ? null : (
            <Text className="text-xs text-foreground-muted">
              {gt`This GPU's driver doesn't say whether it's integrated, so T3 Code goes by its own memory. With under 2 GB it counts as integrated, with more as a separate card.`}
            </Text>
          )}
        </View>
      ))}
    </SettingsSection>
  );
}

/** A row's second line: every column of web's table, one after another. */
const profileSummary = (
  listing: HostedProgramListing,
  settings: Settings | undefined,
  memory: string,
  setup: SetupState | null,
  gt: GT,
) =>
  [
    originText(listing.profile.origin, gt),
    installedText(listing, setup, gt),
    hostedProgramListingConfirmed(listing) ? gt`Confirmed` : null,
    listing.tested === undefined ? gt`Not tested yet` : gt`Tested`,
    agentsText(listing, settings, gt),
    memory,
  ]
    .filter((part) => part !== null)
    .join(" · ");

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

/**
 * What the program and its MCP run, as the server previewed them: each command and the variables
 * it adds, which is what a person approves.
 */
function LaunchFacts(props: { readonly listing: HostedProgramListing }) {
  const gt = useGT();
  const { launch, mcp } = props.listing;
  const program = launchText(launch);
  const server = mcp === undefined ? undefined : launchText(mcp);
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
        {server === undefined ? (
          <Text className="text-sm">{gt`None registered`}</Text>
        ) : (
          <>
            <Mono>{server.command}</Mono>
            {server.env.map((variable) => (
              <Mono key={variable}>{variable}</Mono>
            ))}
          </>
        )}
      </Fact>
    </>
  );
}

/**
 * What switching Allow agents off cuts off for the program, and what it can't, as web says it:
 * the program's own port stays open unless its hook closes it, and so does a self-wired MCP.
 */
function allowAgentsCutOff(profile: HostedProgramProfile, gt: GT) {
  const servers = hostedProgramMcpServers(profile.id);
  const closesOwnPort = profile.hook?.supports.includes("agentAccess") === true;
  return [
    profile.mcp === undefined
      ? gt`Off cuts off T3 Code's program tools for it.`
      : gt`Off cuts off T3 Code's program tools for it and its ${{ hosted: servers.hosted }} and ${{ master: servers.master }} MCP servers.`,
    closesOwnPort
      ? gt`Its plugin also stops listening for agents, so an MCP an agent wired to it itself is cut off too.`
      : profile.mcp === undefined
        ? gt`An MCP an agent wired to the program itself stays connected while the program runs.`
        : gt`The program's own port stays open while it runs, so an MCP an agent wired to it itself still reaches it.`,
    !closesOwnPort && profile.mcp?.portStaysOpenWarning === true
      ? gt`Other accounts on this computer could reach that port too.`
      : null,
  ]
    .filter((sentence) => sentence !== null)
    .join(" ");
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
  /** What its programs use now, or its size before they run. */
  readonly memory: string;
  /** What opening it budgets. */
  readonly budget: string;
  readonly installed: string;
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
      {!builtIn && listing.program === undefined ? (
        <InstallWithAgent
          environmentId={props.environmentId}
          listing={listing}
          hostingOn={settings.config?.settings.hostedPrograms.enabled === true}
        />
      ) : null}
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
      <Fact label={gt({ context: "a program is installed on this server" })`Installed`}>
        <Text className="text-sm">{props.installed}</Text>
      </Fact>
      <LaunchFacts listing={listing} />
      <Fact label={gt({ context: "whether coding agents may use the program" })`Agents`}>
        <Text className="text-sm">{allowAgentsCutOff(profile, gt)}</Text>
      </Fact>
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
      <Fact label={gt({ context: "computer memory (RAM)" })`Memory`}>
        <Text className="text-sm">{props.memory}</Text>
        <Text className="text-sm text-foreground-muted">{props.budget}</Text>
      </Fact>
      <Fact label={gt({ context: "T3 Code test-launched the program" })`Tested`}>
        <TestedFact environmentId={props.environmentId} listing={listing} />
      </Fact>
      {profile.recovery.note.length === 0 ? null : (
        <Fact label={gt`Recovery`}>
          <Text className="text-sm">{recoveryNoteOf(listing, gt)}</Text>
        </Fact>
      )}
      <ProfileActions {...props} />
    </>
  );
}

/**
 * Create with agent: the program's name and anything the agent should know, starting a setup
 * thread that writes its profile, tests it and reports with a screenshot.
 */
function CreateWithAgent(props: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const openThread = useOpenThread();
  const canStart = useAtomValue(
    hostedProgramEnvironment.createWithAgent.permissionAtom(props.environmentId),
  );
  const create = useAtomCommand(hostedProgramEnvironment.createWithAgent, {
    reportFailure: false,
  });
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [notes, setNotes] = useState("");
  const [starting, setStarting] = useState(false);
  if (!canStart) return null;
  if (!open) {
    return (
      <View className="items-start px-4 py-3">
        <Button
          label={gt({ context: "an agent makes a program profile" })`Create with agent`}
          tone="secondary"
          onPress={() => setOpen(true)}
        />
      </View>
    );
  }
  const start = async () => {
    setStarting(true);
    const result = await create({
      environmentId: props.environmentId,
      input: { name: name.trim(), notes: notes.trim() },
    });
    setStarting(false);
    if (result._tag === "Success") {
      setOpen(false);
      return openThread({ environmentId: props.environmentId, threadId: result.value.threadId });
    }
    Dialog.alert(gt`Couldn't start the setup thread`, formatEnvironmentQueryError(result.cause, m));
  };
  return (
    <View className="gap-3 px-4 py-3">
      <AppTextInput
        accessibilityLabel={gt({ context: "the program's name" })`Program`}
        placeholder={gt`Krita`}
        value={name}
        maxLength={80}
        onChangeText={setName}
        className="rounded-xl border border-border bg-grouped-card p-3 text-sm"
      />
      <AppTextInput
        accessibilityLabel={gt`Notes for the agent`}
        placeholder={gt`The Flatpak, or my launcher at ~/bin/krita`}
        value={notes}
        maxLength={2000}
        onChangeText={setNotes}
        multiline
        className="min-h-20 rounded-xl border border-border bg-grouped-card p-3 text-sm"
      />
      <Text className="text-xs text-foreground-muted">
        {gt`The agent works in a new thread with your default model and mode. It writes the profile, test-launches the program, closes it and reports back with a screenshot. It proposes an existing MCP for the program and asks before installing any other code.`}
      </Text>
      <View className="flex-row gap-2">
        <Button
          label={gt`Start setup thread`}
          disabled={starting || name.trim() === ""}
          onPress={() => void start()}
        />
        <Button label={gt`Cancel`} tone="text" onPress={() => setOpen(false)} />
      </View>
    </View>
  );
}

/** T3's tested mark: when, the thread whose program it was, and the screenshot it kept. */
function TestedFact(props: {
  readonly environmentId: EnvironmentId;
  readonly listing: HostedProgramListing;
}) {
  const gt = useGT();
  const { tested, profile } = props.listing;
  const openThread = useOpenThread();
  const thread = useThreadShell(
    tested === undefined ? null : scopeThreadRef(props.environmentId, tested.threadId),
  );
  const shot = useHostedProgramTestScreenshot(
    props.environmentId,
    tested?.screenshot === true ? profile.id : null,
  ).data?.screenshot;
  if (tested === undefined) {
    return (
      <Text className="text-sm">
        {gt`Not tested yet. T3 Code marks it tested once a launch of this version shows the window its profile names and answers a close.`}
      </Text>
    );
  }
  return (
    <View className="gap-2">
      <Text className="text-sm">
        {gt`Tested ${{ when: new Date(tested.at).toLocaleString() }}: its window matched and it answered a close.`}
      </Text>
      <Button
        label={thread?.title ?? gt`Open the thread that tested it`}
        tone="text"
        onPress={() =>
          openThread({ environmentId: props.environmentId, threadId: tested.threadId })
        }
      />
      {shot === undefined || shot === null ? null : (
        <Image
          accessibilityLabel={gt`${{ program: profile.name }} as T3 Code tested it`}
          source={{ uri: `data:${shot.mimeType};base64,${shot.data}` }}
          resizeMode="contain"
          style={{ width: "100%", aspectRatio: 16 / 10 }}
        />
      )}
    </View>
  );
}

/** Install with agent for a profile whose program isn't on this server, or its setup thread. */
function InstallWithAgent(props: {
  readonly environmentId: EnvironmentId;
  readonly listing: HostedProgramListing;
  /** Hosted programs is on: a setup thread's agent works through its program tools. */
  readonly hostingOn: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const openThread = useOpenThread();
  const canStart = useAtomValue(
    hostedProgramEnvironment.installProgramWithAgent.permissionAtom(props.environmentId),
  );
  const install = useAtomCommand(hostedProgramEnvironment.installProgramWithAgent, {
    reportFailure: false,
  });
  const [starting, setStarting] = useState(false);
  const { profile, setupThread } = props.listing;
  if (!canStart) return null;
  if (!props.hostingOn) {
    return (
      <Text className="text-sm">
        {gt`${{ program: profile.name }} isn't installed here. Turn on Hosted programs above, and an agent can install it in a new thread.`}
      </Text>
    );
  }
  const start = async () => {
    setStarting(true);
    const result = await install({
      environmentId: props.environmentId,
      input: { profile: profile.id },
    });
    setStarting(false);
    if (result._tag === "Success") {
      return openThread({ environmentId: props.environmentId, threadId: result.value.threadId });
    }
    Dialog.alert(gt`Couldn't start the setup thread`, formatEnvironmentQueryError(result.cause, m));
  };
  return (
    <View className="gap-2">
      <Text className="text-sm">
        {gt`${{ program: profile.name }} isn't installed here. An agent can install it in a new thread, asking for your password in a private card, never in chat, and asking you before it installs any other code.`}
      </Text>
      <Button
        label={setupThread === undefined ? gt`Install with agent` : gt`Open setup thread`}
        disabled={starting}
        onPress={() => void start()}
      />
    </View>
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
  const m = useMessages();
  const canConfirm = useAtomValue(
    hostedProgramEnvironment.confirmProfile.permissionAtom(props.environmentId),
  );
  const confirm = useAtomCommand(hostedProgramEnvironment.confirmProfile, {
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
  const m = useMessages();
  const { listing, environmentId } = props;
  const { profile } = listing;
  const shipped = profile.origin === "shipped";
  // Every change needs the same grant: settings:write plus terminal:operate.
  const canChange = useAtomValue(
    hostedProgramEnvironment.saveProfile.permissionAtom(environmentId),
  );
  const previewProfile = useAtomCommand(hostedProgramEnvironment.previewProfile, {
    reportFailure: false,
  });
  const saveProfile = useAtomCommand(hostedProgramEnvironment.saveProfile, {
    reportFailure: false,
  });
  const overrideProfile = useAtomCommand(hostedProgramEnvironment.overrideProfile, {
    reportFailure: false,
  });
  const reset = useAtomCommand(hostedProgramEnvironment.resetProfile, { reportFailure: false });
  const remove = useAtomCommand(hostedProgramEnvironment.deleteProfile, { reportFailure: false });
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
      return setError(formatEnvironmentQueryError(result.cause, m));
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
      return setError(formatEnvironmentQueryError(result.cause, m));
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
      Dialog.alert(gt`Couldn't change the profile`, formatEnvironmentQueryError(result.cause, m));
    }
  };

  if (editing) {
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
        {current === null ? (
          <Text className="text-xs text-foreground-muted">
            {gt`Preview it to see what it runs. Saving confirms exactly that.`}
          </Text>
        ) : (
          <View className="gap-2 rounded-xl border border-border-subtle p-3">
            <Text className="text-xs font-t3-medium">
              {gt`Saving confirms that this runs as you on this server whenever it opens:`}
            </Text>
            <Text className="text-xs">{foundText(current, gt)}</Text>
            <LaunchFacts listing={current} />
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

/** A shipped profile's own recovery note in the person's language; any other as its author wrote it. */
function recoveryNoteOf(listing: HostedProgramListing, gt: GT): string {
  const { profile, override } = listing;
  if (profile.origin === "shipped" && override?.recovery?.note === undefined) {
    switch (profile.id) {
      case BLENDER_PROFILE_ID:
        return gt`Blender writes quit.blend as it quits and autosaves every few minutes. T3 Code keeps the newest as the thread's recovery copy.`;
      case TOUCHDESIGNER_PROFILE_ID:
        return [
          gt`TouchDesigner has no timed autosave. If it crashes it writes ${{ file: "CrashAutoSave.<name>.toe" }} beside the project, which opens in safe mode, and T3 Code keeps a copy as the thread's recovery copy. That location is from TouchDesigner's documentation and hasn't been checked under Wine.`,
          gt`It runs in your own Wine prefix, so it shares your TouchDesigner's preferences, recent files, licence and startup components. An MCP server inside it, such as twozero's, can be reached by any local process, outside T3 Code's agent lock and Allow agents.`,
          gt`Wine draws TouchDesigner 22 px short of the window, so a thin strip shows at the bottom of the pane.`,
        ].join(" ");
      case FREECAD_PROFILE_ID:
        return gt`FreeCAD autosaves recovery files into this thread's own temporary folder for it, apart from your desktop FreeCAD's. After a crash or a stop, FreeCAD offers to recover them when you open it again in this thread; a clean close or a discard removes them.`;
    }
  }
  return profile.recovery.note;
}
