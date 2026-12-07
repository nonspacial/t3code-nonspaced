import "~/index.css";

import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, HostedBlenderError, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { StrictMode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";

const environmentId = EnvironmentId.make("environment-1");
const blenderThread = scopeThreadRef(environmentId, ThreadId.make("thread-1"));
const otherThread = scopeThreadRef(environmentId, ThreadId.make("thread-2"));

/** The open flow, faked: it opens at once, or asks about the desktop Blender until answered. */
const fake = vi.hoisted(() => ({
  available: true,
  ask: false,
  opens: [] as string[],
  /** What another program's opens sent, and what each answers in turn (else success). */
  programCalls: [] as Array<{ readonly input: unknown }>,
  programResults: [] as unknown[],
  modes: [] as Array<boolean | undefined>,
  mounted: 0,
  answers: [] as Array<() => void>,
  shown: null as unknown,
  listeners: new Set<() => void>(),
}));
const showThread = (threadRef: unknown) => {
  fake.shown = threadRef;
  for (const listener of fake.listeners) listener();
};
const setAvailable = (available: boolean) => {
  fake.available = available;
  for (const listener of fake.listeners) listener();
};

vi.mock("./OpenInHostedBlender", async () => {
  const { useEffect, useState, useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    fake.listeners.add(listener);
    return () => fake.listeners.delete(listener);
  };
  return {
    useOpenInHostedBlender: (_threadRef: unknown, onSettled?: () => void) => {
      const available = useSyncExternalStore(subscribe, () => fake.available);
      const [asking, setAsking] = useState<string | null>(null);
      useEffect(() => {
        fake.mounted += 1;
        return () => {
          fake.mounted -= 1;
        };
      }, []);
      return {
        available,
        pending: false,
        open: async (relativePath: string, workingCopy?: boolean) => {
          fake.opens.push(relativePath);
          fake.modes.push(workingCopy);
          if (!fake.ask) return onSettled?.();
          setAsking(relativePath);
          fake.answers.push(() => {
            setAsking(null);
            onSettled?.();
          });
        },
        dialog: asking === null ? null : <div role="alertdialog" aria-label={`Asking ${asking}`} />,
      };
    },
  };
});
// Another program's open runs for real, over a faked command and a thread with nothing running.
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (() => async (value: { readonly input: unknown }) => {
    fake.programCalls.push(value);
    return fake.programResults.shift() ?? { _tag: "Success", value: undefined };
  }) as never,
}));
vi.mock("../../state/hostedBlender", async (original) => {
  const actual = await original<typeof import("../../state/hostedBlender")>();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    useHostedProgramState: (() => ({ status: "stopped" })) as never,
    hostedProgramEnvironment: {
      ...actual.hostedProgramEnvironment,
      openProgram: {
        ...actual.hostedProgramEnvironment.openProgram,
        permissionAtom: () => Atom.make(true),
      },
    },
  };
});
vi.mock("~/hooks/useActiveProjectTarget", async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    fake.listeners.add(listener);
    return () => fake.listeners.delete(listener);
  };
  return {
    useActiveProjectTarget: () => {
      const threadRef = useSyncExternalStore(subscribe, () => fake.shown);
      return threadRef === null ? null : { threadRef };
    },
  };
});

import { HostedBlenderOpenRequests, requestHostedBlenderOpen } from "./paletteOpen";

const startup = () => {
  fake.available = true;
  fake.ask = false;
  fake.opens = [];
  fake.programCalls = [];
  fake.programResults = [];
  fake.modes = [];
  fake.answers = [];
  fake.shown = blenderThread;
};
const pick = (relativePath: string) =>
  act(() => requestHostedBlenderOpen(blenderThread, relativePath, blenderThread));
const answer = () => act(() => fake.answers.shift()?.());

it("opens a pick once, and keeps nothing mounted once it is over", async () => {
  startup();
  await using _screen = await render(<HostedBlenderOpenRequests />);
  await pick("models/hero.blend");
  await vi.waitFor(() => expect(fake.opens).toEqual(["models/hero.blend"]));
  await vi.waitFor(() => expect(fake.mounted).toBe(0));
});

