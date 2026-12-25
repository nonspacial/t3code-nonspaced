import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { type HostedProgramProfile } from "@t3tools/contracts/hostedProgram";
import { describe, expect, it } from "vite-plus/test";

import { installOffer, validateHostedProgramsSearch } from "./hostedProgramSetup.logic";

const KRITA = {
  schemaVersion: 1,
  id: "krita",
  name: "Krita",
  origin: "agent",
  find: ["krita"],
  launch: { command: ["krita"], display: "wayland", audio: false, sessionBus: "user" },
  window: { fullscreen: "afterAppear", hideFirstWindow: false },
  project: { kind: "file", extensions: [".kra"], defaultOpen: "direct" },
  recovery: { files: [], note: "" },
} satisfies HostedProgramProfile;

describe("hosted program setup", () => {
  it("offers a setup thread only while the program is missing, and the running one once started", () => {
    expect(installOffer({ profile: KRITA })).toBe("install");
    expect(
      installOffer({
        profile: KRITA,
        setupThread: { threadId: ThreadId.make("thread-setup"), kind: "install" },
      }),
    ).toBe("openThread");
    expect(installOffer({ profile: KRITA, program: "/usr/bin/krita" })).toBeNull();
  });

  it("opens Create with agent's form only for `create=true`", () => {
    expect(validateHostedProgramsSearch({ create: true })).toEqual({ create: true });
    expect(validateHostedProgramsSearch({ create: "yes" })).toEqual({ create: undefined });
    expect(validateHostedProgramsSearch({})).toEqual({});
  });
});
