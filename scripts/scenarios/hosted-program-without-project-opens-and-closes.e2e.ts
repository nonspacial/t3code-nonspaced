import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

// KWrite's settings, session and recent files stay in the scenario's home, never the person's.
const KWRITE_XDG = Object.fromEntries(
  ["CONFIG", "DATA", "STATE", "CACHE"].map((kind) => [
    `XDG_${kind}_HOME`,
    `${T3_HOME}/kwrite/${kind.toLowerCase()}`,
  ]),
);

// KWrite with no project: it starts empty, and closes as its window's ✕ asks.
const KWRITE = {
  schemaVersion: 1,
  id: "kwrite",
  name: "KWrite",
  find: ["kwrite"],
  launch: {
    command: ["kwrite"],
    env: KWRITE_XDG,
    display: "wayland",
    audio: false,
    sessionBus: "user",
  },
  window: {
    titleMatch: "KWrite",
    fullscreen: "afterAppear",
    hideFirstWindow: false,
    unsavedTitleMarker: "*",
  },
  project: { kind: "none", extensions: [], defaultOpen: "direct" },
  recovery: { files: [], note: "KWrite keeps no autosave T3 can find." },
} as const;

test(
  "A program with no project opens from the rail's + on the hidden display and closes for real",
  WEB,
  async ({ t3, app, screen, browser }) => {
    const project = await t3.project("notes");
    const thread = await t3.thread({ project, title: "Hosted KWrite", messages: ["Start"] });
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        // Hosting on, and Blender never looked for: KWrite needs only the hidden display.
        yield* client["server.updateSettings"]({
          patch: { blenderPath: "/nonexistent/blender", hostedPrograms: { enabled: true } },
        });
        // Saved as a person saves it in Settings: previewed, then confirmed as previewed.
        const { revision, program } = yield* client["hostedProgram.previewProfile"]({
          profile: KWRITE,
        });
        if (revision === undefined) return yield* Effect.die("KWrite's preview has no revision");
        yield* client["hostedProgram.saveProfile"]({
          profile: KWRITE,
          revision,
          ...(program === undefined ? {} : { program }),
        });
      }).pipe(Effect.scoped),
    );

    await t3.open(thread);
    await screen.getByText("Start", { exact: true }).waitFor({ timeout: 30_000 });
    const palette = screen.getByRole("dialog", "Command palette");
    await browser.keyboard.press("Control+k");
    await palette.getByRole("combobox").fill("Show Programs");
    await palette.getByText("Show Programs", { exact: true }).tap();
    await screen.getByRole("button", "Open a program", { exact: true }).tap();
    const kwrite = screen.getByRole("menuitem", /^KWrite/);
    await kwrite.waitFor();
    await app.screenshot("open-menu");
    // Before, a program with no project waited "Coming with more programs".
    expect(await kwrite.getAttribute("aria-disabled")).not.toBe("true");
    await kwrite.tap();

    // The real KWrite runs on the hidden display, streamed in the pane.
    const status = screen.getByRole("group", "KWrite status");
    await status.waitFor({ timeout: 60_000 });
    await screen
      .getByText("Opening KWrite on the hidden display.", { exact: true })
      .waitFor({ state: "hidden", timeout: 60_000 });
    await screen.getByText("Not connected", { exact: true }).waitFor({ state: "hidden" });
    await app.screenshot("kwrite-running");
    await screen.getByRole("button", "KWrite details", { exact: true }).tap();
    await screen.getByRole("button", "Quit KWrite", { exact: true }).tap();
    // A clean KWrite closes as its ✕ asks, and leaves the rail.
    await status.waitFor({ state: "hidden", timeout: 60_000 });
    await app.screenshot("kwrite-closed");
  },
);
