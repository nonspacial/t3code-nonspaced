import "@fontsource-variable/inter";
import "~/index.css";

import type {
  HostedBlenderControl,
  HostedBlenderStreamEvents,
} from "@t3tools/client-runtime/hosted-blender/stream";
import {
  EnvironmentId,
  type HostedBlenderInputMessage,
  type HostedBlenderRunningState,
  type HostedBlenderViewCapture,
  type HostedBlenderViewerMessage,
  ThreadId,
} from "@t3tools/contracts";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { Profiler, type ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";

import { useComposerDraftStore } from "~/composerDraftStore";
import { toastManager } from "~/components/ui/toast";
import { captureKeyboard, installKeyboardCapture } from "~/lib/keyboardCapture";

import { HiddenThreadContext } from "../chat/backgroundThread";

import { act, render } from "../../../test/render";

const stream = vi.hoisted(() => ({
  events: null as HostedBlenderStreamEvents | null,
  sent: [] as HostedBlenderViewerMessage[],
  sizes: [] as Array<readonly [number, number]>,
  visible: [] as boolean[],
  clients: 0,
  stopped: 0,
  programAccess: {} as Record<string, unknown>,
  access: { httpBase: "https://t3", wsBase: "wss://t3/blender", credentials: false, query: {} },
  state: { status: "running", relativePath: "models/hero.blend", dirty: false } as unknown,
  master: { status: "none" } as unknown,
  commands: [] as Array<{ readonly label: string; readonly value: unknown }>,
  targets: [] as unknown[],
  setup: null as unknown,
  /** The host's profiles, as `hostedProgram.listProfiles` answers; null until it has. */
  profiles: null as unknown,
  profilesAsked: 0,
  servesPrograms: true,
  /** The host has said this session lacks orchestration:read, which watching needs. */
  watchDenied: false,
  /** What the pane told the client about the network, in order. */
  online: [] as boolean[],
  /** Unsaved image edits hold any quit that isn't a discard. */
  imagesHold: false,
  /** Blender has another file open than the quit named, so the next quit is refused. */
  openFileChanged: false,
  /** A Save and quit never ends, as in a busy Blender. */
  saveHangs: false,
  /** Opening the master is refused: the GPU's memory is short. */
  masterRefused: false,
  // The annotation tests: the real canvas sink, one grey frame, and Blender's answers.
  annotating: false,
  target: "window" as "window" | "output",
  sink: null as null | { present: (source: CanvasImageSource, w: number, h: number) => boolean },
  captureView: null as unknown as (value: unknown) => Promise<unknown>,
  findHits: null as unknown as (value: unknown) => Promise<unknown>,
  copyBack: null as unknown as (value: unknown) => Promise<unknown>,
}));

vi.mock(import("@t3tools/client-runtime/hosted-blender/stream"), async (original) => ({
  ...(await original()),
  createHostedBlenderStreamClient: ((
    target: unknown,
    sink: unknown,
    events: HostedBlenderStreamEvents,
  ) => {
    stream.targets.push(target);
    stream.events = events;
    stream.clients += 1;
    events.onStatus("live");
    if (stream.annotating) {
      events.onStats({
        type: "stats",
        encoder: "x264enc",
        target: stream.target,
        memoryBytes: null,
      });
      stream.sink = sink as NonNullable<typeof stream.sink>;
      stream.sink.present(frameOf("#3d3d3d"), 320, 180);
    }
    return {
      resize: (width: number, height: number) => stream.sizes.push([width, height]),
      // Like the real client, a repeat says nothing.
      setVisible: (visible: boolean) => {
        if (stream.visible.at(-1) !== visible) stream.visible.push(visible);
      },
      send: (message: HostedBlenderViewerMessage) => stream.sent.push(message),
      setOnline: (online: boolean) => stream.online.push(online),
      stop: () => {
        stream.stopped += 1;
      },
    };
  }) as never,
}));
// Decoded frames report the stream's size; this one is a tall pane on a HiDPI screen.
vi.mock(import("@t3tools/client-runtime/device/frame"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    createCanvasFrameSink: ((
      canvas: HTMLCanvasElement,
      onSize?: (width: number, height: number) => void,
    ) => {
      if (stream.annotating) return actual.createCanvasFrameSink(canvas, onSize);
      onSize?.(1046, 1336);
      return { present: () => true };
    }) as never,
  };
});
vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: ((command: { readonly label: string }) => async (value: unknown) => {
    stream.commands.push({ label: command.label, value });
    const input = (
      value as { readonly input?: { readonly discard?: boolean; readonly save?: boolean } }
    ).input;
    if (stream.saveHangs && command.label.endsWith(":quit") && input?.save === true) {
      return new Promise<never>(() => undefined);
    }
    if (stream.openFileChanged && command.label.endsWith(":quit")) {
      stream.openFileChanged = false;
      const { HostedBlenderError } = await import("@t3tools/contracts");
      const Cause = await import("effect/Cause");
      return {
        _tag: "Failure",
        cause: Cause.fail(new HostedBlenderError({ reason: "openFileChanged" })),
      };
    }
    if (stream.masterRefused && command.label.endsWith(":open-master")) {
      const { HostedBlenderError } = await import("@t3tools/contracts");
      const Cause = await import("effect/Cause");
      return {
        _tag: "Failure",
        cause: Cause.fail(
          new HostedBlenderError({
            reason: "notEnoughMemory",
            memoryShort: "gpuMemory",
            memoryHolders: [
              { kind: "program", name: "Blender", holder: "Rig", gpuBytes: 2 * 1024 ** 3 },
            ],
          }),
        ),
      };
    }
    if (stream.imagesHold && command.label.endsWith(":quit") && input?.discard !== true) {
      const { HostedBlenderError } = await import("@t3tools/contracts");
      const Cause = await import("effect/Cause");
      return {
        _tag: "Failure",
        cause: Cause.fail(new HostedBlenderError({ reason: "unsavedImages" })),
      };
    }
    const answer = command.label.endsWith(":capture-view")
      ? stream.captureView
      : command.label.endsWith(":find-hits")
        ? stream.findHits
        : command.label.endsWith(":copy-back")
          ? stream.copyBack
          : null;
    if (answer === null) return { _tag: "Success", value: undefined };
    const result = await answer(value);
    return result === FAILED
      ? { _tag: "Failure", cause: new Error("failed") }
      : { _tag: "Success", value: result };
  }) as never,
}));
// Dictation needs a connected environment; the annotation tests type the comment.
vi.mock("~/speech/useTextFieldSpeech", () => ({
  SpeechTextField: (props: { children: (speech: undefined) => ReactNode }) =>
    props.children(undefined),
  TextFieldSpeechControls: () => null,
}));
const palette = vi.hoisted(() => ({ opened: [] as unknown[] }));
vi.mock(import("~/commandPaletteBus"), async (original) => ({
  ...(await original()),
  openCommandPalette: ((detail: unknown) => palette.opened.push(detail)) as never,
}));
vi.mock(import("~/state/hostedProgram"), async (original) => ({
  ...(await original()),
  useHostedProgramState: (() => stream.state) as never,
  useHostedBlenderMasterState: (() => stream.master) as never,
  useHostedBlenderSetupState: (() => stream.setup) as never,
  // Each program streams under its own profile's route; one access per program, as the atom keeps.
  useHostedBlenderStreamAccess: ((_environmentId: unknown, profile = "blender") => {
    if (profile === "blender") return { access: stream.access, failure: null };
    const access = (stream.programAccess[String(profile)] ??= {
      ...stream.access,
      wsBase: `wss://t3/${String(profile)}`,
    });
    return { access, failure: null };
  }) as never,
  useHostedProgramProfiles: ((environmentId: unknown) => {
    if (environmentId !== null) stream.profilesAsked += 1;
    return {
      listings: environmentId === null ? null : stream.profiles,
      error: null,
      refresh: () => {},
    };
  }) as never,
}));
// Whether the host serves hosted programs, and so `hostedProgram.listProfiles`.
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScopeDenied: (() => stream.watchDenied) as never,
}));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: (() =>
    new Map([
      [
        "environment-1",
        {
          environment: { capabilities: stream.servesPrograms ? { hostedPrograms: true } : {} },
          // Hosted programs on, as a thread using the pane has them.
          settings: {
            hostedPrograms: { enabled: true, extensions: { blender: { timeline: true } } },
          },
        },
      ],
    ])) as never,
}));

import { attachBlenderInput } from "../blender/blenderInput";
import { ProgramsPanel } from "./ProgramsPanel";
import { BlenderDetails } from "../blender/BlenderDetails";
import { ProgramPanel, FloatingProgram } from "./ProgramPane";
import { createStatsFeed } from "../blender/streamStats";
import { openBlenderPane, useProgramRoleStore } from "../blender/blenderRole";
import { usePreviewMiniPlayerStore } from "~/previewMiniPlayerStore";
import { useKeptCopySelection } from "../blender/keptCopies";

const threadRef = {
  environmentId: EnvironmentId.make("environment-1"),
  threadId: ThreadId.make("thread-1"),
};
const kept = (kind: "closed" | "crashed", relativePath: string, recovery: boolean) => ({
  key: `workspace:${relativePath}`,
  kind,
  file: { kind: "workspace" as const, relativePath },
  recovery,
});
const canReopen = async () => {
  const { hostedProgramEnvironment } = await import("~/state/hostedProgram");
  const { Atom } = await import("effect/reactivity");
  return vi
    .spyOn(hostedProgramEnvironment.reopen, "permissionAtom")
    .mockReturnValue(Atom.make(true) as never);
};
const control = (next: HostedBlenderControl) => act(() => stream.events?.onControl?.(next));
/** The Programs pane, whose rail switches between the working copy and the master. */
const programsPane = (width = 600) => (
  <div style={{ height: 400, width }}>
    <ProgramsPanel threadRef={threadRef} visible composerTarget={threadRef} />
  </div>
);
/** Shows one copy through the rail: Blender is shown, so its click opens the copies menu. */
const showCopy = async (
  screen: Awaited<ReturnType<typeof render>>,
  copy: "Working copy" | "Master",
) => {
  await screen.getByRole("button", { name: "Blender", exact: true }).click();
  await page.getByRole("menuitemradio", { name: new RegExp(`^${copy}`) }).click();
};

/** The app installs keyboard capture at startup; each test starts with a fresh stream. */
const startup = (): Disposable => {
  stream.sent = [];
  stream.sizes = [];
  stream.visible = [];
  stream.clients = 0;
  stream.stopped = 0;
  stream.programAccess = {};
  stream.events = null;
  stream.targets = [];
  stream.commands = [];
  stream.imagesHold = false;
  stream.openFileChanged = false;
  stream.saveHangs = false;
  stream.masterRefused = false;
  useProgramRoleStore.setState({ roles: {}, programs: {}, masterRefusals: {}, sideRequests: {} });
  usePreviewMiniPlayerStore.setState({ byThreadKey: {} });
  useKeptCopySelection.setState({ byThread: {}, dismissedReloads: {} });
  stream.master = { status: "none" };
  stream.state = { status: "running", relativePath: "models/hero.blend", dirty: false };
  stream.annotating = false;
  stream.profiles = null;
  stream.profilesAsked = 0;
  stream.servesPrograms = true;
  stream.watchDenied = false;
  stream.online = [];
  stream.access = {
    httpBase: "https://t3",
    wsBase: "wss://t3/blender",
    credentials: false,
    query: {},
  };
  return { [Symbol.dispose]: installKeyboardCapture() };
};

