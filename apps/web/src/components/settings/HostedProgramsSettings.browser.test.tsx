import "../../index.css";

import { RegistryProvider } from "@effect/atom-react";
import {
  EnvironmentId,
  type HostedBlenderHeldList,
  type HostedBlenderRunningList,
  type HostedBlenderSetupState,
  type HostedProgramListing,
  type HostedProgramMemoryReport,
  type HostedProgramProfile,
  HostedProgramProfileRevision,
  ThreadId,
} from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { AppRouteModal } from "../AppRouteModal";

const BLENDER: HostedProgramProfile = {
  schemaVersion: 1,
  id: "blender",
  name: "Blender",
  icon: "box",
  origin: "shipped",
  find: ["blender"],
  minVersion: "4.5",
  launch: {
    command: ["blender", "--online-mode", "-noaudio", "{file}"],
    display: "wayland",
    audio: false,
    sessionBus: "user",
  },
  window: { titleMatch: "3D Viewport", fullscreen: "onAppear", hideFirstWindow: true },
  project: {
    kind: "file",
    extensions: [".blend"],
    defaultOpen: "workingCopy",
    workingCopyName: "{stem}.wip-{tag}.blend",
  },
  recovery: {
    files: [{ name: "quit.blend" }],
    note: "Blender writes quit.blend as it quits and autosaves every few minutes.",
  },
  hook: {
    plugin: { arguments: ["--python", "{plugin}"] },
    supports: ["state", "save", "quit", "reload", "restore", "agentAccess"],
    extension: "blender",
  },
  mcp: {
    command: ["blender-mcp"],
    env: { BLENDER_MCP_HOST: "localhost", BLENDER_MCP_PORT: "{port}" },
    readOnlyTools: [],
    portStaysOpenWarning: false,
  },
};

// What the server's launchPreview says Blender runs (BlenderLaunch.test.ts holds it to the launch).
const LISTING: HostedProgramListing = {
  profile: BLENDER,
  launch: {
    command: [
      { parts: [{ value: "program" }] },
      { parts: ["--online-mode"] },
      { parts: ["-noaudio"] },
      { parts: ["--disable-autoexec"], when: "embeddedScriptsOff" },
      { parts: [{ value: "file" }] },
      { parts: ["--python"] },
      { parts: [{ value: "plugin" }] },
      { parts: ["--"] },
      { parts: ["--t3-control"] },
      { parts: [{ value: "controlSocket" }] },
      { parts: ["--t3-mcp-port"] },
      { parts: [{ value: "mcpPort" }] },
      { parts: ["--t3-revision"] },
      { parts: [{ value: "revision" }] },
      { parts: ["--t3-recover"], when: "recovering" },
      { parts: [{ value: "recoveryCopy" }], when: "recovering" },
      { parts: ["--t3-mcp-listen"], when: "agentListening" },
      { parts: ["--t3-timeline"], when: "timelineShown" },
      { parts: ["--t3-mcp-snapshot"], when: "mcpSnapshot" },
      { parts: [{ value: "mcpSnapshot" }], when: "mcpSnapshot" },
    ],
    env: [
      { name: "XDG_RUNTIME_DIR", parts: [{ value: "privateRuntime" }] },
      { name: "TMPDIR", parts: [{ value: "privateTemp" }] },
      { name: "BLENDER_USER_RESOURCES", parts: [{ value: "userResources" }] },
      { name: "WAYLAND_DISPLAY", parts: [{ value: "waylandDisplay" }] },
      { name: "LABWC_UPDATE_ACTIVATION_ENV", parts: ["0"] },
    ],
  },
  // What the server's mcpPreview says a session runs, once setup resolved blender-mcp.
  mcp: {
    command: [{ parts: ["/home/me/.local/bin/blender-mcp"] }],
    env: [
      { name: "BLENDER_MCP_HOST", parts: ["localhost"] },
      { name: "BLENDER_MCP_PORT", parts: [{ value: "mcpPort" }] },
      { name: "BLENDER_PATH", parts: ["/opt/blender/blender"] },
      { name: "TMPDIR", parts: [{ value: "mcpTemp" }] },
    ],
    resolved: true,
  },
};

const state = vi.hoisted(() => ({
  held: [] as HostedBlenderHeldList,
  running: [] as HostedBlenderRunningList,
  profiles: null as ReadonlyArray<HostedProgramListing> | null,
  profilesError: null as string | null,
  memory: null as HostedProgramMemoryReport | null,
  refreshProfiles: vi.fn(),
  setup: null as HostedBlenderSetupState | null,
  settings: {} as Record<string, unknown>,
  capabilities: {} as Record<string, boolean>,
  commands: [] as Array<{ readonly label: string; readonly value: unknown }>,
  /** What the server previews a draft as. */
  previewed: null as HostedProgramListing | null,
  patches: [] as Array<unknown>,
  // Settings write plus terminal operate, and terminal operate: what the session holds.
  canChangeProfiles: true,
  canConfirmProfiles: true,
  // Orchestration operate: starting setup threads.
  canStartSetup: true,
  /** The screenshot the server kept with a tested mark. */
  testScreenshot: null as { readonly mimeType: "image/png"; readonly data: string } | null,
  // Told when `held` changes, as the server's list would tell the page.
  listeners: new Set<() => void>(),
}));

vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({
    environment: {
      environmentId: EnvironmentId.make("environment-1"),
      connection: { phase: "connected" },
      serverConfig: { environment: { capabilities: state.capabilities } },
    },
  })) as never,
}));
vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() => ({ ...DEFAULT_UNIFIED_SETTINGS, ...state.settings })) as never,
  useUpdateScopedSettings: (() => (patch: unknown) => {
    state.patches.push(patch);
  }) as never,
}));
vi.mock(import("~/state/hostedBlender"), async (original) => {
  const actual = await original();
  const { useSyncExternalStore } = await import("react");
  return {
    ...actual,
    useHeldWorkingCopies: (() =>
      useSyncExternalStore(
        (listener) => {
          state.listeners.add(listener);
          return () => state.listeners.delete(listener);
        },
        () => state.held,
      )) as never,
    useRunningHostedBlenders: (() => state.running) as never,
    useHostedProgramMemory: (() => state.memory) as never,
    useHostedProgramTestScreenshot: ((_environmentId: unknown, profile: unknown) =>
      profile === null ? undefined : state.testScreenshot) as never,
    useHostedProgramProfiles: (() => ({
      listings: state.profiles,
      error: state.profilesError,
      refresh: state.refreshProfiles,
    })) as never,
    // Watching never starts a check, so any environment asked gets the cached result.
    useHostedBlenderSetupState: ((environmentId: unknown) =>
      environmentId === null ? null : state.setup) as never,
    hostedBlenderEnvironment: {
      ...actual.hostedBlenderEnvironment,
      deleteHeld: {
        ...actual.hostedBlenderEnvironment.deleteHeld,
        permissionAtom: () => Atom.make(true),
      },
      saveProfile: {
        ...actual.hostedBlenderEnvironment.saveProfile,
        permissionAtom: () => Atom.make(state.canChangeProfiles),
      },
      confirmProfile: {
        ...actual.hostedBlenderEnvironment.confirmProfile,
        permissionAtom: () => Atom.make(state.canConfirmProfiles),
      },
      createWithAgent: {
        ...actual.hostedBlenderEnvironment.createWithAgent,
        permissionAtom: () => Atom.make(state.canStartSetup),
      },
      installProgramWithAgent: {
        ...actual.hostedBlenderEnvironment.installProgramWithAgent,
        permissionAtom: () => Atom.make(state.canStartSetup),
      },
      quit: {
        ...actual.hostedBlenderEnvironment.quit,
        permissionAtom: () => Atom.make(true),
      },
    } as never,
  };
});
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { readonly label: string }) => async (value: unknown) => {
    state.commands.push({ label: command.label, value });
    return {
      _tag: "Success",
      value: command.label.endsWith(":preview-profile")
        ? state.previewed
        : command.label.endsWith("-with-agent")
          ? { threadId: "thread-setup" }
          : undefined,
    };
  }) as never,
}));

import { Route as SettingsRoute } from "../../routes/_chat.settings";
import { HostedProgramsSettingsPanel } from "./HostedProgramsSettings";

const hostingBlender = (settings: Record<string, unknown> = {}) => {
  state.capabilities = { hostedPrograms: true };
  state.commands = [];
  state.previewed = null;
  state.patches = [];
  state.canChangeProfiles = true;
  state.canConfirmProfiles = true;
  state.canStartSetup = true;
  state.testScreenshot = null;
  state.profiles = [LISTING];
  state.profilesError = null;
  state.held = [];
  state.running = [];
  state.memory = null;
  state.setup = {
    result: {
      status: "checked",
      ready: true,
      checks: [{ item: "blender", status: "ok", found: "5.0.1", path: "/opt/blender/blender" }],
      distro: "Arch Linux",
      packageManager: "pacman",
      capture: "wlr-screencopy",
      commands: [],
      checkedAt: 0,
    },
    checking: false,
    installThreadId: null,
  };
  state.settings = {
    hostedPrograms: {
      enabled: true,
      programs: { blender: { allowAgents: false, mcpPath: "" } },
      extensions: { blender: { timeline: true } },
    },
    ...settings,
  };
};

const drawer = () => page.getByRole("dialog", { name: "Blender" });
const drawerFact = (text: string) => drawer().getByText(text, { exact: true });

