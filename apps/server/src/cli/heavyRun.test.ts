// @effect-diagnostics nodeBuiltinImport:off -- Finds the real CLI entrypoint and checks for a systemd user manager before the suite runs.
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const userScopes =
  HostProcess.Platform.defaultValue() === "linux" &&
  NodeChildProcess.spawnSync("systemd-run", [
    "--user",
    "--scope",
    "--quiet",
    "--collect",
    "--",
    "true",
  ]).status === 0;

const MiB = 1024 ** 2;

const cli = Effect.fn("heavyRun.test.cli")(function* (
  stateDir: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(
      process.execPath,
      [NodeURL.fileURLToPath(new URL("../bin.ts", import.meta.url)), "heavy-run", ...args],
      { env: { T3CODE_HEAVY_RUN_DIR: stateDir, T3CODE_THREAD_ID: "" }, extendEnv: true },
    ),
  );
  const output = { stdout: "", stderr: "" };
  const seen = (stream: "stdout" | "stderr", text: string) =>
    Effect.gen(function* () {
      const found = yield* Deferred.make<void, string>();
      yield* child[stream].pipe(
        Stream.decodeText(),
        Stream.runForEach((chunk) => {
          output[stream] += chunk;
          return output[stream].includes(text) ? Deferred.succeed(found, undefined) : Effect.void;
        }),
        // Fails the wait when the CLI ends without printing it, instead of hanging.
        Effect.andThen(
          Deferred.fail(
            found,
            `${stream} ended without ${JSON.stringify(text)}: ${JSON.stringify(output)}`,
          ),
        ),
        Effect.forkScoped,
      );
      return found;
    });
  return { child, output, seen };
});

const job = (script: string, ...args: ReadonlyArray<string>) => [
  "--",
  process.execPath,
  "-e",
  script,
  ...args,
];

it.live.skipIf(!userScopes)(
  "runs a command in its own scope with its output and exit code unchanged, and records its peak",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-heavy-run-cli-" });
      const run = yield* cli(stateDir, [
        "--who",
        "real check",
        "--mem",
        "1G",
        ...job(
          `const held = Buffer.alloc(${256 * MiB}, 1);
           const cgroups = require("node:fs").readFileSync("/proc/self/cgroup", "utf8");
           console.log(cgroups.split("\\n").find((line) => line.startsWith("0::")));
           setTimeout(() => process.exit(held.length > 0 ? 7 : 0), 2500);`,
        ),
      ]);
      const stdoutDone = yield* run.seen("stdout", "\n");
      const stderrDone = yield* run.seen("stderr", "heavy-run: done");
      const exitCode = Number(yield* run.child.exitCode);
      yield* Deferred.await(stdoutDone);
      yield* Deferred.await(stderrDone);

      expect(exitCode).toBe(7);
      expect(run.output.stdout).toMatch(/^0::\/.*\/t3-heavy-run-[0-9a-f]{12}\.scope\n$/);
      const [record] = (yield* fs.readFileString(path.join(stateDir, "runs.jsonl")))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(record).toMatchObject({ holder: "real check", job: "node", exitCode: 7 });
      expect(record.peakBytes).toBeGreaterThan(256 * MiB);
      expect(record.peakBytes).toBeLessThan(512 * MiB);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live.skipIf(!userScopes)(
  "makes a run that doesn't fit wait, says who holds the memory, then runs it",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-heavy-run-cli-" });
      const release = path.join(stateDir, "release");

      // Larger than any machine's RAM, so nothing else fits beside it.
      const holder = yield* cli(stateDir, [
        "--who",
        "holder thread",
        "--mem",
        "100000G",
        ...job(
          `console.log("holding");
           const fs = require("node:fs");
           setInterval(() => fs.existsSync(process.argv[1]) && process.exit(0), 100);`,
          release,
        ),
      ]);
      yield* Deferred.await(yield* holder.seen("stdout", "holding"));

      const waiter = yield* cli(stateDir, [
        "--who",
        "waiter",
        "--mem",
        "1G",
        ...job(`console.log("waiter ran")`),
      ]);
      const waited = yield* waiter.seen("stderr", "Waiting");
      const ran = yield* waiter.seen("stdout", "waiter ran\n");
      yield* Deferred.await(waited);
      expect(waiter.output.stdout).toBe("");
      expect(waiter.output.stderr).toContain("holder thread (node) uses");

      // A waiting run can be found by its id in --status and cancelled from another shell.
      const quitter = yield* cli(stateDir, ["--who", "quitter", "--mem", "1G", ...job("1")]);
      yield* Deferred.await(yield* quitter.seen("stderr", "Waiting"));
      const status = yield* cli(stateDir, ["--status"]);
      yield* Deferred.await(yield* status.seen("stdout", "quitter"));
      expect(Number(yield* status.child.exitCode)).toBe(0);
      const id = /([0-9a-f]{12}) {2}quitter/.exec(status.output.stdout)?.[1];
      expect(id, status.output.stdout).toBeDefined();
      const cancel = yield* cli(stateDir, ["--cancel", id!]);
      expect(Number(yield* cancel.child.exitCode)).toBe(0);
      expect(Number(yield* quitter.child.exitCode)).toBe(130);

      yield* fs.writeFileString(release, "");
      expect(Number(yield* holder.child.exitCode)).toBe(0);
      expect(Number(yield* waiter.child.exitCode)).toBe(0);
      yield* Deferred.await(ran);
      expect(waiter.output.stdout).toBe("waiter ran\n");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
