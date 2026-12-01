import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { readStopgapPeaks } from "./stopgapPeaks.ts";

const MiB = 1024 ** 2;

const PEAKS = {
  "Rig :: rig_fix.py": 10_240,
  "Rig :: chain49.sh": 74_466,
  "Rig :: bake2.py": 3072,
  "Rig :: v45.py": 4608,
  "Rig :: render": 8192,
  "Rig :: bake.py": 2048,
  "Rig :: python3": 4096,
  "Rig :: check.py": 1024,
  "Rig :: flaky.py": 300,
  "Rig :: gone.py": 512,
};

const logged = (
  key: keyof typeof PEAKS,
  cmd: string,
  run: { readonly ranS?: number; readonly exit?: number; readonly peak?: number } = {},
) =>
  JSON.stringify({
    who: key.split(" :: ")[0],
    key,
    cmd,
    ran_s: run.ranS ?? 60,
    peak_mib: run.peak ?? PEAKS[key],
    exit: run.exit ?? 0,
  });

it.effect("maps the stopgap's peaks to the queue's jobs only where its log names one script", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-heavy-run-stopgap-" });
    yield* fs.makeDirectory(path.join(dir, "state"));
    yield* fs.writeFileString(path.join(dir, "state", "peaks.json"), JSON.stringify(PEAKS));
    yield* fs.writeFileString(
      path.join(dir, "runs.log"),
      [
        // From before the stopgap kept peaks.
        JSON.stringify({ who: "Rig", cmd: "blender -b m.blend --python /work/rig_fix.py" }),
        "not json",
        logged("Rig :: rig_fix.py", "blender -b /work/m.blend --python /work/rig_fix.py", {
          ranS: 90,
        }),
        logged("Rig :: rig_fix.py", "blender -b /work/m.blend --python /work/rig_fix.py -- x", {
          ranS: 120,
        }),
        // The stopgap kept no peak from a failed run, so it neither muddles nor times the job.
        logged("Rig :: rig_fix.py", "blender -b m.blend --python /other/rig_fix.py", {
          ranS: 999,
          exit: 1,
          peak: 20_000,
        }),
        logged("Rig :: chain49.sh", ".scratch/chain49.sh", { ranS: 4181 }),
        logged("Rig :: bake2.py", "blender -b m.blend --python /work/../work/bake2.py"),
        logged("Rig :: v45.py", "/opt/blender-4.5.3 -b m.blend --python /work/v45.py"),
        logged("Rig :: render", "render scene.blend"),
        logged("Rig :: bake.py", "blender -b m.blend --python bake.py"),
        logged("Rig :: python3", "python3 /work/a.py"),
        logged("Rig :: check.py", "blender -b m.blend --python /a/check.py"),
        logged("Rig :: check.py", "blender -b m.blend --python /b/check.py"),
        logged("Rig :: flaky.py", "blender -b m.blend --python /work/flaky.py", { exit: 1 }),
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
      {
        key: "Rig :: bake2.py",
        holder: "Rig",
        script: "/work/bake2.py",
        peakBytes: 3072 * MiB,
        durationMs: 60_000,
      },
      {
        key: "Rig :: v45.py",
        holder: "Rig",
        script: "/work/v45.py",
        peakBytes: 4608 * MiB,
        durationMs: 60_000,
      },
    ]);
    expect(skipped.map((skip) => skip.key)).toEqual([
      "Rig :: render",
      "Rig :: bake.py",
      "Rig :: python3",
      "Rig :: check.py",
      "Rig :: flaky.py",
      "Rig :: gone.py",
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
