import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";
import { showThreadUndoNotice } from "../hooks/showThreadUndoNotice";
import { __setClientSettingsForTests } from "../hooks/useSettings";
import { usePanelAnimationSettings, usePanelNavigationSuppression } from "../panelAnimations";
import { ModelAnnotationEditor } from "./files/ModelAnnotationEditor";

vi.mock(import("../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+b", command: "sidebar.toggle", when: "!terminalFocus" },
    { key: "mod+z", command: "thread.undo", when: "!terminalFocus && !editableFocus" },
  ]);
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(keybindings) };
});
// The thread list needs live environments; the shortcut lives in the shell around it.
vi.mock(import("./Sidebar"), () => ({ default: (() => null) as never }));

import { AppSidebarLayout } from "./AppSidebarLayout";

describe("sidebar toggle shortcut", () => {
  it("leaves the key to a focused terminal when its rule excludes terminalFocus", async () => {
    await page.viewport(1280, 800);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using screen = await render(
      <AppSidebarLayout>
        <div data-terminal-owner="drawer">
          <textarea aria-label="Terminal input" />
        </div>
        <button type="button">Outside</button>
      </AppSidebarLayout>,
    );
    const wrapper = screen.container.querySelector('[data-slot="sidebar-wrapper"]')!;

    await userEvent.click(screen.getByRole("textbox", { name: "Terminal input" }));
    await userEvent.keyboard("{Control>}b{/Control}");
    expect(wrapper.getAttribute("data-sidebar-state")).toBe("expanded");

    await userEvent.click(screen.getByRole("button", { name: "Outside" }));
    await userEvent.keyboard("{Control>}b{/Control}");
    await vi.waitFor(() => expect(wrapper.getAttribute("data-sidebar-state")).toBe("collapsed"));
  });
});

describe("thread undo shortcut", () => {
  it("leaves mod+z to an open annotation editor while a thread undo notice shows", async () => {
    await page.viewport(1280, 800);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const image = document.createElement("canvas");
    image.width = 400;
    image.height = 300;
    await using screen = await render(
      <AppSidebarLayout>
        <div className="relative h-[300px] w-[400px]">
          <ModelAnnotationEditor
            image={image}
            width={400}
            height={300}
            environmentId={null}
            ownerKey="thread-undo-test"
            onCancel={() => {}}
            onSubmit={() => {}}
          />
        </div>
        <button type="button">Outside</button>
      </AppSidebarLayout>,
    );
    const undoThread = vi.fn(async () => AsyncResult.success(undefined));
    const settle = (thread: string) => {
      const claim = ThreadUndo.begin("settle", thread);
      showThreadUndoNotice({
        action: "Settled",
        failureTitle: "Undo failed",
        undo: undoThread,
        claim,
      });
      return { [Symbol.dispose]: () => ThreadUndo.invalidate("settle", thread) };
    };
    const surface = screen.getByRole("img", { name: "Frozen 3D view to annotate" }).element();
    const box = surface.getBoundingClientRect();
    const at = (x: number, y: number) => ({
      clientX: box.left + x,
      clientY: box.top + y,
      pointerId: 1,
      button: 0,
      bubbles: true,
    });
    await userEvent.click(screen.getByRole("button", { name: "Draw", exact: true }));
    surface.dispatchEvent(new PointerEvent("pointerdown", at(40, 100)));
    surface.dispatchEvent(new PointerEvent("pointermove", at(300, 140)));
    surface.dispatchEvent(new PointerEvent("pointerup", at(300, 140)));
    const marks = () => surface.querySelectorAll("path").length;
    await vi.waitFor(() => expect(marks()).toBe(1));

    // The notice only claims mod+z from text fields while the sidebar shows it.
    const wrapper = screen.container.querySelector('[data-slot="sidebar-wrapper"]')!;
    if (wrapper.getAttribute("data-sidebar-state") !== "expanded") {
      await userEvent.click(screen.getByRole("button", { name: "Outside" }));
      await userEvent.keyboard("{Control>}b{/Control}");
      await vi.waitFor(() => expect(wrapper.getAttribute("data-sidebar-state")).toBe("expanded"));
    }
    await userEvent.click(screen.getByRole("textbox", { name: "Annotation comment" }));
    using _settled = settle("env/thread-a");
    const comment = screen.getByRole("textbox", { name: "Annotation comment" });
    await expect.element(comment).toHaveFocus();
    await userEvent.keyboard("{Control>}z{/Control}");
    expect(marks()).toBe(0);
    expect(undoThread).not.toHaveBeenCalled();

    // A comment with text keeps mod+z for its text, even when a new notice claims the key.
    await userEvent.keyboard("{Control>}{Shift>}z{/Shift}{/Control}");
    await userEvent.type(comment, "Bevel");
    using _next = settle("env/thread-b");
    await userEvent.keyboard("{Control>}z{/Control}");
    expect(marks()).toBe(1);
    expect(undoThread).not.toHaveBeenCalled();

    // Outside the editor, the same key undoes the thread action.
    await userEvent.click(screen.getByRole("button", { name: "Outside" }));
    await userEvent.keyboard("{Control>}z{/Control}");
    await vi.waitFor(() => expect(undoThread).toHaveBeenCalled());
  });
});

