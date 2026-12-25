// oxlint-disable effecttsgo/node-builtin-import -- Finds the real CLI entrypoint and checks for a systemd user manager before the suite runs.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { cleanUpSlices, testSlice, userScopes } from "../heavyRun/realScopes.testkit.ts";

const CLI_SLICE = testSlice("cli");
cleanUpSlices(CLI_SLICE);

const MiB = 1024 ** 2;

const cli = Effect.fn("heavyRun.test.cli")(function* (
  stateDir: string,
  args: ReadonlyArray<string>,
  env: Record<string, string | undefined> = {},
  /** A launcher the CLI runs under, such as a shell that never reaps it. */
  wrapper: ReadonlyArray<string> = [],
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const [command, ...wrapperArgs] = [
    ...wrapper,
    process.execPath,
    NodeURL.fileURLToPath(new URL("../bin.ts", import.meta.url)),
  ];
  const child = yield* spawner.spawn(
    ChildProcess.make(command!, [...wrapperArgs, "heavy-run", ...args], {
      env: {
        T3CODE_HEAVY_RUN_DIR: stateDir,
        T3CODE_HEAVY_RUN_SLICE: CLI_SLICE,
        T3CODE_THREAD_ID: "",
        ...env,
      },
      extendEnv: true,
    }),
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
  "runs a command in its own scope with its arguments, output and exit code unchanged, and records its peak",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-heavy-run-cli-" });
      const run = yield* cli(
        stateDir,
        [
          "--who",
          "real check",
          "--mem",
          "1G",
          ...job(
            `const held = Buffer.alloc(${256 * MiB}, 1);
             const cgroups = require("node:fs").readFileSync("/proc/self/cgroup", "utf8");
             console.log(cgroups.split("\\n").find((line) => line.startsWith("0::")));
             console.log(process.argv[1]);
             setTimeout(() => process.exit(held.length > 0 ? 7 : 0), 2500);`,
            "$HOME stays literal",
          ),
        ],
        // A service or sudo shell may lack it; the scope still works through the user's bus.
        { XDG_RUNTIME_DIR: undefined },
      );
      const stdoutDone = yield* run.seen("stdout", "literal\n");
      const stderrDone = yield* run.seen("stderr", "heavy-run: done");
      const exitCode = Number(yield* run.child.exitCode);
      yield* Deferred.await(stdoutDone);
      yield* Deferred.await(stderrDone);

      expect(exitCode).toBe(7);
      expect(run.output.stdout).toMatch(
        /^0::\/.*\/t3-heavy-run-[0-9a-f]{12}\.scope\n\$HOME stays literal\n$/,
      );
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
  "keeps stdout the job's own and its exit code when the run can't be recorded",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-heavy-run-cli-" });
      yield* fs.makeDirectory(path.join(stateDir, "runs.jsonl"));
      const run = yield* cli(stateDir, [
        "--mem",
        "1G",
        ...job(`console.log(42); process.exitCode = 3;`),
      ]);
      const stdoutDone = yield* run.seen("stdout", "42\n");
      const stderrDone = yield* run.seen("stderr", "could not record run");
      expect(Number(yield* run.child.exitCode)).toBe(3);
      yield* Deferred.await(stdoutDone);
      yield* Deferred.await(stderrDone);
      expect(run.output.stdout).toBe("42\n");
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

      // The command returns at once, leaving a child in its scope that holds on, as a suite's
      // background Blenders do.
      const holder = yield* cli(stateDir, [
        "--who",
        "holder thread",
        "--mem",
        "1G",
        ...job(
          `require("node:child_process")
             .spawn(process.execPath, ["-e", process.argv[2], process.argv[1]], {
               detached: true,
               stdio: "ignore",
             })
             .unref();
           console.log("holding");`,
          release,
          `const fs = require("node:fs");
           const release = process.argv[1];
           // Also ends once the test's folder is gone, so a failed test leaves nothing running.
           const done = () => fs.existsSync(release) || !fs.existsSync(require("node:path").dirname(release));
           setInterval(() => done() && process.exit(0), 100);`,
        ),
      ]);
      yield* Deferred.await(yield* holder.seen("stdout", "holding"));

      // Larger than any machine's RAM: it fits beside nothing, so it waits until the holder ends.
      const waiter = yield* cli(stateDir, [
        "--who",
        "waiter",
        "--mem",
        "100000G",
        ...job(`console.log("waiter ran")`),
      ]);
      const waited = yield* waiter.seen("stderr", "Waiting");
      const ran = yield* waiter.seen("stdout", "waiter ran\n");
      yield* Deferred.await(waited);
      expect(waiter.output.stdout).toBe("");
      expect(waiter.output.stderr).toContain("holder thread (node) uses");

      // A waiting run can be found by its id in --status and cancelled from another shell.
      const quitter = yield* cli(stateDir, ["--who", "quitter", "--mem", "100000G", ...job("1")]);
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

it.live.skipIf(!userScopes)("stops a run whose owner died when it is cancelled", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-heavy-run-cli-" });
    // The shell becomes `sleep`, which never reaps the CLI: once killed, the owner stays a zombie.
    const owner = yield* cli(
      stateDir,
      [
        "--who",
        "orphan",
        "--mem",
        "1G",
        // Ignores SIGTERM, so systemd needs its stop grace and SIGKILL. Ends once the test's
        // folder is gone, so a failed test leaves nothing running.
        ...job(
          `process.on("SIGTERM", () => {});
           console.log("holding");
           setInterval(() => require("node:fs").existsSync(process.argv[1]) || process.exit(0), 100);`,
          stateDir,
        ),
      ],
      {},
      ["sh", "-c", '"$@" & echo "owner $!" >&2; exec sleep 600', "sh"],
    );
    const ownerStarted = yield* owner.seen("stderr", "\n");
    yield* Deferred.await(yield* owner.seen("stdout", "holding"));
    yield* Deferred.await(ownerStarted);
    const ownerPid = Number(/owner (\d+)/.exec(owner.output.stderr)?.[1]);
    // Only the CLI dies; the command keeps running in its scope.
    process.kill(ownerPid, "SIGKILL");

    const before = yield* cli(stateDir, ["--status"]);
    yield* Deferred.await(yield* before.seen("stdout", "orphan"));
    const id = /([0-9a-f]{12}) {2}orphan/.exec(before.output.stdout)?.[1];
    expect(id, before.output.stdout).toBeDefined();
    expect(yield* fs.readFileString(`/proc/${ownerPid}/stat`)).toMatch(/\) Z /);

    const cancel = yield* cli(stateDir, ["--cancel", id!]);
    expect(Number(yield* cancel.child.exitCode)).toBe(0);
    const after = yield* cli(stateDir, ["--status"]);
    yield* Deferred.await(yield* after.seen("stdout", "Running: nothing"));
    const unit = NodeChildProcess.spawnSync("systemctl", [
      "--user",
      "is-active",
      `t3-heavy-run-${id}.scope`,
    ]);
    expect(String(unit.stdout).trim()).not.toBe("active");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live.skipIf(!userScopes)(
  "runs the job directly, saying so on one line, when the queue's folder can't be used",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-heavy-run-cli-" });
      // A folder the queue can't make its own inside.
      const locked = path.join(dir, "locked");
      yield* fs.makeDirectory(locked);
      yield* fs.chmod(locked, 0o500);
      yield* Effect.addFinalizer(() => fs.chmod(locked, 0o700).pipe(Effect.ignore));
      const run = yield* cli(
        path.join(locked, "queue"),
        job(`console.log("ran"); process.exitCode = 3;`),
      );
      // Waited on to their end, so all the CLI said is in: nothing prints this.
      const stdoutEnd = yield* run.seen("stdout", "\u0000");
      const stderrEnd = yield* run.seen("stderr", "\u0000");
      expect(Number(yield* run.child.exitCode)).toBe(3);
      yield* Deferred.await(stdoutEnd).pipe(Effect.flip);
      yield* Deferred.await(stderrEnd).pipe(Effect.flip);
      expect(run.output.stdout).toBe("ran\n");
      expect(run.output.stderr).toMatch(
        /^heavy-run: queue unavailable \([^\n]+\), running directly\n$/,
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live.skipIf(!userScopes)(
  "runs a heavy run's own t3 heavy-run inside it, never waiting on its reservation",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-heavy-run-cli-" });
      // Both unmeasured: each asks for half of RAM, so the inner one would never fit beside
      // the outer one's reservation.
      const run = yield* cli(stateDir, [
        "--",
        process.execPath,
        NodeURL.fileURLToPath(new URL("../bin.ts", import.meta.url)),
        "heavy-run",
        "--",
        "sh",
        "-c",
        "echo inner ran",
      ]);
      const ran = yield* run.seen("stdout", "inner ran\n");
      // A real CLI inside a real scope: a hang shows as this deadline passing.
      const code = yield* run.child.exitCode.pipe(Effect.timeout("90 seconds"));
      yield* Deferred.await(ran);
      expect(Number(code)).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live.skipIf(!userScopes)(
  "runs a job without the ELECTRON_RUN_AS_NODE the shim starts the CLI with",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-heavy-run-cli-" });
      const run = yield* cli(
        stateDir,
        ["--mem", "1G", "--", "sh", "-c", 'echo "[${ELECTRON_RUN_AS_NODE-unset}]"'],
        { ELECTRON_RUN_AS_NODE: "1" },
      );
      const said = yield* run.seen("stdout", "]\n");
      expect(Number(yield* run.child.exitCode)).toBe(0);
      yield* Deferred.await(said);
      expect(run.output.stdout).toBe("[unset]\n");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

/** A queue folder whose queue.sqlite refuses one kind of write, as a full or broken disk would. */
const failingQueue = (stateDir: string, refused: "runPid" | "state") =>
  Effect.gen(function* () {
    // The CLI makes the queue's file; the test then breaks one write in it.
    const made = yield* cli(stateDir, ["--status"]);
    expect(Number(yield* made.child.exitCode)).toBe(0);
    const db = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, "queue.sqlite"));
    db.exec(
      `CREATE TRIGGER refuse BEFORE UPDATE OF ${refused} ON runs BEGIN SELECT RAISE(ABORT, 'refused'); END;`,
    );
    db.close();
  });

it.live.skipIf(!userScopes)(
  "runs a job once, with its own exit code, when the queue can't save its process",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-heavy-run-cli-" });
      yield* failingQueue(stateDir, "runPid");
      const marker = NodePath.join(stateDir, "ran");
      const run = yield* cli(stateDir, [
        "--mem",
        "1G",
        "--",
        "sh",
        "-c",
        `echo ran >> '${marker}'; exit 4`,
      ]);
      // Waited on to its end, so all the CLI said is in: nothing prints this.
      const stderrEnd = yield* run.seen("stderr", "\u0000");
      expect(Number(yield* run.child.exitCode)).toBe(4);
      yield* Deferred.await(stderrEnd).pipe(Effect.flip);
      expect(NodeFS.readFileSync(marker, "utf8")).toBe("ran\n");
      // Not stopped and run again outside the queue.
      expect(run.output.stderr).not.toContain("running directly");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live.skipIf(!userScopes)(
  "reports a queue error while a job waits, and never runs it unqueued",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-heavy-run-cli-" });
      yield* failingQueue(stateDir, "state");
      const marker = NodePath.join(stateDir, "ran");
      const run = yield* cli(stateDir, [
        "--mem",
        "1G",
        "--",
        "sh",
        "-c",
        `echo ran >> '${marker}'`,
      ]);
      // Reported as the CLI reports any failure: on stderr, through its logger.
      const said = yield* run.seen("stderr", "could not use its state folder");
      expect(Number(yield* run.child.exitCode)).not.toBe(0);
      yield* Deferred.await(said);
      expect(NodeFS.existsSync(marker)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
