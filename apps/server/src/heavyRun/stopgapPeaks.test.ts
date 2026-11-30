import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { readStopgapPeaks } from "./stopgapPeaks.ts";

const MiB = 1024 ** 2;

const logged = (key: string, cmd: string, ranS = 60) =>
  JSON.stringify({ who: key.split(" :: ")[0], key, cmd, ran_s: ranS, peak_mib: 1, exit: 0 });

it.effect("maps the stopgap's peaks to the queue's jobs only where its log names one script", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-heavy-run-stopgap-" });
    yield* fs.makeDirectory(path.join(dir, "state"));
    yield* fs.writeFileString(
      path.join(dir, "state", "peaks.json"),
      JSON.stringify({
        "Rig :: rig_fix.py": 10_240,
        "Rig :: chain49.sh": 74_466,
        "Rig :: render": 8192,
        "Rig :: bake.py": 2048,
        "Rig :: python3": 4096,
        "Rig :: check.py": 1024,
        "Rig :: gone.py": 512,
      }),
    );
    yield* fs.writeFileString(
      path.join(dir, "runs.log"),
      [
        // From before the stopgap kept peaks.
        JSON.stringify({ who: "Rig", cmd: "blender -b m.blend --python /work/rig_fix.py" }),
        "not json",
        logged("Rig :: rig_fix.py", "blender -b /work/m.blend --python /work/rig_fix.py", 90),
        logged("Rig :: rig_fix.py", "blender -b /work/m.blend --python /work/rig_fix.py -- x", 120),
        logged("Rig :: chain49.sh", ".scratch/chain49.sh", 4181),
        logged("Rig :: render", "render scene.blend"),
        logged("Rig :: bake.py", "blender -b m.blend --python bake.py"),
        logged("Rig :: python3", "python3 /work/a.py"),
        logged("Rig :: check.py", "blender -b m.blend --python /a/check.py"),
        logged("Rig :: check.py", "blender -b m.blend --python /b/check.py"),
        "",
      ].join("\n"),
    );

    const { jobs, skipped } = yield* readStopgapPeaks(dir);
    expect(jobs).toEqual([
      {
        key: "Rig :: rig_fix.py",
        holder: "Rig",
        script: "/work/rig_fix.py",
        peakBytes: 10_240 * MiB,
        durationMs: 120_000,
      },
      {
        key: "Rig :: chain49.sh",
        holder: "Rig",
        script: "chain49.sh",
        peakBytes: 74_466 * MiB,
        durationMs: 4_181_000,
      },
    ]);
    expect(skipped.map((skip) => skip.key)).toEqual([
      "Rig :: render",
      "Rig :: bake.py",
      "Rig :: python3",
      "Rig :: check.py",
      "Rig :: gone.py",
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
