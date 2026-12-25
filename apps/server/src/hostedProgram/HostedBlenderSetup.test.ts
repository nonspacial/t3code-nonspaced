// oxlint-disable effecttsgo/node-builtin-import -- the tests write stand-in MCP servers into the fake host.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, expect, it } from "@effect/vitest";
import { type HostedBlenderSetupState } from "@t3tools/contracts/hostedBlender";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as HostedBlenderHost from "../../testkit/HostedBlenderHost.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as HostedBlenderSetup from "./HostedBlenderSetup.ts";

/**
 * Blender Lab's `blmcp`, as far as setup sees it: it answers `initialize` and `tools/list` over
 * stdio and logs each start and its port beside itself. A marker beside it breaks one answer:
 * `silent`, `noinit`, `noserverinfo`, `noversion`, `toolserror`, `notools`, `badtool`, `badschema`.
 */
const FAKE_BLMCP = `import json, os, sys
HERE = os.path.dirname(os.path.abspath(__file__))
def main():
    with open(os.path.join(HERE, "starts.log"), "a") as log:
        log.write(os.environ.get("BLENDER_MCP_PORT", "none") + "\\n")
    broken = lambda name: os.path.exists(os.path.join(HERE, name))
    if broken("silent"):
        return 1
    for line in sys.stdin:
        message = json.loads(line)
        reply = {"jsonrpc": "2.0", "id": message.get("id")}
        if message.get("method") == "initialize":
            if broken("noinit"):
                reply["error"] = {"code": -32603, "message": "broken"}
            else:
                reply["result"] = {"protocolVersion": message["params"]["protocolVersion"], "capabilities": {"tools": {}}}
                if not broken("noserverinfo"):
                    reply["result"]["serverInfo"] = {"name": "blender-mcp"} if broken("noversion") else {"name": "blender-mcp", "version": "1.30.0"}
        elif message.get("method") == "tools/list":
            if broken("toolserror"):
                reply["error"] = {"code": -32603, "message": "broken"}
            else:
                tool = {} if broken("badtool") else {"name": "get_objects_summary", "inputSchema": {"type": "string" if broken("badschema") else "object"}}
                reply["result"] = {"tools": [] if broken("notools") else [tool]}
        else:
            continue
        print(json.dumps(reply), flush=True)
    return 0
`;

/**
 * A pip console script, as `uv tool install` and `pipx` write it, importing `module`. Blender
 * Lab's gets its environment's `blender_mcp-*.dist-info` too, beside a stray file under `lib`.
 */
const consoleScript = (file: string, module: string) => {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  if (module === "blmcp") {
    NodeFS.writeFileSync(NodePath.join(NodePath.dirname(file), "blmcp.py"), FAKE_BLMCP);
    const lib = NodePath.join(NodePath.dirname(NodePath.dirname(file)), "lib");
    const distInfo = NodePath.join(
      lib,
      "python3.12",
      "site-packages",
      "blender_mcp-1.0.3.dist-info",
    );
    NodeFS.mkdirSync(distInfo, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(distInfo, "METADATA"),
      "Name: blender-mcp\nVersion: 1.0.3\n",
    );
    NodeFS.writeFileSync(NodePath.join(lib, "README"), "not a Python\n");
  }
  NodeFS.writeFileSync(
    file,
    `#!/usr/bin/python3\n# -*- coding: utf-8 -*-\nimport sys\nfrom ${module} import main\nif __name__ == "__main__":\n    sys.exit(main())\n`,
    { mode: 0o755 },
  );
  return file;
};

interface Options {
  readonly host: HostedBlenderHost.FakeBlenderHost;
  readonly enabled?: boolean;
  readonly blenderMcpPath?: string;
}

/** T3's own thread, project and settings services, which every setup here starts over. */
const support = McpToolkitSupport.makeMcpTestBaseLayer({
  prefix: "t3-hosted-setup-",
  name: "hosted-setup",
});

