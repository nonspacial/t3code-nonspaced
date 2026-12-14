// oxlint-disable effecttsgo/node-builtin-import -- runs the real Blender on real .blend files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import * as HeavyRunQueue from "../heavyRun/HeavyRunQueue.ts";
import { runBlenderCopyBack } from "./blenderCopyBack.ts";

const blender = NodeChildProcess.spawnSync("sh", ["-c", "command -v blender"]).status === 0;

/** Runs Blender on `file` with `python`, answering the JSON it prints after `RESULT `. */
const inBlender = (file: string, python: string) => {
  const run = NodeChildProcess.spawnSync(
    "blender",
    ["-b", "--factory-startup", file, "--python-exit-code", "2", "--python-expr", python],
    { encoding: "utf8", maxBuffer: 1 << 26 },
  );
  const line = run.stdout.split("\n").find((each) => each.startsWith("RESULT "));
  if (run.status !== 0 || line === undefined) throw new Error(run.stdout + run.stderr);
  return JSON.parse(line.slice("RESULT ".length));
};

// The default scene's Cube (with its Material) and Light, a Monkey, and a collection only the
// copy has, as a person's master and an agent's working copy of it.
const MAKE_MASTER = String.raw`
import bpy
bpy.ops.mesh.primitive_monkey_add(location=(0, -3, 0))
bpy.context.active_object.name = "Monkey"
bpy.ops.wm.save_as_mainfile(filepath=bpy.path.abspath("//master.blend"))
print("RESULT {}")
`;
const MAKE_COPY = String.raw`
import bpy
bpy.data.objects["Cube"].location = (1, 2, 3)
bpy.data.materials["Material"].diffuse_color = (1, 0, 0, 1)
cone = bpy.data.objects.new("Cone", bpy.data.meshes.new("Cone"))
paint = bpy.data.materials.new("Cone Paint")
cone.data.materials.append(paint)
bpy.data.collections["Collection"].objects.link(cone)
props = bpy.data.collections.new("Props")
bpy.context.scene.collection.children.link(props)
post = bpy.data.objects.new("Lamp Post", None)
props.objects.link(post)
bpy.data.objects["Monkey"].location = (9, 9, 9)
bpy.ops.wm.save_as_mainfile(filepath=bpy.path.abspath("//master.wip-1a2b3c4d.blend"), copy=True)
print("RESULT {}")
`;
const DESCRIBE = String.raw`
import bpy, json
print("RESULT " + json.dumps({
    "objects": {o.name: {"at": [round(v, 3) for v in o.location], "in": sorted(c.name for c in o.users_collection)} for o in bpy.data.objects},
    "materials": sorted(m.name for m in bpy.data.materials),
    "meshes": sorted(m.name for m in bpy.data.meshes),
    "red": list(bpy.data.materials["Material"].diffuse_color)[:3],
    "libraries": [l.filepath for l in bpy.data.libraries],
    "marker": bpy.data.scenes[0].get("t3_copy_back"),
}))
`;

/** The queue as a stand-in that runs the command at once: what's under test is Blender's part. */
const runAtOnce = Effect.fn("BlenderCopyBackTest.runAtOnce")(function* (
  input: HeavyRunQueue.HeavyRunRequest,
) {
  const run = NodeChildProcess.spawnSync(input.command, [...input.args], {
    cwd: input.cwd,
    maxBuffer: 1 << 26,
  });
  yield* input.onOutput?.(new Uint8Array(Buffer.concat([run.stdout, run.stderr]))) ?? Effect.void;
  return {
    type: "finished" as const,
    id: "copy-back",
    exitCode: run.status ?? 1,
    waitedMs: 0,
    ranMs: 0,
    budgetBytes: input.budgetBytes ?? 0,
    peakBytes: undefined,
    cancelled: false,
  };
});
const runsAtOnce = {
  request: (input: HeavyRunQueue.HeavyRunRequest) => Stream.fromEffect(runAtOnce(input)),
};

describe.skipIf(!blender)("Blender's headless copy-back", () => {
  it.live(
    "copies back the named objects and what they use over the master's of the same name, never doubling its data",
    () =>
      Effect.gen(function* () {
        const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-copy-back-"));
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
        );
        const start = NodePath.join(dir, "start.blend");
        NodeChildProcess.spawnSync("blender", [
          "-b",
          "--factory-startup",
          "--python-expr",
          `import bpy; bpy.ops.wm.save_as_mainfile(filepath=${JSON.stringify(start)})`,
        ]);
        inBlender(start, MAKE_MASTER);
        const master = NodePath.join(dir, "master.blend");
        inBlender(master, MAKE_COPY);
        const copy = NodePath.join(dir, "master.wip-1a2b3c4d.blend");
        const copyBack = (objects: ReadonlyArray<string>, out: string) =>
          runBlenderCopyBack({
            queue: runsAtOnce,
            holder: ThreadId.make("thread-copy-back"),
            program: "blender",
            master,
            copy,
            out,
            objects,
          });

        const out = NodePath.join(dir, "merged.blend");
        const report = yield* copyBack(["Cube", "Cone", "Lamp Post"], out);
        expect(report).toEqual({
          status: "copied",
          replaced: ["Cube"],
          added: ["Cone", "Lamp Post"],
          alsoReplaced: ["materials:Material", "meshes:Cube"],
          sceneCollection: ["Lamp Post"],
        });
        const merged = inBlender(out, DESCRIBE);
        expect(merged.objects).toMatchObject({
          Cube: { at: [1, 2, 3], in: ["Collection"] },
          Cone: { in: ["Collection"] },
          "Lamp Post": { in: ["Scene Collection"] },
          // Not named, so the master's stays.
          Monkey: { at: [0, -3, 0] },
        });
        expect(merged.red).toEqual([1, 0, 0]);
        expect(merged.materials).toEqual(["Cone Paint", "Material"]);
        expect(merged.meshes).toEqual(["Cone", "Cube", "Suzanne"]);
        expect(merged.libraries).toEqual([]);
        expect(merged.marker).toBeNull();

        // A name the copy lacks, or another copy-back's fresh marker, stops before anything saves.
        const missing = yield* copyBack(
          ["Cube", "Torus"],
          NodePath.join(dir, "missing.blend"),
        ).pipe(Effect.flip);
        expect(missing.reason).toContain('"Torus"');
        inBlender(
          master,
          `import bpy, datetime; bpy.data.scenes[0]["t3_copy_back"] = "other.wip-9z.blend " + datetime.datetime.now(datetime.timezone.utc).isoformat(); bpy.ops.wm.save_mainfile(); print("RESULT {}")`,
        );
        const busy = yield* copyBack(["Cube"], NodePath.join(dir, "busy.blend")).pipe(Effect.flip);
        expect(busy.reason).toContain("Another copy-back holds the master");
        expect(NodeFS.existsSync(NodePath.join(dir, "missing.blend"))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(dir, "busy.blend"))).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
