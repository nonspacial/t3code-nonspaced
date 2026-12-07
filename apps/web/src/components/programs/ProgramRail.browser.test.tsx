import "~/index.css";

import { Box, Brush } from "lucide-react";
import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ProgramRail } from "./ProgramRail";
import type { RailProgram } from "./railProgram";

const blender: RailProgram = {
  id: "blender",
  name: "Blender",
  icon: Box,
  running: true,
  unsaved: "yes",
  agentWorking: false,
  copies: {
    shown: "working",
    working: "models/hero.wip-1a2b3c4d.blend",
    workingStatus: "running",
    master: "models/hero.blend",
    masterStatus: "failed",
    copyBackTo: "models/hero.blend",
    showsMaster: true,
  },
};
const krita: RailProgram = {
  id: "krita",
  name: "Krita",
  icon: Brush,
  running: true,
  unsaved: "unknown",
  agentWorking: true,
  copies: null,
};

/** The rail as the pane drives it: the active program and which copy each shows. */
function Rail(props: { readonly initial: string }) {
  const [active, setActive] = useState(props.initial);
  const [shown, setShown] = useState<"working" | "master">("working");
  const programs = [{ ...blender, copies: { ...blender.copies!, shown } }, krita];
  return (
    <div style={{ height: 320, display: "flex" }}>
      <ProgramRail
        programs={programs}
        activeId={active}
        onSwitch={setActive}
        onShowCopy={(_id, role) => setShown(role)}
        foot={null}
      />
      <p>Showing {`${active}:${shown}`}</p>
    </div>
  );
}

const copiesMenu = () => page.getByRole("menu", { name: "Blender copies" });

it("from another program, the first click switches and the second opens the copies menu, which a click opens or closes while shown", async () => {
  await using screen = await render(<Rail initial="krita" />);
  const blenderButton = screen.getByRole("button", { name: "Blender", exact: true });

  await blenderButton.click();
  await expect.element(screen.getByText("Showing blender:working")).toBeInTheDocument();
  // A menu button, so the shown program is current rather than pressed.
  await expect.element(blenderButton).toHaveAttribute("aria-current", "true");
  await expect.element(blenderButton).not.toHaveAttribute("aria-pressed");
  await expect.element(blenderButton).toHaveAttribute("aria-haspopup", "menu");
  await expect.element(copiesMenu()).not.toBeInTheDocument();

  await blenderButton.click();
  await expect.element(copiesMenu()).toBeVisible();
  await expect.element(blenderButton).toHaveAttribute("aria-expanded", "true");
  // Focus goes into the menu, and Escape puts it away and back on the rail.
  await expect.poll(() => copiesMenu().element().contains(document.activeElement)).toBe(true);
  await userEvent.keyboard("{Escape}");
  await expect.element(copiesMenu()).not.toBeInTheDocument();
  await expect.element(blenderButton).toHaveFocus();
  await blenderButton.click();
  await expect.element(copiesMenu()).toBeVisible();
  expect(page.getByRole("menuitemradio", { name: /Working copy/ }).element().textContent).toContain(
    "models/hero.wip-1a2b3c4d.blend",
  );
  expect(page.getByRole("menuitemradio", { name: /Master/ }).element().textContent).toContain(
    "models/hero.blend",
  );

  await blenderButton.click();
  await expect.element(copiesMenu()).not.toBeInTheDocument();
  await blenderButton.click();
  await expect.element(copiesMenu()).toBeVisible();

  // Choosing a copy shows it and puts the menu away.
  await page.getByRole("menuitemradio", { name: /Master/ }).click();
  await expect.element(screen.getByText("Showing blender:master")).toBeInTheDocument();
  await expect.element(copiesMenu()).not.toBeInTheDocument();

  // Away and back: the first click only switches again.
  await screen.getByRole("button", { name: "Krita", exact: true }).click();
  await expect.element(screen.getByText("Showing krita:master")).toBeInTheDocument();
  await blenderButton.click();
  await expect.element(copiesMenu()).not.toBeInTheDocument();
});

