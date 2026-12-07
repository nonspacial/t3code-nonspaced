import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import type { LayoutVariant } from "../../lib/layout";

const harness = vi.hoisted(() => ({ variant: "compact" as LayoutVariant, mounts: 0, unmounts: 0 }));

vi.mock("react-native", () => ({
  View: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("./adaptive-workspace-context", () => ({
  useAdaptiveWorkspaceLayout: () => ({ layout: { variant: harness.variant } }),
}));

import { RailLayout } from "./RailLayout";

function Stream() {
  useEffect(() => {
    harness.mounts += 1;
    return () => {
      harness.unmounts += 1;
    };
  }, []);
  return <span data-stream />;
}

it("keeps the stream mounted as a fold moves the programs between the bar and the side", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const render = () =>
    root.render(
      <RailLayout
        renderBar={(row) => <header>{row}</header>}
        renderRail={(orientation) => <nav data-orientation={orientation} />}
      >
        <Stream />
      </RailLayout>,
    );
  try {
    act(render);
    expect(container.querySelector("header nav")?.getAttribute("data-orientation")).toBe("row");

    harness.variant = "expanded";
    act(render);
    expect(container.querySelector("header nav")).toBeNull();
    expect(container.querySelector("nav")?.getAttribute("data-orientation")).toBe("rail");

    harness.variant = "compact";
    act(render);
    expect(harness).toMatchObject({ mounts: 1, unmounts: 0 });
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});
