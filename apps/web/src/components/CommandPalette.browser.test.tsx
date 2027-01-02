import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { useCommandPaletteStore } from "../commandPaletteStore";
import { LAST_USED_PROJECT_STORAGE_KEY } from "../hooks/useHandleNewThread";
import { removeLocalStorageItem } from "../hooks/useLocalStorage";
import { makeThreadFixture } from "../test-fixtures";
import type { Project, Thread } from "../types";
import { CommandPalette } from "./CommandPaletteHost";
import { useProgramRoleStore } from "./blender/blenderRole";
import { filterCommandPaletteGroups } from "./CommandPalette.logic";

const entities = vi.hoisted(() => ({
  projects: [] as ReadonlyArray<Project>,
  threads: [] as ReadonlyArray<Thread>,
  activeThread: undefined as Thread | undefined,
  handleNewThread: vi.fn(async () => undefined),
  /** The active thread's environment has Hosted Blender switched on. */
  hostedBlender: false,
  /** The host keeps project searches to an extension; older ones ignore it. */
  searchByExtension: true,
  /** The host serves hosted programs, and lists these profiles. */
  hostedPrograms: false,
  profiles: [] as ReadonlyArray<unknown>,
  blenderState: null as unknown,
  masterState: null as unknown,
  commands: [] as Array<{ readonly label: string; readonly value: unknown }>,
  /** What a project file search answers, and what it was asked. */
  files: [] as Array<{ readonly path: string; readonly kind: "file" | "directory" }>,
  fileQueries: [] as string[],
  /** The extensions each search was kept to, as it asked. */
  extensionSearches: [] as Array<ReadonlyArray<string>>,
  /** Folders searched for `.blend` files. */
  blendSearches: [] as string[],
  preloadThreadPullRequestsPanel: vi.fn(),
}));
vi.mock("./CommandPalette.logic", { spy: true });
vi.mock("./chat/rightPanelSurfacePreload", async (original) => ({
  ...(await original<typeof import("./chat/rightPanelSurfacePreload")>()),
  preloadThreadPullRequestsPanel: entities.preloadThreadPullRequestsPanel,
}));
// The project search a picker sends, held to the RPC's own input schema as the server holds it.
vi.mock("../state/queries", async (original) => {
  const actual = await original<typeof import("../state/queries")>();
  const { ProjectSearchEntriesInput } = await import("@t3tools/contracts/project");
  const Schema = await import("effect/Schema");
  const valid = Schema.is(ProjectSearchEntriesInput);
  return {
    ...actual,
    useProjectPathSearch: ((
      target: {
        environmentId: string;
        cwd: string;
        query: string;
        kind?: string;
        imageOnly?: boolean;
        extension?: string;
        extensions?: ReadonlyArray<string>;
      },
      limit: number,
    ) => {
      const input = {
        cwd: target.cwd,
        query: target.query.trim(),
        limit,
        ...(target.kind ? { kind: target.kind } : {}),
        ...(target.imageOnly ? { imageOnly: true } : {}),
        ...(target.extension ? { extension: target.extension } : {}),
        ...(target.extensions ? { extensions: target.extensions } : {}),
      };
      entities.fileQueries.push(input.query);
      const kept = input.extensions ?? (input.extension === undefined ? [] : [input.extension]);
      if (kept.length > 0) entities.extensionSearches.push(kept);
      if (input.extension === ".blend") entities.blendSearches.push(input.cwd);
      // As the server does: an extension is kept to before the page is limited. An older host
      // ignores it.
      const entries = entities.files.filter(
        (entry) =>
          (input.kind === undefined || entry.kind === input.kind) &&
          (kept.length === 0 ||
            !entities.searchByExtension ||
            kept.some((extension) => entry.path.toLowerCase().endsWith(extension.toLowerCase()))),
      );
      const searched = { isPending: false, searchedTarget: target };
      return valid(input)
        ? { ...searched, entries, error: null, searchedQuery: input.query }
        : { ...searched, entries: [], error: "Schema validation failed", searchedQuery: "" };
    }) as never,
  };
});
vi.mock("../state/hostedProgram", async (original) => {
  const actual = await original<typeof import("../state/hostedProgram")>();
  const { Atom } = await import("effect/reactivity");
  const allowed = { permissionAtom: () => Atom.make(true) };
  return {
    ...actual,
    useHostedProgramState: ((threadRef: unknown) =>
      threadRef === null ? null : entities.blenderState) as never,
    useHostedBlenderMasterState: ((threadRef: unknown) =>
      threadRef === null ? null : entities.masterState) as never,
    hostedProgramEnvironment: {
      ...actual.hostedProgramEnvironment,
      open: { ...actual.hostedProgramEnvironment.open, ...allowed },
      openProgram: { ...actual.hostedProgramEnvironment.openProgram, ...allowed },
      quit: { ...actual.hostedProgramEnvironment.quit, ...allowed },
    },
    useHostedBlenderSetupState: (() => null) as never,
    // Each confirmed, with its program found: what the palette offers to open.
    useHostedProgramProfiles: ((environmentId: unknown) => ({
      listings:
        environmentId === null
          ? null
          : entities.profiles.map((profile) => ({
              profile,
              confirmed: true,
              program: "/usr/bin/program",
            })),
      error: null,
      refresh: () => {},
    })) as never,
  };
});
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: ((command: { readonly label: string }) => async (value: unknown) => {
    entities.commands.push({ label: command.label, value });
    return { _tag: "Success", value: undefined };
  }) as never,
}));
vi.mock("../state/server", async (original) => {
  const actual = await original<typeof import("../state/server")>();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const { THREAD_JUMP_KEYBINDING_COMMANDS } = await import("@t3tools/contracts/keybindings");
  // The default jump bindings are desktop-only; these hold in the browser too.
  const jumpBindings = compileResolvedKeybindingsConfig(
    THREAD_JUMP_KEYBINDING_COMMANDS.map((command, index) => ({
      key: `mod+${index + 1}`,
      command,
    })),
  );
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(jumpBindings) };
});
vi.mock("../hooks/useHandleNewThread", async (original) => {
  const actual = await original<typeof import("../hooks/useHandleNewThread")>();
  return {
    ...actual,
    useHandleNewThread: () => ({
      ...actual.useHandleNewThread(),
      activeThread: entities.activeThread,
      handleNewThread: entities.handleNewThread,
    }),
  };
});
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  useProjects: () => entities.projects,
  usePaletteThreadShells: () => entities.threads,
  readVisibleThreadShells: () => entities.threads,
  useServerConfigs: () =>
    new Map([
      [EnvironmentId.make("local"), { environment: { capabilities: {} }, settings: {} } as never],
      ...(entities.activeThread
        ? ([
            [
              entities.activeThread.environmentId,
              {
                settings: {
                  hostedBlenderEnabled: entities.hostedBlender,
                  hostedPrograms: { enabled: entities.hostedBlender },
                },
                environment: {
                  capabilities: {
                    ...(entities.searchByExtension
                      ? { searchByExtension: true, searchByExtensions: true }
                      : {}),
                    ...(entities.hostedPrograms ? { hostedPrograms: true } : {}),
                  },
                },
              } as never,
            ],
          ] as const)
        : []),
    ]),
}));

