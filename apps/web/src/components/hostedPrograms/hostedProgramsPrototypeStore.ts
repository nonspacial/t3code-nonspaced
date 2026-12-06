/**
 * PROTOTYPE for hosted programs (throwaway). In-memory stubs for hosted programs: profiles, what runs
 * in the current thread, and the simulated agent lock. Nothing here reaches the server.
 */
/* oxlint-disable t3code/no-untranslated-copy -- prototype stub data and dev-only switcher chrome */
import { useLocation } from "@tanstack/react-router";
import { create } from "zustand";

export type PrototypeVariant = "A" | "B" | "C";
export const PROTOTYPE_VARIANTS: readonly PrototypeVariant[] = ["A", "B", "C"];

/** The switcher and every variant stay out of production builds. */
export const PROTOTYPES_ENABLED = import.meta.env.MODE !== "production";

/** `?variant=A|B|C` turns the prototype on for the page it is on. */
export function usePrototypeVariant(): PrototypeVariant | null {
  const searchStr = useLocation({ select: (location) => location.searchStr });
  if (!PROTOTYPES_ENABLED) return null;
  // PROTOTYPE: the choice sticks for the browser session so in-app navigation keeps it;
  // `?variant=off` turns it off again.
  const fromUrl = new URLSearchParams(searchStr).get("variant");
  let value = fromUrl;
  try {
    if (fromUrl === "off") sessionStorage.removeItem("t3-prototype-variant");
    else if (fromUrl !== null) sessionStorage.setItem("t3-prototype-variant", fromUrl);
    else value = sessionStorage.getItem("t3-prototype-variant");
  } catch {}
  return value === "A" || value === "B" || value === "C" ? value : null;
}

export type Unsaved = "yes" | "no" | "unknown";
export type OpenMode = "working-copy" | "direct";
export type ProfileOrigin = "shipped" | "user" | "agent";
export type ProfileIconKey = "box" | "workflow" | "ruler" | "brush" | "music" | "app";

export interface ProfileTest {
  readonly at: string;
  readonly threadTitle: string;
  readonly screenshot: boolean;
}

export interface ProgramProfile {
  readonly id: string;
  readonly name: string;
  readonly icon: ProfileIconKey;
  readonly origin: ProfileOrigin;
  readonly installed: boolean;
  /** Where T3 found it, or the user's own launcher when they overrode it. */
  readonly path: string | null;
  readonly launcherOverride: boolean;
  readonly overriddenFields: readonly string[];
  readonly confirmed: boolean;
  readonly tested: ProfileTest | null;
  readonly setupThreadRunning: boolean;
  readonly defaultOpen: OpenMode;
  readonly projectKind: "file" | "folder" | "none";
  readonly hook: boolean;
  readonly mcp: { readonly name: string; readonly command: string } | null;
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly audio: boolean;
  readonly installInstructions: readonly string[];
  readonly expectedMemoryGb: number;
  readonly expectedGpuGb: number;
  readonly resolution: string;
  readonly sampleFile: string;
  readonly notes?: string;
}

export interface RunningProgram {
  readonly profileId: string;
  readonly file: string;
  readonly master: string | null;
  readonly openMode: OpenMode;
  readonly unsaved: Unsaved;
  readonly allowAgents: boolean;
  readonly memoryGb: number;
  readonly gpuGb: number;
  readonly waitingAtSavePrompt: boolean;
}

export interface PendingOpen {
  readonly profileId: string;
  readonly workingCopy: boolean;
  readonly needRamGb: number;
  readonly freeRamGb: number;
  readonly needGpuGb: number;
  readonly freeGpuGb: number;
}

/** What T3 may hand hosted programs on this stub machine, before anything runs. */
const MEMORY_BUDGET_GB = 9.0;
const GPU_BUDGET_GB = 2.4;