/** A setup as the server starts it on the fake host, with settings as the person left them. */
const serviceFor = Effect.fnUntraced(function* (options: Options) {
  const base = yield* Effect.context<Layer.Success<typeof support>>();
  yield* Context.get(base, ServerSettings.ServerSettingsService).updateSettings({
    hostedBlenderEnabled: options.enabled ?? true,
    blenderMcpPath: options.blenderMcpPath ?? "",
  });
  const context = yield* Layer.build(
    HostedBlenderHost.layerHostedBlenderSetup(options.host).pipe(
      Layer.provide(Layer.succeedContext(base)),
    ),
  );
  return Context.get(context, HostedBlenderSetup.HostedBlenderSetup);
});

/** Collects the service's state into a queue, and waits for a state matching `until`. */
const watch = (service: HostedBlenderSetup.HostedBlenderSetup["Service"]) =>
  Effect.gen(function* () {
    const states = yield* Queue.unbounded<HostedBlenderSetupState>();
    yield* service.state.pipe(
      Stream.runForEach((state) => Queue.offer(states, state)),
      Effect.forkScoped,
    );
    return (until: (state: HostedBlenderSetupState) => boolean) =>
      Queue.take(states).pipe(Effect.repeat({ until }));
  });

const checkedResult = (state: HostedBlenderSetupState) => {
  if (state.result?.status !== "checked") throw new Error("expected a checked result");
  return state.result;
};

