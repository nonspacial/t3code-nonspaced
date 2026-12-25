import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  HostedBlenderToolError,
  type HostedBlenderToolMasterOpenResult,
} from "@t3tools/contracts/hostedBlender";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import { threadWorkspaceRoot } from "../project/threadWorkspaceRoot.ts";
import { BLENDER_MASTER_MCP_SERVER } from "../provider/hostedBlenderMcp.ts";
import { untestedBlenderLabReason } from "./agentGuard.ts";
import { BLENDER_PROFILE } from "./blenderProfile.ts";
import { copyStemOf } from "./programProfile.ts";
import { threadTag } from "./workingCopies.ts";
import * as HostedProgram from "./HostedProgram.ts";

/** The user's own MCP entry for their desktop Blender, which T3 never changes. */
export const DESKTOP_MCP_SERVER = "blender";

/** A master this thread can't reach: a session joins it through `blender_master_open`. */
export const masterAccessHelp = (
  name: string,
  listener: HostedProgram.AgentListenerReport | null,
): string =>
  listener?.state === "untested"
    ? untestedBlenderLabReason(
        name,
        listener.mcpVersion,
        "Or ask the user to quit the master Blender from the Blender pane's Master view, then call program_copy_back, which copies back without it.",
      )
    : `Call blender_master_open with ${name} to reach the master Blender from this session. If that says your access ended, ask the user to quit the master Blender from the Blender pane's Master view, then call program_copy_back, which copies back without it.`;

/**
 * `blender_master_open`: names the master the agent copies back into and says which Blender has
 * it: the user's desktop Blender, or the master Blender this thread shares. It never starts one:
 * with neither open, `program_copy_back` copies back headless.
 */
export const openAgentMaster = Effect.fn("HostedProgram.openAgentMaster")(function* (input: {
  readonly threadId: ThreadId;
  readonly path: string;
  /** The provider session asking; its access to the master ends with it. */
  readonly agentSession: string;
}) {
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const hostedBlender = yield* HostedProgram.HostedProgram;
  const root = yield* threadWorkspaceRoot(input.threadId);
  if (root === undefined) {
    return yield* new HostedBlenderToolError({
      reason: "This thread has no workspace to open files from.",
    });
  }
  const requested = path.resolve(root, input.path);
  // Checked on the file a link leads to as well, so no link can pass the copy off as a master.
  const resolved = yield* fileSystem
    .realPath(requested)
    .pipe(Effect.orElseSucceed(() => requested));
  const tag = threadTag(input.threadId);
  if (
    [requested, resolved].some(
      (file) => copyStemOf(BLENDER_PROFILE, path.basename(file), tag) !== undefined,
    )
  ) {
    return yield* new HostedBlenderToolError({
      reason: `${input.path} is your working copy. Pass the master it was copied from.`,
    });
  }
  // The hosted Blender checks the workspace, the extension and links out of it.
  const relativePath = path.relative(root, requested);
  const opened = yield* hostedBlender
    .openMaster(
      { threadId: input.threadId, relativePath },
      // Blender's, whatever program the thread's master was known by.
      { agentSession: input.agentSession, profile: BLENDER_PROFILE, joinOnly: true },
    )
    .pipe(
      Effect.mapError(
        (error) =>
          new HostedBlenderToolError({
            reason:
              error.reason === "stillSaving"
                ? `A Blender from before T3 Code restarted is still saving its last copy of ${path.basename(relativePath)}. Wait a moment, then call blender_master_open again.`
                : error.reason === "notRunning"
                  ? `No Blender has ${path.basename(relativePath)} open, and T3 doesn't open one for a copy-back. Call program_copy_back with the objects you changed: it copies them back without opening Blender.`
                  : error.message,
          }),
      ),
    );
  const master = path.join(root, relativePath);
  if (opened._tag === "desktop") {
    return {
      master,
      status: "desktop",
      mcpServer: DESKTOP_MCP_SERVER,
    } satisfies HostedBlenderToolMasterOpenResult;
  }
  const name = path.basename(master);
  const listener = yield* hostedBlender.agentListener(input.threadId, { role: "master" });
  if (listener?.state === "off") {
    return yield* new HostedBlenderToolError({
      reason: `The master Blender with ${name} doesn't take your calls: your access ended or agents were off when it started. Ask the user to quit it from the Blender pane's Master view, then call program_copy_back, which copies back without it.`,
    });
  }
  if (listener?.state === "untested") {
    return yield* new HostedBlenderToolError({
      reason: untestedBlenderLabReason(
        name,
        listener.mcpVersion,
        "Or ask the user to quit the master Blender from the Blender pane's Master view, then call program_copy_back, which copies back without it.",
      ),
    });
  }
  if (listener?.state !== "ready") {
    return yield* new HostedBlenderToolError({
      reason: `${name} is open in a master Blender, but Blender Lab's MCP add-on did not start listening for you. Ask the user to quit the master Blender from the Blender pane's Master view, then call program_copy_back, which copies back without it.`,
    });
  }
  const state = Option.getOrUndefined(
    yield* Stream.runHead(hostedBlender.masterState(input.threadId)),
  );
  return {
    master,
    status: state?.status === "running" ? "running" : "starting",
    mcpServer: BLENDER_MASTER_MCP_SERVER,
    ...(opened.desktopUnchecked ? { desktopUnchecked: true } : {}),
    ...(opened.shown ? { shownByUser: true } : {}),
  } satisfies HostedBlenderToolMasterOpenResult;
});

/**
 * `program_master_close`: the agent's copy-back is done. Its access to the master ends, and T3
 * closes the master Blender unless the user shows it in the pane or another thread uses it.
 */
export const closeAgentMaster = Effect.fn("HostedProgram.closeAgentMaster")(function* (input: {
  readonly threadId: ThreadId;
  readonly agentSession: string;
}) {
  const hostedBlender = yield* HostedProgram.HostedProgram;
  const closed = yield* hostedBlender.closeMaster(input.threadId, {
    agentSession: input.agentSession,
    profile: BLENDER_PROFILE.id,
  });
  // Another session of this thread still copying back keeps it open; for this one it is closed.
  return closed === "held"
    ? "closed"
    : closed === "shown"
      ? "shownByUser"
      : closed === "uncertain"
        ? "notAnswered"
        : closed;
});