const SHIPPED_PROFILES: ProgramProfile[] = [
  {
    id: "blender",
    name: "Blender",
    icon: "box",
    origin: "shipped",
    installed: true,
    path: "/usr/bin/blender",
    launcherOverride: false,
    overriddenFields: [],
    confirmed: true,
    tested: { at: "2026-12-02T14:03:00Z", threadTitle: "Set up hosted Blender", screenshot: true },
    setupThreadRunning: false,
    defaultOpen: "working-copy",
    projectKind: "file",
    hook: true,
    mcp: { name: "blender-hosted", command: "blender-mcp --port {port} --folder {folder}" },
    argv: ["blender", "--python-use-system-env", "-noaudio", "{file}"],
    env: { BLENDER_USER_SCRIPTS: "{folder}/scripts" },
    audio: false,
    installInstructions: ["sudo pacman -S blender"],
    expectedMemoryGb: 3.4,
    expectedGpuGb: 1.2,
    resolution: "1920 × 1080",
    sampleFile: "scenes/hero.blend",
  },
  {
    id: "touchdesigner",
    name: "TouchDesigner",
    icon: "workflow",
    origin: "shipped",
    installed: true,
    path: "~/.local/bin/touchdesigner-wine",
    launcherOverride: true,
    overriddenFields: ["launcher"],
    confirmed: true,
    tested: { at: "2026-12-04T21:17:00Z", threadTitle: "TouchDesigner spike", screenshot: true },
    setupThreadRunning: false,
    defaultOpen: "direct",
    projectKind: "file",
    hook: false,
    mcp: {
      name: "touchdesigner-hosted",
      command: "td-mcp --port {port} --instance {instanceId}",
    },
    argv: ["~/.local/bin/touchdesigner-wine", "{file}"],
    env: { WINEPREFIX: "~/.wine-td", WINEDEBUG: "-all" },
    audio: true,
    installInstructions: [
      "TouchDesigner has no Linux build. Install it under Wine (TkG 9.0 or newer, X11 driver).",
      "WINEPREFIX=~/.wine-td wine TouchDesigner.2025.32460.exe",
    ],
    expectedMemoryGb: 2.6,
    expectedGpuGb: 1.0,
    resolution: "2560 × 1440",
    sampleFile: "show/main.toe",
  },
  {
    id: "freecad",
    name: "FreeCAD",
    icon: "ruler",
    origin: "shipped",
    installed: true,
    path: "/usr/bin/freecad",
    launcherOverride: false,
    overriddenFields: [],
    confirmed: true,
    tested: null,
    setupThreadRunning: false,
    defaultOpen: "direct",
    projectKind: "file",
    hook: false,
    mcp: null,
    argv: ["freecad", "{file}"],
    env: { FREECAD_USER_TEMP: "{folder}/tmp", TMPDIR: "{folder}/tmp" },
    audio: true,
    installInstructions: ["sudo pacman -S freecad"],
    expectedMemoryGb: 1.1,
    expectedGpuGb: 0.6,
    resolution: "1920 × 1080",
    sampleFile: "parts/bracket.FCStd",
  },
];

