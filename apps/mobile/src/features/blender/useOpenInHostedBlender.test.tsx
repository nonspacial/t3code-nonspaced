import { EnvironmentId, HostedBlenderError, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

type Button = { readonly text: string; readonly onPress?: () => void };

const harness = vi.hoisted(() => ({
  open: vi.fn(async (): Promise<unknown> => ({ _tag: "Success", value: undefined })),
  alerts: [] as Array<{ title: string; message?: string; buttons?: ReadonlyArray<Button> }>,
  navigate: vi.fn(),
}));

vi.mock("@effect/atom-react", () => ({ useAtomValue: () => true }));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: harness.navigate }),
}));
vi.mock("gt-react-native", () => ({
  msg: (text: string, values?: Record<string, string>) =>
    text.replace(/\{(\w+)\}/g, (_, key: string) => values?.[key] ?? key),
  useGT: () => (text: string) => text,
}));
vi.mock("../../i18n/messages", () => ({ m: (text: string) => text }));
vi.mock("../../components/ui/Dialog", () => ({
  alert: (title: string, message?: string, buttons?: ReadonlyArray<Button>) =>
    harness.alerts.push({ title, ...(message === undefined ? {} : { message }), buttons }),
}));
vi.mock("../../state/hostedBlender", () => ({
  useHostedBlenderState: () => ({ data: { status: "stopped" } }),
  hostedBlenderEnvironment: { open: { permissionAtom: () => ({}) } },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => harness.open }));
vi.mock("../../state/query", () => ({ formatEnvironmentQueryError: String }));

import { useOpenInHostedBlender } from "./useOpenInHostedBlender";

const target = {
  environmentId: EnvironmentId.make("environment-1"),
  threadId: ThreadId.make("thread-1"),
  relativePath: "models/hero.blend",
};

it("warns after opening the saved file while the desktop Blender keeps unsaved changes", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  harness.open.mockImplementationOnce(async () => ({
    _tag: "Failure",
    cause: Cause.fail(new HostedBlenderError({ reason: "desktopUnsaved" })),
  }));
  let action: ReturnType<typeof useOpenInHostedBlender> = null;
  function Probe() {
    action = useOpenInHostedBlender(target);
    return null;
  }
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    act(() => root.render(<Probe />));
    await act(async () => action?.onPress());
    const asked = harness.alerts.at(-1);
    expect(asked?.title).toBe("Your desktop Blender has unsaved changes to hero.blend");
    const openHere = asked?.buttons?.find((button) => button.text === "Open saved file here");
    await act(async () => openHere?.onPress?.());
    await vi.waitFor(() => expect(harness.navigate).toHaveBeenCalled());
    expect(harness.open.mock.calls.at(-1)).toEqual([
      {
        environmentId: target.environmentId,
        input: {
          threadId: target.threadId,
          relativePath: target.relativePath,
          desktop: "openHere",
        },
      },
    ]);
    expect(harness.alerts.at(-1)).toEqual({
      title: "Your desktop Blender still has unsaved changes to hero.blend",
      message: "Whichever Blender saves second overwrites the other's work.",
      buttons: undefined,
    });
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});
