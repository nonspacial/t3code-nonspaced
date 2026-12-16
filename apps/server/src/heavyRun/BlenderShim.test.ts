// oxlint-disable effecttsgo/node-builtin-import -- Runs the written shim as an agent's shell would, and checks for a systemd user manager and Blender before the suite runs.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { refreshBlenderShim, renderBlenderShim, updateBlenderShim } from "./BlenderShim.ts";
import { cleanUpSlices, testSlice, userScopes } from "./realScopes.testkit.ts";

// The shim is Linux's: the tests run POSIX scripts and link folders.
const linux = HostProcess.Platform.defaultValue() === "linux";
const SHIM_SLICE = testSlice("shim");
cleanUpSlices(SHIM_SLICE);
const REAL_BLENDER = "/usr/bin/blender";
const GiB = 1024 ** 3;
const HELD_BYTES = 300 * 1024 ** 2;
const realBlender = userScopes && NodeFS.existsSync(REAL_BLENDER);

// The shim's slice is this file's, so a suite that itself runs as a heavy run still queues.
const shimEnv = { ...process.env, T3CODE_HEAVY_RUN_SLICE: SHIM_SLICE };

const writeExecutable = (path: string, text: string) =>
  NodeFS.writeFileSync(path, text, { mode: 0o755 });

/** Runs `command` with `dir` first on PATH, as an agent's shell would run `blender`. */
const runOnPath = (
  dir: string,
  command: string,
  args: ReadonlyArray<string>,
  env: Record<string, string> = {},
) =>
  NodeChildProcess.spawnSync(command, args, {
    env: { ...shimEnv, PATH: `${dir}:${process.env.PATH}`, ...env },
    encoding: "utf8",
    timeout: 120_000,
  });
const runShim = (dir: string, args: ReadonlyArray<string>, env: Record<string, string> = {}) =>
  runOnPath(dir, "blender", args, env);