function setup(state: Partial<typeof entities> = {}) {
  // Earlier browser test files share this origin's localStorage; a remembered project
  // that is not listed here hides the default "New thread in <project>" row.
  removeLocalStorageItem(LAST_USED_PROJECT_STORAGE_KEY);
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  entities.projects = state.projects ?? [];
  entities.threads = state.threads ?? [];
  entities.activeThread = state.activeThread;
  entities.handleNewThread.mockClear();
  entities.hostedBlender = state.hostedBlender ?? false;
  entities.blenderState = state.blenderState ?? null;
  entities.masterState = state.masterState ?? { status: "none" };
  entities.commands = [];
  entities.files = state.files ?? [];
  entities.fileQueries = [];
  entities.extensionSearches = [];
  entities.blendSearches = [];
  entities.searchByExtension = state.searchByExtension ?? true;
  entities.hostedPrograms = state.hostedPrograms ?? false;
  entities.profiles = state.profiles ?? [];
  entities.preloadThreadPullRequestsPanel.mockClear();
}

function setupThreadWithLinkedPullRequest() {
  const thread = makeThreadFixture({
    environmentId: EnvironmentId.make("local"),
    pullRequests: [
      {
        host: "github.com",
        repository: "acme/app",
        number: 1,
        url: "https://github.com/acme/app/pull/1",
        source: "manual",
        linkedAt: "2026-03-01T00:00:00.000Z",
        snapshot: null,
        stack: null,
      },
    ],
  });
  setup({ threads: [thread], activeThread: thread });
}

