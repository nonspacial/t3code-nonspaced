import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type EnvironmentId, type ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import {
  BLENDER_MINI_PLAYER_SOURCE,
  selectThreadPreviewMiniPlayer,
  usePreviewMiniPlayerStore,
} from "../../previewMiniPlayerStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { ChatCanvas } from "../chat/ChatCanvas";
import { createChatCanvasStore } from "../chat/canvasStore";
import { ThreadPreviewMiniPlayer, useThreadPreviewCanvasSource } from "./ThreadPreviewMiniPlayer";

// A phone in control made the hosted Blender's display portrait.
vi.mock(import("../blender/BlenderPanel"), () => ({
  FloatingBlender: (({ onFrameSize }: { onFrameSize: (size: object) => void }) => {
    useEffect(() => onFrameSize({ width: 1044, height: 2002 }), [onFrameSize]);
    return <div data-testid="blender-stream" />;
  }) as never,
}));

const threadRef = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-1"));
const defaultThreadRef = threadRef;

function Harness({ threadRef = defaultThreadRef }: { readonly threadRef?: ScopedThreadRef }) {
  const [store] = useState(createChatCanvasStore);
  const miniPlayer = usePreviewMiniPlayerStore((state) =>
    selectThreadPreviewMiniPlayer(state.byThreadKey, threadRef),
  );
  const preview = useThreadPreviewCanvasSource(threadRef, miniPlayer);
  return (
    <ChatCanvas
      store={store}
      rightPanelOpen={false}
      threadRef={threadRef}
      preview={preview}
      composerOverlayElement={null}
    >
      {miniPlayer ? (
        <ThreadPreviewMiniPlayer threadRef={threadRef} miniPlayer={miniPlayer} />
      ) : null}
    </ChatCanvas>
  );
}

it("keeps a portrait Blender float under half the window's height, at its aspect ratio", async () => {
  using _store = {
    [Symbol.dispose]: () => usePreviewMiniPlayerStore.getState().removeThread(threadRef),
  };
  usePreviewMiniPlayerStore.getState().open(threadRef, BLENDER_MINI_PLAYER_SOURCE);
  // A width the user left from an earlier, landscape float.
  usePreviewMiniPlayerStore.getState().resize(threadRef, "blender", 373);
  const container = document.createElement("div");
  container.style.cssText = "display:flex;position:fixed;inset:0;width:1200px;height:800px";
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <Harness />
    </RegistryContext.Provider>,
    { container },
  );
  await expect.element(screen.getByTestId("blender-stream")).toBeInTheDocument();
  const player = screen.container.querySelector<HTMLElement>("[data-preview-mini-player]")!;
  await vi.waitFor(() => {
    const { width, height } = player.getBoundingClientRect();
    expect(height).toBeLessThanOrEqual(800 * 0.45);
    expect(width / height).toBeCloseTo(1044 / 2002, 2);
  });
});