// Live services: the checks run real processes under their own timeouts.
it.layer(support, { excludeTestServices: true })("HostedBlenderSetup", (it) => {
  it.effect("checks on first use, with a test encode through the helper, and remembers it", () =>
    Effect.gen(function* () {
      const dir = yield* HostedBlenderHost.tempDir("t3-hosted-setup-");
      const host = HostedBlenderHost.makeFakeBlenderHost(dir);
      const service = yield* serviceFor({ host });
      const next = yield* watch(service);
      yield* service.ensureChecked;
      const result = checkedResult(yield* next((state) => state.result !== null));
      expect(result.ready).toBe(true);
      expect(result.distro).toBe("Arch Linux");
      expect(result.capture).toBe("ext-image-copy-capture");
      expect(result.checks).toContainEqual({ item: "encoder", status: "ok", found: "x264enc" });
      expect(result.checks).toContainEqual({ item: "labwc", status: "ok", found: "0.9.2" });
      expect(result.checks).toContainEqual({ item: "gpu", status: "ok" });
      expect(result.checks).toContainEqual({ item: "blenderMcp", status: "missing" });
      expect(host.probeCount()).toBe(1);

      // labwc goes away, but the remembered result stands until "Check again".
      host.removeLabwc();
      yield* service.ensureChecked;
      const again = yield* watch(service);
      expect(checkedResult(yield* again((state) => state.result !== null)).ready).toBe(true);
      expect(host.probeCount()).toBe(1);

      // Two "Check again"s at once run one check.
      yield* Effect.all([service.check, service.check], { concurrency: "unbounded" });
      const rechecked = checkedResult(yield* next((state) => !state.checking));
      expect(rechecked.ready).toBe(false);
      expect(rechecked.checks).toContainEqual({ item: "labwc", status: "missing" });
      expect(host.probeCount()).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.effect("reports an official server that doesn't answer as failed, giving agents nothing", () =>
    Effect.gen(function* () {
      // Silent, or answering in any way agents couldn't use.
      for (const marker of [
        "silent",
        "noinit",
        "noserverinfo",
        "noversion",
        "toolserror",
        "notools",
        "badtool",
        "badschema",
      ]) {
        const dir = yield* HostedBlenderHost.tempDir("t3-hosted-setup-");
        const host = HostedBlenderHost.makeFakeBlenderHost(dir);
        const mcp = consoleScript(NodePath.join(dir, ".local", "bin", "blender-mcp"), "blmcp");
        NodeFS.writeFileSync(NodePath.join(dir, ".local", "bin", marker), "");
        const service = yield* serviceFor({ host });
        yield* service.ensureChecked;
        const result = checkedResult(
          yield* (yield* watch(service))((state) => state.result !== null),
        );
        expect.soft(result.checks, marker).toContainEqual({
          item: "blenderMcp",
          status: "failed",
          found: mcp,
        });
        expect
          .soft(Option.getOrThrow(yield* Stream.runHead(service.readiness)), marker)
          .toMatchObject({ status: "ok", blenderMcp: null, blenderMcpCapture: null });
      }
    }).pipe(Effect.scoped),
  );

  it.effect("hands agents the official Blender MCP, never the third-party one", () =>
    Effect.gen(function* () {
      const dir = yield* HostedBlenderHost.tempDir("t3-hosted-setup-");
      const host = HostedBlenderHost.makeFakeBlenderHost(dir);
      const official = consoleScript(NodePath.join(dir, "tools", "blender-mcp"), "blmcp");
      const lookalike = consoleScript(
        NodePath.join(dir, "other", "blender-mcp"),
        "blender_mcp.server",
      );
      const readinessWith = Effect.fnUntraced(function* (blenderMcpPath: string) {
        const service = yield* serviceFor({ host, blenderMcpPath });
        yield* service.ensureChecked;
        return Option.getOrThrow(yield* Stream.runHead(service.readiness));
      });
      expect(yield* readinessWith(official)).toMatchObject({ status: "ok", blenderMcp: official });
      expect(yield* readinessWith(lookalike)).toMatchObject({ status: "ok", blenderMcp: null });

      // Found where uv puts it, PyPI's unrelated `blender-mcp` reads as unrecognized in Settings.
      const found = consoleScript(
        NodePath.join(dir, ".local", "bin", "blender-mcp"),
        "blender_mcp.server",
      );
      const service = yield* serviceFor({ host });
      yield* service.ensureChecked;
      const result = checkedResult(
        yield* (yield* watch(service))((state) => state.result !== null),
      );
      expect(result.checks, "the lookalike in ~/.local/bin").toContainEqual({
        item: "blenderMcp",
        status: "unrecognized",
        found,
      });
      expect(result.commands.join("\n")).toContain("projects.blender.org/lab/blender_mcp");
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the pane at setup needed while switched off, without checking anything", () =>
    Effect.gen(function* () {
      const dir = yield* HostedBlenderHost.tempDir("t3-hosted-setup-");
      const host = HostedBlenderHost.makeFakeBlenderHost(dir);
      const off = yield* serviceFor({ host, enabled: false });
      assert.deepStrictEqual(Option.getOrThrow(yield* Stream.runHead(off.readiness)), {
        status: "notSetUp",
        missing: ["enabled"],
      });
      expect(host.probeCount()).toBe(0);

      // Switched on but never checked: a watcher runs nothing, and the pane says so instead of
      // waiting.
      const watched = yield* serviceFor({ host });
      assert.deepStrictEqual(yield* (yield* watch(watched))(() => true), {
        result: null,
        checking: false,
        installThreadId: null,
      });
      assert.deepStrictEqual(Option.getOrThrow(yield* Stream.runHead(watched.readiness)), {
        status: "notSetUp",
        missing: ["check"],
      });
      expect(host.probeCount(), "a watcher runs no probe").toBe(0);

      const on = yield* serviceFor({ host });
      yield* on.ensureChecked;
      assert.deepStrictEqual(Option.getOrThrow(yield* Stream.runHead(on.readiness)), {
        status: "ok",
        helper: host.helper,
        blender: host.blender,
        blenderMcp: null,
        blenderMcpCapture: null,
        blenderVersion: "5.0.1",
      });

      NodeFS.rmSync(NodePath.join(host.bin, "gst-inspect-1.0"));
      const missing = yield* serviceFor({ host });
      yield* missing.ensureChecked;
      assert.deepStrictEqual(Option.getOrThrow(yield* Stream.runHead(missing.readiness)), {
        status: "notSetUp",
        missing: ["gstreamer", "encoder"],
      });
    }).pipe(Effect.scoped),
  );
});
