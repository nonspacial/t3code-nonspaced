import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as BlendFileWatcher from "../src/blend/BlendFileWatcher.ts";
import * as BlenderDetection from "../src/blend/BlenderDetection.ts";
import type * as HeavyRunQueue from "../src/heavyRun/HeavyRunQueue.ts";
import * as DesktopBlender from "../src/hostedProgram/DesktopBlender.ts";
import * as GpuMemory from "../src/hostedProgram/gpuMemory.ts";
import * as HiddenDisplayBinary from "../src/hostedProgram/HiddenDisplayBinary.ts";
import * as HostedBlenderAgents from "../src/hostedProgram/HostedBlenderAgents.ts";
import * as HostedBlenderSetup from "../src/hostedProgram/HostedBlenderSetup.ts";
import * as HostedProgram from "../src/hostedProgram/HostedProgram.ts";
import * as HostedProgramProfiles from "../src/hostedProgram/HostedProgramProfiles.ts";
import { layerAgentProfiles } from "../src/hostedProgram/profileRoute.ts";
import * as ProgramAgentSettings from "../src/hostedProgram/ProgramAgentSettings.ts";
import * as ProgramBudgets from "../src/hostedProgram/ProgramBudgets.ts";
import * as ProgramMcpProxy from "../src/hostedProgram/ProgramMcpProxy.ts";
import * as ProgramTestMarks from "../src/hostedProgram/ProgramTestMarks.ts";
import * as ProcessRunner from "../src/processRunner.ts";
import * as WorkspacePaths from "../src/workspace/WorkspacePaths.ts";

const layerBlenderDetection = BlenderDetection.layer.pipe(Layer.provide(ProcessRunner.layer));

/** Hosted Blender's real setup, reading `/etc`, `/dev` and `/proc` under `systemRoot`. */
const layerHostedBlenderSetupAt = (systemRoot: string) =>
  Layer.effect(
    HostedBlenderSetup.HostedBlenderSetup,
    HostedBlenderSetup.makeWith({ systemRoot }),
  ).pipe(
    Layer.provide(HiddenDisplayBinary.layer),
    Layer.provide(layerBlenderDetection),
    Layer.provide(ProcessRunner.layer),
  );

/** One NVIDIA card as nvidia-smi reports it, in MiB. */
export interface FixedGpu {
  readonly totalMiB: number;
  readonly usedMiB: number;
}

/**
 * The machine's GPUs as fixed facts, read by the real `GpuMemory` through its own seams: an
 * NVIDIA driver, nvidia-smi answering for `card`, and no process on it. By default one 24 GB card
 * with nothing used, so no test waits on what the machine running it has open.
 */
export const layerFixedGpuMemory = (card: FixedGpu = { totalMiB: 24 * 1024, usedMiB: 0 }) =>
  Layer.effect(
    GpuMemory.GpuMemory,
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-fixed-gpu-" });
      const procRoot = path.join(root, "proc");
      yield* fileSystem.makeDirectory(path.join(procRoot, "driver", "nvidia"), { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(procRoot, "driver", "nvidia", "version"),
        "test\n",
      );
      return yield* GpuMemory.make({
        procRoot,
        sysRoot: path.join(root, "sys"),
        nvidiaSmi: (args) =>
          Effect.succeed(
            args[0]?.startsWith("--query-gpu=") === true
              ? `Test GPU, ${card.totalMiB}, ${card.usedMiB}${args[0].includes("utilization") ? ", 0" : ""}\n`
              : "",
          ),
      });
    }).pipe(Effect.orDie),
  );

const layerProgramBudgets = (
  gpuMemory: Layer.Layer<GpuMemory.GpuMemory, never, FileSystem.FileSystem | Path.Path>,
  heavyRunQueue: Layer.Layer<HeavyRunQueue.HeavyRunQueue> | undefined,
) =>
  ProgramBudgets.layer.pipe(Layer.provide(gpuMemory), Layer.provide(heavyRunQueue ?? Layer.empty));

const layerProgramTested = Layer.effect(
  HostedProgram.ProgramTested,
  ProgramTestMarks.ProgramTestMarks.pipe(Effect.map((marks) => marks.mark)),
).pipe(Layer.provide(ProgramTestMarks.layer));

type DesktopBlenderLayer = Layer.Layer<DesktopBlender.DesktopBlender, never, FileSystem.FileSystem>;

const layerHostedProgram = (
  desktopBlender: DesktopBlenderLayer,
  systemRoot: string,
  budgets: ReturnType<typeof layerProgramBudgets>,
) =>
  HostedProgram.layer.pipe(
    Layer.provide(layerProgramTested),
    Layer.provideMerge(layerHostedBlenderSetupAt(systemRoot)),
    Layer.provideMerge(budgets),
    Layer.provide(HiddenDisplayBinary.layer),
    Layer.provide(desktopBlender),
    Layer.provide(BlendFileWatcher.layer),
    Layer.provide(WorkspacePaths.layer),
    Layer.provide(NetService.layer),
  );

const layerHostedBlenderAgents = HostedBlenderAgents.layer.pipe(
  Layer.provideMerge(ProgramAgentSettings.layer),
  Layer.provideMerge(layerAgentProfiles()),
  Layer.provide(NetService.layer),
);

const layerProfiles = HostedProgramProfiles.layerFeedingAgentProfiles.pipe(
  Layer.provideMerge(Layer.merge(layerHostedBlenderAgents, HostedProgramProfiles.layer)),
);

/**
 * The hosted program services wired as in `server.ts`, minus `layerFollowSetup`, which can start
 * a setup check, and on a fixed machine: budgets read `layerFixedGpuMemory`, and no heavy-run
 * queue, so no open waits for memory. The caller supplies the rest of a server: settings,
 * config, threads, projects, MCP sessions and the platform.
 */
export const makeHostedProgramServices = (options?: {
  /** The desktop Blender a master's open asks first; the machine's, which tests may not reach. */
  readonly desktopBlender?: DesktopBlenderLayer;
  /** Where setup reads the host's `/etc`, `/dev` and `/proc`; the machine's own by default. */
  readonly systemRoot?: string;
  /** The GPUs budgets read, for a test of budgets; one empty 24 GB card by default. */
  readonly gpuMemory?: Layer.Layer<GpuMemory.GpuMemory, never, FileSystem.FileSystem | Path.Path>;
  /** The queue opens wait in, with the machine's free memory; none by default, so none waits. */
  readonly heavyRunQueue?: Layer.Layer<HeavyRunQueue.HeavyRunQueue>;
}) =>
  ProgramMcpProxy.layer.pipe(
    Layer.provideMerge(
      layerHostedProgram(
        options?.desktopBlender ?? DesktopBlender.layer,
        options?.systemRoot ?? "/",
        layerProgramBudgets(options?.gpuMemory ?? layerFixedGpuMemory(), options?.heavyRunQueue),
      ),
    ),
    Layer.provideMerge(layerProfiles),
  );

export const layerHostedProgramServices = makeHostedProgramServices();