function makeProject(title: string): Project {
  return {
    id: ProjectId.make(title),
    environmentId: EnvironmentId.make("local"),
    title,
    workspaceRoot: `/work/${title}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
    scripts: [],
  };
}

/** Newest first, so `alpha N` is the Nth search result. */
function makeSearchableThreads(count: number) {
  return Array.from({ length: count }, (_, index) =>
    makeThreadFixture({
      id: ThreadId.make(`alpha-${index}`),
      environmentId: EnvironmentId.make("local"),
      title: `alpha ${index}`,
      updatedAt: new Date(Date.UTC(2026, 2, 1, 0, count - index)).toISOString(),
    }),
  );
}

describe("CommandPalette open intents", () => {
  it("opens a searched project's latest listed thread, not a newer subagent, delegated task, or parked thread", async () => {
    const environmentId = EnvironmentId.make("local");
    const projectId = ProjectId.make("acme");
    const parentId = ThreadId.make("parent");
    const delegatedId = ThreadId.make("delegated");
    setup({
      projects: [
        {
          id: projectId,
          environmentId,
          title: "Acme",
          workspaceRoot: "/work/acme",
          repositoryIdentity: null,
          defaultModelSelection: null,
          createdAt: "2026-03-01T00:00:00.000Z",
          updatedAt: "2026-03-01T00:00:00.000Z",
          scripts: [],
        },
      ],
      threads: [
        makeThreadFixture({
          id: parentId,
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-02T00:00:00.000Z",
        }),
        makeThreadFixture({
          id: ThreadId.make("subagent"),
          environmentId,
          projectId,
          updatedAt: "2026-03-03T00:00:00.000Z",
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "subagent",
          },
        }),
        makeThreadFixture({
          id: delegatedId,
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-04T00:00:00.000Z",
          delegatedFrom: {
            environmentId,
            threadId: parentId,
            title: "Parent",
          },
        }),
        makeThreadFixture({
          id: ThreadId.make("settled"),
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-05T00:00:00.000Z",
          settledOverride: "settled",
        }),
        makeThreadFixture({
          id: ThreadId.make("snoozed"),
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-06T00:00:00.000Z",
          snoozedUntil: "2999-01-01T00:00:00.000Z",
        }),
      ],
    });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "Acme" });
    await page.getByRole("option", { name: /Acme/ }).first().click();

    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/local/parent"));
  });

  it("numbers filtered New thread in... rows from 1 and jumps to them", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    setup({ projects: [makeProject("server"), makeProject("lima")] });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ open: "new-thread-in" });
    await userEvent.fill(page.getByPlaceholder("Search..."), "li");
    await expect.element(page.getByRole("option", { name: /server/ })).not.toBeInTheDocument();
    await expect.element(page.getByRole("option", { name: /lima/ })).toMatchTextContent("Ctrl1");
    await userEvent.keyboard("{Control>}1{/Control}");

    await vi.waitFor(() =>
      expect(entities.handleNewThread).toHaveBeenCalledWith({
        environmentId: EnvironmentId.make("local"),
        projectId: ProjectId.make("lima"),
      }),
    );
  });

  it("lets Shift+Home and Shift+End select text in the search input", async () => {
    setup({ projects: [makeProject("server"), makeProject("lima")] });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "lima" });
    const input = page.getByRole("combobox");
    await expect.element(input).toHaveValue("lima");
    await expect.element(page.getByRole("option", { name: /lima/ }).first()).toBeVisible();
    const element = input.element() as HTMLInputElement;
    element.setSelectionRange(4, 4);

    await userEvent.keyboard("{Shift>}{Home}{/Shift}");
    expect([element.selectionStart, element.selectionEnd]).toEqual([0, 4]);

    element.setSelectionRange(0, 0);
    await userEvent.keyboard("{Shift>}{End}{/Shift}");
    expect([element.selectionStart, element.selectionEnd]).toEqual([0, 4]);
  });

  it("shows the environment label on scratch threads without a project", async () => {
    const environmentId = EnvironmentId.make("remote");
    setup({
      projects: [],
      threads: [
        makeThreadFixture({
          id: ThreadId.make("scratch-thread"),
          environmentId,
          projectId: ProjectId.make("missing-scratch-project"),
          title: "Scratchpad investigation",
          branch: null,
        }),
      ],
    });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "Scratchpad" });

    const option = page.getByRole("option", { name: /Scratchpad investigation/ });
    await expect.element(option).toBeVisible();
    await expect.element(option.getByText("Remote")).toBeVisible();
  });

  it("preloads the linked items panel when hover after typing highlights its row", async () => {
    setupThreadWithLinkedPullRequest();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({});
    await userEvent.fill(page.getByRole("combobox"), "linked");
    const option = page.getByRole("option", { name: /Show linked items/ });
    await option.hover();

    await expect.element(option).toHaveAttribute("data-highlighted");
    expect(entities.preloadThreadPullRequestsPanel).toHaveBeenCalled();
  });

  it("highlights the first row after typing, and one ArrowDown reaches and preloads the second", async () => {
    setupThreadWithLinkedPullRequest();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({});
    await userEvent.fill(page.getByRole("combobox"), "stack");
    const rows = page.getByRole("option");
    await expect.element(rows.nth(1)).toMatchTextContent("Show linked items");
    await expect.element(rows.first()).toHaveAttribute("data-active");
    expect(entities.preloadThreadPullRequestsPanel).not.toHaveBeenCalled();
    await userEvent.keyboard("{ArrowDown}");

    await expect.element(rows.nth(1)).toHaveAttribute("data-active");
    await expect.element(rows.first()).not.toHaveAttribute("data-active");
    expect(entities.preloadThreadPullRequestsPanel).toHaveBeenCalled();
  });

  it("moves the highlight without filtering again, and Enter opens the row it reached", async () => {
    setup({ threads: makeSearchableThreads(20) });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);

    // Typing would leave a debounced message search to land among the moves.
    openCommandPalette({ query: "alpha" });
    const rows = page.getByRole("option", { name: /alpha/ });
    // The first move also records that the user reached the results.
    await rows.nth(1).hover();
    await expect.element(rows.nth(1)).toHaveAttribute("data-active");

    const filterPasses = vi.mocked(filterCommandPaletteGroups);
    filterPasses.mockClear();
    await rows.nth(2).hover();
    await expect.element(rows.nth(2)).toHaveAttribute("data-active");
    await userEvent.keyboard("{ArrowDown>15/}");

    const active = page.getByRole("option", { name: /alpha 17/ });
    await expect.element(active).toHaveAttribute("data-active");
    await expect.element(active).toBeInViewport();
    expect(document.querySelectorAll('[role="option"][data-active]')).toHaveLength(1);
    expect(filterPasses.mock.calls.length, "redundant palette filter passes").toBe(0);

    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/local/alpha-17"));
  });

  it.each([
    { name: "opens the typed thread", text: "alpha 7", opens: "/local/alpha-7" },
    {
      name: "keeps a mouse choice that still matches",
      settled: "alpha",
      text: "alpha 1",
      hover: /alpha 12/,
      opens: "/local/alpha-12",
    },
  ])("Enter before the rows follow the text $name", async (row) => {
    const { settled = "", text, hover, opens } = row;
    setup({ projects: [makeProject("server")], threads: makeSearchableThreads(20) });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);
    openCommandPalette({ query: settled });
    const oldRow = page.getByRole("option", { name: hover ?? /New thread in server/ });
    await expect.element(oldRow).toBeVisible();
    const oldRowElement = oldRow.element();

    // One task: the browser gets no chance to render the deferred rows between the events.
    const input = page.getByRole("combobox").element() as HTMLInputElement;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setValue.call(input, text);
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    if (hover) oldRowElement.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );

    await expect.element(oldRow).not.toBeInTheDocument();
    expect(entities.handleNewThread).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe(opens));
  });

  it.each([
    ["MacIntel", "Meta"],
    ["Linux x86_64", "Control"],
  ])(
    "%s copy prefers selected search text over the highlighted thread",
    async (platform, modifier) => {
      using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
      // Its linked PR must not replace the thread the user picked.
      setupThreadWithLinkedPullRequest();
      const others = makeSearchableThreads(2);
      const picked = { ...entities.threads[0]!, title: "alpha linked" };
      entities.threads = [...others, picked];
      entities.activeThread = others[0];
      using write = vi.spyOn(navigator.clipboard, "write").mockResolvedValue();
      await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

      openCommandPalette({ query: "alpha" });
      const linked = page.getByRole("option", { name: /alpha linked/ });
      await linked.hover();
      await expect.element(linked).toHaveAttribute("data-active");
      await expect.element(page.getByText("Copy thread", { exact: true })).toBeVisible();
      const input = page.getByRole("combobox").element() as HTMLInputElement;

      input.setSelectionRange(1, 1);
      await userEvent.keyboard("{Shift>}{ArrowRight>3/}{/Shift}");
      await expect.element(page.getByText("Copy thread", { exact: true })).not.toBeInTheDocument();
      const copy = new KeyboardEvent("keydown", {
        key: "c",
        metaKey: modifier === "Meta",
        ctrlKey: modifier === "Control",
        bubbles: true,
        cancelable: true,
      });
      expect(input.dispatchEvent(copy)).toBe(true);
      expect(window.getSelection()?.toString()).toBe("lph");
      expect(write).not.toHaveBeenCalled();
      expect(useCommandPaletteStore.getState().open).toBe(true);

      await userEvent.keyboard("{ArrowRight}");
      await expect.element(page.getByText("Copy thread", { exact: true })).toBeVisible();
      await userEvent.keyboard(`{${modifier}>}c{/${modifier}}`);
      await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
      const copied = await write.mock.calls[0]![0][0]!.getType("text/plain");
      expect(await copied.text()).toContain(`/local/${picked.id}`);
      expect(useCommandPaletteStore.getState().open).toBe(false);
    },
  );
});

describe("S1: Hosted Blender in the command palette", () => {
  it.each([
    { host: "a host that searches by extension", searchByExtension: true },
    { host: "an older host", searchByExtension: false },
  ])(
    "Open Blender… lists the project's .blend files on $host and opens the one picked",
    async ({ searchByExtension }) => {
      const project = makeProject("acme");
      const thread = makeThreadFixture({
        environmentId: project.environmentId,
        id: ThreadId.make("blender-thread"),
        projectId: project.id,
        title: "Blender thread",
      });
      setup({
        projects: [project],
        activeThread: thread,
        hostedBlender: true,
        blenderState: { status: "stopped" },
        searchByExtension,
        files: [
          { path: "models/hero.blend", kind: "file" },
          { path: "models/hero.blend1", kind: "file" },
          { path: "notes/blend-notes.md", kind: "file" },
        ],
      });
      await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
      openCommandPalette({ query: "Open Blender" });
      await page.getByRole("option", { name: /Open Blender…/ }).click();
      const picker = page.getByRole("dialog", { name: "Open in Blender" });
      await expect.element(picker).toBeVisible();
      // With nothing typed it asks for .blend files: by extension where the host can, by the
      // old ".blend" query where it can't, and lists only .blend files either way.
      expect(entities.fileQueries.at(-1)).toBe(searchByExtension ? "" : ".blend");
      expect(entities.blendSearches.length > 0).toBe(searchByExtension);
      await expect.element(page.getByRole("option", { name: /hero\.blend/ })).toBeVisible();
      expect(page.getByRole("option").elements()).toHaveLength(1);
      await page.getByRole("option", { name: /hero\.blend/ }).click();
      await vi.waitFor(() =>
        expect(entities.commands).toEqual([
          {
            label: "environment-data:hosted-blender:open",
            value: {
              environmentId: thread.environmentId,
              input: { threadId: thread.id, relativePath: "models/hero.blend" },
            },
          },
        ]),
      );
    },
  );

  it("Open <program>… lists another program's files and opens the one picked in it, or a working copy of it", async () => {
    const project = makeProject("acme");
    const thread = makeThreadFixture({
      environmentId: project.environmentId,
      id: ThreadId.make("program-thread"),
      projectId: project.id,
    });
    setup({
      projects: [project],
      activeThread: thread,
      hostedBlender: true,
      hostedPrograms: true,
      blenderState: { status: "stopped" },
      profiles: [
        { id: "blender", name: "Blender", project: { kind: "file", extensions: [".blend"] } },
        {
          id: "touchdesigner",
          name: "TouchDesigner",
          icon: "workflow",
          project: { kind: "file", extensions: [".toe"], defaultOpen: "direct" },
        },
      ],
      files: [
        { path: "sets/live.toe", kind: "file" },
        { path: "models/hero.blend", kind: "file" },
      ],
    });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    openCommandPalette({ query: "Open TouchDesigner" });
    await page.getByRole("option", { name: /Open TouchDesigner…/ }).click();
    await expect.element(page.getByRole("dialog", { name: "Open in TouchDesigner" })).toBeVisible();
    await expect.element(page.getByRole("option", { name: /live\.toe/ })).toBeVisible();
    expect(page.getByRole("option").elements()).toHaveLength(1);
    await page.getByRole("option", { name: /live\.toe/ }).click();
    await vi.waitFor(() =>
      expect(entities.commands).toEqual([
        {
          label: "environment-data:hosted-program:open",
          value: {
            environmentId: thread.environmentId,
            input: { threadId: thread.id, profile: "touchdesigner", relativePath: "sets/live.toe" },
          },
        },
      ]),
    );
    // Its other open mode, beside it: a working copy of the file picked.
    openCommandPalette({ query: "Open TouchDesigner as" });
    await page.getByRole("option", { name: /Open TouchDesigner as working copy…/ }).click();
    await page.getByRole("option", { name: /live\.toe/ }).click();
    await vi.waitFor(() =>
      expect(entities.commands.at(-1)?.value).toEqual({
        environmentId: thread.environmentId,
        input: {
          threadId: thread.id,
          profile: "touchdesigner",
          relativePath: "sets/live.toe",
          workingCopy: true,
        },
      }),
    );
  });

  it("opens a program by what its project is: any of its files, a folder, or nothing", async () => {
    const project = makeProject("acme");
    const thread = makeThreadFixture({
      environmentId: project.environmentId,
      id: ThreadId.make("program-thread"),
      projectId: project.id,
    });
    setup({
      projects: [project],
      activeThread: thread,
      hostedBlender: true,
      hostedPrograms: true,
      blenderState: { status: "stopped" },
      profiles: [
        { id: "blender", name: "Blender", project: { kind: "file", extensions: [".blend"] } },
        {
          id: "fakecad",
          name: "FakeCAD",
          project: { kind: "file", extensions: [".fcad", ".step"], defaultOpen: "direct" },
        },
        {
          id: "sampler",
          name: "Sampler",
          project: { kind: "folder", extensions: [], defaultOpen: "direct" },
        },
        {
          id: "scope",
          name: "Scope",
          project: { kind: "none", extensions: [], defaultOpen: "direct" },
        },
      ],
      files: [
        { path: "parts/bracket.fcad", kind: "file" },
        { path: "parts/bracket.step", kind: "file" },
        { path: "notes.md", kind: "file" },
        { path: "sets", kind: "directory" },
      ],
    });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    const opened = () =>
      entities.commands
        .filter(({ label }) => label === "environment-data:hosted-program:open")
        .map(({ value }) => (value as { readonly input: unknown }).input);
    // A file program lists every kind of file it opens.
    openCommandPalette({ query: "Open FakeCAD" });
    await page.getByRole("option", { name: /Open FakeCAD…/ }).click();
    await expect.element(page.getByRole("option", { name: /bracket\.step/ })).toBeVisible();
    await expect.element(page.getByRole("option", { name: /bracket\.fcad/ })).toBeVisible();
    expect(page.getByRole("option").elements()).toHaveLength(2);
    expect(entities.extensionSearches.at(-1)).toEqual([".fcad", ".step"]);
    await page.getByRole("option", { name: /bracket\.step/ }).click();
    await vi.waitFor(() =>
      expect(opened()).toEqual([
        { threadId: thread.id, profile: "fakecad", relativePath: "parts/bracket.step" },
      ]),
    );
    // A folder program picks a folder, or the workspace itself.
    openCommandPalette({ query: "Open Sampler" });
    await page.getByRole("option", { name: /Open Sampler…/ }).click();
    await expect.element(page.getByRole("option", { name: /^sets/ })).toBeVisible();
    await page.getByRole("option", { name: /This workspace/ }).click();
    await vi.waitFor(() =>
      expect(opened().at(-1)).toEqual({
        threadId: thread.id,
        profile: "sampler",
        relativePath: ".",
      }),
    );
    // A program with no project starts with nothing to pick.
    openCommandPalette({ query: "Open Scope" });
    await page.getByRole("option", { name: /^Open Scope/ }).click();
    await vi.waitFor(() =>
      expect(opened().at(-1)).toEqual({ threadId: thread.id, profile: "scope" }),
    );
  });

  const blenderThread = makeThreadFixture({
    environmentId: EnvironmentId.make("local"),
    id: ThreadId.make("blender-thread"),
    title: "Blender thread",
  });
  const unsaved = { status: "running", relativePath: "models/hero.blend", dirty: true };

  it("opens a .blend in the Programs pane's own thread when the pane asked, not the thread shown", async () => {
    const project = makeProject("acme");
    const shown = makeThreadFixture({
      environmentId: project.environmentId,
      id: ThreadId.make("shown-thread"),
      projectId: project.id,
    });
    const paneThread = scopeThreadRef(project.environmentId, ThreadId.make("pane-thread"));
    setup({
      projects: [project],
      activeThread: shown,
      hostedBlender: true,
      blenderState: { status: "stopped" },
      files: [{ path: "models/hero.blend", kind: "file" }],
    });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    openCommandPalette({
      open: "program-files",
      target: {
        environmentId: project.environmentId,
        cwd: "/work/pane-worktree",
        projectName: "Acme",
        threadRef: paneThread,
      },
    });
    await page.getByRole("option", { name: /hero\.blend/ }).click();
    await vi.waitFor(() =>
      expect(entities.commands.map(({ value }) => value)).toEqual([
        {
          environmentId: project.environmentId,
          input: { threadId: paneThread.threadId, relativePath: "models/hero.blend" },
        },
      ]),
    );
    // The picker searched the pane's thread's folder, never the shown thread's.
    expect(new Set(entities.blendSearches)).toEqual(new Set(["/work/pane-worktree"]));
  });

  it.each([
    { label: "only the master runs", working: { status: "stopped" }, shown: "working" },
    {
      label: "both run and the master shows",
      working: { status: "running", relativePath: "models/hero.wip-1a2b.blend", dirty: false },
      shown: "master",
    },
  ] as const)("Quit Blender quits the master when $label", async ({ working, shown }) => {
    setup({
      activeThread: blenderThread,
      hostedBlender: true,
      blenderState: working,
      masterState: { status: "running", relativePath: "models/hero.blend", dirty: false },
    });
    useProgramRoleStore
      .getState()
      .setRole(scopeThreadRef(blenderThread.environmentId, blenderThread.id), shown);
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    openCommandPalette({ query: "Quit Blender" });
    const option = page.getByRole("option", { name: /Quit Blender/ });
    await expect.element(option).toBeVisible();
    expect(option.element().textContent).toContain("hero.blend");
    await option.click();
    await vi.waitFor(() =>
      expect(entities.commands).toEqual([
        {
          label: "environment-data:hosted-blender:quit",
          value: {
            environmentId: blenderThread.environmentId,
            input: { threadId: blenderThread.id, save: false, role: "master", profile: "blender" },
          },
        },
      ]),
    );
    useProgramRoleStore.setState({ roles: {} });
  });

  it("names the file Blender has open now in Quit Blender, after File > Open switched it", async () => {
    setup({
      activeThread: blenderThread,
      hostedBlender: true,
      blenderState: { status: "stopped" },
      masterState: {
        status: "running",
        relativePath: "models/hero.blend",
        dirty: false,
        openFile: { kind: "workspace", relativePath: "models/other.blend" },
      },
    });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    openCommandPalette({ query: "Quit Blender" });
    const option = page.getByRole("option", { name: /Quit Blender/ });
    await expect.element(option).toBeVisible();
    expect(option.element().textContent).toContain("other.blend");
    expect(option.element().textContent).not.toContain("hero.blend");
  });

  it("quits the thread's hosted Blender, asking first, through the pane's own dialog", async () => {
    setup({ activeThread: blenderThread, hostedBlender: true, blenderState: unsaved });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    openCommandPalette({ query: "Blender" });
    await expect.element(page.getByRole("option", { name: /Open Blender…/ })).toBeVisible();
    await expect.element(page.getByRole("option", { name: /Show Programs/ })).toBeVisible();
    await page.getByRole("option", { name: /Quit Blender/ }).click();
    // The palette closed; the dialog outlives it, and only its choice discards.
    await expect.element(page.getByRole("button", { name: "Quit without saving" })).toBeVisible();
    // Without the app's stylesheet the dialog's own backdrop stacks over it, so a DOM click.
    await act(() =>
      (page.getByRole("button", { name: "Quit without saving" }).element() as HTMLElement).click(),
    );
    await vi.waitFor(() =>
      expect(entities.commands).toEqual([
        {
          label: "environment-data:hosted-blender:quit",
          value: {
            environmentId: blenderThread.environmentId,
            input: { threadId: blenderThread.id, save: false, discard: true, profile: "blender" },
          },
        },
      ]),
    );
  });
});