const USER_PROFILES: ProgramProfile[] = [
  {
    id: "krita",
    name: "Krita",
    icon: "brush",
    origin: "agent",
    installed: true,
    path: "/usr/bin/krita",
    launcherOverride: false,
    overriddenFields: [],
    confirmed: false,
    tested: { at: "2026-12-05T18:40:00Z", threadTitle: "Create a Krita profile", screenshot: true },
    setupThreadRunning: false,
    defaultOpen: "direct",
    projectKind: "file",
    hook: false,
    mcp: { name: "krita-hosted", command: "uvx krita-mcp --port {port}" },
    argv: ["krita", "--nosplash", "{file}"],
    env: { QT_QPA_PLATFORM: "wayland" },
    audio: true,
    installInstructions: ["sudo pacman -S krita"],
    expectedMemoryGb: 5.2,
    expectedGpuGb: 0.3,
    resolution: "1920 × 1080",
    sampleFile: "art/cover.kra",
    notes: "Agent-made. The agent proposed krita-mcp from PyPI and asked before installing it.",
  },
  {
    id: "ableton",
    name: "Ableton Live",
    icon: "music",
    origin: "user",
    installed: false,
    path: null,
    launcherOverride: false,
    overriddenFields: [],
    confirmed: true,
    tested: null,
    setupThreadRunning: false,
    defaultOpen: "direct",
    projectKind: "folder",
    hook: false,
    mcp: null,
    argv: ["wine", "~/.wine-live/drive_c/ProgramData/Ableton/Live 12/Program/Ableton Live 12.exe"],
    env: { WINEPREFIX: "~/.wine-live" },
    audio: true,
    installInstructions: [
      "Ableton Live has no Linux build. Install it under Wine with WINEPREFIX=~/.wine-live.",
      "Download the Windows installer from your Ableton account, then run:",
      "WINEPREFIX=~/.wine-live wine Ableton_Live_12_Suite_64.exe",
    ],
    expectedMemoryGb: 2.0,
    expectedGpuGb: 0.2,
    resolution: "1920 × 1080",
    sampleFile: "sets/Track 1 Project",
  },
];

const RUNNING: RunningProgram[] = [
  {
    profileId: "blender",
    file: "scenes/hero.wip-1a2b3c4d.blend",
    master: "scenes/hero.blend",
    openMode: "working-copy",
    unsaved: "yes",
    allowAgents: true,
    memoryGb: 3.2,
    gpuGb: 1.1,
    waitingAtSavePrompt: false,
  },
  {
    profileId: "touchdesigner",
    file: "show/main.toe",
    master: null,
    openMode: "direct",
    unsaved: "unknown",
    allowAgents: true,
    memoryGb: 2.4,
    gpuGb: 0.9,
    waitingAtSavePrompt: false,
  },
];

export interface HeldCopyStub {
  readonly id: string;
  readonly profileId: string;
  readonly threadTitle: string;
  readonly master: string;
  readonly sizeMb: number;
  readonly keptUntil: string;
}

interface HostedProgramsPrototypeState {
  enabled: boolean;
  profiles: ProgramProfile[];
  running: RunningProgram[];
  heldCopies: HeldCopyStub[];
  /** Which program the simulated agent call holds. */
  agentWorkingProfileId: string | null;
  /** The right panel shows a prototype tab instead of a real surface. */
  paneActive: boolean;
  /** The program the pane shows; null shows the launcher in variants B and C. */
  activeProfileId: string | null;
  launcherOpen: boolean;
  pendingOpen: PendingOpen | null;
  quitDialogProfileId: string | null;
  createDialogOpen: boolean;
  /** Settings: which profile is selected or expanded. */
  selectedProfileId: string | null;
  /** The last thing that happened, shown in the switcher bar. */
  lastAction: string;
}

export const useHostedProgramsPrototype = create<HostedProgramsPrototypeState>()(() => ({
  enabled: true,
  profiles: [...SHIPPED_PROFILES, ...USER_PROFILES],
  running: RUNNING,
  heldCopies: [
    {
      id: "held-1",
      profileId: "blender",
      threadTitle: "Rig the hero's hands",
      master: "scenes/hero.blend",
      sizeMb: 212,
      keptUntil: "2027-01-02",
    },
  ],
  agentWorkingProfileId: null,
  paneActive: false,
  activeProfileId: "blender",
  launcherOpen: false,
  pendingOpen: null,
  quitDialogProfileId: null,
  createDialogOpen: false,
  selectedProfileId: "krita",
  lastAction: "Ready",
}));

const set = useHostedProgramsPrototype.setState;
const get = useHostedProgramsPrototype.getState;

export function profileById(id: string): ProgramProfile | undefined {
  return get().profiles.find((profile) => profile.id === id);
}