it("keeps the last frame dimmed under a notice when the link dies, and tells the client when the network goes", async () => {
  using _app = startup();
  await using screen = await render(
    <div style={{ height: 400, width: 600 }}>
      <ProgramPanel threadRef={threadRef} visible composerTarget={threadRef} />
    </div>,
  );
  await expect.element(screen.getByText("Watching")).toBeInTheDocument();
  expect(stream.online).toEqual([true]);
  globalThis.dispatchEvent(new Event("offline"));
  expect(stream.online.length).toBe(2);
  await control({ canOperate: true, controller: "you" });

  // The client gave up a silent link: it let control go and can't reach the stream.
  await act(async () => {
    stream.events?.onControl?.({ canOperate: false, controller: "unclaimed" });
    stream.events?.onStatus("unreachable");
  });
  await expect
    .element(screen.getByText("Can't reach the stream from this network. Still trying."))
    .toBeVisible();
  expect(document.querySelector("canvas")?.className).toContain("opacity-70");
  await expect.element(screen.getByText("Not connected")).toBeInTheDocument();
  // A replacement socket says who controls before its first frame: the toolbar waits for play.
  await control({ canOperate: true, controller: "unclaimed" });
  await expect.element(screen.getByText("Take control")).not.toBeInTheDocument();
  await expect.element(screen.getByText("You're in control")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Watching")).not.toBeInTheDocument();
  // Playing again, control is offered as before.
  await act(async () => stream.events?.onStatus("live"));
  await expect.element(screen.getByText("Take control")).toBeInTheDocument();
});

it("stops watching once the host says this session can't, over the frame it showed", async () => {
  using _app = startup();
  const ui = () => (
    <div style={{ height: 400, width: 600 }}>
      <ProgramPanel threadRef={threadRef} visible composerTarget={threadRef} />
    </div>
  );
  await using screen = await render(ui());
  await expect.element(screen.getByText("Watching")).toBeInTheDocument();
  expect(stream.clients).toBe(1);
  await control({ canOperate: true, controller: "you" });

  stream.watchDenied = true;
  await screen.rerender(ui());
  await expect.element(screen.getByText("This session can't watch this program.")).toBeVisible();
  // The socket is closed, nothing retries, and this device holds no control.
  expect(stream.stopped).toBe(1);
  expect(stream.clients).toBe(1);
  await expect.element(screen.getByText("You're in control")).not.toBeInTheDocument();
});

it("never opens a stream for a session the host has said can't watch", async () => {
  using _app = startup();
  stream.watchDenied = true;
  await using screen = await render(
    <div style={{ height: 400, width: 600 }}>
      <ProgramPanel threadRef={threadRef} visible composerTarget={threadRef} />
    </div>,
  );
  await expect.element(screen.getByText("This session can't watch this program.")).toBeVisible();
  expect(stream.clients).toBe(0);
});

it("takes control on a click, and gives control back on a click outside", async () => {
  using _app = startup();
  await using screen = await render(
    <div>
      <button type="button">Outside</button>
      <div style={{ height: 400, width: 600 }}>
        <ProgramPanel threadRef={threadRef} visible composerTarget={threadRef} />
      </div>
    </div>,
  );
  await expect.element(screen.getByText("Watching")).toBeInTheDocument();
  // Without terminal:operate, the pane stays view-only.
  await expect.element(screen.getByText("Take control")).not.toBeInTheDocument();

  await control({ canOperate: true, controller: "unclaimed" });
  await screen.getByLabelText("Blender viewport").click();
  expect(stream.sent).toEqual([{ type: "takeControl", takeOver: false }]);
  await control({ canOperate: true, controller: "you" });
  await expect.element(screen.getByText("You're in control")).toBeInTheDocument();
  await expect.element(screen.getByText("Fullscreen")).toBeInTheDocument();

  stream.sent = [];
  await screen.getByText("Outside").click();
  expect(stream.sent).toEqual([{ type: "releaseControl" }]);
});

it("shows one status row above the stream: program, which copy, unsaved and details, with nothing laid over the stream", async () => {
  using _app = startup();
  const { hostedProgramEnvironment } = await import("~/state/hostedProgram");
  const { Atom } = await import("effect/reactivity");
  using _quit = vi
    .spyOn(hostedProgramEnvironment.quit, "permissionAtom")
    .mockReturnValue(Atom.make(true) as never);
  stream.state = { status: "running", relativePath: "models/hero.wip-1a2b3c4d.blend", dirty: true };
  stream.master = {
    status: "notOpen",
    relativePath: "models/hero.blend",
    desktop: null,
    desktopDirty: false,
  };
  await using screen = await render(
    <div style={{ height: 400, width: 600 }}>
      <ProgramPanel threadRef={threadRef} visible composerTarget={threadRef} />
    </div>,
  );
  const row = screen.getByRole("group", { name: "Blender status" });
  await expect.element(row).toBeInTheDocument();
  expect(row.element().textContent).toContain("Blender");
  expect(row.element().textContent).toContain("Working copy");
  await expect.element(row.getByText("hero.wip-1a2b3c4d.blend")).toBeInTheDocument();
  await expect.element(row.getByLabelText("Unsaved changes")).toBeInTheDocument();
  // Above the stream, and the only row there.
  const viewport = screen.getByLabelText("Blender viewport").element();
  expect(
    row.element().compareDocumentPosition(viewport) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(screen.container.querySelectorAll('[aria-label="Blender status"]')).toHaveLength(1);
  // The agent's lock is announced where it will appear: the region is there, quiet, beforehand.
  await expect.element(row.getByRole("status")).toBeInTheDocument();
  expect(row.getByRole("status").element().textContent).toBe("");
  expect(viewport.parentElement!.textContent).toBe("");

  // Saved, and without a master: no dot, no copy named.
  const ui = () => (
    <div style={{ height: 400, width: 600 }}>
      <ProgramPanel threadRef={threadRef} visible composerTarget={threadRef} />
    </div>
  );
  stream.state = {
    status: "running",
    relativePath: "models/hero.wip-1a2b3c4d.blend",
    dirty: false,
  };
  stream.master = { status: "none" };
  await screen.rerender(ui());
  await expect.element(row.getByLabelText("Unsaved changes")).not.toBeInTheDocument();
  expect(row.element().textContent).not.toContain("Working copy");

  stream.state = { status: "running", relativePath: "models/hero.wip-1a2b3c4d.blend", dirty: true };
  stream.master = {
    status: "notOpen",
    relativePath: "models/hero.blend",
    desktop: null,
    desktopDirty: false,
  };
  await screen.rerender(ui());
  await row.getByRole("button", { name: "Blender details" }).click();
  const details = page.getByRole("dialog", { name: "Blender details" });
  await expect.element(details).toBeVisible();
  expect(details.element().textContent).toContain("models/hero.wip-1a2b3c4d.blend");
  expect(details.element().textContent).toContain("Working copy of models/hero.blend");
  expect(details.element().textContent).toContain("Unsaved changes");
  expect(details.element().textContent).toContain("Agents can't use Blender");
  await details.getByRole("button", { name: "Quit Blender" }).click();
  await expect.element(page.getByRole("alertdialog")).toBeVisible();
});

/** Blender's shipped project fields: it opens a working copy unless asked otherwise. */
/** Blender as a host lists it: shipped, found by its setup. */
const BLENDER_LISTED = {
  id: "blender",
  name: "Blender",
  icon: "box",
  origin: "shipped",
  hook: { extension: "blender" },
  project: { kind: "file", extensions: [".blend"], defaultOpen: "workingCopy" },
};

it("+ at the rail's foot offers each file program's other open mode, picking from its own files", async () => {
  using _app = startup();
  palette.opened = [];
  const { hostedProgramEnvironment } = await import("~/state/hostedProgram");
  const { Atom } = await import("effect/reactivity");
  using _open = vi
    .spyOn(hostedProgramEnvironment.open, "permissionAtom")
    .mockReturnValue(Atom.make(true) as never);
  stream.state = { status: "stopped" };
  stream.profiles = [
    { profile: BLENDER_LISTED, confirmed: true },
    {
      profile: {
        ...FAKECAD,
        project: { kind: "file", extensions: [".fcad"], defaultOpen: "direct" },
      },
      confirmed: true,
      program: "/usr/bin/fakecad",
    },
  ];
  await using screen = await render(
    <div style={{ height: 400, width: 600 }}>
      <ProgramsPanel
        threadRef={threadRef}
        visible
        composerTarget={threadRef}
        workspaceRoot="/work/acme"
        projectName="Acme"
      />
    </div>,
  );
  await screen.getByRole("button", { name: "Open a program" }).click();
  await page.getByRole("menuitem", { name: /^Open Blender directly/ }).click();
  await screen.getByRole("button", { name: "Open a program" }).click();
  await page.getByRole("menuitem", { name: /^Open FakeCAD as working copy/ }).click();
  const target = {
    environmentId: threadRef.environmentId,
    cwd: "/work/acme",
    projectName: "Acme",
    threadRef,
  };
  expect(palette.opened).toEqual([
    { open: "program-files", target, workingCopy: false },
    {
      open: "program-files",
      target,
      workingCopy: true,
      program: { id: "fakecad", name: "FakeCAD", kind: "file", extensions: [".fcad"] },
    },
  ]);
});

it("+ at the rail's foot opens a folder program's folder picker, and starts one with no project", async () => {
  using _app = startup();
  palette.opened = [];
  const { hostedProgramEnvironment } = await import("~/state/hostedProgram");
  const { ProgramOpenRequests } = await import("./paletteOpen");
  const { Atom } = await import("effect/reactivity");
  using _open = vi
    .spyOn(hostedProgramEnvironment.open, "permissionAtom")
    .mockReturnValue(Atom.make(true) as never);
  using _openProgram = vi
    .spyOn(hostedProgramEnvironment.openProgram, "permissionAtom")
    .mockReturnValue(Atom.make(true) as never);
  stream.state = { status: "stopped" };
  const none = { kind: "none", extensions: [], defaultOpen: "direct" };
  stream.profiles = [
    { profile: BLENDER_LISTED, confirmed: true },
    {
      profile: {
        id: "sampler",
        name: "Sampler",
        icon: "music",
        project: { ...none, kind: "folder" },
      },
      confirmed: true,
      program: "/usr/bin/sampler",
    },
    {
      profile: { id: "scope", name: "Scope", icon: "activity", project: none },
      confirmed: true,
      program: "/usr/bin/scope",
    },
  ];
  await using screen = await render(
    <div style={{ height: 400, width: 600 }}>
      <ProgramOpenRequests />
      <ProgramsPanel
        threadRef={threadRef}
        visible
        composerTarget={threadRef}
        workspaceRoot="/work/acme"
        projectName="Acme"
      />
    </div>,
  );
  await screen.getByRole("button", { name: "Open a program" }).click();
  // A folder is never copied: it has one way to open.
  await expect
    .element(page.getByRole("menuitem", { name: /^Open Sampler (directly|as working copy)/ }))
    .not.toBeInTheDocument();
  await page.getByRole("menuitem", { name: /^Sampler/ }).click();
  expect(palette.opened).toEqual([
    {
      open: "program-files",
      target: {
        environmentId: threadRef.environmentId,
        cwd: "/work/acme",
        projectName: "Acme",
        threadRef,
      },
      program: { id: "sampler", name: "Sampler", kind: "folder", extensions: [] },
    },
  ]);
  await screen.getByRole("button", { name: "Open a program" }).click();
  await page.getByRole("menuitem", { name: /^Scope/ }).click();
  await vi.waitFor(() =>
    expect(
      stream.commands
        .filter((command) => command.label.endsWith("hosted-program:open"))
        .map((command) => (command.value as { readonly input: unknown }).input),
    ).toEqual([{ threadId: threadRef.threadId, profile: "scope" }]),
  );
  expect(document.body.textContent).not.toContain("Coming with more programs");
});

it("+ at the rail's foot opens Blender's .blend picker for the pane's own thread, and offers Create with agent", async () => {
  using _app = startup();
  palette.opened = [];
  const { hostedProgramEnvironment } = await import("~/state/hostedProgram");
  const { Atom } = await import("effect/reactivity");
  using _open = vi
    .spyOn(hostedProgramEnvironment.open, "permissionAtom")
    .mockReturnValue(Atom.make(true) as never);
  using _create = vi
    .spyOn(hostedProgramEnvironment.createWithAgent, "permissionAtom")
    .mockReturnValue(Atom.make(true) as never);
  stream.state = { status: "stopped" };
  stream.profiles = [
    { profile: BLENDER_LISTED, confirmed: true },
    {
      profile: {
        id: "krita",
        name: "Krita",
        icon: "brush",
        project: { kind: "file", extensions: [".kra"], defaultOpen: "direct" },
      },
      confirmed: true,
      program: "/usr/bin/krita",
    },
  ];
  await using screen = await render(
    <div style={{ height: 400, width: 600 }}>
      <ProgramsPanel
        threadRef={threadRef}
        visible
        composerTarget={threadRef}
        workspaceRoot="/work/acme"
        projectName="Acme"
      />
    </div>,
  );
  await screen.getByRole("button", { name: "Open a program" }).click();
  // The host's profiles, by their own names and icons.
  const krita = page.getByRole("menuitem", { name: /^Krita/ });
  await expect.element(krita).not.toHaveAttribute("aria-disabled", "true");
  expect(krita.element().querySelector(".lucide-brush")).not.toBeNull();
  expect(
    page
      .getByRole("menuitem", { name: /^Blender/ })
      .element()
      .querySelector(".lucide-box"),
  ).not.toBeNull();
  // Offered to a session that may start setup threads; it opens its form in Settings.
  await expect
    .element(page.getByRole("menuitem", { name: /Create with agent/ }))
    .not.toHaveAttribute("aria-disabled", "true");
  await page.getByRole("menuitem", { name: /^Blender/ }).click();
  expect(palette.opened).toEqual([
    {
      open: "program-files",
      target: {
        environmentId: threadRef.environmentId,
        cwd: "/work/acme",
        projectName: "Acme",
        threadRef,
      },
    },
  ]);
});

it("says unsaved is unknown, on the rail, in the row and in ⓘ, until Blender has reported its file", async () => {
  using _app = startup();
  stream.state = {
    status: "running",
    relativePath: "models/hero.blend",
    dirty: false,
    unsavedUnknown: true,
  };
  await using screen = await render(programsPane());
  const marks = () =>
    [
      ...screen
        .getByRole("button", { name: "Blender", exact: true })
        .element()
        .querySelectorAll("[data-mark]"),
    ].map((mark) => mark.getAttribute("data-mark"));
  await expect.element(screen.getByRole("button", { name: "Blender", exact: true })).toBeVisible();
  expect(marks()).toEqual(["running", "unsaved-unknown"]);
  const row = screen.getByRole("group", { name: "Blender status" });
  await expect.element(row.getByLabelText("Can't tell if unsaved")).toBeInTheDocument();
  await row.getByRole("button", { name: "Blender details" }).click();
  const details = page.getByRole("dialog", { name: "Blender details" });
  await expect.element(details.getByText("Unsaved: can't tell")).toBeVisible();
  expect(details.element().textContent).not.toContain("Saved");

  // Once Blender has said, its word stands.
  stream.state = { status: "running", relativePath: "models/hero.blend", dirty: false };
  await screen.rerender(programsPane());
  await expect.poll(marks).toEqual(["running"]);
  await expect.element(row.getByLabelText("Can't tell if unsaved")).not.toBeInTheDocument();
});

it("never asks a host from before hosted programs for its profiles, offering Blender", async () => {
  using _app = startup();
  const { hostedProgramEnvironment } = await import("~/state/hostedProgram");
  const { Atom } = await import("effect/reactivity");
  using _open = vi
    .spyOn(hostedProgramEnvironment.open, "permissionAtom")
    .mockReturnValue(Atom.make(true) as never);
  stream.state = { status: "stopped" };
  stream.servesPrograms = false;
  await using screen = await render(programsPane());
  await screen.getByRole("button", { name: "Open a program" }).click();
  await expect.element(page.getByRole("menuitem", { name: /^Blender/ })).toBeVisible();
  expect(stream.profilesAsked).toBe(0);
});

it("says in the status row and ⓘ that the program waits at its own save prompt, with no banner", async () => {
  using _app = startup();
  stream.state = {
    status: "running",
    relativePath: "models/hero.blend",
    dirty: true,
    waitingAtPrompt: { program: "Blender" },
  };
  await using screen = await render(
    <div style={{ height: 400, width: 600 }}>
      <ProgramPanel threadRef={threadRef} visible composerTarget={threadRef} />
    </div>,
  );
  const row = screen.getByRole("group", { name: "Blender status" });
  await expect
    .element(row.getByText("Blender is waiting for you to save or discard."))
    .toBeInTheDocument();
  // Said once on the pane: nothing else repeats it between the row and the stream.
  expect(screen.container.textContent?.split("is waiting for you to save or discard.").length).toBe(
    2,
  );
  await row.getByRole("button", { name: "Blender details" }).click();
  const details = page.getByRole("dialog", { name: "Blender details" });
  await expect
    .element(details.getByText("Blender is waiting for you to save or discard."))
    .toBeVisible();
});

it("keeps the status row, naming the program and the copy, over every card", async () => {
  using _app = startup();
  stream.state = { status: "stopped" };
  const ui = () => (
    <div style={{ height: 400, width: 600 }}>
      <ProgramPanel threadRef={threadRef} visible composerTarget={threadRef} />
    </div>
  );
  await using screen = await render(ui());
  const row = () => screen.getByRole("group", { name: "Blender status" });
  await expect.element(screen.getByText("Nothing running")).toBeInTheDocument();
  await expect.element(row()).toHaveTextContent("Blender");

  stream.master = {
    status: "notOpen",
    relativePath: "models/hero.blend",
    desktop: null,
    desktopDirty: false,
  };
  await act(() => useProgramRoleStore.getState().setRole(threadRef, "master"));
  await screen.rerender(ui());
  await expect.element(screen.getByText("Master not open in T3 Code")).toBeInTheDocument();
  expect(row().element().textContent).toContain("Master");
  await expect.element(row().getByText("hero.blend", { exact: true })).toBeInTheDocument();

  await act(() => useProgramRoleStore.getState().setRole(threadRef, "working"));
  await expect.element(screen.getByText("Nothing running")).toBeInTheDocument();
  expect(row().element().textContent).toContain("Working copy");
});

it("names the file preview's button in quotes in German when nothing runs", async () => {
  using _app = startup();
  stream.state = { status: "stopped" };
  await using screen = await render(
    <div style={{ height: 400, width: 600 }}>
      <ProgramPanel threadRef={threadRef} visible composerTarget={threadRef} />
    </div>,
    { locale: "de" },
  );
  await expect.element(screen.getByText(/wähle „In Hosted Blender öffnen“\.$/)).toBeInTheDocument();
});

it("never re-renders a closed ⓘ for the stream's figures, and an open one only for its memory", async () => {
  using _app = startup();
  const feed = createStatsFeed();
  let renders = 0;
  const tick = (framesPerSecond: number, memoryBytes: number | null) =>
    act(() =>
      feed.update((current) => ({
        ...current,
        rate: { framesPerSecond, bitsPerSecond: 4_000_000 },
        server: { type: "stats", encoder: "x264enc", target: "window", memoryBytes },
      })),
    );
  await using screen = await render(
    <Profiler id="details" onRender={() => (renders += 1)}>
      <BlenderDetails
        threadRef={threadRef}
        state={{ status: "running", relativePath: "models/hero.blend", dirty: false }}
        copy={null}
        feed={feed}
        canQuit={false}
        quit={{ quitting: false, request: () => {}, dialog: null } as never}
        program={{ id: "blender", name: "Blender" }}
      />
    </Profiler>,
  );
  const closed = renders;
  for (const fps of [30, 31, 32, 33]) await tick(fps, 1_073_741_824);
  expect(renders, "a closed ⓘ watches nothing").toBe(closed);

  await screen.getByRole("button", { name: "Blender details" }).click();
  const details = page.getByRole("dialog", { name: "Blender details" });
  await expect.element(details.getByText("Blender memory 1.00 GB")).toBeVisible();
  await tick(34, 2_147_483_648);
  await expect.element(details.getByText("Blender memory 2.00 GB")).toBeVisible();
});

it("while the agent's call runs, the status row says input is refused, clicks reach nothing, and Screenshot still works", async () => {
  const blender = annotationSetup("thread-blender-agent-lock", "window");
  stream.state = { ...annotatedCopy, agentActing: true };
  await using screen = await render(blender.element, annotationPane());
  await control({ canOperate: true, controller: "unclaimed" });
  const row = screen.getByRole("group", { name: "Blender status" });
  await expect
    .element(row.getByRole("status"))
    .toHaveTextContent("Agent is working: input refused");
  // No take control while it is refused.
  await expect.element(row.getByRole("button", { name: "Take control" })).not.toBeInTheDocument();

  await screen.getByTestId("agent-blocked").click();
  expect(stream.sent, "a refused click takes no control").toEqual([]);
  // Said once, in the row: nothing is laid over the stream.
  expect(screen.getByTestId("agent-blocked").element().textContent).toBe("");

  await userEvent.click(row.getByRole("button", { name: "Screenshot & annotate" }));
  await expect
    .element(screen.getByRole("img", { name: "Frozen 3D view to annotate" }))
    .toBeVisible();
  expect(stream.sent).toEqual([]);
});

/** What each mouse event left the browser to do, read on the window after every handler ran. */
const watchDefaults = () => {
  const log: string[] = [];
  const types = ["pointerup", "mousedown", "mouseup", "auxclick", "contextmenu", "paste"];
  const listener = (event: Event) => {
    const button = event instanceof MouseEvent ? `:${event.button}` : "";
    log.push(`${event.type}${button}${event.defaultPrevented ? " prevented" : ""}`);
  };
  for (const type of types) window.addEventListener(type, listener);
  return {
    log,
    [Symbol.dispose]: () => {
      for (const type of types) window.removeEventListener(type, listener);
    },
  };
};

/** A composer holding the document's selection, and the pane beside it, both real targets. */
const paneBesideComposer = async () => {
  const screen = await render(
    <div>
      <div contentEditable suppressContentEditableWarning aria-label="Composer">
        draft
      </div>
      <div style={{ height: 400, width: 600 }}>
        <ProgramPanel threadRef={threadRef} visible composerTarget={threadRef} />
      </div>
    </div>,
  );
  const composer = screen.getByLabelText("Composer").element() as HTMLElement;
  // The person typed in the composer before going to the pane.
  composer.focus();
  window.getSelection()?.selectAllChildren(composer);
  window.getSelection()?.collapseToEnd();
  const viewport = screen.getByLabelText("Blender viewport").element() as HTMLElement;
  const at = (element: Element) => {
    const rect = element.getBoundingClientRect();
    return [rect.left + rect.width / 2, rect.top + rect.height / 2] as const;
  };
  return { screen, composer, viewport, inside: at(viewport), outside: at(composer) };
};

it("B6: a middle press takes control and focus, is swallowed, and its drag navigates once granted", async () => {
  using _app = startup();
  const pane = await paneBesideComposer();
  await using _screen = pane.screen;
  using defaults = watchDefaults();

  // A view-only pane swallows the middle and thumb buttons and sends nothing.
  await control({ canOperate: false, controller: "unclaimed" });
  await commands.pointerMove(...pane.inside);
  await commands.pointerDown("middle");
  await commands.pointerUp("middle");
  // Back and Forward, which Playwright's mouse can't press.
  const canvas = pane.viewport.querySelector("canvas")!;
  for (const button of [3, 4]) {
    for (const type of ["mousedown", "mouseup", "auxclick"]) {
      canvas.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button }));
    }
  }
  expect(stream.sent, "view-only").toEqual([]);
  expect(defaults.log, "view-only").toEqual([
    "mousedown:1 prevented",
    "pointerup:1 prevented",
    "mouseup:1 prevented",
    "auxclick:1 prevented",
    ...[3, 4].flatMap((button) =>
      ["mousedown", "mouseup", "auxclick"].map((type) => `${type}:${button} prevented`),
    ),
  ]);
  defaults.log.length = 0;

  await control({ canOperate: true, controller: "unclaimed" });
  await commands.pointerMove(...pane.inside);
  await commands.pointerDown("middle");
  expect(stream.sent).toEqual([{ type: "takeControl", takeOver: false }]);
  expect(document.activeElement).toBe(pane.viewport);
  await control({ canOperate: true, controller: "you" });
  // Still held once control arrives, so the drag goes on to orbit, then ends outside the pane.
  await commands.pointerMove(pane.inside[0] + 5, pane.inside[1] + 5);
  await commands.pointerMove(...pane.outside);
  await commands.pointerUp("middle");
  // And a plain middle click once in control.
  await commands.pointerMove(...pane.inside);
  await commands.pointerDown("middle");
  await commands.pointerUp("middle");
  await vi.waitFor(() =>
    expect(stream.sent.filter((message) => message.type !== "pointer")).toEqual([
      { type: "takeControl", takeOver: false },
      { type: "button", button: 274, pressed: true },
      { type: "button", button: 274, pressed: false },
      { type: "button", button: 274, pressed: true },
      { type: "button", button: 274, pressed: false },
    ]),
  );
  expect(document.activeElement).toBe(pane.viewport);
  expect(pane.composer.textContent).toBe("draft");
  // Nothing was left for Chromium to act on: no autoscroll, no primary-selection paste.
  expect(defaults.log).toEqual([
    "mousedown:1 prevented",
    "pointerup:1 prevented",
    "mouseup:1 prevented",
    "auxclick:1 prevented",
    "mousedown:1 prevented",
    "pointerup:1 prevented",
    "mouseup:1 prevented",
    "auxclick:1 prevented",
  ]);
});

