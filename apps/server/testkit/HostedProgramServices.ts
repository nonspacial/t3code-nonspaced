import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as BlendFileWatcher from "../src/blend/BlendFileWatcher.ts";
import * as BlenderDetection from "../src/blend/BlenderDetection.ts";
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

const layerHostedBlenderSetup = HostedBlenderSetup.layer.pipe(
  Layer.provide(HiddenDisplayBinary.layer),
  Layer.provide(layerBlenderDetection),
  Layer.provide(ProcessRunner.layer),
);

const layerProgramBudgets = ProgramBudgets.layer.pipe(Layer.provide(GpuMemory.layer));

const layerProgramTested = Layer.effect(
  HostedProgram.ProgramTested,
  ProgramTestMarks.ProgramTestMarks.pipe(Effect.map((marks) => marks.mark)),
).pipe(Layer.provide(ProgramTestMarks.layer));

const layerHostedProgram = HostedProgram.layer.pipe(
  Layer.provide(layerProgramTested),
  Layer.provideMerge(layerHostedBlenderSetup),
  Layer.provideMerge(layerProgramBudgets),
  Layer.provide(HiddenDisplayBinary.layer),
  Layer.provide(DesktopBlender.layer),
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
 * The hosted program services wired as in `server.ts`, minus the machine's heavy-run queue (budgets
 * run without it) and `layerFollowSetup`, which can start a setup check. The caller supplies the
 * rest of a server: settings, config, threads, projects, MCP sessions and the platform.
 */
export const layerHostedProgramServices = ProgramMcpProxy.layer.pipe(
  Layer.provideMerge(layerHostedProgram),
  Layer.provideMerge(layerProfiles),
);
