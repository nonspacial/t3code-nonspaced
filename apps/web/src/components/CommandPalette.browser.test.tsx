import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { useCommandPaletteStore } from "../commandPaletteStore";
import { LAST_USED_PROJECT_STORAGE_KEY } from "../hooks/useHandleNewThread";
import { removeLocalStorageItem } from "../hooks/useLocalStorage";
import { makeThreadFixture } from "../test-fixtures";
import type { Project, Thread } from "../types";
import { CommandPalette } from "./CommandPalette";

const entities = vi.hoisted(() => ({
  projects: [] as ReadonlyArray<Project>,
  threads: [] as ReadonlyArray<Thread>,
  activeThread: undefined as Thread | undefined,
  handleNewThread: vi.fn(async () => undefined),
  /** The active thread's environment has Hosted Blender switched on. */
  hostedBlender: false,
  blenderState: null as unknown,
  commands: [] as Array<{ readonly label: string; readonly value: unknown }>,
  /** What a project file search answers, and what it was asked. */
  files: [] as Array<{ readonly path: string; readonly kind: "file" }>,
  fileQueries: [] as string[],
  /** Folders searched for `.blend` files. */
  blendSearches: [] as string[],
}));
// The project search a picker sends, held to the RPC's own input schema as the server holds it.
vi.mock("../state/queries", async (original) => {
  const actual = await original<typeof import("../state/queries")>();
  const { ProjectSearchEntriesInput } = await import("@t3tools/contracts");
  const Schema = await import("effect/Schema");
  const valid = Schema.is(ProjectSearchEntriesInput);
  return {
    ...actual,
    useProjectPathSearch: ((
      target: { cwd: string; query: string; kind?: string; imageOnly?: boolean },
      limit: number,
    ) => {
      const input = {
        cwd: target.cwd,
        query: target.query.trim(),
        limit,
        ...(target.kind ? { kind: target.kind } : {}),
        ...(target.imageOnly ? { imageOnly: true } : {}),
      };
      entities.fileQueries.push(input.query);
      if (input.query === ".blend") entities.blendSearches.push(input.cwd);
      return valid(input)
        ? { entries: entities.files, error: null, isPending: false, searchedQuery: input.query }
        : { entries: [], error: "Schema validation failed", isPending: false, searchedQuery: "" };
    }) as never,
  };
});
vi.mock("../state/hostedBlender", async (original) => {
  const actual = await original<typeof import("../state/hostedBlender")>();
  const { Atom } = await import("effect/reactivity");
  const allowed = { permissionAtom: () => Atom.make(true) };
  return {
    ...actual,
    useHostedBlenderState: ((threadRef: unknown) =>
      threadRef === null ? null : entities.blenderState) as never,
    hostedBlenderEnvironment: {
      ...actual.hostedBlenderEnvironment,
      open: { ...actual.hostedBlenderEnvironment.open, ...allowed },
      quit: { ...actual.hostedBlenderEnvironment.quit, ...allowed },
    },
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
  const { THREAD_JUMP_KEYBINDING_COMMANDS } = await import("@t3tools/contracts");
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
  useVisibleThreadShells: () => entities.threads,
  useServerConfigs: () =>
    new Map(
      entities.activeThread
        ? [
            [
              entities.activeThread.environmentId,
              {
                settings: { hostedBlenderEnabled: entities.hostedBlender },
                environment: { capabilities: {} },
              } as never,
            ],
          ]
        : [],
    ),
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
  entities.commands = [];
  entities.files = state.files ?? [];
  entities.fileQueries = [];
  entities.blendSearches = [];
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
    await expect.element(page.getByRole("option", { name: /lima/ })).toMatchTextContent("Ctrl+1");
    await userEvent.keyboard("{Control>}1{/Control}");

    await vi.waitFor(() =>
      expect(entities.handleNewThread).toHaveBeenCalledWith({
        environmentId: EnvironmentId.make("local"),
        projectId: ProjectId.make("lima"),
      }),
    );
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
});

describe("S1: Hosted Blender in the command palette", () => {
  it("Open Blender… lists the project's .blend files and opens the one picked in the thread's hosted Blender", async () => {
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
    // With nothing typed it searches for .blend files, and lists only those.
    expect(entities.fileQueries.at(-1)).toBe(".blend");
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
      open: "blend-files",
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

  it("lists Create a program profile with an agent as coming with profile setup", async () => {
    setup({ activeThread: blenderThread, hostedBlender: true, blenderState: unsaved });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    openCommandPalette({ query: "program profile" });
    const row = page.getByText("Create a program profile with an agent");
    await expect.element(row).toBeVisible();
    expect(row.element().parentElement?.closest("div")?.textContent).toContain(
      "Coming with profile setup",
    );
    // Listed, but nothing to choose yet.
    await expect
      .element(page.getByRole("option", { name: /Create a program profile/ }))
      .not.toBeInTheDocument();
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
            input: { threadId: blenderThread.id, save: false, discard: true },
          },
        },
      ]),
    );
  });
});
