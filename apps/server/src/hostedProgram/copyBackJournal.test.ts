// oxlint-disable effecttsgo/node-builtin-import -- real folders, and a process that has exited.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { readFileRevision } from "../assets/MediaFile.ts";
import { processStartTime } from "../heavyRun/HeavyRunHost.ts";
import {
  PREVIOUS_KEPT,
  reconcileCopyBackJournals,
  writeCopyBackJournal,
} from "./copyBackJournal.ts";

it.live("a copy-back report a stopped server was telling is told by the next start", () =>
  Effect.gen(function* () {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-copy-back-claims-"));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
    );
    const dir = NodePath.join(root, "journals");
    const master = NodePath.join(root, "hero.blend");
    const staging = NodePath.join(root, ".t3-copy-back-one");
    NodeFS.writeFileSync(master, "master\n");
    NodeFS.mkdirSync(staging);
    yield* writeCopyBackJournal(dir, "copy-1", {
      threadId: "thread-1",
      master,
      objects: ["Cape"],
      phase: "merging",
      staging,
    });

    // A server that took the journal to tell, and stopped before it had: its process is gone.
    const gone = NodeChildProcess.spawnSync("true").pid!;
    const telling = yield* Deferred.make<void>();
    const stopped = yield* reconcileCopyBackJournals(
      dir,
      () => Deferred.succeed(telling, undefined).pipe(Effect.andThen(Effect.never)),
      { pid: gone, startTime: "1" },
    ).pipe(Effect.forkChild);
    yield* Deferred.await(telling);
    yield* Fiber.interrupt(stopped);

    // Its owner gone, the next start tells it.
    const told: Array<string> = [];
    const self = { pid: process.pid, startTime: (yield* processStartTime(process.pid))! };
    const tell = ({ text }: { readonly text: string }) =>
      Effect.sync(() => told.push(text)).pipe(Effect.as(true));
    yield* reconcileCopyBackJournals(dir, tell, self);
    expect(told).toHaveLength(1);
    expect(told[0]).toContain("Cape");
    expect(NodeFS.existsSync(staging)).toBe(false);
    expect(NodeFS.readdirSync(dir)).toEqual([]);

    // A claim whose server still runs stays that server's to tell.
    yield* writeCopyBackJournal(dir, "copy-2", { threadId: "thread-1", phase: "started" });
    const held = yield* Deferred.make<void>();
    const holding = yield* reconcileCopyBackJournals(
      dir,
      () => Deferred.succeed(held, undefined).pipe(Effect.andThen(Effect.never)),
      self,
    ).pipe(Effect.forkChild);
    yield* Deferred.await(held);
    yield* Fiber.interrupt(holding);
    yield* reconcileCopyBackJournals(dir, tell, self);
    expect(told).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("a restart reads the master's exact revision, and puts back the backup it replaced", () =>
  Effect.gen(function* () {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-copy-back-revision-"));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
    );
    const dir = NodePath.join(root, "journals");
    const master = NodePath.join(root, "hero.blend");
    NodeFS.writeFileSync(master, "master\n");
    NodeFS.writeFileSync(`${master}1`, "an older version\n");
    const self = { pid: process.pid, startTime: (yield* processStartTime(process.pid))! };
    const told: Array<string> = [];
    const tell = ({ text }: { readonly text: string }) =>
      Effect.sync(() => told.push(text)).pipe(Effect.as(true));
    const installing = (staging: string) =>
      Effect.gen(function* () {
        NodeFS.mkdirSync(staging);
        NodeFS.writeFileSync(NodePath.join(staging, "hero.blend"), "merged\n");
        return {
          threadId: "thread-1",
          master,
          objects: ["Cape"],
          phase: "installing" as const,
          staging,
          before: (yield* readFileRevision(master))!,
          staged: yield* readFileRevision(NodePath.join(staging, "hero.blend")),
        };
      });

    // Stopped between replacing `<name>1` and the master: the master is as it was, and so is it.
    const one = NodePath.join(root, ".t3-copy-back-one");
    yield* writeCopyBackJournal(dir, "copy-1", yield* installing(one));
    NodeFS.linkSync(`${master}1`, NodePath.join(one, PREVIOUS_KEPT));
    NodeFS.writeFileSync(`${master}1.new`, "master\n");
    NodeFS.renameSync(`${master}1.new`, `${master}1`);
    yield* reconcileCopyBackJournals(dir, tell, self);
    expect(told[0]).toContain("the master is as it was");
    expect(NodeFS.readFileSync(`${master}1`, "utf8")).toBe("an older version\n");
    expect(NodeFS.existsSync(one)).toBe(false);

    // Put back meanwhile with the same size and time, the master is no longer what it read.
    // A whole second, which utimes can set again exactly.
    const second = 1_700_000_000;
    NodeFS.utimesSync(master, second, second);
    const two = NodePath.join(root, ".t3-copy-back-two");
    yield* writeCopyBackJournal(dir, "copy-2", yield* installing(two));
    NodeFS.writeFileSync(master, "MASTER\n");
    NodeFS.utimesSync(master, second, second);
    yield* reconcileCopyBackJournals(dir, tell, self);
    expect(told[1]).not.toContain("the master is as it was");
    expect(told[1]).toContain("can't tell");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
