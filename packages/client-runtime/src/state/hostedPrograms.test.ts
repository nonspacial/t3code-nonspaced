import type {
  HostedBlenderMasterState,
  HostedBlenderThreadState,
  HostedProgramState,
} from "@t3tools/contracts/hostedBlender";
import { describe, expect, it } from "vite-plus/test";

import { EnvironmentScopeRequiredError } from "@t3tools/contracts/environmentConnectHttp";

import { RemoteEnvironmentAuthFetchError } from "../rpc/http.ts";
import {
  createMasterSideTracker,
  fileProgramOf,
  launchText,
  masterSideStep,
  profileInstalled,
  profileOpenable,
  programsEntry,
  railItems,
  streamAccessState,
} from "./hostedPrograms.ts";

const running = {
  status: "running",
  relativePath: "scenes/robot.wip-1a2b.blend",
  dirty: false,
} as const satisfies HostedBlenderThreadState;
const master = {
  status: "running",
  relativePath: "scenes/robot.blend",
  dirty: true,
} as const satisfies HostedBlenderMasterState;
const kept = {
  key: "workspace:part.FCStd",
  kind: "crashed",
  file: { kind: "workspace", relativePath: "part.FCStd" },
  recovery: false,
} as const;
const freecad: HostedProgramState = {
  status: "crashed",
  copies: [kept],
  program: { id: "freecad", name: "FreeCAD", icon: "ruler" },
};
const touchdesigner: HostedProgramState = {
  status: "running",
  relativePath: "show.toe",
  dirty: false,
  unsavedUnknown: true,
  agentActing: true,
  program: { id: "touchdesigner", name: "TouchDesigner", icon: "workflow" },
};

describe("railItems", () => {
  it("lists Blender with its copies once it has a master, then the thread's other programs", () => {
    const items = railItems({ ...running, others: [touchdesigner, freecad] }, master, "master");
    expect(items.map((item) => item.id)).toEqual(["blender", "touchdesigner", "freecad"]);
    expect(items[0]).toMatchObject({
      running: true,
      // The master is unsaved, so the program is.
      unsaved: "yes",
      copies: {
        shown: "master",
        working: "scenes/robot.wip-1a2b.blend",
        master: "scenes/robot.blend",
      },
    });
    expect(items[1]).toMatchObject({
      icon: "workflow",
      running: true,
      unsaved: "unknown",
      agentWorking: true,
      copies: null,
    });
    expect(items[2]).toMatchObject({ running: false, unsaved: null, ended: "crashed" });
  });

  it("gives the program the thread's working copy opens in its copies and copy-back", () => {
    const part: HostedProgramState = {
      status: "running",
      relativePath: "part.wip-1a2b.FCStd",
      dirty: false,
      program: { id: "freecad", name: "FreeCAD" },
    };
    const copyTarget = {
      copy: "copy-1",
      master: "part.FCStd",
      profile: "freecad",
      relativePath: "part.wip-1a2b.FCStd",
    };
    const items = railItems(
      { ...running, copyTargets: [copyTarget], others: [part] },
      master,
      "working",
    );
    expect(items[0]?.copies).toMatchObject({ copyBackTo: null, showsMaster: true });
    expect(items[1]?.copies).toEqual({
      shown: "working",
      working: "part.wip-1a2b.FCStd",
      workingStatus: "running",
      master: "part.FCStd",
      masterStatus: "off",
      copyBackTo: "part.FCStd",
      showsMaster: false,
    });
    // The thread's master is FreeCAD's: no Blender on the rail, and FreeCAD's copies name it.
    const freecadMaster = {
      status: "notOpen",
      relativePath: "part.FCStd",
      desktop: null,
      desktopDirty: false,
      profile: "freecad",
    } as const satisfies HostedBlenderMasterState;
    const alone = railItems(
      { status: "stopped", copyTargets: [copyTarget], others: [part] },
      freecadMaster,
      "working",
    );
    expect(alone.map((item) => item.id)).toEqual(["freecad"]);
    expect(alone[0]?.copies).toMatchObject({ master: "part.FCStd", masterStatus: "off" });
  });

  it("leaves Blender off the rail while nothing of it runs, waits or has a master", () => {
    expect(
      railItems({ status: "stopped", others: [freecad] }, { status: "none" }, "working"),
    ).toEqual([expect.objectContaining({ id: "freecad" })]);
  });
});

