import type { HostedBlenderInputMessage } from "@t3tools/contracts/hostedBlender";
import { expect, it } from "vite-plus/test";

import { installKeyboardCapture } from "~/lib/keyboardCapture";

import { attachBlenderInput, type BlenderInputOptions } from "./blenderInput";

/** A 200×100 CSS-pixel stream of 400×200 stream pixels at (10, 20), the viewer in control. */
function inControl(options: Pick<BlenderInputOptions, "takePress" | "takeScrolls"> = {}) {
  const cleanups = [installKeyboardCapture()];
  const surface = document.body.appendChild(document.createElement("div"));
  surface.tabIndex = 0;
  const canvas = surface.appendChild(document.createElement("canvas"));
  canvas.width = 400;
  canvas.height = 200;
  Object.assign(canvas.style, {
    position: "fixed",
    left: "10px",
    top: "20px",
    width: "200px",
    height: "100px",
  });
  surface.focus();
  const sent: HostedBlenderInputMessage[] = [];
  const input = attachBlenderInput({
    surface,
    canvas,
    send: (message) => sent.push(message),
    keymap: () => ({ layout: "us", variant: "" }),
    scrollPreference: () => "auto",
    passThrough: (event) => event.code === "F6" && !event.shiftKey,
    ...options,
  });
  cleanups.push(
    () => input.dispose(),
    () => surface.remove(),
  );
  return {
    surface,
    canvas,
    sent,
    input,
    buttons: () => sent.filter((message) => message.type === "button"),
    [Symbol.dispose]: () => {
      for (const cleanup of cleanups.reverse()) cleanup();
    },
  };
}

const key = (target: EventTarget, type: string, init: KeyboardEventInit) => {
  const event = new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
};
const pointer = (target: EventTarget, type: string, init: PointerEventInit) =>
  target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, ...init }));

/** One wheel notch, as Chromium reports a mouse wheel. */
const notch = (down: boolean) => ({
  deltaMode: 0,
  deltaX: 0,
  deltaY: down ? 100 : -100,
  wheelDeltaY: down ? -120 : 120,
});

it("hands keys inside the pane to the program ahead of the app's shortcuts, keeping T3's focus keys, until it lets go", () => {
  using stream = inControl();
  const shortcuts: string[] = [];
  // Registered after the capture listener, as every app shortcut is.
  const appShortcut = (event: KeyboardEvent) => shortcuts.push(event.code);
  window.addEventListener("keydown", appShortcut, true);
  try {
    const typed = key(stream.surface, "keydown", { code: "KeyB", ctrlKey: true });
    key(stream.surface, "keyup", { code: "KeyB", ctrlKey: true });
    expect(typed.defaultPrevented).toBe(true);
    // T3's focus shortcut still leaves the pane; Shift+F6 is the program's.
    key(stream.surface, "keydown", { code: "F6" });
    key(stream.surface, "keydown", { code: "F6", shiftKey: true });
    expect(shortcuts).toEqual(["F6"]);
    // The keymap goes first, so the program reads every key with the person's layout.
    expect(stream.sent[0]).toEqual({ type: "keymap", layout: "us", variant: "" });
    expect(stream.sent.filter((message) => message.type === "key")).toEqual([
      { type: "key", code: 48, pressed: true },
      { type: "key", code: 48, pressed: false },
      { type: "key", code: 64, pressed: true },
    ]);

    // Once the pane lets go, the app has the keyboard again.
    stream.input.dispose();
    expect(key(stream.surface, "keydown", { code: "KeyB", ctrlKey: true }).defaultPrevented).toBe(
      false,
    );
    expect(shortcuts).toEqual(["F6", "KeyB"]);
  } finally {
    window.removeEventListener("keydown", appShortcut, true);
  }
});

