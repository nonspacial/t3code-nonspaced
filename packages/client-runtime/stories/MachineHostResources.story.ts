import { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { describe, it } from "@effect/vitest";

import * as Story from "../testkit/story/Story.ts";

const { Server } = Story;
type HostRef = ReturnType<typeof Server.host>;

const replyWithSample = (host: HostRef) =>
  Server.replyRpc(host, WS_METHODS.serverGetHostResources, HostResourcesSnapshot, ({ count }) => ({
    sampledAt: count - 1,
    cpuUtilization: 0.25,
    cpuCount: 8,
    availableMemoryBytes: 8_000,
    totalMemoryBytes: 16_000,
  }));

// A thread's details panel shows the machine from another thread's last reading until its own
// arrives, but never a reading from an earlier session or one older than 15 seconds.
describe("Spec: the machine-load fallback in thread details", () => {
  it.effect("shows the last machine reading for at most 15 seconds after it arrived", () => {
    const host = Server.host("env-machine-expiry");

    return Story.make({ name: "machine-fallback-expires-after-15s", hosts: [host] })(
      Server.connect(host, { mountLiveConfig: false }),
      Server.useFakeWallClock(),
      replyWithSample(host),
      Server.mountAtom(host, "liveHostResources"),
      Server.mountLastMachineHostResources(host),
      Server.expectAtom(host, "liveHostResources", { predicate: (v) => v.sampledAt === 0 }),
      Server.expectLastMachineHostResources(host, 0),
      Server.advanceWallClock(15_000),
      Server.expectAtom(host, "liveHostResources", { predicate: (v) => v.sampledAt === 1 }),
      Server.expectLastMachineHostResources(host, 1),
      // No thread polls any more, so nothing replaces the reading taken at 15 s.
      Server.unmountAtom(host, "liveHostResources"),
      Server.advanceWallClock(14_999),
      Server.expectLastMachineHostResources(host, 1),
      Server.advanceWallClock(1),
      Server.expectLastMachineHostResources(host, null),
    );
  });

  it.effect("shows the last machine reading only while the session that took it is live", () => {
    const host = Server.host("env-machine-session");

    return Story.make({ name: "machine-fallback-dropped-on-reconnect", hosts: [host] })(
      Server.connect(host, { mountLiveConfig: false }),
      Server.useFakeWallClock(),
      replyWithSample(host),
      Server.mountAtom(host, "liveHostResources"),
      Server.mountLastMachineHostResources(host),
      Server.expectAtom(host, "liveHostResources", { predicate: (v) => v.sampledAt === 0 }),
      Server.expectLastMachineHostResources(host, 0),
      // The new session's reading hasn't come back yet when the query asks again.
      Server.holdRpc(host, WS_METHODS.serverGetHostResources),
      Server.reconnect(host),
      Server.awaitHeldRpc(host, WS_METHODS.serverGetHostResources),
      Server.expectLastMachineHostResources(host, null),
    );
  });
});