describe("launchText", () => {
  it("writes a launch as it runs: quoted where an argument has spaces, values T3 fills in named", () => {
    expect(
      launchText({
        command: [
          { parts: [{ value: "program" }] },
          { parts: ["--path", "=", { value: "file" }] },
          { parts: ["My Show.toe"] },
          { parts: ["--no-patch"], when: "recovering" },
        ],
        env: [{ name: "FREECAD_USER_TEMP", parts: [{ value: "privateTemp" }] }],
      }),
    ).toEqual({
      command: '‹program› --path=‹file› "My Show.toe" --no-patch',
      env: ["FREECAD_USER_TEMP=‹private-temp›"],
    });
  });
});

describe("programsEntry", () => {
  it("offers the thread's programs whenever its rail has one, naming one that runs", () => {
    // Only another program, and no turn running: still a way in.
    expect(
      programsEntry(
        railItems({ status: "stopped", others: [freecad, touchdesigner] }, null, "working"),
      ),
    ).toEqual({ id: "touchdesigner", name: "TouchDesigner", icon: "workflow", count: 2 });
    // A copy left to reopen is something to show too; the entry opens the program it names.
    expect(
      programsEntry(railItems({ status: "stopped", others: [freecad] }, null, "working")),
    ).toEqual({
      id: "freecad",
      name: "FreeCAD",
      icon: "ruler",
      count: 1,
    });
    expect(
      programsEntry(railItems({ status: "stopped" }, { status: "none" }, "working")),
    ).toBeNull();
  });
});

describe("streamAccessState", () => {
  const offline = new RemoteEnvironmentAuthFetchError({
    message: "fetch failed",
    cause: new Error("offline"),
  });
  const refused = new EnvironmentScopeRequiredError({
    code: "insufficient_scope",
    requiredScope: "orchestration:read",
    traceId: "trace-1",
  });

  it("stops once the host has said this session may not watch, whatever the ticket did", () => {
    expect(streamAccessState({ watchDenied: true, failure: null })).toBe("denied");
    expect(streamAccessState({ watchDenied: false, failure: refused })).toBe("denied");
  });

  it("retries a ticket the network couldn't fetch, and is ready otherwise", () => {
    expect(streamAccessState({ watchDenied: false, failure: offline })).toBe("retry");
    expect(streamAccessState({ watchDenied: false, failure: null })).toBe("ready");
  });
});

describe("profileInstalled", () => {
  const listing = (origin: "shipped" | "user", program?: string) =>
    ({
      profile: {
        id: origin === "shipped" ? "blender" : "krita",
        origin,
        ...(origin === "shipped" ? { hook: { extension: "blender" } } : {}),
      },
      ...(program === undefined ? {} : { program }),
    }) as unknown as Parameters<typeof profileInstalled>[0];
  const checked = (status: "ok" | "missing" | "outdated") => ({
    result: {
      status: "checked" as const,
      ready: status === "ok",
      checks: [{ item: "blender" as const, status, found: "5.3" }],
      distro: "Arch Linux",
      packageManager: "pacman" as const,
      capture: "wlr-screencopy" as const,
      commands: [],
      checkedAt: 1,
    },
    checking: false,
    installThreadId: null,
  });

  it("reads Blender from its setup check, and says when it hasn't been checked", () => {
    expect(profileInstalled(listing("shipped"), checked("ok"))).toBe("ok");
    expect(profileInstalled(listing("shipped"), checked("outdated"))).toBe("outdated");
    expect(profileInstalled(listing("shipped"), checked("missing"))).toBe("missing");
    expect(profileInstalled(listing("shipped"), null)).toBeNull();
  });

  it("reads any other program from whether its find resolves here", () => {
    expect(profileInstalled(listing("user", "/usr/bin/krita"), null)).toBe("ok");
    expect(profileInstalled(listing("user"), null)).toBe("missing");
  });
});