it("B6: a right click takes control and focus, and Blender gets that click, without a menu", async () => {
  using _app = startup();
  const pane = await paneBesideComposer();
  await using _screen = pane.screen;
  await control({ canOperate: true, controller: "unclaimed" });
  using defaults = watchDefaults();
  await commands.pointerMove(...pane.inside);
  await commands.pointerDown("right");
  await commands.pointerUp("right");
  expect(stream.sent).toEqual([{ type: "takeControl", takeOver: false }]);
  expect(document.activeElement).toBe(pane.viewport);
  // Released before the grant: Blender gets the whole click where it was made, once.
  await control({ canOperate: true, controller: "you" });
  expect(stream.sent.slice(1)).toEqual([
    { type: "pointer", x: expect.any(Number), y: expect.any(Number) },
    { type: "button", button: 273, pressed: true },
    { type: "button", button: 273, pressed: false },
  ]);
  expect(document.activeElement).toBe(pane.viewport);
  expect(defaults.log.filter((entry) => entry.startsWith("contextmenu"))).toEqual([
    "contextmenu:2 prevented",
  ]);

  // N3: a right press dragged out of the pane and let go before the grant is never left held.
  await control({ canOperate: true, controller: "unclaimed" });
  stream.sent = [];
  await commands.pointerMove(...pane.inside);
  await commands.pointerDown("right");
  await commands.pointerMove(...pane.outside);
  await commands.pointerUp("right");
  await control({ canOperate: true, controller: "you" });
  expect(
    stream.sent.filter((message) => message.type !== "pointer"),
    "dragged out",
  ).toEqual([
    { type: "takeControl", takeOver: false },
    { type: "button", button: 273, pressed: true },
    { type: "button", button: 273, pressed: false },
  ]);
});

/** One wheel notch over the middle of the pane, as Chromium reports it. */
const wheelNotch = (
  pane: { readonly viewport: HTMLElement; readonly inside: readonly [number, number] },
  down = true,
) => {
  const event = new WheelEvent("wheel", {
    bubbles: true,
    cancelable: true,
    clientX: pane.inside[0],
    clientY: pane.inside[1],
    deltaY: down ? 100 : -100,
  });
  Object.defineProperty(event, "wheelDeltaY", { value: down ? -120 : 120 });
  pane.viewport.querySelector("canvas")!.dispatchEvent(event);
  return event;
};

