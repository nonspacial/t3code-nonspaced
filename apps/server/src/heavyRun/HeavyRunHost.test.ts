import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as GpuMemory from "../hostedProgram/gpuMemory.ts";
import * as HeavyRunHost from "./HeavyRunHost.ts";

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

describe("directCommand", () => {
  it.effect("starts a Windows batch file through cmd, and anything else as it is", () =>
    Effect.gen(function* () {
      const windows = (found: string) =>
        HeavyRunHost.directCommand("render", ["scene one.blend"], { PATH: "C:\\tools" }).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(SpawnExecutableResolution, async () => found),
        );
      const batch = yield* windows("C:\\tools\\render.cmd");
      // One cmd line, each word escaped for cmd.
      expect(batch).toEqual({
        command: '^"C:\\tools\\render.cmd^" ^"scene^ one.blend^"',
        args: [],
        shell: true,
      });
      expect(yield* windows("C:\\tools\\render.exe")).toEqual({
        command: "C:\\tools\\render.exe",
        args: ["scene one.blend"],
        shell: false,
      });
      const linux = yield* HeavyRunHost.directCommand("./render.sh", ["x"], {}).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
      );
      expect(linux).toEqual({ command: "./render.sh", args: ["x"], shell: false });
    }),
  );
});

describe("readRunMemory", () => {
  it.effect(
    "adds the shared GPU memory of every process in a run's cgroups, on a unified machine only",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-heavy-run-host-test-" });
        const group = "/user.slice/app-t3code-heavy.slice/run.scope";
        const write = (file: string, text: string) =>
          fs
            .makeDirectory(path.dirname(path.join(root, group, file)), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(path.join(root, group, file), text)));
        yield* write("memory.stat", `anon ${1 * GiB}\nfile 999\nshmem ${100 * MiB}\n`);
        yield* write("cgroup.events", "populated 1\nfrozen 0\n");
        yield* write("memory.current", `${2 * GiB}\n`);
        yield* write("memory.peak", `${3 * GiB}\n`);
        yield* write("cgroup.procs", "10\n11\n");
        yield* write("child/cgroup.procs", "12\n");
        yield* write("child/deeper/cgroup.procs", "13\n");
        let unified = true;
        const shares = new Map<number, GpuMemory.GpuShare | null>([
          [10, { reservedBytes: 4 * GiB, sharedBytes: 1 * GiB }],
          [12, { reservedBytes: 0, sharedBytes: 2 * GiB }],
          [99, { reservedBytes: 0, sharedBytes: 50 * GiB }],
        ]);
        const asked: Array<ReadonlyArray<number>> = [];
        const read = HeavyRunHost.readRunMemory(root, group, {
          unified: Effect.sync(() => (unified ? [] : undefined)),
          unifiedProcesses: (pids) =>
            Effect.sync(() => {
              asked.push(pids);
              return new Map([...shares].filter(([pid]) => pids.includes(pid)));
            }),
        });
        const ram = 1 * GiB + 100 * MiB;
        // Shared memory only: what the GPU reserved for itself isn't the run's RAM.
        expect(yield* read).toEqual({
          current: 2 * GiB,
          peak: 3 * GiB,
          unreclaimable: ram + 3 * GiB,
          gpuShared: 3 * GiB,
          populated: true,
        });
        expect(asked.map((pids) => pids.toSorted())).toEqual([[10, 11, 12, 13]]);
        // An unknown reading leaves the RAM figure standing.
        shares.set(13, null);
        const unknown = yield* read;
        expect(unknown.unreclaimable).toBe(ram);
        expect(unknown.gpuShared).toBeUndefined();
        // A machine with a graphics card reads no GPU for a run.
        unified = false;
        asked.length = 0;
        shares.delete(13);
        const besideCard = yield* read;
        expect(besideCard.unreclaimable).toBe(ram);
        expect(besideCard.gpuShared).toBeUndefined();
        expect(asked).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
