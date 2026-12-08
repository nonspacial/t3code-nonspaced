import {
  EnvironmentId,
  HostedBlenderError,
  type HostedBlenderRunningState,
  type HostedProgram,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

type Button = { readonly text: string; readonly onPress?: () => void };

const harness = vi.hoisted(() => ({
  quit: vi.fn(async (_call: unknown): Promise<unknown> => ({ _tag: "Success", value: undefined })),
  alerts: [] as Array<{ title: string; message?: string; buttons?: ReadonlyArray<Button> }>,
  // What the server last sent for the thread: the registry's value of its state atom.
  thread: null as unknown,
}));

vi.mock("@effect/atom-react", async () => {
  const React = await import("react");
  return {
    useAtomValue: () => true,
    RegistryContext: React.createContext({ get: (atom: unknown) => atom }),
  };
});
vi.mock("gt-react-native", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react-native")>();
  const sourceGT = await gt.getGT();
  return { ...gt, useGT: () => sourceGT, useMessages: () => gt.mFallback };
});
vi.mock("../../i18n/messages", async () => ({
  m: (await import("gt-react-native")).mFallback,
}));
vi.mock("../../components/ui/Dialog", () => ({
  alert: (title: string, message?: string, buttons?: ReadonlyArray<Button>) =>
    harness.alerts.push({ title, ...(message === undefined ? {} : { message }), buttons }),
}));
vi.mock("../../state/hostedBlender", async () => {
  const { AsyncResult } = await import("effect/reactivity");
  return {
    hostedProgramEnvironment: {
      quit: { permissionAtom: () => ({}) },
      threadState: () => AsyncResult.success(harness.thread),
      masterState: () => AsyncResult.success({ status: "none" }),
    },
  };
});
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => harness.quit }));
vi.mock("../../state/query", () => ({ formatEnvironmentQueryError: String }));

import { useQuitProgram } from "./useQuitProgram";

const program = {
  id: "fakecad",
  name: "FakeCAD",
  hook: ["state", "save", "quit"],
} as unknown as HostedProgram;
const running = (relativePath: string) =>
  ({
    status: "running",
    program,
    relativePath,
    dirty: true,
    openFile: { kind: "workspace", relativePath },
  }) as unknown as HostedBlenderRunningState;

it("asks again about the file the program has open now, not the one the dialog named", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  let quit: ReturnType<typeof useQuitProgram> | null = null;
  function Probe() {
    quit = useQuitProgram({
      environmentId: EnvironmentId.make("environment-1"),
      threadId: ThreadId.make("thread-1"),
      program,
    });
    return null;
  }
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    act(() => root.render(<Probe />));
    act(() => quit?.askToQuit(running("parts/a.fcad")));
    expect(harness.alerts.at(-1)?.title).toBe("Save changes to a.fcad before quitting?");
    // By the time the person answers, the program has opened b.fcad.
    harness.thread = { status: "stopped", others: [running("parts/b.fcad")] };
    harness.quit.mockImplementationOnce(async () => ({
      _tag: "Failure",
      cause: Cause.fail(new HostedBlenderError({ reason: "openFileChanged" })),
    }));
    const save = harness.alerts.at(-1)?.buttons?.find((button) => button.text === "Save and quit");
    await act(async () => save?.onPress?.());
    await vi.waitFor(() =>
      expect(harness.alerts.at(-1)?.title).toBe("Save changes to b.fcad before quitting?"),
    );
    const again = harness.alerts.at(-1)?.buttons?.find((button) => button.text === "Save and quit");
    await act(async () => again?.onPress?.());
    expect(harness.quit.mock.calls.at(-1)?.[0]).toMatchObject({
      input: { save: true, openFile: { kind: "workspace", relativePath: "parts/b.fcad" } },
    });
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});