it("B15: a scroll over a view-only pane takes control and focus, and every notch zooms where it was made once granted", async () => {
  using _app = startup();
  const pane = await paneBesideComposer();
  await using _screen = pane.screen;
  await control({ canOperate: true, controller: "unclaimed" });
  // The last notch is made elsewhere, so it goes where it was made.
  const elsewhere = {
    viewport: pane.viewport,
    inside: [pane.inside[0] + 40, pane.inside[1] + 30] as const,
  };
  const notches = [wheelNotch(pane), wheelNotch(pane), wheelNotch(elsewhere, false)];
  expect(notches.map((event) => event.defaultPrevented)).toEqual([true, true, true]);
  expect(stream.sent).toEqual([{ type: "takeControl", takeOver: false }]);
  expect(document.activeElement).toBe(pane.viewport);
  await control({ canOperate: true, controller: "you" });
  // Where the pointer is, so the zoom goes there.
  const at = { type: "pointer", x: expect.any(Number), y: expect.any(Number) };
  expect(stream.sent.slice(1)).toEqual([
    at,
    { type: "scroll", axis: "vertical", source: "wheel", value: 15, steps: 1 },
    { type: "scroll", axis: "vertical", source: "wheel", value: 15, steps: 1 },
    at,
    { type: "scroll", axis: "vertical", source: "wheel", value: -15, steps: -1 },
  ]);
  expect(stream.sent[4], "the last notch, where it was made").not.toEqual(stream.sent[1]);
  // In control, a scroll reaches Blender once, as before.
  expect(wheelNotch(pane).defaultPrevented).toBe(true);
  expect(stream.sent.filter((message) => message.type === "scroll")).toHaveLength(4);
  expect(document.activeElement).toBe(pane.viewport);
});

it("B15: a scroll takes nothing while another device is in control or a take over waits, the viewer can't operate, or no frame shows", async () => {
  using _app = startup();
  const pane = await paneBesideComposer();
  await using _screen = pane.screen;
  await control({ canOperate: true, controller: "another-viewer" });
  expect(wheelNotch(pane).defaultPrevented).toBe(true);
  await control({ canOperate: false, controller: "unclaimed" });
  expect(wheelNotch(pane).defaultPrevented).toBe(true);
  // Still connecting: the spinner shows and the canvas is hidden.
  await act(() => stream.events?.onStatus("connecting"));
  await control({ canOperate: true, controller: "unclaimed" });
  expect(wheelNotch(pane).defaultPrevented).toBe(true);
  expect(stream.sent).toEqual([]);
  expect(document.activeElement).toBe(pane.composer);

  // While a take over waits for its grant, a scroll never reaches Blender.
  await act(() => stream.events?.onStatus("live"));
  await control({ canOperate: true, controller: "another-viewer" });
  await pane.screen.getByText("Take over").click();
  expect(wheelNotch(pane).defaultPrevented).toBe(true);
  await control({ canOperate: true, controller: "you" });
  expect(stream.sent, "a pending Take over").toEqual([{ type: "takeControl", takeOver: true }]);
});

it("offers Take over while another device is in control, and says when control is lost", async () => {
  using _app = startup();
  await using screen = await render(
    <div style={{ height: 400, width: 600 }}>
      <ProgramPanel threadRef={threadRef} visible composerTarget={threadRef} />
    </div>,
  );
  await control({ canOperate: true, controller: "another-viewer" });
  await expect.element(screen.getByText("Another device is in control")).toBeInTheDocument();
  // A click on the stream never takes control from someone else.
  await screen.getByLabelText("Blender viewport").click();
  expect(stream.sent).toEqual([]);
  await screen.getByText("Take over").click();
  expect(stream.sent).toEqual([{ type: "takeControl", takeOver: true }]);

  using toast = vi.spyOn(toastManager, "add");
  await control({ canOperate: true, controller: "you" });
  expect(toast).not.toHaveBeenCalled();
  await control({ canOperate: true, controller: "another-viewer" });
  expect(toast).toHaveBeenCalledWith(
    expect.objectContaining({ title: "Another device took control of Blender" }),
  );
});

it("gives back a take still on its way when the user clicks away first", async () => {
  using _app = startup();
  await using screen = await render(
    <div>
      <button type="button">Outside</button>
      <div style={{ height: 400, width: 600 }}>
        <ProgramPanel threadRef={threadRef} visible composerTarget={threadRef} />
      </div>
    </div>,
  );
  await control({ canOperate: true, controller: "unclaimed" });
  await screen.getByLabelText("Blender viewport").click();
  // The grant hasn't arrived; leaving now must still undo the take.
  await screen.getByText("Outside").click();
  expect(stream.sent).toEqual([
    { type: "takeControl", takeOver: false },
    { type: "releaseControl" },
  ]);

  // A Take over whose previous controller let go, granted after focus moved elsewhere in T3.
  stream.sent = [];
  await control({ canOperate: true, controller: "another-viewer" });
  await screen.getByText("Take over").click();
  await control({ canOperate: true, controller: "unclaimed" });
  await screen.getByText("Outside").click();
  await control({ canOperate: true, controller: "you" });
  expect(stream.sent, "a Take over granted after focus left").toEqual([
    { type: "takeControl", takeOver: true },
    { type: "releaseControl" },
  ]);
});

it("B19: asks about other threads' held copies once the master moved on, and Delete, once confirmed, or Keep answers for them", async () => {
  using _app = startup();
  const { hostedProgramEnvironment } = await import("~/state/hostedProgram");
  const { Atom } = await import("effect/reactivity");
  using _delete = vi
    .spyOn(hostedProgramEnvironment.deleteHeld, "permissionAtom")
    .mockReturnValue(Atom.make(true) as never);
  stream.state = {
    status: "stopped",
    heldBehind: {
      copies: [
        { id: "held-a", heldAt: 1 },
        { id: "held-b", heldAt: 2 },
      ],
      master: "models/hero.blend",
      threadTitles: ["Hero pass", "Rig fix"],
      bytes: 3 * 1024 * 1024,
      expiresAt: new Date(2026, 11, 20).getTime(),
    },
  };
  await using screen = await render(
    <div style={{ height: 400, width: 600 }}>
      <ProgramPanel threadRef={threadRef} visible composerTarget={threadRef} />
    </div>,
  );
  await screen.getByRole("button", { name: "Delete" }).click();
  // Nothing is deleted until the person confirms, told which copies and why it may matter.
  const confirm = screen.getByRole("alertdialog");
  await expect.element(confirm).toBeInTheDocument();
  expect(stream.commands).toEqual([]);
  // Held again from another client while it is open: it still deletes only what it shows.
  stream.state = {
    status: "stopped",
    heldBehind: {
      copies: [{ id: "held-a", heldAt: 9 }],
      master: "models/hero.blend",
      threadTitles: ["Hero pass"],
      bytes: 3 * 1024 * 1024,
      expiresAt: new Date(2026, 11, 20).getTime(),
    },
  };
  await screen.rerender(
    <div style={{ height: 400, width: 600 }}>
      <ProgramPanel threadRef={threadRef} visible composerTarget={threadRef} />
    </div>,
  );
  await expect.element(confirm).toBeInTheDocument();
  await confirm.getByRole("button", { name: "Delete" }).click();
  await expect.element(confirm).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Keep" }).click();
  expect(stream.commands).toEqual([
    {
      label: "environment-data:hosted-blender:delete-held",
      value: {
        environmentId: threadRef.environmentId,
        input: {
          copies: [
            { id: "held-a", heldAt: 1 },
            { id: "held-b", heldAt: 2 },
          ],
        },
      },
    },
    {
      label: "environment-data:hosted-blender:keep-held",
      value: {
        environmentId: threadRef.environmentId,
        input: { copies: [{ id: "held-a", heldAt: 9 }] },
      },
    },
  ]);
});

it("shows each kept file's card, naming its own file, and acts on that file", async () => {
  using _app = startup();
  const running = stream.state;
  try {
    stream.state = {
      status: "closed",
      copies: [
        {
          key: "outside:/elsewhere/outside.blend",
          kind: "closed",
          file: { kind: "outside", path: "/elsewhere/outside.blend" },
          recovery: true,
          copyPath: "/srv/state/copy.blend",
        },
        kept("crashed", "models/hero.blend", true),
      ],
    };
    await using pane = await render(
      <ProgramPanel threadRef={threadRef} visible composerTarget={threadRef} />,
    );
    // Outside the project: named, located, and only discardable.
    await expect
      .element(pane.getByText("outside.blend is outside this project", { exact: false }))
      .toBeInTheDocument();
    await expect
      .element(pane.getByText("/srv/state/copy.blend", { exact: false }))
      .toBeInTheDocument();
    // The other file's copy is a click away, and its card is that file's.
    await pane.getByRole("button", { name: "hero.blend" }).click();
    await expect.element(pane.getByText("Blender crashed")).toBeInTheDocument();
    await expect
      .element(pane.getByText("hero.blend stopped unexpectedly", { exact: false }))
      .toBeInTheDocument();
    await expect.element(pane.getByRole("button", { name: "outside.blend" })).toBeInTheDocument();

    // The float shows nothing for an ended Blender, and opens no stream.
    await using float = await render(
      <div style={{ height: 180, width: 320 }}>
        <FloatingProgram threadRef={threadRef} onFrameSize={() => undefined} />
      </div>,
    );
    expect(float.container.textContent, "the float").toBe("");
    expect(stream.clients, "no stream for an ended Blender").toBe(0);
  } finally {
    stream.state = running;
  }
});

it("asks with the quit dialog when image edits hold a quit, and says so in the pane meanwhile", async () => {
  using _app = startup();
  stream.imagesHold = true;
  const { hostedProgramEnvironment } = await import("~/state/hostedProgram");
  const { Atom } = await import("effect/reactivity");
  using _quit = vi
    .spyOn(hostedProgramEnvironment.quit, "permissionAtom")
    .mockReturnValue(Atom.make(true) as never);
  const ui = () => (
    <div style={{ height: 400, width: 600 }}>
      <ProgramPanel threadRef={threadRef} visible composerTarget={threadRef} />
    </div>
  );
  const line = "Blender has unsaved image edits, which quitting without saving discards.";
  const quits = () =>
    stream.commands.filter((command) => command.label.endsWith(":quit")).map(({ value }) => value);
  {
    await using screen = await render(ui());
    await control({ canOperate: true, controller: "unclaimed" });
    await screen.getByRole("button", { name: "Blender details" }).click();
    await page.getByRole("button", { name: "Quit Blender" }).click();
    await expect.element(screen.getByText(line)).toBeVisible();
    await act(() =>
      (
        screen.getByRole("button", { name: "Quit without saving" }).element() as HTMLElement
      ).click(),
    );
    await vi.waitFor(() => expect(quits()).toHaveLength(2));
    expect(quits()).toEqual([
      {
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, save: false, profile: "blender" },
      },
      {
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, save: false, discard: true, profile: "blender" },
      },
    ]);
  }
  // A settle held meanwhile: the pane says why Blender stayed open, and its Quit asks at once.
  stream.commands = [];
  const openFile = { kind: "workspace", relativePath: "models/hero.blend" } as const;
  stream.state = {
    status: "running",
    relativePath: "models/hero.blend",
    dirty: false,
    openFile,
    quitHeld: "images",
  };
  await using screen = await render(ui());
  await expect
    .element(screen.getByText(/Blender stayed open: quitting would lose its unsaved image edits/))
    .toBeVisible();
  await screen.getByRole("button", { name: "Quit…" }).click();
  await expect.element(screen.getByText(line)).toBeVisible();
  expect(quits()).toEqual([]);
  // Save and quit names the file the dialog showed, as Quit without saving does.
  await screen.getByRole("button", { name: "Save and quit" }).click();
  await vi.waitFor(() => expect(quits()).toHaveLength(1));
  expect(quits()[0]).toEqual({
    environmentId: threadRef.environmentId,
    input: { threadId: threadRef.threadId, save: true, openFile, profile: "blender" },
  });
});

