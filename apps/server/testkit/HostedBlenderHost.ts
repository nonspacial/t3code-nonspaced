// oxlint-disable effecttsgo/node-builtin-import -- the host's stand-in tools and its /etc and /dev are written to a temp folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as BlenderDetection from "../src/blend/BlenderDetection.ts";
import * as HiddenDisplayBinary from "../src/hostedProgram/HiddenDisplayBinary.ts";
import * as HostedBlenderSetup from "../src/hostedProgram/HostedBlenderSetup.ts";

export const tempDir = (prefix: string) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix))),
    ),
    (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
  );

export const script = (file: string, body: string) => {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
};

const linesOf = (file: string) =>
  NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8").split("\n").slice(0, -1) : [];

export type FakeBlenderHost = ReturnType<typeof makeFakeBlenderHost>;

/**
 * An Arch host with a GPU, Blender 5.0.1, labwc 0.9 and GStreamer 1.26, as hosted Blender's setup
 * checks it. The helper's probe logs each run and answers x264enc; a launch through it logs its
 * arguments and exits at once, never starting Blender. `labwc` can be taken away and put back, as
 * an install would.
 */
export const makeFakeBlenderHost = (dir: string) => {
  const bin = NodePath.join(dir, "bin");
  const root = NodePath.join(dir, "root");
  const probes = NodePath.join(dir, "probes");
  const launches = NodePath.join(dir, "launches");
  const labwc = NodePath.join(bin, "labwc");
  const installLabwc = () => script(labwc, 'echo "labwc 0.9.2 (+xwayland)"');
  installLabwc();
  script(
    NodePath.join(bin, "gst-inspect-1.0"),
    'echo "gst-inspect-1.0 version 1.26.5"; echo "GStreamer 1.26.5"',
  );
  const helper = script(
    NodePath.join(dir, "helper"),
    // Shell builtins only: the check runs it without a PATH.
    `if [ "$1" != probe ]; then printf '%s\\0' "$@" >> "${launches}"; echo >> "${launches}"; exit 1; fi\necho run >> "${probes}"\necho '{"encoder":"x264enc"}'`,
  );
  NodeFS.mkdirSync(NodePath.join(root, "etc"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(root, "etc", "os-release"),
    'ID=arch\nPRETTY_NAME="Arch Linux"\n',
  );
  NodeFS.mkdirSync(NodePath.join(root, "dev", "dri"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, "dev", "dri", "renderD128"), "");
  const blender = script(NodePath.join(bin, "blender"), 'echo "Blender 5.0.1"');
  return {
    dir,
    bin,
    root,
    helper,
    blender,
    installLabwc,
    removeLabwc: () => NodeFS.rmSync(labwc),
    probeCount: () => linesOf(probes).length,
    /** Each launch's arguments. */
    launches: () => linesOf(launches).map((line) => line.split("\0").slice(0, -1)),
  };
};

/**
 * Hosted Blender's real setup on `host`: Blender found on its PATH and the helper where
 * `T3CODE_HIDDEN_DISPLAY_PATH` points, as a build would. Settings, threads and projects come from
 * the layer it is provided with, such as `makeMcpTestBaseLayer`.
 */
export const layerHostedBlenderSetup = (host: FakeBlenderHost, home: string = host.dir) =>
  Layer.effect(
    HostedBlenderSetup.HostedBlenderSetup,
    HostedBlenderSetup.makeWith({ systemRoot: host.root }),
  ).pipe(
    Layer.provideMerge(Layer.mergeAll(BlenderDetection.layer, HiddenDisplayBinary.layer)),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(HostProcess.Platform, "linux"),
        Layer.succeed(HostProcess.Environment, {
          PATH: host.bin,
          T3CODE_HIDDEN_DISPLAY_PATH: host.helper,
        }),
        Layer.succeed(HostProcess.HomeDirectory, home),
      ),
    ),
  );