describe("Settings › Hosted programs", () => {
  it("sends old Blender settings links, desktop's included, to Hosted programs", async () => {
    const root = createRootRoute();
    const settings = createRoute({
      getParentRoute: () => root,
      path: "settings",
      beforeLoad: (context) => SettingsRoute.options.beforeLoad?.(context as never),
    });
    const router = createRouter({
      routeTree: root.addChildren([
        settings.addChildren([
          createRoute({ getParentRoute: () => settings, path: "blender" }),
          createRoute({ getParentRoute: () => settings, path: "hosted-programs" }),
        ]),
      ]),
      history: createMemoryHistory({ initialEntries: ["/settings/blender"] }),
    });
    await router.load();
    expect(router.state.location.pathname).toBe("/settings/hosted-programs");
    // The pane's "Open Blender settings" names its machine; a row's anchor still finds it.
    await router.navigate({
      to: "/settings/blender" as never,
      search: { machine: "environment-1" } as never,
      hash: "held-working-copies",
    });
    expect(router.state.location.pathname).toBe("/settings/hosted-programs");
    expect(router.state.location.search).toEqual({ machine: "environment-1" });
    expect(router.state.location.hash).toBe("held-working-copies");
  });

  it("quits another program's master by its own profile and the master's key", async () => {
    hostingBlender();
    state.commands = [];
    const master = "master:/home/user/acme/app/drawings/part.fcad";
    state.running = [
      {
        threadId: ThreadId.make("thread-a"),
        status: "running",
        relativePath: "drawings/part.fcad",
        memoryBytes: null,
        dirty: false,
        master,
        program: { id: "fakecad", name: "FakeCAD" },
      },
    ];
    await using screen = await render(<HostedProgramsSettingsPanel />);
    await screen.getByRole("button", { name: /Running programs/ }).click();
    await expect.element(screen.getByText("FakeCAD · drawings/part.fcad")).toBeVisible();
    await screen.getByRole("button", { name: "Quit", exact: true }).click();
    await vi.waitFor(() =>
      expect(state.commands.filter((command) => command.label.endsWith(":quit"))).toEqual([
        expect.objectContaining({
          value: expect.objectContaining({
            input: {
              threadId: "thread-a",
              save: false,
              profile: "fakecad",
              role: "master",
              master,
            },
          }),
        }),
      ]),
    );
  });

  it("asks before quitting a program whose hook saves but doesn't quit, and saves when asked", async () => {
    hostingBlender();
    state.commands = [];
    state.running = [
      {
        threadId: ThreadId.make("thread-a"),
        status: "running",
        relativePath: "drawings/part.fcad",
        memoryBytes: null,
        dirty: true,
        program: { id: "fakecad", name: "FakeCAD", hook: ["save"] },
      },
    ];
    const quits = () => state.commands.filter((command) => command.label.endsWith(":quit"));
    await using screen = await render(<HostedProgramsSettingsPanel />);
    await screen.getByRole("button", { name: /Running programs/ }).click();
    await screen.getByRole("button", { name: "Quit", exact: true }).click();
    // Its own prompt answers a close, so the dialog offers a save first or a plain Quit.
    await expect.element(screen.getByRole("button", { name: "Save and quit" })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Quit without saving" }))
      .not.toBeInTheDocument();
    expect(quits()).toEqual([]);
    await screen.getByRole("button", { name: "Save and quit" }).click();
    await vi.waitFor(() =>
      expect(quits()).toEqual([
        expect.objectContaining({
          value: expect.objectContaining({
            input: { threadId: "thread-a", save: true, profile: "fakecad" },
          }),
        }),
      ]),
    );
  });

  it("lists Blender from the server's profile, with what is known of it and nothing invented", async () => {
    hostingBlender();
    state.running = [
      {
        threadId: ThreadId.make("thread-a"),
        status: "running",
        relativePath: "models/hero.wip-3c4d5e6f.blend",
        memoryBytes: 2 * 1024 ** 3,
        dirty: false,
      },
    ];
    await using screen = await render(<HostedProgramsSettingsPanel />);
    const row = screen.getByRole("row").filter({ hasText: "Blender" });
    await expect.element(row).toMatchTextContent("Shipped");
    const cells = row.getByRole("cell");
    // Program, Installed, Confirmed, Tested, Agents, Memory.
    await expect.element(cells.nth(1)).toHaveTextContent("Yes");
    await expect.element(cells.nth(2)).toHaveTextContent("Yes");
    await expect.element(cells.nth(3)).toHaveTextContent("Not yet");
    // Allow agents is off: the MCP is named, and marked off.
    await expect.element(cells.nth(4)).toHaveTextContent("blender-hostedOff");
    await expect.element(cells.nth(5)).toHaveTextContent("2.00 GB");
  });

  it("shows each program's memory and GPU use, its learned budget, and which GPUs it can't read", async () => {
    hostingBlender();
    state.running = [
      {
        threadId: ThreadId.make("thread-a"),
        status: "running",
        relativePath: "models/hero.wip-3c4d5e6f.blend",
        memoryBytes: 2 * 1024 ** 3,
        gpuMemoryBytes: 512 * 1024 ** 2,
        dirty: false,
      },
    ];
    state.memory = {
      budgets: true,
      gpus: [
        {
          name: "NVIDIA GeForce RTX 4090",
          driver: "nvidia",
          source: "nvidiaSmi",
          integrated: false,
          totalBytes: 24 * 1024 ** 3,
          usedBytes: 6 * 1024 ** 3,
        },
        { name: "Intel GPU (card1)", driver: "i915", source: "drmFdinfo", integrated: true },
        {
          name: "AMD GPU (card3)",
          driver: "amdgpu",
          source: "drmFdinfo",
          integrated: true,
          note: "integratedByVramSize",
        },
        {
          name: "card2 (nouveau)",
          driver: "nouveau",
          integrated: false,
          unreadable: "driverUnsupported",
        },
      ],
      profiles: [
        {
          profile: "blender",
          memoryBytes: 3 * 1024 ** 3,
          gpuMemoryBytes: 1024 ** 3,
          measured: true,
        },
      ],
    };
    {
      await using screen = await render(<HostedProgramsSettingsPanel />);
      const row = screen.getByRole("row").filter({ hasText: "Blender" });
      await expect.element(row.getByRole("cell").nth(5)).toHaveTextContent("2.00 GB · GPU 512 MB");
      await expect.element(screen.getByText("NVIDIA (nvidia-smi)")).toBeVisible();
      // Each running program's own use, GPU beside RAM.
      await screen.getByRole("button", { name: "Running programs (1)" }).click();
      await expect
        .element(
          screen.getByText("Blender · models/hero.wip-3c4d5e6f.blend · 2.00 GB · GPU 512 MB"),
        )
        .toBeVisible();
      await expect
        .element(screen.getByText(/one with under 2 GB of its own memory counts as integrated/))
        .toBeVisible();
      await expect.element(screen.getByText("6.00 GB of 24.0 GB used")).toBeVisible();
      await expect
        .element(screen.getByText("Integrated: its memory is system memory, counted there").first())
        .toBeVisible();
      await expect
        .element(screen.getByText("Can't be read: only system memory counts"))
        .toBeVisible();
      await expect
        .element(
          screen.getByText("T3 Code can't read nouveau's memory, so only system memory counts."),
        )
        .toBeVisible();
    }
    // Quit, it shows the budget learned from its runs, here and in its details.
    state.running = [];
    await using screen = await render(<HostedProgramsSettingsPanel />);
    const row = screen.getByRole("row").filter({ hasText: "Blender" });
    await expect.element(row.getByRole("cell").nth(5)).toHaveTextContent("~3.00 GB");
    await row.getByRole("button", { name: "Blender" }).click();
    await expect.element(drawerFact("Budgets 3.00 GB of RAM, learned from its runs")).toBeVisible();
    await expect
      .element(drawerFact("Budgets 1.00 GB of GPU memory, learned from its runs"))
      .toBeVisible();
  });

  it("says plainly what it can't know yet: a server that wasn't checked, and one too old to list profiles", async () => {
    hostingBlender();
    state.setup = { result: null, checking: false, installThreadId: null };
    await using screen = await render(<HostedProgramsSettingsPanel />);
    const cells = screen.getByRole("row").filter({ hasText: "Blender" }).getByRole("cell");
    await expect.element(cells.nth(1)).toHaveTextContent("Not checked");
    // No expected memory in the profile and nothing running: nothing to show.
    await expect.element(cells.nth(5)).toHaveTextContent("Not measured");
    await screen.unmount();

    state.capabilities = {};
    state.profiles = null;
    await using older = await render(<HostedProgramsSettingsPanel />);
    await expect
      .element(older.getByText("Update T3 Code on this server to see its program profiles."))
      .toBeInTheDocument();
  });

  it("keeps showing the last setup check while hosting is off", async () => {
    hostingBlender({
      hostedPrograms: {
        enabled: false,
        programs: { blender: { allowAgents: false, mcpPath: "" } },
        extensions: { blender: { timeline: true } },
      },
    });
    await using screen = await render(<HostedProgramsSettingsPanel />);
    const cells = screen.getByRole("row").filter({ hasText: "Blender" }).getByRole("cell");
    await expect.element(cells.nth(1)).toHaveTextContent("Yes");
  });

  it("says when a session's MCP isn't resolved yet", async () => {
    hostingBlender();
    state.setup = { result: null, checking: false, installThreadId: null };
    state.profiles = [
      {
        ...LISTING,
        mcp: {
          command: [{ parts: [{ value: "mcpProgram" }] }],
          env: [{ name: "BLENDER_PATH", parts: [{ value: "program" }] }],
          resolved: false,
        },
      },
    ];
    await using _screen = await render(<HostedProgramsSettingsPanel />);
    await page.getByRole("button", { name: "Blender" }).click();
    await expect
      .element(
        drawerFact(
          "Not checked yet: sessions run the blender-mcp setup finds once it has checked.",
        ),
      )
      .toBeInTheDocument();
    await expect
      .element(drawerFact("‹mcp-program› the MCP server T3 Code's setup check finds"))
      .toBeInTheDocument();
  });

  it("says why sessions get no MCP: hosting off, or a check that found it unusable", async () => {
    const unresolved: HostedProgramListing = {
      ...LISTING,
      mcp: {
        command: [{ parts: [{ value: "mcpProgram" }] }],
        env: [{ name: "BLENDER_PATH", parts: [{ value: "program" }] }],
        resolved: false,
      },
    };
    const withMcpCheck = (status: "missing" | "unrecognized" | "failed") => {
      const result = state.setup!.result!;
      if (result.status !== "checked") throw new Error("fixture");
      state.setup = {
        ...state.setup!,
        result: {
          ...result,
          ready: false,
          checks: [...result.checks, { item: "blenderMcp", status }],
        },
      };
    };
    const shows = async (text: string) => {
      await using _screen = await render(<HostedProgramsSettingsPanel />);
      await page.getByRole("button", { name: "Blender" }).click();
      await expect.element(drawerFact(text)).toBeInTheDocument();
    };

    hostingBlender({
      hostedPrograms: {
        enabled: false,
        programs: { blender: { allowAgents: false, mcpPath: "" } },
        extensions: { blender: { timeline: true } },
      },
    });
    state.profiles = [unresolved];
    await shows("Hosted programs are off, so sessions get no blender-mcp.");
    // Off after a good check: the listing still names the resolved blender-mcp, but no session gets it.
    state.profiles = [LISTING];
    await shows("Hosted programs are off, so sessions get no blender-mcp.");

    for (const [status, reason] of [
      // A wrong or non-executable path set in Settings is "missing" too.
      ["missing", "Checked: setup couldn't find an executable blender-mcp, so sessions get none."],
      [
        "unrecognized",
        "Checked: sessions get no blender-mcp, because the one found isn't Blender Lab's.",
      ],
      [
        "failed",
        "Checked: sessions get no blender-mcp, because it didn't answer when T3 Code started it.",
      ],
    ] as const) {
      hostingBlender();
      state.profiles = [unresolved];
      withMcpCheck(status);
      await shows(reason);
    }
  });

  it("shows a shipped profile's copy in the person's language, and an agent's profile's as written", async () => {
    hostingBlender();
    await using german = await render(<HostedProgramsSettingsPanel />, { locale: "de" });
    await page.getByRole("button", { name: "Blender" }).click();
    await expect
      .element(drawer().getByText("Blender schreibt beim Beenden quit.blend", { exact: false }))
      .toBeInTheDocument();
    await german.unmount();

    state.profiles = [
      {
        ...LISTING,
        profile: {
          ...BLENDER,
          id: "krita",
          name: "Krita",
          origin: "agent",
          recovery: { files: [], note: "Krita keeps autosaves in its own folder." },
        },
      },
    ];
    await using _agentMade = await render(<HostedProgramsSettingsPanel />);
    await page.getByRole("button", { name: "Krita" }).click();
    await expect
      .element(
        page
          .getByRole("dialog", { name: "Krita" })
          .getByText("Krita keeps autosaves in its own folder."),
      )
      .toBeInTheDocument();
  });

  it("says when the server's profiles couldn't load, and tries again", async () => {
    hostingBlender();
    state.profiles = null;
    state.profilesError = "The environment request failed.";
    state.refreshProfiles.mockClear();
    await using screen = await render(<HostedProgramsSettingsPanel />);
    await expect
      .element(screen.getByText("Couldn't load this server's program profiles"))
      .toBeInTheDocument();
    await screen.getByRole("button", { name: "Retry" }).click();
    expect(state.refreshProfiles).toHaveBeenCalledOnce();
  });

  it("says what Allow agents cuts off, and what stays open without a hook", async () => {
    hostingBlender();
    const { hook: _hook, ...hookless } = BLENDER;
    const fakecad: HostedProgramListing = {
      profile: {
        ...hookless,
        id: "fakecad",
        name: "FakeCAD",
        origin: "user",
        confirmed: {
          at: "2026-12-01T00:00:00.000Z",
          revision: HostedProgramProfileRevision.make("rev-fakecad"),
        },
        mcp: {
          command: ["fakecad-mcp", "--port={port}"],
          readOnlyTools: ["inspect"],
          portStaysOpenWarning: true,
        },
      },
      launch: LISTING.launch,
      confirmed: true,
    };
    state.profiles = [LISTING, fakecad];
    await using _screen = await render(<HostedProgramsSettingsPanel />);
    await page.getByRole("button", { name: "Blender" }).click();
    await expect
      .element(drawer().getByText("Its plugin also stops listening for agents", { exact: false }))
      .toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await page.getByRole("button", { name: "FakeCAD" }).click();
    const fakecadDrawer = page.getByRole("dialog", { name: "FakeCAD" });
    for (const text of [
      "fakecad-hosted",
      "The program's own port stays open while it runs",
      "Other accounts on this computer could reach that port too.",
    ]) {
      await expect.element(fakecadDrawer.getByText(text, { exact: false })).toBeInTheDocument();
    }
  });

  it("opens a row's details above the Settings dialog, with exactly what runs", async () => {
    hostingBlender();
    await using screen = await render(
      <RegistryProvider>
        <AppRouteModal label="Settings">
          <HostedProgramsSettingsPanel />
        </AppRouteModal>
      </RegistryProvider>,
      { router: "/settings/hosted-programs" },
    );
    await page.getByRole("button", { name: "Blender" }).click();
    await expect.element(drawer()).toBeVisible();

    // The drawer is on top: the point at its middle is the drawer's, not Settings'.
    const popup = drawer().element();
    const box = popup.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    expect(popup.contains(hit), "the drawer is under the Settings dialog").toBe(true);

    // In its header as a status, and in its Tested line with what T3 marks it by.
    expect(drawer().getByText("Not tested yet", { exact: true }).elements()).toHaveLength(1);
    await expect
      .element(
        drawerFact(
          "Not tested yet. T3 Code marks it tested once a launch of this version shows the window its profile names and answers a close.",
        ),
      )
      .toBeInTheDocument();
    await expect.element(drawerFact("Found at /opt/blender/blender.")).toBeInTheDocument();

    // The command as the helper runs it, values only a launch knows named and explained.
    const command = popup.querySelector("code")!;
    expect(command.textContent).toBe(
      "‹program› --online-mode -noaudio --disable-autoexec ‹file› --python ‹plugin› -- " +
        "--t3-control ‹control-socket› --t3-mcp-port ‹mcp-port› --t3-revision ‹revision› " +
        "--t3-recover ‹recovery-copy› --t3-mcp-listen --t3-timeline --t3-mcp-snapshot ‹mcp-snapshot›",
    );
    // It wraps between arguments, never inside one.
    for (const arg of command.querySelectorAll(":scope > span > span")) {
      expect(getComputedStyle(arg).whiteSpace, arg.textContent ?? "").toBe("nowrap");
    }
    await expect
      .element(drawerFact("‹program› /opt/blender/blender, where T3 Code found Blender"))
      .toBeInTheDocument();
    await expect
      .element(
        drawerFact(
          "Added except for a thread's own working copy in Full access outside Plan mode: --disable-autoexec",
        ),
      )
      .toBeInTheDocument();
    await expect
      .element(
        drawerFact(
          "Added to a working copy an agent opened, while its thread's session holds the MCP and agents are allowed, and to a master while agents are allowed: --t3-mcp-listen",
        ),
      )
      .toBeInTheDocument();
    await expect
      .element(
        drawerFact(
          "Added when T3 Code could copy the Blender MCP add-on for this launch: --t3-mcp-snapshot ‹mcp-snapshot›",
        ),
      )
      .toBeInTheDocument();
    await expect
      .element(drawerFact("Added when restoring a recovery copy: --t3-recover ‹recovery-copy›"))
      .toBeInTheDocument();
    await expect.element(drawerFact("TMPDIR=‹private-temp›")).toBeInTheDocument();
    await expect
      .element(drawerFact("‹private-temp› a private temporary folder for this launch"))
      .toBeInTheDocument();
    // The MCP a session runs: the blender-mcp setup resolved, with its own variables.
    await expect.element(drawerFact("/home/me/.local/bin/blender-mcp")).toBeInTheDocument();
    await expect.element(drawerFact("BLENDER_MCP_PORT=‹mcp-port›")).toBeInTheDocument();
    await expect.element(drawerFact("BLENDER_PATH=/opt/blender/blender")).toBeInTheDocument();
    await expect.element(drawerFact("TMPDIR=‹mcp-temp›")).toBeInTheDocument();
    await expect
      .element(drawerFact("‹mcp-temp› a private temporary folder for the MCP server"))
      .toBeInTheDocument();
    // Audio off still says what that means for the microphone.
    await expect
      .element(
        drawerFact(
          "Off. T3 Code doesn't pass your PipeWire or PulseAudio sockets to it, so it gets neither your sound nor your microphone through them. A profile with audio on gets both.",
        ),
      )
      .toBeInTheDocument();
    await expect.element(drawer().getByText("A working copy of the file")).toBeInTheDocument();
    await expect.element(drawer().getByText("From its control hook")).toBeInTheDocument();
    await expect
      .element(drawer().getByText("Blender writes quit.blend", { exact: false }))
      .toBeInTheDocument();
    await expect.element(drawer().getByText("Not measured yet")).toBeInTheDocument();

    // Escape closes the drawer, not Settings under it.
    await userEvent.keyboard("{Escape}");
    await expect.element(drawer()).not.toBeInTheDocument();
    await expect.element(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
    void screen;
  });

  const FAKECAD: HostedProgramProfile = {
    schemaVersion: 1,
    id: "fakecad",
    name: "FakeCAD",
    origin: "agent",
    find: ["fakecad"],
    launch: {
      command: ["fakecad", "{file}"],
      display: "wayland",
      audio: false,
      sessionBus: "user",
    },
    window: { fullscreen: "afterAppear", hideFirstWindow: false },
    project: { kind: "file", extensions: [".fcad"], defaultOpen: "direct" },
    recovery: { files: [], note: "FakeCAD keeps no autosave." },
  };
  // What the server's preview says a profile without Blender's extension runs.
  const FAKECAD_LISTING: HostedProgramListing = {
    profile: FAKECAD,
    launch: {
      command: [{ parts: [{ value: "program" }] }, { parts: [{ value: "file" }] }],
      env: [
        { name: "T3_PROGRAM_PROFILE", parts: ["fakecad"] },
        { name: "TMPDIR", parts: [{ value: "privateTemp" }] },
      ],
    },
    revision: HostedProgramProfileRevision.make("rev-1"),
    confirmed: false,
    program: "/usr/bin/fakecad",
  };
  const fakecadDrawer = () => page.getByRole("dialog", { name: "FakeCAD" });
  const openSettings = () =>
    render(
      <RegistryProvider>
        <AppRouteModal label="Settings">
          <HostedProgramsSettingsPanel />
        </AppRouteModal>
      </RegistryProvider>,
      { router: "/settings/hosted-programs" },
    );
  const sent = (label: string) =>
    state.commands.filter(
      (command) => command.label === `environment-data:hosted-program:${label}`,
    );

  it("confirms an agent's profile from its drawer, beside exactly what it runs", async () => {
    hostingBlender();
    state.profiles = [LISTING, FAKECAD_LISTING];
    await using screen = await openSettings();
    const row = screen.getByRole("row").filter({ hasText: "FakeCAD" });
    await expect.element(row).toMatchTextContent("Review");
    await page.getByRole("button", { name: "FakeCAD" }).click();
    await expect.element(fakecadDrawer()).toBeVisible();
    await expect
      .element(fakecadDrawer().getByText("Review what this profile runs"))
      .toBeInTheDocument();
    // What it finds on this server, then the launch preview itself.
    await expect
      .element(
        fakecadDrawer()
          .getByText("Looks for fakecad. On this server that is /usr/bin/fakecad.")
          .first(),
      )
      .toBeInTheDocument();
    await expect
      .element(fakecadDrawer().getByText("‹program› ‹file›", { exact: true }))
      .toBeInTheDocument();
    await expect
      .element(fakecadDrawer().getByText("T3_PROGRAM_PROFILE=fakecad", { exact: true }))
      .toBeInTheDocument();
    await fakecadDrawer().getByRole("button", { name: "Confirm" }).click();
    expect(sent("confirm-profile")).toEqual([
      {
        label: "environment-data:hosted-program:confirm-profile",
        value: {
          environmentId: "environment-1",
          input: { profile: "fakecad", revision: "rev-1", program: "/usr/bin/fakecad" },
        },
      },
    ]);
    expect(state.refreshProfiles).toHaveBeenCalled();
  });

  it("offers a narrower session no way to confirm or change a profile, and says why", async () => {
    hostingBlender();
    state.profiles = [LISTING, FAKECAD_LISTING];
    state.canChangeProfiles = false;
    state.canConfirmProfiles = false;
    await using screen = await openSettings();
    await page.getByRole("button", { name: "FakeCAD" }).click();
    await expect
      .element(fakecadDrawer().getByText("Confirming needs terminal access on this server."))
      .toBeInTheDocument();
    await expect
      .element(
        fakecadDrawer().getByText(
          "Changing profiles needs settings and terminal access on this server.",
        ),
      )
      .toBeInTheDocument();
    for (const name of ["Confirm", "Edit", "Delete"]) {
      await expect.element(fakecadDrawer().getByRole("button", { name })).not.toBeInTheDocument();
    }
    void screen;
  });

  it("says a confirmed profile changed since, when it or the program it finds did", async () => {
    hostingBlender();
    state.profiles = [
      LISTING,
      {
        ...FAKECAD_LISTING,
        program: "/home/user/.local/bin/fakecad",
        changedSinceConfirmed: true,
      },
    ];
    await using screen = await openSettings();
    await page.getByRole("button", { name: "FakeCAD" }).click();
    await expect
      .element(fakecadDrawer().getByText("Changed since you confirmed it"))
      .toBeInTheDocument();
    await fakecadDrawer().getByRole("button", { name: "Confirm" }).click();
    expect(sent("confirm-profile").map((command) => command.value)).toEqual([
      {
        environmentId: "environment-1",
        input: {
          profile: "fakecad",
          revision: "rev-1",
          program: "/home/user/.local/bin/fakecad",
        },
      },
    ]);
    void screen;
  });

  it("starts Create with agent from its form, with the program's name and the person's notes", async () => {
    hostingBlender();
    await using screen = await openSettings();
    await page.getByRole("button", { name: "Create with agent" }).click();
    const form = page.getByRole("dialog", { name: "Create with agent" });
    await expect.element(form).toBeVisible();
    const start = form.getByRole("button", { name: "Start setup thread" });
    // Nothing to start without a program's name.
    await expect.element(start).toBeDisabled();
    await form.getByLabelText("Program").fill("  Krita ");
    await form.getByLabelText("Notes for the agent").fill("The Flatpak, please.");
    await start.click();
    expect(sent("create-with-agent").map((command) => command.value)).toEqual([
      { environmentId: "environment-1", input: { name: "Krita", notes: "The Flatpak, please." } },
    ]);
    void screen;
  });

  it("offers Install with agent for a program that isn't here, and reopens its setup thread", async () => {
    hostingBlender();
    const { program: _found, ...missing } = FAKECAD_LISTING;
    state.profiles = [LISTING, missing];
    await using screen = await openSettings();
    await expect
      .element(screen.getByRole("row").filter({ hasText: "FakeCAD" }))
      .toMatchTextContent(/No/);
    await page.getByRole("button", { name: "FakeCAD" }).click();
    await fakecadDrawer().getByRole("button", { name: "Install with agent" }).click();
    expect(sent("install-with-agent").map((command) => command.value)).toEqual([
      { environmentId: "environment-1", input: { profile: "fakecad" } },
    ]);
    void screen;
  });

  it("names a running setup thread instead of starting another, and installed programs get none", async () => {
    hostingBlender();
    const { program: _found, ...missing } = FAKECAD_LISTING;
    state.profiles = [
      LISTING,
      { ...missing, setupThread: { threadId: ThreadId.make("thread-setup"), kind: "install" } },
    ];
    await using screen = await openSettings();
    await page.getByRole("button", { name: "FakeCAD" }).click();
    await expect
      .element(fakecadDrawer().getByRole("button", { name: "Open setup thread" }))
      .toBeInTheDocument();
    await expect
      .element(fakecadDrawer().getByRole("button", { name: "Install with agent" }))
      .not.toBeInTheDocument();
    void screen;
  });

  it("shows T3's tested mark: when, the thread that tested it and its screenshot", async () => {
    hostingBlender();
    state.profiles = [
      LISTING,
      FAKECAD_LISTING,
      {
        ...FAKECAD_LISTING,
        profile: { ...FAKECAD, id: "fakepaint", name: "FakePaint" },
        tested: {
          at: "2026-12-07T10:30:00.000Z",
          revision: HostedProgramProfileRevision.make("rev-1"),
          program: "/usr/bin/fakecad",
          threadId: ThreadId.make("thread-tested"),
          screenshot: true,
        },
      },
    ];
    // A one-pixel PNG.
    state.testScreenshot = {
      mimeType: "image/png",
      data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    };
    await using screen = await openSettings();
    await expect
      .element(screen.getByRole("row").filter({ hasText: "FakePaint" }).getByText("Yes").last())
      .toBeInTheDocument();
    await expect
      .element(screen.getByRole("row").filter({ hasText: "FakeCAD" }))
      .toMatchTextContent(/Not yet/);
    await page.getByRole("button", { name: "FakePaint" }).click();
    const details = page.getByRole("dialog", { name: "FakePaint" });
    await expect.element(details.getByText(/^Tested .+: its window matched/)).toBeInTheDocument();
    await expect
      .element(details.getByRole("button", { name: "Open the thread that tested it" }))
      .toBeInTheDocument();
    await expect
      .element(details.getByRole("img", { name: "FakePaint as T3 Code tested it" }))
      .toBeVisible();
    await expect.element(details.getByText("Not tested yet")).not.toBeInTheDocument();
  });

  it("switches agents on for a made profile, and shows it in the Agents column", async () => {
    hostingBlender();
    state.profiles = [LISTING, FAKECAD_LISTING];
    await using screen = await openSettings();
    const row = screen.getByRole("row").filter({ hasText: "FakeCAD" });
    await expect.element(row.getByText("Off")).toBeInTheDocument();
    await page.getByRole("button", { name: "FakeCAD" }).click();
    await fakecadDrawer().getByRole("switch", { name: "Allow agents to use FakeCAD" }).click();
    expect(state.patches).toEqual([
      { hostedPrograms: { programs: { fakecad: { allowAgents: true } } } },
    ]);
    void screen;
  });

  it("adds a profile from a template once its preview shows what saving runs", async () => {
    hostingBlender();
    state.profiles = [LISTING, FAKECAD_LISTING];
    await using screen = await openSettings();
    await screen.getByRole("button", { name: "Add profile" }).click();
    const sheet = page.getByRole("dialog", { name: "New profile" });
    const editor = sheet.getByRole("textbox");
    const save = sheet.getByRole("button", { name: "Save" });
    const template = JSON.parse((editor.element() as HTMLTextAreaElement).value);
    expect(template).toMatchObject({ schemaVersion: 1, id: "my-program" });
    await expect.element(save).toBeDisabled();
    await editor.fill(JSON.stringify({ ...template, id: "fakecad" }));
    await sheet.getByRole("button", { name: "Preview" }).click();
    await expect
      .element(sheet.getByText("A profile already has the id fakecad: choose another."))
      .toBeVisible();
    expect(sent("preview-profile")).toEqual([]);
    await expect.element(save).toBeDisabled();

    const krita = { ...template, id: "krita", name: "Krita", find: ["krita"] };
    state.previewed = {
      profile: { ...krita, origin: "user" },
      launch: {
        command: [{ parts: [{ value: "program" }] }, { parts: [{ value: "file" }] }],
        env: [{ name: "KRITA_PLUGINS", parts: ["/opt/krita-plugins"] }],
      },
      revision: HostedProgramProfileRevision.make("rev-krita"),
      confirmed: false,
      program: "/usr/bin/krita",
    };
    await editor.fill(JSON.stringify(krita));
    await sheet.getByRole("button", { name: "Preview" }).click();
    const preview = sheet.getByRole("region", { name: "What saving runs" });
    await expect.element(preview).toBeVisible();
    expect(preview.element().textContent).toContain("On this server that is /usr/bin/krita.");
    await expect.element(preview.getByText("KRITA_PLUGINS=/opt/krita-plugins")).toBeVisible();
    expect(sent("preview-profile").map((command) => command.value)).toEqual([
      { environmentId: "environment-1", input: { profile: krita } },
    ]);
    await expect.element(save).toBeEnabled();

    // A change after the preview needs another look before it can be saved.
    await editor.fill(JSON.stringify({ ...krita, name: "Krita 6" }));
    await expect.element(save).toBeDisabled();
    await expect.element(preview).not.toBeInTheDocument();
    await editor.fill(JSON.stringify(krita));
    await save.click();
    expect(sent("save-profile").map((command) => command.value)).toEqual([
      {
        environmentId: "environment-1",
        input: { profile: krita, revision: "rev-krita", program: "/usr/bin/krita" },
      },
    ]);
    await expect.element(sheet).not.toBeInTheDocument();
  });
});

it("B19: lists held working copies with their thread, master, size and expiry, and deletes one once confirmed", async () => {
  hostingBlender();
  state.held = [
    {
      id: "held-a",
      threadId: ThreadId.make("thread-a"),
      threadTitle: "Hero pass",
      master: "/home/user/acme/app/models/hero.blend",
      path: "/home/user/acme/app/models/hero.wip-3c4d5e6f.blend",
      bytes: 2048,
      heldAt: new Date(2026, 10, 20).getTime(),
      expiresAt: new Date(2026, 11, 20).getTime(),
      behind: true,
    },
    {
      id: "left-b",
      threadId: ThreadId.make("thread-b"),
      threadTitle: "Rig fix",
      master: "/home/user/acme/app/models/rig.blend",
      path: "/home/user/acme/app/models/rig.wip-0a1b2c3d.blend",
      bytes: 0,
      heldAt: new Date(2026, 10, 21).getTime(),
      leftInProject: true,
    },
  ];
  state.commands = [];
  await using screen = await render(<HostedProgramsSettingsPanel />);
  await screen.getByText("Held working copies (2)").click();
  // The thread, where the copy comes back from, is a link to it.
  await expect
    .element(screen.getByRole("link", { name: "Hero pass" }))
    .toHaveAttribute("href", "/environment-1/thread-a");
  await expect.element(screen.getByText(/Kept until/)).toBeInTheDocument();
  // A copy T3 Code couldn't prove its own stays where it is, and can't be deleted from here.
  await expect
    .element(
      screen.getByText("/home/user/acme/app/models/rig.wip-0a1b2c3d.blend", { exact: false }),
    )
    .toBeInTheDocument();
  const deletes = screen.getByRole("button", { name: "Delete" });
  expect(deletes.elements()).toHaveLength(1);
  await deletes.click();
  // Nothing is deleted until the person confirms.
  const confirm = screen.getByRole("alertdialog");
  await expect.element(confirm.getByText("Hero pass", { exact: false })).toBeInTheDocument();
  expect(state.commands).toEqual([]);
  // Reopened and held again from another client while it is open: it still deletes the hold
  // it showed, which the server then leaves alone.
  state.held = [{ ...state.held[0]!, heldAt: new Date(2026, 10, 25).getTime() }, state.held[1]!];
  for (const listener of state.listeners) listener();
  await confirm.getByRole("button", { name: "Delete" }).click();
  await expect.element(confirm).not.toBeInTheDocument();
  expect(state.commands).toEqual([
    {
      label: "environment-data:hosted-blender:delete-held",
      value: {
        environmentId: "environment-1",
        input: { copies: [{ id: "held-a", heldAt: new Date(2026, 10, 20).getTime() }] },
      },
    },
  ]);
});