it("keeps the quit dialog on the file it asked about, asking afresh once Blender has another open, and Quit without saving open while a save waits", async () => {
  using _app = startup();
  const { hostedProgramEnvironment } = await import("~/state/hostedProgram");
  const { Atom } = await import("effect/reactivity");
  using _quit = vi
    .spyOn(hostedProgramEnvironment.quit, "permissionAtom")
    .mockReturnValue(Atom.make(true) as never);
  const running = stream.state;
  const hero = { kind: "workspace", relativePath: "models/hero.blend" } as const;
  const other = { kind: "workspace", relativePath: "models/other.blend" } as const;
  const opened = (openFile: typeof hero | typeof other) => ({
    status: "running",
    relativePath: "models/hero.blend",
    dirty: true,
    openFile,
  });
  const ui = () => (
    <div style={{ height: 400, width: 600 }}>
      <ProgramPanel threadRef={threadRef} visible composerTarget={threadRef} />
    </div>
  );
  const quits = () =>
    stream.commands.filter((command) => command.label.endsWith(":quit")).map(({ value }) => value);
  try {
    stream.state = opened(hero);
    await using screen = await render(ui());
    await control({ canOperate: true, controller: "unclaimed" });
    await screen.getByRole("button", { name: "Blender details" }).click();
    await page.getByRole("button", { name: "Quit Blender" }).click();
    await expect
      .element(screen.getByText("Save changes to hero.blend before quitting?"))
      .toBeVisible();
    // Another device opens other.blend while the dialog is up: what it asked is void.
    stream.state = opened(other);
    await screen.rerender(ui());
    await expect
      .element(screen.getByText("Blender has other.blend open now.", { exact: false }))
      .toBeVisible();
    await expect
      .element(screen.getByText("Save changes to other.blend before quitting?"))
      .toBeVisible();
    expect(quits()).toEqual([]);
    // Blender opened yet another before the save reached it: refused, and the dialog asks again.
    stream.openFileChanged = true;
    await screen.getByRole("button", { name: "Save and quit" }).click();
    await vi.waitFor(() => expect(quits()).toHaveLength(1));
    expect(quits()[0]).toEqual({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, save: true, openFile: other, profile: "blender" },
    });
    await expect
      .element(screen.getByText("Blender has other.blend open now.", { exact: false }))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Save and quit" })).toBeVisible();

    // A Save and quit that never ends in a busy Blender: Quit without saving is the way out.
    stream.saveHangs = true;
    await screen.getByRole("button", { name: "Save and quit" }).click();
    await expect.element(screen.getByRole("button", { name: "Save and quit" })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Quit without saving" })).toBeEnabled();
    await screen.getByRole("button", { name: "Quit without saving" }).click();
    await vi.waitFor(() => expect(quits()).toHaveLength(3));
    expect(quits()[2], "the discard beside the waiting save").toEqual({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        save: false,
        discard: true,
        openFile: other,
        profile: "blender",
      },
    });
  } finally {
    stream.state = running;
  }
});

it("offers a reload's copy as older than the file, opening the file first", async () => {
  using _app = startup();
  using _reopen = await canReopen();
  stream.state = {
    status: "closed",
    copies: [{ ...kept("closed", "models/hero.blend", true), reloaded: true }],
  };
  await using pane = await render(
    <ProgramPanel threadRef={threadRef} visible composerTarget={threadRef} />,
  );
  await expect
    .element(pane.getByText("The file on disk is newer than them", { exact: false }))
    .toBeInTheDocument();
  await expect.element(pane.getByRole("button", { name: "Reopen" })).not.toBeInTheDocument();
  const open = pane.getByRole("button", { name: "Open as last saved" }).element();
  const restore = pane.getByRole("button", { name: "Restore changes" }).element();
  expect(open.compareDocumentPosition(restore) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await pane.getByRole("button", { name: "Open as last saved" }).click();
  expect(stream.commands.at(-1)?.value).toMatchObject({ input: { restore: false } });
});

it("shows where a copy is once its file is gone, offering no open of the file as saved", async () => {
  using _app = startup();
  using _reopen = await canReopen();
  stream.state = {
    status: "closed",
    copies: [
      {
        ...kept("closed", "models/hero.blend", true),
        missing: true,
        copyPath: "/srv/state/session.blend",
      },
    ],
  };
  await using pane = await render(
    <ProgramPanel threadRef={threadRef} visible composerTarget={threadRef} />,
  );
  await expect
    .element(pane.getByText("hero.blend is no longer in this project", { exact: false }))
    .toBeInTheDocument();
  await expect
    .element(pane.getByText("/srv/state/session.blend", { exact: false }))
    .toBeInTheDocument();
  await expect.element(pane.getByRole("button", { name: "Copy path" })).toBeInTheDocument();
  await expect
    .element(pane.getByRole("button", { name: "Open as last saved" }))
    .not.toBeInTheDocument();
});

it("sizes the display in real pixels, and says when the window or Settings hides the pane", async () => {
  using _app = startup();
  const pane = (hidden: boolean) => (
    <HiddenThreadContext value={hidden}>
      <div style={{ height: 400, width: 600 }}>
        <ProgramPanel threadRef={threadRef} visible composerTarget={threadRef} />
      </div>
    </HiddenThreadContext>
  );
  await using screen = await render(pane(false));
  const viewport = screen.getByLabelText("Blender viewport").element() as HTMLElement;
  const ratio = window.devicePixelRatio || 1;
  await vi.waitFor(() =>
    expect(stream.sizes.at(-1)).toEqual([
      viewport.clientWidth * ratio,
      viewport.clientHeight * ratio,
    ]),
  );
  expect(stream.visible).toEqual([true]);

  const visibility = Object.getOwnPropertyDescriptor(Document.prototype, "visibilityState")!;
  let state: DocumentVisibilityState = "hidden";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  try {
    document.dispatchEvent(new Event("visibilitychange"));
    state = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
  } finally {
    Object.defineProperty(document, "visibilityState", visibility);
  }
  expect(stream.visible).toEqual([true, false, true]);

  // Settings or Usage cover its thread while the window is visible.
  await screen.rerender(pane(true));
  expect(stream.visible.at(-1), "covered by Settings").toBe(false);
  await screen.rerender(pane(false));
  expect(stream.visible.at(-1), "uncovered").toBe(true);
  // The stream stays connected throughout, so control and the decoder survive.
  expect(stream.clients).toBe(1);
});

it("floats watch-only: no size for the display, no control, and the frame size for its layout", async () => {
  using _app = startup();
  const frameSizes: unknown[] = [];
  await using screen = await render(
    <div style={{ height: 180, width: 320 }}>
      <FloatingProgram threadRef={threadRef} onFrameSize={(size) => frameSizes.push(size)} />
    </div>,
  );
  await control({ canOperate: true, controller: "unclaimed" });
  const viewport = screen.getByLabelText("Blender viewport");
  await viewport.click();
  // The chat behind it still scrolls.
  const scroll = wheelNotch({ viewport: viewport.element() as HTMLElement, inside: [0, 0] });
  expect(scroll.defaultPrevented).toBe(false);
  expect(stream.sent).toEqual([]);
  expect(stream.sizes).toEqual([]);
  expect(stream.visible).toEqual([true]);
  expect(frameSizes).toEqual([{ width: 1046, height: 1336 }]);
});

it("switches between the working copy and the master from the rail, each with its own stream and agent lock", async () => {
  using _app = startup();
  const { hostedProgramEnvironment } = await import("~/state/hostedProgram");
  const { Atom } = await import("effect/reactivity");
  using _openMaster = vi
    .spyOn(hostedProgramEnvironment.openMaster, "permissionAtom")
    .mockReturnValue(Atom.make(true) as never);
  stream.master = {
    status: "running",
    relativePath: "models/hero.blend",
    dirty: true,
    agentActing: true,
  };
  stream.state = {
    status: "running",
    relativePath: "models/hero.wip-1a2b3c4d.blend",
    dirty: false,
  };
  await using screen = await render(programsPane());
  await expect.element(screen.getByText("hero.wip-1a2b3c4d.blend")).toBeInTheDocument();
  // The lock follows the side shown: here the agent acts in the master.
  expect(screen.container.textContent).not.toContain("Agent is working");
  await showCopy(screen, "Master");
  await expect.element(screen.getByText("hero.blend", { exact: true })).toBeInTheDocument();
  // An agent's copy-back runs it: choosing it still tells the server the pane shows it, so the
  // agent's close leaves it open.
  await vi.waitFor(() =>
    expect(stream.commands.filter(({ label }) => label.endsWith(":open-master"))).toHaveLength(1),
  );
  // In the status row, where the eye goes, not the strip under the stream.
  await expect
    .element(screen.getByRole("group", { name: "Blender status" }).getByRole("status"))
    .toHaveTextContent("Agent is working: input refused");
  expect(stream.targets.at(-1)).toMatchObject({ threadId: "thread-1", master: true });
  // Switching away closes the master Blender, asking first about its unsaved changes; Cancel
  // keeps it shown.
  const closes = () =>
    stream.commands.filter((command) => command.label.endsWith(":quit")).map(({ value }) => value);
  await showCopy(screen, "Working copy");
  await expect
    .element(screen.getByText("Save changes to hero.blend before quitting?"))
    .toBeVisible();
  await screen.getByRole("button", { name: "Cancel" }).click();
  await expect.element(screen.getByText("hero.blend", { exact: true })).toBeInTheDocument();
  expect(closes()).toEqual([]);
  await showCopy(screen, "Working copy");
  await screen.getByRole("button", { name: "Save and quit" }).click();
  await expect.element(screen.getByText("hero.wip-1a2b3c4d.blend")).toBeInTheDocument();
  expect(stream.targets.at(-1)).toMatchObject({ master: false });
  expect(closes()).toEqual([
    {
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, save: true, profile: "blender", role: "master" },
    },
  ]);
});

it("tells the server when a link or the chat pill switches Blender's side, as the copies menu does", async () => {
  using _app = startup();
  const { hostedProgramEnvironment } = await import("~/state/hostedProgram");
  const { Atom } = await import("effect/reactivity");
  using _openMaster = vi
    .spyOn(hostedProgramEnvironment.openMaster, "permissionAtom")
    .mockReturnValue(Atom.make(true) as never);
  // An agent's copy-back runs the master; the pane shows the working copy.
  stream.master = { status: "running", relativePath: "models/hero.blend", dirty: false };
  stream.state = {
    status: "running",
    relativePath: "models/hero.wip-1a2b3c4d.blend",
    dirty: false,
  };
  await using screen = await render(programsPane());
  await expect.element(screen.getByText("hero.wip-1a2b3c4d.blend")).toBeInTheDocument();
  const sent = (suffix: string) =>
    stream.commands.filter(({ label }) => label.endsWith(suffix)).map(({ value }) => value);
  // A chat link to the master's file joins it, so the agent's close leaves it to the pane.
  await act(() => openBlenderPane(threadRef, "master"));
  await expect.element(screen.getByText("hero.blend", { exact: true })).toBeInTheDocument();
  await vi.waitFor(() => expect(sent(":open-master")).toHaveLength(1));
  // The working copy's pill leaves the Master side, which closes the master.
  await act(() => openBlenderPane(threadRef, "working"));
  await expect.element(screen.getByText("hero.wip-1a2b3c4d.blend")).toBeInTheDocument();
  await vi.waitFor(() =>
    expect(sent(":quit")).toEqual([
      {
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, save: false, profile: "blender", role: "master" },
      },
    ]),
  );
});

