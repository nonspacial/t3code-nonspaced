import type { RailItem } from "@t3tools/client-runtime/state/hosted-programs";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

type Children = { readonly children?: React.ReactNode };
type Pressable = { readonly label: string; readonly onPress: () => void };

vi.mock("react-native", () => ({ View: ({ children }: Children) => <div>{children}</div> }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: Children) => <span>{children}</span>,
}));
vi.mock("../../components/ui/ListSection", () => ({
  ListSection: ({ children }: Children) => <div>{children}</div>,
}));
vi.mock("../../components/ui/ListChoiceRow", () => ({
  ListChoiceRow: (props: Pressable) => <button onClick={props.onPress}>{props.label}</button>,
}));
vi.mock("../../components/ui/ListActionRow", () => ({
  ListActionRow: (props: Pressable) => <button onClick={props.onPress}>{props.label}</button>,
}));
// The native sheet: open or closing while mounted, and its dismissal reported when it lands.
vi.mock("../../components/ui/PaneSheet", () => ({
  PaneSheet: (props: Children & { readonly isOpen: boolean; readonly onDismiss: () => void }) => (
    <div data-sheet={props.isOpen ? "open" : "closing"}>
      <button data-dismissed onClick={props.onDismiss} />
      {props.children}
    </div>
  ),
}));
vi.mock("../../native/sheet-surface", () => ({ formSheetDetents: () => [] }));

import { CopiesSheet } from "./CopiesSheet";

const blender: RailItem = {
  id: "blender",
  name: "Blender",
  icon: "box",
  running: true,
  unsaved: "no",
  agentWorking: false,
  ended: null,
  copies: {
    shown: "working",
    working: "robot.wip-1a2b.blend",
    workingStatus: "running",
    master: "robot.blend",
    masterStatus: "off",
    copyBackTo: null,
    showsMaster: true,
  },
};

function harness() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const onShowCopy = vi.fn();
  const onClose = vi.fn();
  const render = (item: RailItem | null, open: boolean) =>
    act(() =>
      root.render(
        <CopiesSheet item={item} open={open} onClose={onClose} onShowCopy={onShowCopy} />,
      ),
    );
  const press = (selector: string) =>
    act(() => container.querySelector<HTMLButtonElement>(selector)?.click());
  const pressLabel = (label: string) =>
    act(() =>
      [...container.querySelectorAll("button")].find((node) => node.textContent === label)?.click(),
    );
  return {
    container,
    onShowCopy,
    onClose,
    render,
    press,
    pressLabel,
    [Symbol.dispose]: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

it("shows the chosen copy once the sheet has closed, and only once", () => {
  using sheet = harness();
  sheet.render(blender, true);
  sheet.pressLabel("Master");
  expect(sheet.onClose).toHaveBeenCalledOnce();
  expect(sheet.onShowCopy).not.toHaveBeenCalled();
  sheet.render(blender, false);
  sheet.press("[data-dismissed]");
  sheet.press("[data-dismissed]");
  expect(sheet.onShowCopy.mock.calls).toEqual([["master"]]);
});

it("stays mounted while closing after its program goes, and drops the choice for it", () => {
  using sheet = harness();
  sheet.render(blender, true);
  sheet.pressLabel("Master");
  // A live update removes the program while the sheet slides away.
  sheet.render(null, false);
  expect(sheet.container.querySelector("[data-sheet]")?.getAttribute("data-sheet")).toBe("closing");
  sheet.press("[data-dismissed]");
  expect(sheet.onShowCopy).not.toHaveBeenCalled();
  expect(sheet.container.querySelector("[data-sheet]")).toBeNull();
});
