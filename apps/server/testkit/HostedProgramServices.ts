import * as NetService from "@t3tools/shared/Net";
import * as Layer from "effect/Layer";

import * as BlendFileWatcher from "../src/blend/BlendFileWatcher.ts";
import * as BlenderDetection from "../src/blend/BlenderDetection.ts";
import * as HiddenDisplayBinary from "../src/hostedProgram/HiddenDisplayBinary.ts";
import * as HostedBlenderAgents from "../src/hostedProgram/HostedBlenderAgents.ts";
import * as HostedBlenderSetup from "../src/hostedProgram/HostedBlenderSetup.ts";
import * as HostedProgram from "../src/hostedProgram/HostedProgram.ts";
import * as HostedProgramProfiles from "../src/hostedProgram/HostedProgramProfiles.ts";
import * as ProgramAgentSettings from "../src/hostedProgram/ProgramAgentSettings.ts";
import * as ProgramMcpProxy from "../src/hostedProgram/ProgramMcpProxy.ts";

/**
 * The real hosted program services, wired as the server wires them, over the rest of a test's
 * server. Building them starts no program and checks no setup.
 */
export const layerHostedProgramServices = Layer.mergeAll(
  ProgramMcpProxy.layer,
  HostedProgramProfiles.layer,
).pipe(
  Layer.provideMerge(
    HostedProgram.layer.pipe(
      Layer.provideMerge(
        HostedBlenderSetup.layer.pipe(
          Layer.provide(Layer.mergeAll(HiddenDisplayBinary.layer, BlenderDetection.layer)),
        ),
      ),
      Layer.provide(BlendFileWatcher.layer),
    ),
  ),
  Layer.provideMerge(HostedBlenderAgents.layer),
  Layer.provideMerge(ProgramAgentSettings.layer),
  Layer.provide(NetService.layer),
);
