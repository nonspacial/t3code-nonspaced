import type { HostedProgramInputAction } from "@t3tools/contracts/hostedProgramMcp";
import * as Effect from "effect/Effect";

import type { HelperCommand } from "./HelperProtocol.ts";

// Linux evdev codes, as the helper's virtual keyboard takes them, for a US layout.
const LETTER_ROWS = ["qwertyuiop", "asdfghjkl", "zxcvbnm"];
const LETTER_ROW_STARTS = [16, 30, 44];
const NAMED_KEYS: Readonly<Record<string, number>> = {
  escape: 1,
  esc: 1,
  backspace: 14,
  tab: 15,
  enter: 28,
  return: 28,
  space: 57,
  capslock: 58,
  home: 102,
  up: 103,
  pageup: 104,
  left: 105,
  right: 106,
  end: 107,
  down: 108,
  pagedown: 109,
  insert: 110,
  delete: 111,
  del: 111,
  minus: 12,
  equal: 13,
  plus: 13,
  comma: 51,
  period: 52,
  slash: 53,
};
const MODIFIER_KEYS: Readonly<Record<string, number>> = {
  ctrl: 29,
  control: 29,
  shift: 42,
  alt: 56,
  super: 125,
  meta: 125,
};
const SHIFT = 42;
// Printable characters besides letters and digits: [unshifted, shifted] and their key.
const PUNCTUATION: ReadonlyArray<readonly [string, string, number]> = [
  ["-", "_", 12],
  ["=", "+", 13],
  ["[", "{", 26],
  ["]", "}", 27],
  [";", ":", 39],
  ["'", '"', 40],
  ["`", "~", 41],
  ["\\", "|", 43],
  [",", "<", 51],
  [".", ">", 52],
  ["/", "?", 53],
];
const SHIFTED_DIGITS = ")!@#$%^&*(";

const letterCode = (letter: string) => {
  const row = LETTER_ROWS.findIndex((letters) => letters.includes(letter));
  return row === -1 ? undefined : LETTER_ROW_STARTS[row]! + LETTER_ROWS[row]!.indexOf(letter);
};
const digitCode = (digit: number) => (digit === 0 ? 11 : digit + 1);

/** A key by name, letter, digit or `F1`–`F12`, as its evdev code. */
const keyCodeOf = (name: string): number | undefined => {
  const lower = name.toLowerCase();
  if (/^[a-z]$/.test(lower)) return letterCode(lower);
  if (/^[0-9]$/.test(lower)) return digitCode(Number(lower));
  const named = NAMED_KEYS[lower];
  if (named !== undefined) return named;
  const punctuation = PUNCTUATION.find(([plain]) => plain === lower);
  if (punctuation !== undefined) return punctuation[2];
  const f = /^f([1-9]|1[0-2])$/.exec(lower);
  if (f === null) return undefined;
  const number = Number(f[1]);
  return number <= 10 ? 58 + number : number + 76;
};

/**
 * A combo such as `Ctrl+S` or `Shift+Tab`, as the keys to press in order: modifiers, then the
 * key. A lone `+` is the key itself. Null when a part can't be read.
 */
export const comboKeys = (combo: string): ReadonlyArray<number> | null => {
  const names = combo === "+" ? ["+"] : combo.split("+").map((name) => name.trim().toLowerCase());
  const key = keyCodeOf(names.at(-1) ?? "");
  const modifiers = names.slice(0, -1).flatMap((name) => {
    const code = MODIFIER_KEYS[name];
    return code === undefined ? [] : [code];
  });
  // A modifier alone, such as `Shift`, is a key too.
  if (key === undefined && names.length === 1) {
    const modifier = MODIFIER_KEYS[names[0]!];
    return modifier === undefined ? null : [modifier];
  }
  if (key === undefined || modifiers.length !== names.length - 1) return null;
  return [...modifiers, key];
};

/** The keys that type `char` on a US layout, shift first; null for one it can't type. */
const charKeys = (char: string): ReadonlyArray<number> | null => {
  if (char === "\n") return [28];
  if (char === "\t") return [15];
  if (char === " ") return [57];
  if (/^[a-z]$/.test(char)) return [letterCode(char)!];
  if (/^[A-Z]$/.test(char)) return [SHIFT, letterCode(char.toLowerCase())!];
  if (/^[0-9]$/.test(char)) return [digitCode(Number(char))];
  const shiftedDigit = SHIFTED_DIGITS.indexOf(char);
  if (shiftedDigit !== -1) return [SHIFT, digitCode(shiftedDigit)];
  for (const [plain, shifted, code] of PUNCTUATION) {
    if (char === plain) return [code];
    if (char === shifted) return [SHIFT, code];
  }
  return null;
};

