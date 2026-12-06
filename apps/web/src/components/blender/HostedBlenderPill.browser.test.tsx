import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import appCss from "~/index.css?inline";
import { selectActiveRightPanelSurface, useRightPanelStore } from "~/rightPanelStore";
import { render } from "../../../test/render";
import { ScrollToEndControl, TimelineEndControls } from "../chat/TimelineOverlays";
import { blenderRoleFor, useBlenderRoleStore } from "./blenderRole";
import { HostedBlenderPill } from "./HostedBlenderPill";

const threadRef = scopeThreadRef(EnvironmentId.make("environment"), ThreadId.make("thread"));
const fileName = `${"captain-rig-with-every-accessory-".repeat(4)}MASTER.wip-c875f8c3.blend`;

/** The pill beside Scroll to end in a 280px chat column. */
async function renderNarrowRow(summary: string | null) {
  await using stack = new AsyncDisposableStack();
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  stack.defer(() => style.remove());
  const screen = stack.use(
    await render(
      <div style={{ position: "relative", width: 280, height: 120, overflow: "hidden" }}>
        <TimelineEndControls bottom={0}>
          <HostedBlenderPill threadRef={threadRef} fileName={fileName} />
          <ScrollToEndControl summary={summary} onScrollToEnd={() => {}} />
        </TimelineEndControls>
      </div>,
    ),
  );
  await expect.element(screen.getByText("Scroll to end")).toBeVisible();
  const column = screen.container.firstElementChild!.getBoundingClientRect();
  const scroll = screen.getByRole("button", { name: /^Scroll to end/ }).element();
  const pillButton = screen.getByRole("button", { name: `Watch ${fileName} in Blender` });
  const pill = pillButton.element();
  const scrollBounds = scroll.getBoundingClientRect();
  expect(scrollBounds.left).toBeGreaterThanOrEqual(column.left);
  expect(scrollBounds.right).toBeLessThanOrEqual(column.right);
  expect(pill.getBoundingClientRect().right).toBeLessThanOrEqual(scrollBounds.left);
  // The cube stays whole, and the name gives way.
  const icon = pill.querySelector("svg")!.getBoundingClientRect();
  expect(icon.width).toBeGreaterThan(0);
  expect(icon.right).toBeLessThanOrEqual(pill.getBoundingClientRect().right);
  const name = screen.getByText(fileName).element();
  expect(name.scrollWidth).toBeGreaterThan(name.clientWidth);
  const owned = stack.move();
  return { screen, scroll, pillButton, [Symbol.asyncDispose]: () => owned.disposeAsync() };
}

it("a long working copy name truncates in a narrow chat, keeping Scroll to end in view", async () => {
  await using _row = await renderNarrowRow(null);
});

it("a long Scroll to end summary truncates before its label or the pill's cube", async () => {
  const summary = "1 message en file d'attente, envoyé dès que le tour en cours se termine";
  await using row = await renderNarrowRow(summary);
  const label = row.screen.getByText("Scroll to end").element();
  expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth);
  const truncated = row.scroll.querySelector<HTMLElement>(".truncate")!;
  expect(truncated.textContent).toContain(summary);
  expect(truncated.scrollWidth).toBeGreaterThan(truncated.clientWidth);
});

it("opens the working copy's side of the pane, even after the master was shown", async () => {
  useBlenderRoleStore.getState().setRole(threadRef, "master");
  await using row = await renderNarrowRow(null);
  await row.pillButton.click();
  expect(blenderRoleFor(threadRef)).toBe("working");
  expect(
    selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, threadRef)?.kind,
  ).toBe("programs");
});