it("N8: marks an agent's working copy whose master is only known, its menu offering the master's Open in T3 Code", async () => {
  using _app = startup();
  const { hostedProgramEnvironment } = await import("~/state/hostedProgram");
  const { Atom } = await import("effect/reactivity");
  using _openMaster = vi
    .spyOn(hostedProgramEnvironment.openMaster, "permissionAtom")
    .mockReturnValue(Atom.make(true) as never);
  stream.state = {
    status: "running",
    relativePath: "models/hero.wip-1a2b3c4d.blend",
    dirty: false,
  };
  const ui = () => programsPane();
  // No copies until the thread has a master.
  await using screen = await render(ui());
  await expect.element(screen.getByText("hero.wip-1a2b3c4d.blend")).toBeInTheDocument();
  expect(screen.container.querySelector("[data-copies-marker]")).toBeNull();

  stream.master = {
    status: "notOpen",
    relativePath: "models/hero.blend",
    desktop: null,
    desktopDirty: false,
  };
  await screen.rerender(ui());
  expect(screen.container.querySelector("[data-copies-marker]")).not.toBeNull();
  // Choosing the Master side opens the master Blender.
  stream.masterRefused = true;
  await showCopy(screen, "Master");
  await expect.element(screen.getByText("Master not open in T3 Code")).toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Open in T3 Code" })).toBeVisible();
  expect(stream.commands.filter((command) => command.label.endsWith(":open-master"))).toHaveLength(
    1,
  );
  // Refused, it says why on the pane, with who holds the memory, until it opens.
  await expect
    .element(screen.getByText(/The master didn't open: Not enough GPU memory: Blender holds 2/))
    .toBeVisible();
  stream.masterRefused = false;
  await screen.getByRole("button", { name: "Open anyway" }).click();
  await vi.waitFor(() => expect(screen.container.querySelector("[role=alert]")).toBeNull());
  expect(stream.commands.at(-1)?.value).toMatchObject({ input: { openAnyway: true } });
  // Nothing streams a master Blender that isn't open.
  expect(stream.clients).toBe(1);
  // Switching away releases the master whatever its state: an open on its way, here, never
  // keeps it running for nobody.
  await showCopy(screen, "Working copy");
  await vi.waitFor(() =>
    expect(stream.commands.at(-1)).toEqual({
      label: expect.stringMatching(/:quit$/),
      value: {
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, save: false, profile: "blender", role: "master" },
      },
    }),
  );
  await expect.element(screen.getByText("hero.wip-1a2b3c4d.blend")).toBeInTheDocument();
});

it("shows a master's copy of another file it had open, with where it is and a way to open the master", async () => {
  using _app = startup();
  const { hostedProgramEnvironment } = await import("~/state/hostedProgram");
  const { Atom } = await import("effect/reactivity");
  using _openMaster = vi
    .spyOn(hostedProgramEnvironment.openMaster, "permissionAtom")
    .mockReturnValue(Atom.make(true) as never);
  using _reopen = await canReopen();
  stream.state = { status: "closed", copies: [kept("closed", "models/part.blend", true)] };
  stream.master = {
    status: "closed",
    relativePath: "models/hero.blend",
    copies: [
      {
        key: "outside:/real/models/other.blend",
        kind: "closed",
        file: { kind: "outside", path: "/real/models/other.blend" },
        copyPath: "/state/recovery/master/abc/session.blend",
        recovery: true,
        keptAt: 1,
      },
    ],
  };
  await using screen = await render(programsPane());
  // The working side shows its own copy, and never lists the master's under Also kept.
  await expect
    .element(screen.getByText("T3 Code closed part.blend", { exact: false }))
    .toBeInTheDocument();
  await expect.element(screen.getByText("Also kept:")).not.toBeInTheDocument();
  await showCopy(screen, "Master");
  await expect
    .element(
      screen.getByText("Blender had other.blend open instead of the master file", { exact: false }),
    )
    .toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Copy path" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Open hero.blend" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Reopen" })).not.toBeInTheDocument();
  // Refused, it says why over this card too, never a toast that goes.
  stream.masterRefused = true;
  await screen.getByRole("button", { name: "Open hero.blend" }).click();
  await expect
    .element(screen.getByText(/The master didn't open: Not enough GPU memory: Blender holds 2/))
    .toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Open anyway" })).toBeVisible();
});

it("moves the master it shows, and warns without the desktop add-on or over a master a desktop Blender may share", async () => {
  using _app = startup();
  const { hostedProgramEnvironment } = await import("~/state/hostedProgram");
  const { Atom } = await import("effect/reactivity");
  using _move = vi
    .spyOn(hostedProgramEnvironment.moveIntoT3, "permissionAtom")
    .mockReturnValue(Atom.make(true) as never);
  stream.state = { status: "stopped" };
  stream.master = {
    status: "notOpen",
    relativePath: "models/hero.blend",
    desktop: "open",
    desktopDirty: false,
  };
  const ui = () => programsPane();
  await using screen = await render(ui());
  await showCopy(screen, "Master");
  await screen.getByRole("button", { name: "Move into T3 Code" }).click();
  expect(stream.commands.at(-1)?.value).toEqual({
    environmentId: threadRef.environmentId,
    input: { threadId: threadRef.threadId, relativePath: "models/hero.blend" },
  });
  // The rail keeps Blender while the thread has a master, so the way back is always there.
  await showCopy(screen, "Working copy");
  await expect.element(screen.getByText("Nothing running")).toBeInTheDocument();

  // Without the desktop Blender's add-on, it says so, and nothing streams.
  stream.master = {
    status: "notOpen",
    relativePath: "models/hero.blend",
    desktop: "noAddon",
    desktopDirty: false,
  };
  await screen.rerender(ui());
  await showCopy(screen, "Master");
  await expect.element(screen.getByText(/can't reach its MCP add-on/)).toBeInTheDocument();
  expect(stream.clients, "no stream for a master not open in T3 Code").toBe(0);

  stream.master = {
    status: "running",
    relativePath: "models/hero.blend",
    dirty: false,
    desktopUnchecked: true,
  };
  await screen.rerender(ui());
  await expect
    .element(screen.getByText(/couldn't check may also have this file open/))
    .toBeInTheDocument();
});

it("B16: Timeline in the pane's menu shows or hides the strip for everyone, for those who may operate Blender", async () => {
  using _app = startup();
  const { hostedProgramEnvironment } = await import("~/state/hostedProgram");
  const { Atom } = await import("effect/reactivity");
  const ui = () => (
    <div style={{ height: 400, width: 600 }}>
      <ProgramPanel threadRef={threadRef} visible composerTarget={threadRef} />
    </div>
  );
  // A viewer who may only watch gets no menu, so nothing to switch.
  {
    await using watching = await render(ui());
    await control({ canOperate: false, controller: "unclaimed" });
    await expect.element(watching.getByText("Watching")).toBeInTheDocument();
    await expect
      .element(watching.getByRole("button", { name: "Blender menu" }))
      .not.toBeInTheDocument();
  }

  using _timeline = vi
    .spyOn(hostedProgramEnvironment.setTimeline, "permissionAtom")
    .mockReturnValue(Atom.make(true) as never);
  await using screen = await render(ui());
  await control({ canOperate: false, controller: "unclaimed" });
  await screen.getByRole("button", { name: "Blender menu" }).click();
  // On until the server's setting says otherwise.
  const item = screen.getByRole("menuitemcheckbox", { name: "Timeline" });
  await expect.element(item).toHaveAttribute("aria-checked", "true");
  await item.click();
  expect(stream.commands.at(-1)).toEqual({
    label: "environment-data:hosted-blender:set-timeline",
    value: { environmentId: threadRef.environmentId, input: { shown: false } },
  });
});

// The pane's input, below the component: keyboard capture, then pointer, key and wheel mapping.

const disposable = (cleanup: () => void): Disposable => ({ [Symbol.dispose]: cleanup });
const element = () => {
  const node = document.body.appendChild(document.createElement("div"));
  return Object.assign(node, { [Symbol.dispose]: () => node.remove() });
};

const press = (target: EventTarget, init: KeyboardEventInit, type = "keydown") => {
  const event = new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
};

it("hands keys inside the owner to it ahead of the app's own window shortcuts, until it lets go", () => {
  using _capture = disposable(installKeyboardCapture());
  const appShortcut = vi.fn();
  // Registered after the capture listener, as every app shortcut is.
  window.addEventListener("keydown", appShortcut, true);
  using _shortcut = disposable(() => window.removeEventListener("keydown", appShortcut, true));
  using surface = element();
  using outside = element();
  const owned: string[] = [];
  const release = captureKeyboard(surface, {
    onKey: (event) => owned.push(`${event.type}:${event.code}`),
    passThrough: (event) => event.code === "F6" && !event.shiftKey,
  });
  using _owner = disposable(release);

  const typed = press(surface, { code: "KeyB", ctrlKey: true });
  press(surface, { code: "KeyB", ctrlKey: true }, "keyup");
  expect(owned).toEqual(["keydown:KeyB", "keyup:KeyB"]);
  expect(typed.defaultPrevented).toBe(true);
  expect(appShortcut).not.toHaveBeenCalled();

  // T3's focus shortcut still leaves; Shift+F6 goes to the owner.
  press(surface, { code: "F6" });
  press(surface, { code: "F6", shiftKey: true });
  press(outside, { code: "KeyB" });
  expect(owned).toEqual(["keydown:KeyB", "keyup:KeyB", "keydown:F6"]);
  expect(appShortcut).toHaveBeenCalledTimes(2);

  // Once the owner lets go, the app has the keyboard again.
  release();
  expect(press(surface, { code: "KeyA" }).defaultPrevented, "after release").toBe(false);
  expect(owned, "after release").toHaveLength(3);
});

/** A 200×100 CSS-pixel stream of 400×200 stream pixels, in control. */
const setup = (keymap = { layout: "us", variant: "" }) => {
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
    keymap: () => keymap,
    scrollPreference: () => "auto",
    passThrough: (event) => event.code === "F6" && !event.shiftKey,
    takeScrolls: [],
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
    cleanups,
    [Symbol.dispose]: () => {
      for (const cleanup of cleanups.reverse()) cleanup();
    },
  };
};

const key = (target: EventTarget, type: string, init: KeyboardEventInit) =>
  target.dispatchEvent(new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init }));
const pointer = (target: EventTarget, type: string, init: PointerEventInit) => {
  const event = new PointerEvent(type, { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
};

it("sends absolute positions in stream pixels and buttons as evdev", async () => {
  using stream = setup();
  const { canvas, sent } = stream;
  pointer(canvas, "pointermove", { clientX: 60, clientY: 45 });
  pointer(canvas, "pointermove", { clientX: 110, clientY: 70 });
  // Moves within a frame merge into the newest position.
  await vi.waitFor(() => expect(sent).toEqual([{ type: "pointer", x: 200, y: 100 }]));

  pointer(canvas, "pointerdown", { button: 1, buttons: 4, clientX: 110, clientY: 70 });
  pointer(canvas, "pointerup", { button: 1, buttons: 0, clientX: 110, clientY: 70 });
  expect(sent.slice(1)).toEqual([
    { type: "button", button: 274, pressed: true },
    { type: "button", button: 274, pressed: false },
  ]);

  // The motion queued for the next frame goes out before a button changes.
  sent.length = 0;
  pointer(canvas, "pointerdown", { button: 0, buttons: 1, clientX: 20, clientY: 30 });
  pointer(canvas, "pointermove", { button: -1, buttons: 1, clientX: 110, clientY: 70 });
  pointer(canvas, "pointerup", { button: 0, buttons: 0, clientX: 110, clientY: 70 });
  expect(sent, "a queued move before the button").toEqual([
    { type: "pointer", x: 20, y: 20 },
    { type: "button", button: 272, pressed: true },
    { type: "pointer", x: 200, y: 100 },
    { type: "button", button: 272, pressed: false },
  ]);
});

it("sends physical keys once each, with the keymap first, and leaves T3's focus keys alone", () => {
  using stream = setup({ layout: "de", variant: "" });
  const { surface, sent } = stream;
  key(surface, "keydown", { code: "KeyA", key: "a" });
  key(surface, "keydown", { code: "KeyA", key: "a", repeat: true });
  key(surface, "keyup", { code: "KeyA", key: "a" });
  key(surface, "keydown", { code: "ShiftLeft", key: "Shift", shiftKey: true });
  key(surface, "keydown", { code: "F6", key: "F6", shiftKey: true });
  key(surface, "keydown", { code: "F6", key: "F6" });
  expect(sent).toEqual([
    { type: "keymap", layout: "de", variant: "" },
    { type: "key", code: 30, pressed: true },
    { type: "key", code: 30, pressed: false },
    { type: "key", code: 42, pressed: true },
    { type: "key", code: 64, pressed: true },
  ]);
});

it("releases every held key and button when it lets go", () => {
  using stream = setup();
  const { surface, canvas, sent, input } = stream;
  key(surface, "keydown", { code: "ControlLeft", key: "Control" });
  pointer(canvas, "pointerdown", { button: 0, buttons: 1, clientX: 20, clientY: 30 });
  sent.length = 0;
  input.releaseAll();
  input.releaseAll();
  expect(sent).toEqual([
    { type: "key", code: 29, pressed: false },
    { type: "button", button: 272, pressed: false },
  ]);
});

it("follows chorded buttons from the buttons held, so none is left down in Blender", () => {
  using stream = setup();
  const { canvas, sent } = stream;
  const at = { clientX: 60, clientY: 45 };
  // Only the first press and the last release are pointerdown and pointerup.
  pointer(canvas, "pointerdown", { ...at, button: 1, buttons: 4 });
  pointer(canvas, "pointermove", { ...at, button: 2, buttons: 6 });
  pointer(canvas, "pointermove", { ...at, button: 1, buttons: 2 });
  pointer(canvas, "pointerup", { ...at, button: 2, buttons: 0 });
  pointer(canvas, "pointerdown", { ...at, button: 0, buttons: 1 });
  pointer(canvas, "pointercancel", { ...at, button: -1, buttons: 0 });
  expect(sent.filter((message) => message.type === "button")).toEqual([
    { type: "button", button: 274, pressed: true },
    { type: "button", button: 273, pressed: true },
    { type: "button", button: 274, pressed: false },
    { type: "button", button: 273, pressed: false },
    { type: "button", button: 272, pressed: true },
    { type: "button", button: 272, pressed: false },
  ]);
});

it("never presses for the click that took control, still held when control arrives", () => {
  using stream = setup();
  const { canvas, sent } = stream;
  const at = { clientX: 60, clientY: 45 };
  pointer(canvas, "pointermove", { ...at, button: -1, buttons: 1 });
  pointer(canvas, "pointerup", { ...at, button: 0, buttons: 0 });
  expect(sent.filter((message) => message.type === "button")).toEqual([]);
  // The next click is the user's, in Blender.
  pointer(canvas, "pointerdown", { ...at, button: 0, buttons: 1 });
  expect(sent.filter((message) => message.type === "button")).toEqual([
    { type: "button", button: 272, pressed: true },
  ]);
});

// Annotating the pane: Blender's own render of its viewport window, and what each mark covers.

const annotate = {
  captureView: vi.fn<(value: unknown) => Promise<unknown>>(),
  findHits: vi.fn<(value: unknown) => Promise<unknown>>(),
};

/** What a command answers when it fails. */
const FAILED = Symbol("failed");

/** A canvas of one flat colour, the size of the stream. */
function canvasOf(color: string) {
  const canvas = document.createElement("canvas");
  canvas.width = 320;
  canvas.height = 180;
  const context = canvas.getContext("2d")!;
  context.fillStyle = color;
  context.fillRect(0, 0, 320, 180);
  return canvas;
}

/** A decoded stream frame of Blender in one flat colour. */
const frameOf = (color: string) => new VideoFrame(canvasOf(color), { timestamp: 0 });

const annotatedCopy: HostedBlenderRunningState = {
  status: "running",
  relativePath: "models/hero.wip-a1b2.blend",
  dirty: false,
};

// Blender's own render of the viewport, which differs from the grey stream frame.
const capture: HostedBlenderViewCapture = {
  screenshot: { dataUrl: canvasOf("#ff0000").toDataURL("image/png"), width: 320, height: 180 },
  cameraView: { position: [6, -6, 5], target: [0, 0, 0], upAxis: "z" },
  projection: {
    matrix: Array.from({ length: 16 }, (_, index) => (index % 5 === 0 ? 1 : 0)),
    region: { x: 0.05, y: 0.1, width: 0.9, height: 0.85 },
  },
  scene: "launch:1",
};

function annotationPane() {
  const container = document.createElement("div");
  container.className = "flex h-96 w-[32rem] flex-col";
  return { container };
}

function dragOn(target: Element, from: [number, number], to: [number, number]) {
  const box = target.getBoundingClientRect();
  const at = ([x, y]: [number, number]) => ({
    clientX: box.left + box.width * x,
    clientY: box.top + box.height * y,
    pointerId: 1,
    button: 0,
    bubbles: true,
  });
  target.dispatchEvent(new PointerEvent("pointerdown", at(from)));
  target.dispatchEvent(new PointerEvent("pointermove", at(to)));
  target.dispatchEvent(new PointerEvent("pointerup", at(to)));
}

function annotationSetup(threadId: string, target: "window" | "output") {
  stream.annotating = true;
  stream.target = target;
  stream.sent = [];
  stream.state = annotatedCopy;
  stream.master = { status: "none" };
  stream.access = {} as typeof stream.access;
  stream.captureView = annotate.captureView;
  stream.findHits = annotate.findHits;
  annotate.captureView.mockReset().mockResolvedValue(capture);
  annotate.findHits
    .mockReset()
    .mockResolvedValue([{ object: "Cube", point: [0.2, -1, 0.4] as const }]);
  const threadRef = scopeThreadRef(EnvironmentId.make("environment-1"), ThreadId.make(threadId));
  return {
    element: <ProgramPanel threadRef={threadRef} visible composerTarget={threadRef} />,
    draft: () => useComposerDraftStore.getState().getComposerDraft(threadRef),
  };
}

async function annotateRegion(screen: Awaited<ReturnType<typeof render>>) {
  await userEvent.click(screen.getByRole("button", { name: "Screenshot & annotate" }));
  const surface = screen.getByRole("img", { name: "Frozen 3D view to annotate" });
  await expect.element(surface).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Mark a region" }));
  dragOn(surface.element(), [0.4, 0.4], [0.6, 0.6]);
  await userEvent.fill(screen.getByRole("textbox", { name: "Annotation comment" }), "Bevel");
  await userEvent.click(screen.getByRole("button", { name: "Add to chat" }));
  await expect.element(surface).not.toBeInTheDocument();
}

it.each([
  {
    label: "the viewport window",
    target: "window",
    openFile: undefined,
    page: "hero.wip-a1b2.blend · Working copy",
    link: "models/hero.wip-a1b2.blend#view=",
  },
  {
    label: "a file opened since Blender started",
    target: "window",
    openFile: { kind: "workspace", relativePath: "models/other.blend" },
    page: "other.blend · Master",
    link: "models/other.blend#view=",
  },
  // Blender rendered the view, so marks land though the stream shows the whole display.
  {
    label: "the whole display",
    target: "output",
    openFile: undefined,
    page: "hero.wip-a1b2.blend · Working copy",
    link: "models/hero.wip-a1b2.blend#view=",
  },
] as const)(
  "freezes the pane's frame and attaches the camera and what each mark covers, streaming $label",
  async ({ label, target, openFile, page, link }) => {
    const blender = annotationSetup(`thread-blender-annotate-${label}`, target);
    if (openFile) annotate.captureView.mockReset().mockResolvedValue({ ...capture, openFile });
    await using screen = await render(blender.element, annotationPane());
    await annotateRegion(screen);

    await vi.waitFor(() => expect(blender.draft()?.previewAnnotations).toHaveLength(1));
    const annotation = blender.draft()!.previewAnnotations[0]!;
    expect(annotation.cameraView).toEqual(capture.cameraView);
    expect(annotation.regions[0]?.hit).toEqual({ object: "Cube", point: [0.2, -1, 0.4] });
    expect(annotation.pageTitle, "names the file Blender rendered").toBe(page);
    expect(annotation.pageUrl.startsWith(link), "links to the file Blender rendered").toBe(true);
    expect(annotate.captureView).toHaveBeenCalledTimes(1);
    const request = annotate.findHits.mock.calls[0]?.[0] as {
      input: { threadId: string; projection: unknown; marks: Array<Array<{ x: number }>> };
    };
    expect(request.input.projection).toEqual(capture.projection);
    // The region's middle, as a fraction of the frozen frame, is tried first.
    expect(request.input.marks).toHaveLength(1);
    expect(request.input.marks[0]![0]!.x).toBeCloseTo(0.5, 2);
    expect(blender.draft()?.images.map((image) => image.id)).toEqual([annotation.id]);
  },
);

/** The colour in the middle of the frozen frame the editor shows. */
async function frozenColor(screen: Awaited<ReturnType<typeof render>>) {
  const surface = screen.getByRole("img", { name: "Frozen 3D view to annotate" });
  await expect.element(surface).toBeVisible();
  const href = surface.element().querySelector("image")!.getAttribute("href")!;
  const image = new Image();
  image.src = href;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = image.width;
  canvas.height = image.height;
  const context = canvas.getContext("2d")!;
  context.drawImage(image, 0, 0);
  return Array.from(context.getImageData(160, 90, 1, 1).data.slice(0, 3));
}

it("freezes Blender's own render of the view, not the stream frame showing, unless Blender can't render it", async () => {
  {
    const blender = annotationSetup("thread-blender-render", "window");
    await using screen = await render(blender.element, annotationPane());
    await userEvent.click(screen.getByRole("button", { name: "Screenshot & annotate" }));
    expect(await frozenColor(screen), "Blender's render").toEqual([255, 0, 0]);
  }

  // Blender can't render the view: the stream frame, without camera or marks.
  const blender = annotationSetup("thread-blender-no-render", "window");
  annotate.captureView.mockReset().mockResolvedValue(FAILED);
  await using screen = await render(blender.element, annotationPane());
  await userEvent.click(screen.getByRole("button", { name: "Screenshot & annotate" }));
  expect(await frozenColor(screen), "the stream frame").toEqual([0x3d, 0x3d, 0x3d]);
  const surface = screen.getByRole("img", { name: "Frozen 3D view to annotate" });
  await userEvent.click(screen.getByRole("button", { name: "Mark a region" }));
  dragOn(surface.element(), [0.4, 0.4], [0.6, 0.6]);
  await userEvent.click(screen.getByRole("button", { name: "Add to chat" }));
  await vi.waitFor(() => expect(blender.draft()?.previewAnnotations).toHaveLength(1));
  const annotation = blender.draft()!.previewAnnotations[0]!;
  expect(annotation).not.toHaveProperty("cameraView");
  expect(annotation.regions[0]).not.toHaveProperty("hit");
  expect(annotate.findHits).not.toHaveBeenCalled();
});

it("hands the keyboard to the annotation editor while in control, and control back when it closes or focus leaves for elsewhere", async () => {
  using _app = { [Symbol.dispose]: installKeyboardCapture() };
  const blender = annotationSetup("thread-blender-in-control", "window");
  await using screen = await render(
    <div className="flex flex-col">
      <button type="button">Composer</button>
      <div className="flex h-96 w-[32rem] flex-col">{blender.element}</div>
    </div>,
  );
  await control({ canOperate: true, controller: "unclaimed" });
  const viewport = screen.getByLabelText("Blender viewport");
  await viewport.click();
  await control({ canOperate: true, controller: "you" });
  await expect.element(screen.getByText("You're in control")).toBeInTheDocument();
  const pressA = () => {
    for (const type of ["keydown", "keyup"])
      viewport
        .element()
        .dispatchEvent(new KeyboardEvent(type, { code: "KeyA", key: "a", bubbles: true }));
  };
  pressA();
  expect(stream.sent.filter((message) => message.type === "key")).toHaveLength(2);

  stream.sent = [];
  await userEvent.click(screen.getByRole("button", { name: "Screenshot & annotate" }));
  const comment = screen.getByRole("textbox", { name: "Annotation comment" });
  await expect.element(comment).toHaveFocus();
  await userEvent.keyboard("Bevel");
  await expect.element(comment).toHaveValue("Bevel");
  // The editor has the keyboard: nothing reaches Blender, and this device keeps control.
  expect(stream.sent.filter((message) => message.type === "key")).toEqual([]);
  expect(stream.sent).not.toContainEqual({ type: "releaseControl" });
  await expect.element(screen.getByText("You're in control")).toBeInTheDocument();

  await userEvent.keyboard("{Escape}");
  await expect.element(comment).not.toBeInTheDocument();
  await expect.element(viewport).toHaveFocus();
  pressA();
  expect(stream.sent.filter((message) => message.type === "key")).toHaveLength(2);
  expect(stream.sent).not.toContainEqual({ type: "releaseControl" });

  // Focus leaving the editor for elsewhere in T3 gives control back.
  await userEvent.click(screen.getByRole("button", { name: "Screenshot & annotate" }));
  await expect.element(screen.getByRole("textbox", { name: "Annotation comment" })).toHaveFocus();
  await userEvent.click(screen.getByRole("button", { name: "Composer" }));
  expect(stream.sent, "focus left the editor").toContainEqual({ type: "releaseControl" });
});

it("copies the thread's copy-back target from the copies menu, asking first once its master changed", async () => {
  using _app = startup();
  // The target the server names, whatever the Master side shows meanwhile.
  stream.state = {
    status: "running",
    relativePath: "models/hero.wip-1a2b3c4d.blend",
    dirty: false,
    copyTargets: [
      {
        copy: "copy-1",
        master: "models/hero.blend",
        profile: "blender",
        relativePath: "models/hero.wip-1a2b3c4d.blend",
      },
    ],
  };
  stream.master = {
    status: "notOpen",
    relativePath: "models/other.blend",
    desktop: null,
    desktopDirty: false,
  };
  const answers = [
    { status: "masterChanged", masterRevision: "r2", copy: "copy-1", master: "models/hero.blend" },
    { status: "copied" },
  ];
  stream.copyBack = async () => answers.shift();
  const { hostedProgramEnvironment } = await import("~/state/hostedProgram");
  const { Atom } = await import("effect/reactivity");
  using _copyBack = vi
    .spyOn(hostedProgramEnvironment.copyBack, "permissionAtom")
    .mockReturnValue(Atom.make(true) as never);
  await using screen = await render(programsPane());
  await screen.getByRole("button", { name: "Blender", exact: true }).click();
  await page.getByRole("menuitem", { name: "Copy back to hero.blend" }).click();
  // The master changed since the copy was made: nothing is replaced until the person agrees.
  const ask = page.getByRole("alertdialog");
  await expect.element(ask).toBeVisible();
  expect(ask.element().textContent).toContain(
    "hero.blend changed since this working copy was made",
  );
  using toast = vi.spyOn(toastManager, "add");
  await ask.getByRole("button", { name: "Replace hero.blend" }).click();
  await expect
    .poll(() => toast.mock.calls.map(([options]) => options.title))
    .toEqual(["Copied back to hero.blend"]);
  expect(
    stream.commands
      .filter((command) => command.label.endsWith(":copy-back"))
      .map((command) => (command.value as { readonly input: unknown }).input),
  ).toEqual([
    { threadId: threadRef.threadId, profile: "blender", copy: "copy-1" },
    {
      threadId: threadRef.threadId,
      profile: "blender",
      copy: "copy-1",
      masterRevision: "r2",
    },
  ]);
});

it("names the program it shows, with no Timeline, and copies back only the copy it shows", async () => {
  using _app = startup();
  const copyTargets = [
    {
      copy: "copy-1",
      master: "drawings/part.fcad",
      profile: "fakecad",
      relativePath: "drawings/part.wip-1a2b.fcad",
    },
  ];
  // FakeCAD has another file open than its copy: its ⓘ offers no Copy back.
  twoPrograms({ relativePath: "drawings/other.fcad", dirty: false }, { copyTargets });
  // The thread's master is FakeCAD's: Blender's rail item has no copies menu for it.
  stream.master = {
    status: "notOpen",
    relativePath: "drawings/part.fcad",
    desktop: null,
    desktopDirty: false,
    profile: "fakecad",
  };
  stream.copyBack = async () => ({ status: "copied" });
  const { hostedProgramEnvironment } = await import("~/state/hostedProgram");
  const { Atom } = await import("effect/reactivity");
  using _copyBack = vi
    .spyOn(hostedProgramEnvironment.copyBack, "permissionAtom")
    .mockReturnValue(Atom.make(true) as never);
  using _timeline = vi
    .spyOn(hostedProgramEnvironment.setTimeline, "permissionAtom")
    .mockReturnValue(Atom.make(true) as never);
  await using screen = await render(programsPane());
  const rail = screen.getByRole("navigation", { name: "Hosted programs" });
  await expect
    .element(rail.getByRole("button", { name: "Blender", exact: true }))
    .not.toHaveAttribute("aria-haspopup");
  await rail.getByRole("button", { name: "FakeCAD" }).click();
  await control({ canOperate: true, controller: "unclaimed" });
  const row = screen.getByRole("group", { name: "FakeCAD status" });
  await row.getByRole("button", { name: "FakeCAD menu" }).click();
  await expect.element(page.getByRole("menuitem", { name: "Keyboard layout" })).toBeVisible();
  expect(page.getByRole("menuitemcheckbox", { name: "Timeline" }).elements()).toHaveLength(0);
  await userEvent.keyboard("{Escape}");
  await row.getByRole("button", { name: "FakeCAD details" }).click();
  const details = page.getByRole("dialog", { name: "FakeCAD details" });
  await expect.element(details.getByText("drawings/other.fcad")).toBeVisible();
  expect(details.getByRole("button", { name: /^Copy back/ }).elements()).toHaveLength(0);
  await userEvent.keyboard("{Escape}");

  // Showing its copy, Copy back is in its copies menu and its ⓘ.
  twoPrograms({ relativePath: "drawings/part.wip-1a2b.fcad", dirty: false }, { copyTargets });
  await screen.rerender(programsPane());
  await rail.getByRole("button", { name: "FakeCAD" }).click();
  await page.getByRole("menuitem", { name: "Copy back to part.fcad" }).click();
  await row.getByRole("button", { name: "FakeCAD details" }).click();
  await details.getByRole("button", { name: "Copy back to part.fcad" }).click();
  const input = { threadId: threadRef.threadId, profile: "fakecad", copy: "copy-1" };
  await vi.waitFor(() =>
    expect(
      stream.commands
        .filter((command) => command.label.endsWith(":copy-back"))
        .map((command) => (command.value as { readonly input: unknown }).input),
    ).toEqual([input, input]),
  );
});

it("offers no copy-back while the server names no target for the thread", async () => {
  using _app = startup();
  stream.state = {
    status: "running",
    relativePath: "models/hero.wip-1a2b3c4d.blend",
    dirty: false,
  };
  stream.master = {
    status: "notOpen",
    relativePath: "models/hero.blend",
    desktop: null,
    desktopDirty: false,
  };
  const { hostedProgramEnvironment } = await import("~/state/hostedProgram");
  const { Atom } = await import("effect/reactivity");
  using _copyBack = vi
    .spyOn(hostedProgramEnvironment.copyBack, "permissionAtom")
    .mockReturnValue(Atom.make(true) as never);
  await using screen = await render(programsPane());
  await screen.getByRole("button", { name: "Blender", exact: true }).click();
  await expect.element(page.getByRole("menuitemradio", { name: /^Master/ })).toBeVisible();
  expect(page.getByRole("menuitem", { name: /^Copy back/ }).elements()).toHaveLength(0);
});

const FAKECAD = { id: "fakecad", name: "FakeCAD", icon: "ruler" } as const;

/** Blender and FakeCAD in the thread: Blender's state, with FakeCAD's own among the others. */
const twoPrograms = (
  fakecad: Record<string, unknown> = {},
  thread: Record<string, unknown> = {},
) => {
  stream.state = {
    status: "running",
    relativePath: "models/hero.blend",
    dirty: false,
    ...thread,
    others: [
      {
        status: "running",
        relativePath: "drawings/part.fcad",
        dirty: true,
        program: FAKECAD,
        ...fakecad,
      },
    ],
  };
};
const streamedPrograms = () =>
  stream.targets.map((target) =>
    (target as { readonly access: { readonly wsBase: string } }).access.wsBase.split("/").at(-1),
  );

it("asks about held copies above whichever program shows, as with FakeCAD alone", async () => {
  using _app = startup();
  stream.state = {
    status: "stopped",
    heldBehind: {
      copies: [{ id: "held-a", heldAt: 1 }],
      master: "drawings/part.fcad",
      threadTitles: ["Part pass"],
      bytes: 1024,
      expiresAt: new Date(2026, 11, 20).getTime(),
    },
    others: [
      { status: "running", relativePath: "drawings/part.fcad", dirty: false, program: FAKECAD },
    ],
  };
  await using screen = await render(programsPane());
  await expect.element(screen.getByText(/part\.fcad has changed since T3 Code held/)).toBeVisible();
});

it("lists every program the thread runs on the rail, and streams only the one shown", async () => {
  using _app = startup();
  twoPrograms();
  await using screen = await render(programsPane());
  const rail = screen.getByRole("navigation", { name: "Hosted programs" });
  await expect.element(rail.getByRole("button", { name: "Blender", exact: true })).toBeVisible();
  await expect.element(rail.getByRole("button", { name: "FakeCAD" })).toBeVisible();
  await vi.waitFor(() => expect(streamedPrograms()).toEqual(["blender"]));
  // Switching streams the other program in place of the first: one stream at a time.
  await rail.getByRole("button", { name: "FakeCAD" }).click();
  await expect.element(screen.getByText("part.fcad")).toBeVisible();
  await vi.waitFor(() => expect(streamedPrograms()).toEqual(["blender", "fakecad"]));
  expect(stream.clients - stream.stopped).toBe(1);
  await rail.getByRole("button", { name: "Blender", exact: true }).click();
  await vi.waitFor(() => expect(streamedPrograms()).toEqual(["blender", "fakecad", "blender"]));
  expect(stream.clients - stream.stopped).toBe(1);
});

it("quits a program without a hook by asking its window to close, with no Save or Discard", async () => {
  using _app = startup();
  // Unsaved: Blender would ask, but FakeCAD's own prompt shows in its stream instead.
  twoPrograms({ dirty: true });
  const { hostedProgramEnvironment } = await import("~/state/hostedProgram");
  const { Atom } = await import("effect/reactivity");
  using _quit = vi
    .spyOn(hostedProgramEnvironment.quit, "permissionAtom")
    .mockReturnValue(Atom.make(true) as never);
  await using screen = await render(programsPane());
  await screen.getByRole("button", { name: "FakeCAD" }).click();
  await screen.getByRole("button", { name: "FakeCAD details" }).click();
  await page.getByRole("button", { name: "Quit FakeCAD" }).click();
  await vi.waitFor(() =>
    expect(stream.commands.filter((command) => command.label.endsWith(":quit"))).toEqual([
      expect.objectContaining({
        value: expect.objectContaining({
          input: { threadId: "thread-1", save: false, profile: "fakecad" },
        }),
      }),
    ]),
  );
  await expect.element(page.getByRole("button", { name: "Save and quit" })).not.toBeInTheDocument();
});

it("names another program's file with no name Untitled, keeping Blender's word scene", async () => {
  using _app = startup();
  twoPrograms({ relativePath: "", openFile: { kind: "untitled" } });
  await using screen = await render(programsPane());
  await screen.getByRole("button", { name: "FakeCAD" }).click();
  await screen.getByRole("button", { name: "FakeCAD details" }).click();
  await expect.element(page.getByText("Untitled", { exact: true }).first()).toBeVisible();
  expect(document.body.textContent).not.toContain("Untitled scene");
});

it("shows a crashed program's card on the rail beside a running Blender, reopens it by its profile, and discards its recovery only once asked", async () => {
  using _app = startup();
  await canReopen();
  stream.state = {
    status: "running",
    relativePath: "models/hero.blend",
    dirty: false,
    others: [
      {
        status: "crashed",
        copies: [
          { ...kept("crashed", "drawings/part.fcad", false), programRecovery: true, keptAt: 5 },
        ],
        program: FAKECAD,
      },
    ],
  };
  await using screen = await render(programsPane());
  const rail = screen.getByRole("navigation", { name: "Hosted programs" });
  const fakecad = rail.getByRole("button", { name: "FakeCAD" });
  await expect.element(fakecad).toHaveAccessibleDescription("crashed");
  await fakecad.click();
  await expect.element(screen.getByText("FakeCAD crashed")).toBeVisible();
  await screen.getByRole("button", { name: "Reopen" }).click();
  await vi.waitFor(() =>
    expect(stream.commands.filter((command) => command.label.endsWith(":reopen"))).toEqual([
      expect.objectContaining({
        value: expect.objectContaining({
          input: {
            threadId: "thread-1",
            key: "workspace:drawings/part.fcad",
            profile: "fakecad",
            restore: false,
          },
        }),
      }),
    ]),
  );
  // Its recovery is work: Discard asks first, and lets go only of the copy the card showed.
  const dismissed = () => stream.commands.filter((command) => command.label.endsWith(":dismiss"));
  await screen.getByRole("button", { name: "Discard" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect.element(dialog.getByText("Discard the autosave of part.fcad?")).toBeVisible();
  expect(dismissed()).toEqual([]);
  await dialog.getByRole("button", { name: "Discard" }).click();
  await vi.waitFor(() =>
    expect(dismissed()).toEqual([
      expect.objectContaining({
        value: expect.objectContaining({
          input: {
            threadId: "thread-1",
            key: "workspace:drawings/part.fcad",
            profile: "fakecad",
            keptAt: 5,
          },
        }),
      }),
    ]),
  );
});

it("a stopped program's card picks among its copies, discards the one picked, and never offers a restore the server refuses", async () => {
  using _app = startup();
  await canReopen();
  stream.state = {
    status: "stopped",
    others: [
      {
        status: "crashed",
        copies: [
          { ...kept("crashed", "drawings/part.fcad", true), keptAt: 7 },
          { ...kept("closed", "drawings/base.fcad", true), keptAt: 3 },
        ],
        program: { ...FAKECAD, hook: ["state", "restore"] },
      },
    ],
  };
  await using screen = await render(programsPane());
  await screen.getByRole("button", { name: "FakeCAD" }).click();
  await expect.element(screen.getByText("FakeCAD crashed")).toBeVisible();
  // Its hook restores only into a running program: stopped, Reopen is the way back.
  await expect
    .element(screen.getByRole("button", { name: "Restore changes" }))
    .not.toBeInTheDocument();
  await screen.getByRole("button", { name: "base.fcad" }).click();
  await expect.element(screen.getByText(/It had base\.fcad open/)).toBeVisible();
  await screen.getByRole("button", { name: "Discard" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Discard" }).click();
  await vi.waitFor(() =>
    expect(stream.commands.filter((command) => command.label.endsWith(":dismiss"))).toEqual([
      expect.objectContaining({
        value: expect.objectContaining({
          input: {
            threadId: "thread-1",
            key: "workspace:drawings/base.fcad",
            profile: "fakecad",
            keptAt: 3,
          },
        }),
      }),
    ]),
  );
});

it("a program with no project reopens from its untitled card, and a held copy's card leaves deleting it to Settings", async () => {
  using _app = startup();
  await canReopen();
  stream.state = {
    status: "stopped",
    others: [
      {
        status: "crashed",
        copies: [
          {
            key: "fakecad|untitled",
            kind: "crashed",
            file: { kind: "untitled" },
            recovery: true,
            startsEmpty: true,
            copyPath: "/state/fakecad/Unnamed.autosave",
            keptAt: 7,
          },
          { ...kept("closed", "drawings/base.fcad", false), held: true, keptAt: 3 },
        ],
        program: FAKECAD,
      },
    ],
  };
  await using screen = await render(programsPane());
  await screen.getByRole("button", { name: "FakeCAD" }).click();
  await screen.getByRole("button", { name: "Reopen" }).click();
  await vi.waitFor(() =>
    expect(stream.commands.filter((command) => command.label.endsWith(":reopen"))).toEqual([
      expect.objectContaining({
        value: expect.objectContaining({
          input: {
            threadId: "thread-1",
            key: "fakecad|untitled",
            profile: "fakecad",
            restore: false,
          },
        }),
      }),
    ]),
  );
  await screen.getByRole("button", { name: "base.fcad" }).click();
  await expect.element(screen.getByText(/It had base\.fcad open/)).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Reopen" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Dismiss" })).not.toBeInTheDocument();
});

it("watches the shown program in the mini-player, which another program in the pane leaves up", async () => {
  using _app = startup();
  twoPrograms();
  await using screen = await render(programsPane());
  await screen.getByRole("button", { name: "FakeCAD" }).click();
  await screen.getByRole("button", { name: "FakeCAD details" }).click();
  await page.getByRole("button", { name: "Watch in mini-player" }).click();
  expect(
    usePreviewMiniPlayerStore.getState().byThreadKey[scopedThreadKey(threadRef)]?.source,
  ).toEqual({ kind: "blender", program: "fakecad" });
  // The pane moves on to Blender: the mini-player keeps FakeCAD in view.
  await screen.getByRole("button", { name: "Blender", exact: true }).click();
  expect(useProgramRoleStore.getState().programs[scopedThreadKey(threadRef)]).toBe("blender");
});

it("the mini-player streams the program it was given, beside the pane's", async () => {
  using _app = startup();
  twoPrograms();
  await using _screen = await render(
    <div style={{ height: 300, width: 400 }}>
      <FloatingProgram threadRef={threadRef} program="fakecad" onFrameSize={() => {}} />
    </div>,
  );
  await vi.waitFor(() => expect(streamedPrograms()).toEqual(["fakecad"]));
});
