import { describe, expect, it } from "vite-plus/test";

import { settingsNavigationState } from "../settings/settings-navigation";
import { inspectorShows } from "./inspector-panes";
import { workspaceRoutesOf } from "./workspace-overlay-routes";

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

describe("Hosted programs opened from the Programs screen", () => {
  const programsOpen = [
    { key: "home", name: "Home" },
    { key: "thread", name: "Thread" },
    { key: "programs", name: "ThreadPrograms" },
  ];
  const topRoute = (routes: ReadonlyArray<{ readonly key?: string; readonly name: string }>) =>
    workspaceRoutesOf(routes).workspace.at(-1)?.key;

  it("opens as Settings' own page, so a profile's inspector shows", () => {
    const { routes } = settingsNavigationState(
      { routes: programsOpen },
      "SettingsHostedPrograms",
      { environmentId: "env-1" },
      "hosted-programs",
    );
    expect(routes.map((route) => route.name)).toEqual([
      "Home",
      "Settings",
      "SettingsHostedPrograms",
    ]);
    expect(
      inspectorShows({
        workspacePage: true,
        inspectorRoute: "hosted-programs",
        topRoute: topRoute(routes),
      }),
    ).toBe(true);
  });

  it("would stay under the Programs overlay if pushed over it, where its inspector never shows", () => {
    const pushed = [...programsOpen, { key: "hosted-programs", name: "SettingsHostedPrograms" }];
    expect(
      inspectorShows({
        workspacePage: true,
        inspectorRoute: "hosted-programs",
        topRoute: topRoute(pushed),
      }),
    ).toBe(false);
  });
});
