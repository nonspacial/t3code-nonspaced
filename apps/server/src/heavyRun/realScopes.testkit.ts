// oxlint-disable effecttsgo/node-builtin-import -- Real-scope tests check for a systemd user manager and clean up their scopes synchronously.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { afterAll, afterEach } from "@effect/vitest";

/** Linux with a systemd user manager that starts scopes: real-scope tests run only there. */
export const userScopes =
  HostProcess.Platform.defaultValue() === "linux" &&
  NodeChildProcess.spawnSync("systemd-run", [
    "--user",
    "--scope",
    "--quiet",
    "--collect",
    "--",
    "true",
  ]).status === 0;

/**
 * A test file's own slice, under the live heavy-run slice so the shim still knows a heavy run,
 * and never shared with another file or another run of it, so cleaning it up touches nothing else.
 */
export const testSlice = (file: string) => `app-t3code-heavy-test${file}${process.pid}.slice`;

const systemctl = (args: ReadonlyArray<string>) =>
  NodeChildProcess.spawnSync("systemctl", ["--user", ...args], { encoding: "utf8" });

/** Stops every heavy run left in `slice`: only the test that owns the slice started them. */
const stopScopesIn = (slice: string) => {
  const group = systemctl(["show", "--property=ControlGroup", "--value", slice]).stdout.trim();
  if (group.length === 0) return;
  const folder = NodePath.join("/sys/fs/cgroup", group);
  const scopes = NodeFS.existsSync(folder)
    ? NodeFS.readdirSync(folder).filter((name) => /^t3-heavy-run-.+\.scope$/.test(name))
    : [];
  for (const scope of scopes) systemctl(["stop", scope]);
};

/** Once its tests are done: the slice goes, with any limits set on it. */
export const removeSlice = (slice: string) => {
  stopScopesIn(slice);
  systemctl(["stop", slice]);
  systemctl(["revert", slice]);
};

/**
 * Called once at a test file's top level: after each test, pass or fail, none of its runs is
 * left going, and once the file is done its slices go.
 */
export const cleanUpSlices = (...slices: ReadonlyArray<string>) => {
  if (!userScopes) return;
  afterEach(() => slices.forEach(stopScopesIn));
  afterAll(() => slices.forEach(removeSlice));
};