export function freeMemory(running: readonly RunningProgram[]) {
  const ram = running.reduce((sum, program) => sum + program.memoryGb, 0);
  const gpu = running.reduce((sum, program) => sum + program.gpuGb, 0);
  return {
    ramGb: Math.max(0, MEMORY_BUDGET_GB - ram),
    gpuGb: Math.max(0, GPU_BUDGET_GB - gpu),
  };
}

export type ProfileAvailability = "running" | "ready" | "unconfirmed" | "not-installed";

export function availabilityOf(
  profile: ProgramProfile,
  running: readonly RunningProgram[],
): ProfileAvailability {
  if (running.some((program) => program.profileId === profile.id)) return "running";
  if (!profile.installed) return "not-installed";
  if (!profile.confirmed) return "unconfirmed";
  return "ready";
}

export function formatGb(value: number): string {
  return value < 1 ? `${Math.round(value * 1024)} MB` : `${value.toFixed(1)} GB`;
}

function note(lastAction: string) {
  set({ lastAction });
}

function workingCopyPath(file: string): string {
  const dot = file.lastIndexOf(".");
  return dot <= 0 ? `${file}.wip-5e6f7a8b` : `${file.slice(0, dot)}.wip-5e6f7a8b${file.slice(dot)}`;
}

function launch(profile: ProgramProfile, workingCopy: boolean) {
  const program: RunningProgram = {
    profileId: profile.id,
    file: workingCopy ? workingCopyPath(profile.sampleFile) : profile.sampleFile,
    master: workingCopy ? profile.sampleFile : null,
    openMode: workingCopy ? "working-copy" : "direct",
    unsaved: profile.hook ? "no" : "unknown",
    allowAgents: true,
    memoryGb: profile.expectedMemoryGb,
    gpuGb: profile.expectedGpuGb,
    waitingAtSavePrompt: false,
  };
  set((state) => ({
    running: [...state.running, program],
    activeProfileId: profile.id,
    paneActive: true,
    launcherOpen: false,
    pendingOpen: null,
    lastAction: `Opened ${profile.name}${workingCopy ? " as a working copy" : ""}`,
  }));
}

export type OpenOutcome = "opened" | "shown" | "memory-prompt" | "unconfirmed" | "not-installed";

/** As the pane and palette would open a program: refuses unconfirmed, asks when memory is short. */
export function requestOpen(profileId: string, workingCopy?: boolean): OpenOutcome {
  const profile = profileById(profileId);
  if (!profile) return "not-installed";
  const state = get();
  if (!state.enabled) {
    note("Hosted programs are off in Settings");
    return "not-installed";
  }
  if (state.running.some((program) => program.profileId === profileId)) {
    set({ activeProfileId: profileId, paneActive: true, launcherOpen: false });
    note(`${profile.name} is already running in this thread; showing it`);
    return "shown";
  }
  if (!profile.installed) {
    note(`${profile.name} is not installed: Settings → Hosted programs`);
    return "not-installed";
  }
  if (!profile.confirmed) {
    note(`${profile.name} needs your confirmation in Settings before the pane can start it`);
    return "unconfirmed";
  }
  const copy = workingCopy ?? profile.defaultOpen === "working-copy";
  const free = freeMemory(state.running);
  if (profile.expectedMemoryGb > free.ramGb || profile.expectedGpuGb > free.gpuGb) {
    set({
      pendingOpen: {
        profileId,
        workingCopy: copy,
        needRamGb: profile.expectedMemoryGb,
        freeRamGb: free.ramGb,
        needGpuGb: profile.expectedGpuGb,
        freeGpuGb: free.gpuGb,
      },
      lastAction: `Not enough memory for ${profile.name}: asking`,
    });
    return "memory-prompt";
  }
  launch(profile, copy);
  return "opened";
}

export function openAnyway() {
  const pending = get().pendingOpen;
  if (!pending) return;
  const profile = profileById(pending.profileId);
  if (profile) launch(profile, pending.workingCopy);
}

export function cancelOpen() {
  set({ pendingOpen: null, lastAction: "Open cancelled" });
}