it("a program without a master only switches, however often it is clicked", async () => {
  await using screen = await render(<Rail initial="blender" />);
  const kritaButton = screen.getByRole("button", { name: "Krita", exact: true });
  await kritaButton.click();
  await kritaButton.click();
  await kritaButton.click();
  await expect.element(screen.getByText("Showing krita:working")).toBeInTheDocument();
  expect(page.getByRole("menu").elements()).toHaveLength(0);
  // A toggle: pressed while shown, with no menu to it.
  await expect.element(kritaButton).toHaveAttribute("aria-pressed", "true");
  await expect.element(kritaButton).not.toHaveAttribute("aria-expanded");
  await expect.element(kritaButton).not.toHaveAttribute("aria-haspopup");
});

it("says in the copies menu whether each copy's program is running", async () => {
  await using screen = await render(<Rail initial="blender" />);
  await screen.getByRole("button", { name: "Blender", exact: true }).click();
  const status = (name: RegExp) =>
    page.getByRole("menuitemradio", { name }).element().querySelector("[data-copy-status]");
  expect(status(/Working copy/)?.getAttribute("data-copy-status")).toBe("running");
  expect(status(/Master/)?.getAttribute("data-copy-status")).toBe("failed");
  expect(page.getByRole("menuitemradio", { name: /Working copy/ }).element().textContent).toContain(
    "Running",
  );
  expect(page.getByRole("menuitemradio", { name: /Master/ }).element().textContent).toContain(
    "Didn't start",
  );
});

it("marks only a program with a master with a fixed right-pointing ›, which never animates", async () => {
  await using screen = await render(<Rail initial="krita" />);
  const markers = screen.container.querySelectorAll("[data-copies-marker]");
  expect(markers).toHaveLength(1);
  const marker = markers[0]!;
  expect(
    screen
      .getByRole("button", { name: "Blender", exact: true })
      .element()
      .parentElement?.contains(marker),
  ).toBe(true);
  const still = () => {
    const style = getComputedStyle(marker);
    expect(marker.getAnimations()).toHaveLength(0);
    expect(style.animationName).toBe("none");
    expect(style.transitionDuration).toBe("0s");
    expect(style.transform).toBe("none");
    expect(style.rotate).toBe("none");
  };
  still();
  await screen.getByRole("button", { name: "Blender", exact: true }).click();
  await screen.getByRole("button", { name: "Blender", exact: true }).click();
  await expect.element(copiesMenu()).toBeVisible();
  still();
});

it("marks running, unsaved (filled yes, hollow unknown) and an agent at work", async () => {
  await using screen = await render(<Rail initial="blender" />);
  const marks = (name: string) =>
    [
      ...screen
        .getByRole("button", { name, exact: true })
        .element()
        .querySelectorAll("[data-mark]"),
    ].map((mark) => mark.getAttribute("data-mark"));
  expect(marks("Blender")).toEqual(["running", "unsaved"]);
  expect(marks("Krita")).toEqual(["running", "unsaved-unknown", "agent"]);
  for (const name of ["Blender", "Krita"]) {
    const button = screen.getByRole("button", { name, exact: true }).element();
    expect(button.hasAttribute("aria-description")).toBe(false);
    expect(button.getAttribute("aria-describedby")).not.toBeNull();
  }
  await expect
    .element(screen.getByRole("button", { name: "Blender", exact: true }))
    .toHaveAccessibleDescription("Running, unsaved changes");
  await expect
    .element(screen.getByRole("button", { name: "Krita", exact: true }))
    .toHaveAccessibleDescription("Running, can't tell if unsaved, agent working");
});

it("offers copying the working copy back to its master from the copies menu, when it can", async () => {
  const copied: Array<string> = [];
  await using screen = await render(
    <div style={{ height: 320, display: "flex" }}>
      <ProgramRail
        programs={[blender]}
        activeId="blender"
        onSwitch={() => {}}
        onShowCopy={() => {}}
        onCopyBack={(id) => copied.push(id)}
        foot={null}
      />
    </div>,
  );
  await screen.getByRole("button", { name: "Blender", exact: true }).click();
  await page.getByRole("menuitem", { name: "Copy back to hero.blend" }).click();
  expect(copied).toEqual(["blender"]);
  await expect.element(copiesMenu()).not.toBeInTheDocument();
});
