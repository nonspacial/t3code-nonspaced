// @effect-diagnostics nodeBuiltinImport:off -- Checks for a systemd user manager before the suite runs, and makes real folders.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ServerConfig } from "../config.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import type * as ThreadManagementTypes from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentHeavyRuns from "./AgentHeavyRuns.ts";
import * as HeavyRunHost from "./HeavyRunHost.ts";
import * as HeavyRunQueue from "./HeavyRunQueue.ts";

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

const threadId = ThreadId.make("thread-heavy-run-restart");

const folders = Effect.acquireRelease(
  Effect.sync(() =>
    NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-heavy-restart-"))),
  ),
  (root) => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
);

/** One T3 server of one home: the real queue and host, the thread and its messages faked. */
const server = (root: string, sends: Array<ThreadManagementTypes.ThreadManagementSendInput>) =>
  AgentHeavyRuns.layer.pipe(
    Layer.provideMerge(
      HeavyRunQueue.layer({
        stateDir: NodePath.join(root, "queue"),
        floorBytes: 0,
        unmeasuredBytes: 1024 ** 2,
      }).pipe(Layer.provide(HeavyRunHost.layer), Layer.provide(SecureRandom.layerWebCrypto)),
    ),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (id) => Effect.succeed({ ...liveThreadShell(id), worktreePath: root }),
          // The test reads only what was sent, not what a landed send returns.
          sendToThread: (send) =>
            Effect.sync(() => {
              sends.push(send);
              return {} as ThreadManagementTypes.ThreadManagementSendResult;
            }),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(ServerSettings.ServerSettingsService)({ managedPolicy: undefined }),
        ServerConfig.layerTest(root, NodePath.join(root, "home")),
        SecureRandom.layerWebCrypto,
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
  );

/** A real process's progress, reached by `expect.poll` within `seconds`. */
const eventually = (check: () => boolean, seconds = 30) =>
  Effect.promise(() => expect.poll(check, { timeout: seconds * 1000 }).toBe(true)).pipe(
    Effect.as(true),
  );

it.live.skipIf(!userScopes)(
  "a tool run outlives its server, and the next server of its home reports it once",
  () =>
    Effect.gen(function* () {
      const root = yield* folders;
      const sends: Array<ThreadManagementTypes.ThreadManagementSendInput> = [];

      // The first server starts a run longer than a call's budget, hands it to the thread, and
      // stops while it runs.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(server(root, sends));
          const runs = Context.get(context, AgentHeavyRuns.AgentHeavyRuns);
          const handed = yield* runs.run({ threadId, command: "sleep 35; echo survived; exit 5" });
          expect(handed.status).toBe("running");
        }),
      );
      expect(sends).toEqual([]);

      // The next server adopts it and reports it once the command has really ended.
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(server(root, sends));
          const output = NodePath.join(root, "queue", "output");
          // Its files go once the thread has the report.
          yield* eventually(() => sends.length > 0 && NodeFS.readdirSync(output).length === 0, 60);
        }),
      );
      expect(sends).toHaveLength(1);
      // Adopted, it also has its times and peak; reported from its files alone, only these.
      expect(sends[0]!.text).toMatch(/finished with exit code 5\b/);
      expect(sends[0]!.text).toContain("survived");
      expect(NodeFS.readdirSync(NodePath.join(root, "queue", "output"))).toEqual([]);
    }),
);