describe("fileProgramOf", () => {
  const listing = (
    id: string,
    extensions: ReadonlyArray<string>,
    { confirmed = true, found = true }: { confirmed?: boolean; found?: boolean } = {},
  ) =>
    ({
      profile: {
        id,
        name: id,
        origin: id === "blender" ? "shipped" : "user",
        ...(id === "blender" ? { hook: { extension: "blender" } } : {}),
        project: { kind: "file", extensions, defaultOpen: "direct" },
      },
      confirmed,
      ...(found && id !== "blender" ? { program: `/usr/bin/${id}` } : {}),
    }) as unknown as Parameters<typeof fileProgramOf>[0][number];
  const listings = [
    listing("blender", [".blend"]),
    listing("freecad", [".FCStd"]),
    listing("touchdesigner", [".toe"]),
    listing("krita", [".kra"], { confirmed: false }),
    listing("gimp", [".xcf"], { found: false }),
    listing("anything", []),
  ];
  const blenderCheck = (status: "ok" | "missing") => ({
    result: {
      status: "checked" as const,
      ready: status === "ok",
      checks: [{ item: "blender" as const, status }],
      distro: null,
      packageManager: null,
      capture: null,
      commands: [],
      checkedAt: 1,
    },
    checking: false,
    installThreadId: null,
  });

  it("opens a file in the confirmed program whose files it is, whatever the extension's case", () => {
    expect(fileProgramOf(listings, null, "parts/Bracket.fcstd")?.id).toBe("freecad");
    expect(fileProgramOf(listings, null, "show/set.toe")?.id).toBe("touchdesigner");
    // Blender until its setup check says it isn't there, since opening it checks.
    expect(fileProgramOf(listings, null, "models/hero.blend")?.id).toBe("blender");
    expect(fileProgramOf(listings, blenderCheck("ok"), "models/hero.blend")?.id).toBe("blender");
    expect(fileProgramOf(listings, blenderCheck("missing"), "models/hero.blend")).toBeUndefined();
    // Unconfirmed, its program not found here, or a profile that takes any file: nothing.
    expect(fileProgramOf(listings, null, "art/cover.kra")).toBeUndefined();
    expect(fileProgramOf(listings, null, "art/cover.xcf")).toBeUndefined();
    expect(fileProgramOf(listings, null, "notes.txt")).toBeUndefined();
    // What a + menu or palette offers to open follows the same rule.
    expect(
      listings
        .filter((entry) => profileOpenable(entry, blenderCheck("missing")))
        .map((entry) => entry.profile.id),
    ).toEqual(["freecad", "touchdesigner", "anything"]);
  });
});

describe("masterSideStep", () => {
  const running = {
    status: "running",
    relativePath: "models/hero.blend",
    dirty: false,
  } as const satisfies HostedBlenderMasterState;

  it("tells the server only when the pane leaves or chooses Master", () => {
    // Already on the working copy, a pill or link there leaves another client's master alone.
    expect(masterSideStep("working", "working", running)).toBe("none");
    expect(masterSideStep("master", "working", running)).toBe("close");
    // Choosing Master again joins a master an agent's copy-back runs.
    expect(masterSideStep("master", "master", running)).toBe("open");
  });

  it("starts each thread afresh when one screen moves to another thread", () => {
    const step = createMasterSideTracker();
    expect(step.next("env:a", "master", running)).toBe("open");
    // Thread B's first Working render sends nothing, whatever thread A showed.
    expect(step.next("env:b", "working", running)).toBe("none");
    // Back on thread A, its earlier history is gone: Master opens it again.
    expect(step.next("env:a", "master", running)).toBe("open");
    // Thread B's first Master render opens B's master.
    expect(step.next("env:b", "master", running)).toBe("open");
    // Nothing changed: nothing is told again.
    expect(step.next("env:b", "master", running)).toBe("none");
    // Thread A's first Working render after B closes nothing of A's.
    expect(step.next("env:a", "working", running)).toBe("none");
  });
});
