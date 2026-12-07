import type {
  HostedBlenderMasterState,
  HostedBlenderThreadState,
  HostedProgramState,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { activeRailId, launchText, railItems, railTap } from "./hostedPrograms.ts";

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

  it("leaves Blender off the rail while nothing of it runs, waits or has a master", () => {
    expect(
      railItems({ status: "stopped", others: [freecad] }, { status: "none" }, "working"),
    ).toEqual([expect.objectContaining({ id: "freecad" })]);
  });
});

describe("railTap", () => {
  const items = railItems({ ...running, others: [touchdesigner] }, master, "working");
  const blender = items[0]!;
  const other = items[1]!;

  it("switches on the first tap, even to a program with copies, so switching never opens a menu", () => {
    expect(railTap({ activeId: "touchdesigner", copiesOpen: false }, blender)).toBe("switch");
  });

  it("opens the copies sheet on a second tap of the shown program, and closes it on a third", () => {
    expect(railTap({ activeId: "blender", copiesOpen: false }, blender)).toBe("openCopies");
    expect(railTap({ activeId: "blender", copiesOpen: true }, blender)).toBe("closeCopies");
  });

  it("does nothing on a second tap of a program without copies", () => {
    expect(railTap({ activeId: "touchdesigner", copiesOpen: false }, other)).toBe("none");
  });
});

describe("activeRailId", () => {
  const items = railItems({ ...running, others: [touchdesigner] }, null, "working");

  it("keeps the chosen program while it is on the rail, and falls back to the first", () => {
    expect(activeRailId(items, "touchdesigner")).toBe("touchdesigner");
    expect(activeRailId(items, "freecad")).toBe("blender");
    expect(activeRailId([], "blender")).toBeNull();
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