const BUTTONS = { left: 272, right: 273, middle: 274 } as const;
// A wheel notch, in the surface units a wheel step moves.
const WHEEL_STEP = 15;
const DRAG_STEPS = 8;

export type InputStep =
  | { readonly _tag: "command"; readonly command: HelperCommand }
  /** Lets the program see a drag move before the next step. */
  | { readonly _tag: "pause"; readonly millis: number };

const press = (keys: ReadonlyArray<number>): Array<InputStep> => [
  ...keys.map((code) => ({
    _tag: "command" as const,
    command: { type: "key" as const, code, pressed: true },
  })),
  ...keys.toReversed().map((code) => ({
    _tag: "command" as const,
    command: { type: "key" as const, code, pressed: false },
  })),
];

const command = (value: HelperCommand): InputStep => ({ _tag: "command", command: value });

/**
 * The helper commands that carry out `actions`, with points scaled by `scale` from screenshot
 * pixels to display pixels. `{ unsupported }` names the first key or character T3 can't send, so
 * nothing is sent at all.
 */
export const inputSteps = (
  actions: ReadonlyArray<HostedProgramInputAction>,
  scale: { readonly x: number; readonly y: number },
): { readonly steps: ReadonlyArray<InputStep> } | { readonly unsupported: string } => {
  const at = (x: number, y: number) =>
    command({ type: "pointerPosition", x: x * scale.x, y: y * scale.y });
  const steps: Array<InputStep> = [];
  for (const action of actions) {
    switch (action.type) {
      case "click":
      case "doubleClick": {
        const button = BUTTONS[action.button ?? "left"];
        steps.push(at(action.x, action.y));
        for (let click = 0; click < (action.type === "click" ? 1 : 2); click++) {
          steps.push(
            command({ type: "pointerButton", button, pressed: true }),
            command({ type: "pointerButton", button, pressed: false }),
          );
        }
        break;
      }
      case "drag": {
        const button = BUTTONS[action.button ?? "left"];
        steps.push(at(action.from.x, action.from.y));
        steps.push(command({ type: "pointerButton", button, pressed: true }));
        for (let step = 1; step <= DRAG_STEPS; step++) {
          const t = step / DRAG_STEPS;
          steps.push({ _tag: "pause", millis: 16 });
          steps.push(
            at(
              action.from.x + (action.to.x - action.from.x) * t,
              action.from.y + (action.to.y - action.from.y) * t,
            ),
          );
        }
        steps.push(command({ type: "pointerButton", button, pressed: false }));
        break;
      }
      case "scroll": {
        steps.push(at(action.x, action.y));
        for (const [axis, amount] of [
          ["vertical", action.dy ?? 0],
          ["horizontal", action.dx ?? 0],
        ] as const) {
          if (amount === 0) continue;
          steps.push(
            command({
              type: "pointerAxis",
              axis,
              source: "wheel",
              value: amount * WHEEL_STEP,
              discrete: amount,
            }),
          );
        }
        break;
      }
      case "type": {
        for (const char of action.text) {
          const keys = charKeys(char);
          if (keys === null) return { unsupported: char };
          steps.push(...press(keys));
        }
        break;
      }
      case "key": {
        const keys = comboKeys(action.keys);
        if (keys === null) return { unsupported: action.keys };
        steps.push(...press(keys));
        break;
      }
    }
  }
  return { steps };
};

/** Whether any action sends keys, which the keyboard layout decides. */
export const sendsKeys = (actions: ReadonlyArray<HostedProgramInputAction>) =>
  actions.some((action) => action.type === "type" || action.type === "key");

/** The keys and buttons an agent's call has down, which it lets go of however it ends. */
export class AgentPresses {
  private readonly held = new Map<string, HelperCommand>();

  /** Writes `command` with `write`, keeping what it presses until its release is written. */
  send<E>(command: HelperCommand, write: (command: HelperCommand) => Effect.Effect<void, E>) {
    return Effect.suspend(() => {
      if (command.type !== "key" && command.type !== "pointerButton") return write(command);
      const id = command.type === "key" ? `key:${command.code}` : `button:${command.button}`;
      // Held from before its press is written; let go only once its release is.
      if (command.pressed) {
        this.held.set(id, { ...command, pressed: false });
        return write(command);
      }
      return write(command).pipe(Effect.tap(() => Effect.sync(() => this.held.delete(id))));
    });
  }

  /** Lets go of everything still down. */
  releaseAll<E>(write: (command: HelperCommand) => Effect.Effect<void, E>) {
    return Effect.suspend(() =>
      Effect.forEach([...this.held.values()], (release) => this.send(release, write), {
        discard: true,
      }),
    );
  }
}