it("B6: gives the program the middle or right press that took control, still held so a drag goes on, or as one whole click", () => {
  {
    // Still held when control arrives: pressed where it was made, released when let go.
    using stream = inControl({
      takePress: { bit: 4, clientX: 60, clientY: 45, released: false },
    });
    expect(stream.sent).toEqual([
      { type: "pointer", x: 100, y: 50 },
      { type: "button", button: 274, pressed: true },
    ]);
    pointer(stream.canvas, "pointermove", { clientX: 110, clientY: 70, buttons: 4 });
    pointer(stream.canvas, "pointerup", { clientX: 110, clientY: 70, button: 1, buttons: 0 });
    expect(stream.buttons()).toEqual([
      { type: "button", button: 274, pressed: true },
      { type: "button", button: 274, pressed: false },
    ]);
  }
  // Let go before control arrived, though dragged out of the pane: one click, never left held.
  using stream = inControl({ takePress: { bit: 2, clientX: 60, clientY: 45, released: true } });
  expect(stream.sent).toEqual([
    { type: "pointer", x: 100, y: 50 },
    { type: "button", button: 273, pressed: true },
    { type: "button", button: 273, pressed: false },
  ]);
});

it("B15: zooms with every notch scrolled while control was being taken, each where it was made", () => {
  using stream = inControl({
    takeScrolls: [
      { scroll: notch(true), clientX: 60, clientY: 45 },
      { scroll: notch(true), clientX: 60, clientY: 45 },
      { scroll: notch(false), clientX: 110, clientY: 70 },
    ],
  });
  expect(stream.sent).toEqual([
    { type: "pointer", x: 100, y: 50 },
    { type: "scroll", axis: "vertical", source: "wheel", value: 15, steps: 1 },
    { type: "scroll", axis: "vertical", source: "wheel", value: 15, steps: 1 },
    { type: "pointer", x: 200, y: 100 },
    { type: "scroll", axis: "vertical", source: "wheel", value: -15, steps: -1 },
  ]);
});

it("leaves no key or button held in the program: not the click that took control, not a chord or a cancelled press, not after letting go", () => {
  using stream = inControl();
  const at = { clientX: 60, clientY: 45 };
  // The left click that took control is still down when control arrives: never pressed.
  pointer(stream.canvas, "pointermove", { ...at, buttons: 1 });
  pointer(stream.canvas, "pointerup", { ...at, button: 0, buttons: 0 });
  expect(stream.buttons(), "the click that took control").toEqual([]);

  // Only a chord's first press and last release are pointerdown and pointerup.
  pointer(stream.canvas, "pointerdown", { ...at, button: 1, buttons: 4 });
  pointer(stream.canvas, "pointermove", { ...at, button: 2, buttons: 6 });
  pointer(stream.canvas, "pointermove", { ...at, button: 1, buttons: 2 });
  pointer(stream.canvas, "pointerup", { ...at, button: 2, buttons: 0 });
  // A cancelled press is released too.
  pointer(stream.canvas, "pointerdown", { ...at, button: 0, buttons: 1 });
  pointer(stream.canvas, "pointercancel", { ...at, button: -1, buttons: 0 });
  expect(stream.buttons(), "a chord").toEqual([
    { type: "button", button: 274, pressed: true },
    { type: "button", button: 273, pressed: true },
    { type: "button", button: 274, pressed: false },
    { type: "button", button: 273, pressed: false },
    { type: "button", button: 272, pressed: true },
    { type: "button", button: 272, pressed: false },
  ]);

  // The motion queued for the next frame goes out before a button changes, so a release lands
  // where the drag ended.
  stream.sent.length = 0;
  pointer(stream.canvas, "pointerdown", { ...at, button: 0, buttons: 1 });
  pointer(stream.canvas, "pointermove", { button: -1, buttons: 1, clientX: 110, clientY: 70 });
  pointer(stream.canvas, "pointerup", { button: 0, buttons: 0, clientX: 110, clientY: 70 });
  expect(stream.sent, "a queued move before the button").toEqual([
    { type: "button", button: 272, pressed: true },
    { type: "pointer", x: 200, y: 100 },
    { type: "button", button: 272, pressed: false },
  ]);

  // Losing control (the pane disposes the input) releases what is still held, once.
  key(stream.surface, "keydown", { code: "ControlLeft" });
  pointer(stream.canvas, "pointerdown", { ...at, button: 0, buttons: 1 });
  stream.sent.length = 0;
  stream.input.dispose();
  stream.input.dispose();
  expect(stream.sent).toEqual([
    { type: "key", code: 29, pressed: false },
    { type: "button", button: 272, pressed: false },
  ]);
});