function removeRunning(profileId: string, how: string) {
  set((state) => {
    const running = state.running.filter((program) => program.profileId !== profileId);
    return {
      running,
      activeProfileId:
        state.activeProfileId === profileId
          ? (running[0]?.profileId ?? null)
          : state.activeProfileId,
      quitDialogProfileId: null,
      agentWorkingProfileId:
        state.agentWorkingProfileId === profileId ? null : state.agentWorkingProfileId,
      lastAction: how,
    };
  });
}

/**
 * Quit as the map decided: clean programs close; a hooked program asks T3's own dialog; one
 * without a hook gets the close request and shows its own save prompt in the pane.
 */
export function requestQuit(profileId: string) {
  const state = get();
  const program = state.running.find((entry) => entry.profileId === profileId);
  const profile = profileById(profileId);
  if (!program || !profile) return;
  if (state.agentWorkingProfileId === profileId) {
    note(`${profile.name}: agent is working, quit refused until its call ends`);
    return;
  }
  if (program.unsaved === "no") {
    removeRunning(profileId, `Quit ${profile.name}: it closed cleanly`);
    return;
  }
  if (profile.hook) {
    set({ quitDialogProfileId: profileId, lastAction: `Asked to quit ${profile.name}` });
    return;
  }
  updateRunning(profileId, { waitingAtSavePrompt: true });
  note(`${profile.name} is waiting at its own save prompt in the pane`);
}

export function finishQuit(profileId: string, choice: "save" | "discard" | "cancel") {
  const profile = profileById(profileId);
  if (choice === "cancel") {
    set({ quitDialogProfileId: null, lastAction: "Quit cancelled" });
    updateRunning(profileId, { waitingAtSavePrompt: false });
    return;
  }
  removeRunning(
    profileId,
    `Quit ${profile?.name ?? profileId}: ${choice === "save" ? "saved first" : "discarded changes"}`,
  );
}

function updateRunning(profileId: string, patch: Partial<RunningProgram>) {
  set((state) => ({
    running: state.running.map((program) =>
      program.profileId === profileId ? { ...program, ...patch } : program,
    ),
  }));
}

export function setAllowAgents(profileId: string, allowAgents: boolean) {
  updateRunning(profileId, { allowAgents });
  note(
    `${profileById(profileId)?.name}: agents ${allowAgents ? "allowed" : "cut off from its registered MCP and the program tools"}`,
  );
}

/** The switcher's simulation: off → each running program → off. */
export function cycleAgentWorking() {
  const { running, agentWorkingProfileId } = get();
  const order = [null, ...running.map((program) => program.profileId)];
  const next = order[(order.indexOf(agentWorkingProfileId) + 1) % order.length] ?? null;
  set({
    agentWorkingProfileId: next,
    lastAction: next === null ? "Agent call ended" : `${profileById(next)?.name}: agent is working`,
  });
}

/** The switcher's simulation of a program without a hook showing its own save prompt. */
export function toggleSavePrompt() {
  const { running } = get();
  const target =
    running.find((program) => !profileById(program.profileId)?.hook) ?? running[0] ?? null;
  if (!target) return;
  updateRunning(target.profileId, { waitingAtSavePrompt: !target.waitingAtSavePrompt });
  note(
    `${profileById(target.profileId)?.name}: ${target.waitingAtSavePrompt ? "save prompt gone" : "waiting at a save prompt"}`,
  );
}

export function cycleUnsaved(profileId: string) {
  const program = get().running.find((entry) => entry.profileId === profileId);
  if (!program) return;
  const order: Unsaved[] = ["yes", "no", "unknown"];
  const unsaved = order[(order.indexOf(program.unsaved) + 1) % order.length] ?? "unknown";
  updateRunning(profileId, { unsaved });
  note(`${profileById(profileId)?.name}: unsaved ${unsaved}`);
}

export function showPane(profileId: string | null) {
  set({ paneActive: true, activeProfileId: profileId, launcherOpen: profileId === null });
}