function PanelAnimationReader() {
  return (
    <output data-panel-animation-reader="">{String(usePanelAnimationSettings().active)}</output>
  );
}

function SuppressionProbe(props: { readonly navigationKey: string; readonly animated: boolean }) {
  return (
    <output>{String(usePanelNavigationSuppression(props.navigationKey, props.animated))}</output>
  );
}

function ShellRoute() {
  return (
    <AppSidebarLayout>
      <PanelAnimationReader />
      <Outlet />
    </AppSidebarLayout>
  );
}

/** Every value `read` took on after this call, in order; frames may pass between assertions. */
function recordChanges(target: Element, read: () => string | null) {
  const seen: Array<string | null> = [];
  let last = read();
  const observer = new MutationObserver(() => {
    const next = read();
    if (next !== last) seen.push(next);
    last = next;
  });
  observer.observe(target, {
    attributes: true,
    characterData: true,
    childList: true,
    subtree: true,
  });
  return { seen, [Symbol.dispose]: () => observer.disconnect() };
}

describe("panel animations across a navigation", () => {
  it("stay on until the next route renders, then hold off until it has painted", async () => {
    await page.viewport(1280, 800);
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, panelAnimationDurationMs: 200 });
    const loaded = Promise.withResolvers<null>();
    const root = createRootRoute({ component: ShellRoute });
    const router = createRouter({
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: "/", component: () => <p>First</p> }),
        createRoute({
          getParentRoute: () => root,
          path: "/next",
          loader: () => loaded.promise,
          component: () => <p>Next</p>,
        }),
      ]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
      disableGlobalCatchBoundary: true,
    });
    await using screen = await render(<RouterProvider router={router} />, {
      router: false, // the routes under test are this router's
    });
    const wrapper = screen.container.querySelector('[data-slot="sidebar-wrapper"]')!;
    const reader = screen.container.querySelector("[data-panel-animation-reader]")!;
    await vi.waitFor(() => {
      expect(wrapper.getAttribute("data-panel-animations")).toBe("true");
      expect(reader.textContent).toBe("true");
    });
    using attribute = recordChanges(wrapper, () => wrapper.getAttribute("data-panel-animations"));
    using context = recordChanges(reader, () => reader.textContent);

    let navigation = Promise.resolve();
    await act(() => {
      navigation = router.navigate({ href: "/next" });
    });
    expect(router.state.location.pathname).toBe("/next");
    await expect.element(screen.getByText("First")).toBeInTheDocument();
    expect([attribute.seen, context.seen]).toEqual([[], []]);

    await act(async () => {
      loaded.resolve(null);
      await navigation;
    });
    await expect.element(screen.getByText("Next")).toBeInTheDocument();
    await vi.waitFor(() =>
      expect([attribute.seen, context.seen]).toEqual([
        ["false", "true"],
        ["false", "true"],
      ]),
    );
  });

  it("are never held off while they are switched off", async () => {
    await using screen = await render(<SuppressionProbe navigationKey="/a" animated={false} />);
    const output = screen.container.querySelector("output")!;
    expect(output.textContent).toBe("false");
    using suppressed = recordChanges(output, () => output.textContent);
    await screen.rerender(<SuppressionProbe navigationKey="/b" animated={false} />);
    expect(suppressed.seen).toEqual([]);
  });
});