it("opens a pick the way its menu item asked: the default, or the other mode", async () => {
  startup();
  await using _screen = await render(<HostedBlenderOpenRequests />);
  await pick("models/hero.blend");
  await act(() =>
    requestHostedBlenderOpen(blenderThread, "models/prop.blend", blenderThread, false),
  );
  await vi.waitFor(() => expect(fake.opens).toEqual(["models/hero.blend", "models/prop.blend"]));
  expect(fake.modes).toEqual([undefined, false]);
});

it("opens a pick once under Strict Mode, whose effects start twice", async () => {
  startup();
  await using _screen = await render(
    <StrictMode>
      <HostedBlenderOpenRequests />
    </StrictMode>,
  );
  await pick("models/hero.blend");
  await vi.waitFor(() => expect(fake.mounted).toBe(0));
  expect(fake.opens).toEqual(["models/hero.blend"]);
});

it("opens a file picked twice before the first pick is over once", async () => {
  startup();
  fake.ask = true;
  await using _screen = await render(<HostedBlenderOpenRequests />);
  await pick("models/hero.blend");
  await pick("models/hero.blend");
  await vi.waitFor(() => expect(fake.opens).toEqual(["models/hero.blend"]));
  await answer();
  await vi.waitFor(() => expect(fake.mounted).toBe(0));
  expect(fake.opens).toEqual(["models/hero.blend"]);
});

it("keeps a question about the desktop Blender until it is answered, the next pick waiting behind it", async () => {
  startup();
  fake.ask = true;
  await using screen = await render(<HostedBlenderOpenRequests />);
  await pick("models/hero.blend");
  await expect
    .element(screen.getByRole("alertdialog", { name: "Asking models/hero.blend" }))
    .toBeInTheDocument();
  await pick("models/prop.blend");
  await expect
    .element(screen.getByRole("alertdialog", { name: "Asking models/hero.blend" }))
    .toBeInTheDocument();
  expect(fake.opens).toEqual(["models/hero.blend"]);

  await answer();
  await expect
    .element(screen.getByRole("alertdialog", { name: "Asking models/prop.blend" }))
    .toBeInTheDocument();
  expect(fake.opens).toEqual(["models/hero.blend", "models/prop.blend"]);
  await answer();
  await vi.waitFor(() => expect(fake.mounted).toBe(0));
});

it("drops a pick still waiting for the thread's Blender once another thread shows", async () => {
  startup();
  fake.available = false;
  await using _screen = await render(<HostedBlenderOpenRequests />);
  await pick("models/hero.blend");
  await vi.waitFor(() => expect(fake.mounted).toBe(1));
  await act(() => showThread(otherThread));
  await vi.waitFor(() => expect(fake.mounted).toBe(0));
  await act(() => setAvailable(true));
  expect(fake.opens).toEqual([]);
});

it("asks before opening a program the memory won't fit, holding the queue until answered", async () => {
  startup();
  fake.programResults = [
    {
      _tag: "Failure",
      cause: Cause.fail(
        new HostedBlenderError({
          reason: "notEnoughMemory",
          memoryShort: "memory",
          memoryHolders: [
            { kind: "program", name: "Blender (city.blend)", holder: "t", bytes: 30 * 1024 ** 3 },
          ],
        }),
      ),
    },
  ];
  const touchDesigner = {
    id: "touchdesigner",
    name: "TouchDesigner",
    kind: "file",
    extensions: [".toe"],
  } as const;
  await using _screen = await render(<HostedBlenderOpenRequests />);
  await act(() =>
    requestHostedBlenderOpen(
      blenderThread,
      "sets/live.toe",
      blenderThread,
      undefined,
      touchDesigner,
    ),
  );
  await pick("models/hero.blend");
  const dialog = page.getByRole("alertdialog");
  await expect.element(dialog).toMatchTextContent(/Open anyway\?/);
  // The pick behind it waits for the person's answer.
  expect(fake.opens).toEqual([]);
  await dialog.getByRole("button", { name: "Open anyway" }).click();
  await vi.waitFor(() => expect(fake.opens).toEqual(["models/hero.blend"]));
  const asked = {
    threadId: blenderThread.threadId,
    profile: "touchdesigner",
    relativePath: "sets/live.toe",
  };
  expect(fake.programCalls.map((call) => call.input)).toEqual([
    asked,
    { ...asked, openAnyway: true },
  ]);
});