export function showLauncher() {
  set({ paneActive: true, launcherOpen: true });
}

export function leavePane() {
  set({ paneActive: false });
}

export function takeScreenshot(profileId: string) {
  note(`Took a fresh screenshot of ${profileById(profileId)?.name} (works during an agent call)`);
}

function updateProfile(id: string, patch: Partial<ProgramProfile>) {
  set((state) => ({
    profiles: state.profiles.map((profile) =>
      profile.id === id ? { ...profile, ...patch } : profile,
    ),
  }));
}

export function confirmProfile(id: string) {
  updateProfile(id, { confirmed: true });
  note(`Confirmed ${profileById(id)?.name}: the pane and palette can start it now`);
}

export function setProfilePath(id: string, path: string) {
  updateProfile(id, { path, installed: path.trim() !== "" });
  note(`${profileById(id)?.name}: path set to ${path}`);
}

export function installWithAgent(id: string) {
  updateProfile(id, { setupThreadRunning: true });
  note(`Started setup thread "Install ${profileById(id)?.name}" (stub)`);
}

export function testProfile(id: string) {
  updateProfile(id, {
    tested: { at: new Date().toISOString(), threadTitle: "Test FreeCAD", screenshot: true },
  });
  note(`T3 test-launched ${profileById(id)?.name}, took a screenshot and closed it (stub)`);
}

export function overrideProfile(id: string) {
  updateProfile(id, { overriddenFields: ["argv"] });
  note(`Editing ${profileById(id)?.name}: changes save as an override of the shipped profile`);
}

export function resetProfile(id: string) {
  updateProfile(id, { overriddenFields: [], launcherOverride: false });
  note(`Reset ${profileById(id)?.name} to the shipped profile`);
}

export function editUserProfile(id: string) {
  const profile = profileById(id);
  if (profile?.origin === "agent" && profile.confirmed) {
    updateProfile(id, { confirmed: false });
    note(`Edited ${profile.name}'s command: it needs confirming again`);
    return;
  }
  note(`Editing ${profile?.name} (stub editor)`);
}

export function deleteProfile(id: string) {
  const name = profileById(id)?.name;
  set((state) => ({
    profiles: state.profiles.filter((profile) => profile.id !== id),
    selectedProfileId: state.selectedProfileId === id ? null : state.selectedProfileId,
    lastAction: `Deleted ${name}`,
  }));
}

export function createWithAgent(name: string, notes: string) {
  const id = name.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "program";
  const profile: ProgramProfile = {
    id,
    name,
    icon: "app",
    origin: "agent",
    installed: true,
    path: null,
    launcherOverride: false,
    overriddenFields: [],
    confirmed: false,
    tested: null,
    setupThreadRunning: true,
    defaultOpen: "direct",
    projectKind: "file",
    hook: false,
    mcp: null,
    argv: [id, "{file}"],
    env: {},
    audio: true,
    installInstructions: [],
    expectedMemoryGb: 1.0,
    expectedGpuGb: 0.2,
    resolution: "1920 × 1080",
    sampleFile: "untitled",
    notes,
  };
  set((state) => ({
    profiles: [...state.profiles, profile],
    selectedProfileId: id,
    createDialogOpen: false,
    lastAction: `Started setup thread "Create a ${name} profile" (stub)`,
  }));
}

export function setCreateDialogOpen(open: boolean) {
  set({ createDialogOpen: open });
}

export function selectProfile(id: string | null) {
  set({ selectedProfileId: id });
}

export function setEnabled(enabled: boolean) {
  set({ enabled, lastAction: `Hosted programs ${enabled ? "on" : "off"}` });
}

export function deleteHeldCopy(id: string) {
  set((state) => ({
    heldCopies: state.heldCopies.filter((copy) => copy.id !== id),
    lastAction: "Deleted a held working copy",
  }));
}

export function noteAction(text: string) {
  note(text);
}
