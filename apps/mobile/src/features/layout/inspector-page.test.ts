import { describe, expect, it } from "vite-plus/test";

import { inspectorShows } from "./inspector-panes";

describe("inspectorShows", () => {
  it("shows a thread's inspector beside a list, but never over a workspace page", () => {
    expect(
      inspectorShows({ workspacePage: false, inspectorRoute: "thread", topRoute: "thread" }),
    ).toBe(true);
    // Android's Settings covers the workspace: an inspector a thread under it left registered stays hidden.
    expect(
      inspectorShows({ workspacePage: true, inspectorRoute: "thread", topRoute: "settings" }),
    ).toBe(false);
  });

  it("shows a workspace page's own inspector, as Settings › Hosted programs opens a profile", () => {
    expect(
      inspectorShows({ workspacePage: true, inspectorRoute: "settings", topRoute: "settings" }),
    ).toBe(true);
    expect(
      inspectorShows({ workspacePage: true, inspectorRoute: undefined, topRoute: undefined }),
    ).toBe(false);
  });
});