describe("blender shim", () => {
  it.effect.skipIf(!linux)(
    "queues background runs through t3 heavy-run and passes everything else to Blender",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-blender-shim-" });
        const fakes = NodePath.join(dir, "fakes");
        const bin = NodePath.join(dir, "bin");
        NodeFS.mkdirSync(fakes);
        NodeFS.mkdirSync(bin);
        const blender = NodePath.join(fakes, "blender it's");
        const t3 = NodePath.join(fakes, "t3");
        const printArgs = `for arg in "$@"; do printf ' [%s]' "$arg"; done; echo`;
        writeExecutable(blender, `#!/bin/sh\nprintf blender; ${printArgs}\n`);
        writeExecutable(t3, `#!/bin/sh\nprintf 't3 %s' "$ELECTRON_RUN_AS_NODE"; ${printArgs}\n`);
        writeExecutable(
          NodePath.join(bin, "blender"),
          renderBlenderShim({ blender, t3: { command: t3, entrypoint: "/app/bin.mjs" } }),
        );

        const output = (args: ReadonlyArray<string>) => runShim(bin, args).stdout;
        const queued = (args: ReadonlyArray<string>) =>
          `t3 1 [/app/bin.mjs] [heavy-run] [--] [${blender}]${args.map((arg) => ` [${arg}]`).join("")}\n`;
        const direct = (args: ReadonlyArray<string>) =>
          `blender${args.map((arg) => ` [${arg}]`).join("")}\n`;

        for (const args of [
          ["-b", "scene.blend", "--python", "rig check.py"],
          ["scene.blend", "--background", "-a"],
          ["-b", "--python-expr", "print('$HOME')", "--", "-b"],
        ]) {
          expect(output(args)).toBe(queued(args));
        }
        for (const args of [
          [],
          ["--version"],
          ["--help"],
          ["scene.blend"],
          // After `--` the arguments are the Python script's.
          ["scene.blend", "--python", "x.py", "--", "-b"],
        ]) {
          expect(output(args)).toBe(direct(args));
        }

        // A packaged T3 dispatches its subcommands itself.
        writeExecutable(
          NodePath.join(bin, "blender"),
          renderBlenderShim({ blender, t3: { command: t3, entrypoint: undefined } }),
        );
        expect(output(["-b"])).toBe(`t3 1 [heavy-run] [--] [${blender}] [-b]\n`);

        // A T3 that has moved says so instead of running Blender outside the queue.
        NodeFS.rmSync(t3);
        const moved = runShim(bin, ["-b"]);
        expect(moved.status).toBe(127);
        expect(moved.stdout).toBe("");
        expect(moved.stderr).toContain("cannot be queued");
        expect(output(["--version"])).toBe(direct(["--version"]));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(!userScopes)(
    "runs a background Blender at once from inside a heavy run, without the CLI",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-blender-shim-inside-" });
        const blender = NodePath.join(dir, "blender-real");
        const t3 = NodePath.join(dir, "t3");
        const shim = NodePath.join(dir, "blender");
        writeExecutable(blender, "#!/bin/sh\necho blender\n");
        writeExecutable(t3, "#!/bin/sh\necho t3\n");
        writeExecutable(
          shim,
          renderBlenderShim({ blender, t3: { command: t3, entrypoint: "/app/bin.mjs" } }),
        );
        // In a scope of this file's slice.
        const inScope = NodeChildProcess.spawnSync(
          "systemd-run",
          ["--user", "--scope", "--quiet", "--collect", `--slice=${SHIM_SLICE}`, "--", shim, "-b"],
          { encoding: "utf8", timeout: 60_000, env: shimEnv },
        );
        expect(inScope.stdout).toBe("blender\n");
        // Unset, as for real users: this file's slice sits under the real heavy-run slice.
        const { T3CODE_HEAVY_RUN_SLICE: _named, ...unnamedEnv } = process.env;
        const inScopeUnnamed = NodeChildProcess.spawnSync(
          "systemd-run",
          ["--user", "--scope", "--quiet", "--collect", `--slice=${SHIM_SLICE}`, "--", shim, "-b"],
          { encoding: "utf8", timeout: 60_000, env: unnamedEnv },
        );
        expect(inScopeUnnamed.stdout).toBe("blender\n");
        expect(
          NodeChildProcess.spawnSync(shim, ["-b"], { encoding: "utf8", env: shimEnv }).stdout,
        ).toBe("t3\n");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(!linux)(
    "never writes a shim that runs itself, however its folder is spelled",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-blender-shim-self-" });
        const real = NodePath.join(root, "agent-bin");
        const linked = NodePath.join(root, "linked");
        NodeFS.mkdirSync(real);
        NodeFS.symlinkSync(real, linked);
        const t3 = { command: process.execPath, entrypoint: "/app/bin.mjs" };
        const shim = NodePath.join(real, "blender");

        yield* updateBlenderShim({ dir: linked, blender: "/opt/blender/blender", t3 });
        expect(NodeFS.readFileSync(shim, "utf8")).toContain("blender='/opt/blender/blender'");
        // A server started from an agent's shell finds the shim on PATH by its real path.
        yield* updateBlenderShim({ dir: linked, blender: shim, t3 });
        expect(NodeFS.existsSync(shim)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(!linux)(
    "points a shim a previous T3 left at this T3 before detection runs",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-blender-shim-refresh-" });
        const blender = NodePath.join(dir, "blender it's");
        writeExecutable(blender, "#!/bin/sh\n");
        const shim = NodePath.join(dir, "blender");
        writeExecutable(
          shim,
          renderBlenderShim({ blender, t3: { command: "/old/t3", entrypoint: undefined } }),
        );
        const t3 = { command: process.execPath, entrypoint: "/app/bin.mjs" };

        yield* refreshBlenderShim({ dir, t3 });
        expect(NodeFS.readFileSync(shim, "utf8")).toBe(renderBlenderShim({ blender, t3 }));
        // A Blender that has gone leaves no shim pointing at it.
        NodeFS.rmSync(blender);
        yield* refreshBlenderShim({ dir, t3 });
        expect(NodeFS.existsSync(shim)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.skipIf(!realBlender)(
    "queues a real `blender -b` under the agent's thread in its own scope, records its peak, and passes --version through",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-blender-shim-real-" });
        const queueDir = NodePath.join(dir, "queue");
        const bin = NodePath.join(dir, "bin");
        NodeFS.mkdirSync(bin);
        const t3 = {
          command: process.execPath,
          entrypoint: NodeURL.fileURLToPath(new URL("../bin.ts", import.meta.url)),
        };
        writeExecutable(
          NodePath.join(bin, "blender"),
          renderBlenderShim({ blender: REAL_BLENDER, t3 }),
        );
        const env = {
          T3CODE_HEAVY_RUN_DIR: queueDir,
          T3CODE_THREAD_ID: "thread-blender-shim",
        };
        const records = () =>
          NodeFS.readFileSync(NodePath.join(queueDir, "runs.jsonl"), "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));

        // Written, so the pages count. The queue reads the scope's peak once a second while the
        // scope lives, so the job outlives one reading.
        const background = runShim(
          bin,
          [
            "-b",
            "--factory-startup",
            "--python-expr",
            [
              "import time",
              "cgroup = open('/proc/self/cgroup').read().splitlines()",
              "print('scope:', [line for line in cgroup if line.startswith('0::')][0])",
              `held = b"\\x01" * ${HELD_BYTES}`,
              "time.sleep(1.5)",
            ].join("\n"),
          ],
          env,
        );
        expect(background.status, background.stderr).toBe(0);
        expect(background.stdout).toMatch(/scope: 0::\/.*\/t3-heavy-run-[0-9a-f]{12}\.scope\n/);
        const [record] = records();
        expect(record).toMatchObject({
          holder: "thread-blender-shim",
          job: "blender",
          exitCode: 0,
        });
        // Blender itself, files read and Python come to about 0.2 GB on top.
        expect(record.peakBytes).toBeGreaterThan(HELD_BYTES);
        expect(record.peakBytes).toBeLessThan(HELD_BYTES + GiB);

        const version = runShim(bin, ["--version"], env);
        expect(version.status).toBe(0);
        expect(version.stdout).toMatch(/^Blender \d+\.\d+/);
        expect(records()).toHaveLength(1);

        // Inside a heavy run, a background Blender runs at once in that run, which already counts.
        const nested = runOnPath(
          bin,
          process.execPath,
          [
            t3.entrypoint,
            "heavy-run",
            "--who",
            "outer",
            "--mem",
            "1G",
            "--",
            "blender",
            "-b",
            "--factory-startup",
            "--python-expr",
            "print('nested ran')",
          ],
          env,
        );
        expect(nested.status, nested.stderr).toBe(0);
        expect(nested.stdout).toContain("nested ran");
        expect(records().map((run) => run.holder)).toEqual(["thread-blender-shim", "outer"]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
