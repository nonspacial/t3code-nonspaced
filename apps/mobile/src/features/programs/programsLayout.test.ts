import { describe, expect, it } from "vite-plus/test";

import { deriveLayout } from "../../lib/layout";
import { blenderLinkRedirect, profilesArrangement, programsArrangement } from "./programsLayout";

describe("programsArrangement", () => {
  it("puts a phone's programs in a row above the stream, and an unfolded screen's in a rail", () => {
    const phone = deriveLayout({ width: 412, height: 915 });
    // A foldable's inner screen unfolded, then folded shut again: the same screen switches live.
    const unfolded = deriveLayout({ width: 884, height: 1104 });
    const landscapePhone = deriveLayout({ width: 915, height: 412 });
    expect(programsArrangement(phone.variant)).toBe("row");
    expect(programsArrangement(unfolded.variant)).toBe("rail");
    expect(programsArrangement(deriveLayout({ width: 412, height: 915 }).variant)).toBe("row");
    // Wide but short: the stream keeps the height, so the row stays.
    expect(programsArrangement(landscapePhone.variant)).toBe("row");
  });
});

describe("profilesArrangement", () => {
  it("lists profiles opening full screen on a phone, and web's table and drawer when unfolded", () => {
    expect(profilesArrangement(deriveLayout({ width: 412, height: 915 }).variant)).toBe("list");
    expect(profilesArrangement(deriveLayout({ width: 884, height: 1104 }).variant)).toBe("table");
  });
});

describe("blenderLinkRedirect", () => {
  it("sends the old Blender link to the Programs screen showing Blender", () => {
    expect(blenderLinkRedirect({ environmentId: "env-1", threadId: "thread-1" })).toEqual({
      environmentId: "env-1",
      threadId: "thread-1",
      program: "blender",
    });
  });
});
