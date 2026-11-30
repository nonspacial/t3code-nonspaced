import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import appCss from "~/index.css?inline";
import { render } from "../../../test/render";
import { ScrollToEndControl, TimelineEndControls } from "../chat/TimelineOverlays";
import { HostedBlenderPill } from "./HostedBlenderPill";

it("a long working copy name truncates in a narrow chat, keeping Scroll to end in view", async () => {
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  const fileName = `${"captain-rig-with-every-accessory-".repeat(4)}MASTER.wip-c875f8c3.blend`;
  await using screen = await render(
    <div style={{ position: "relative", width: 280, height: 120, overflow: "hidden" }}>
      <TimelineEndControls bottom={0}>
        <HostedBlenderPill
          threadRef={scopeThreadRef(EnvironmentId.make("environment"), ThreadId.make("thread"))}
          fileName={fileName}
        />
        <ScrollToEndControl summary={null} onScrollToEnd={() => {}} />
      </TimelineEndControls>
    </div>,
  );
  const scrollToEnd = screen.getByRole("button", { name: "Scroll to end" });
  await expect.element(scrollToEnd).toBeVisible();

  const column = screen.container.firstElementChild!.getBoundingClientRect();
  const scroll = scrollToEnd.element().getBoundingClientRect();
  const pill = screen.getByRole("button", { name: `Watch ${fileName} in Blender` }).element();
  expect(scroll.left).toBeGreaterThanOrEqual(column.left);
  expect(scroll.right).toBeLessThanOrEqual(column.right);
  expect(pill.getBoundingClientRect().right).toBeLessThanOrEqual(scroll.left);
  const name = pill.querySelector("span")!;
  expect(name.scrollWidth).toBeGreaterThan(name.clientWidth);
});
