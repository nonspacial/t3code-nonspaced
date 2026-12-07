import type { HostedProgramProfile } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { encodeQuitRequest, extensionOf, type ProgramHook } from "./controlHook.ts";

/**
 * Blender's own extension: its viewport window, Timeline, views and hits, agent grant and guard,
 * and Move into T3. Only the shipped Blender profile has it.
 */
export const hasBlenderExtension = (profile: HostedProgramProfile) =>
  extensionOf(profile) === "blender";

/** Blender's add-on reads a quit's kind from `save`, and only a quit that may leave it open expires. */
const encodeBlenderQuit = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("quit"),
      id: Schema.Int,
      save: Schema.Boolean,
      filepath: Schema.optionalKey(Schema.String),
      hold: Schema.optionalKey(Schema.Boolean),
      deadline: Schema.optionalKey(Schema.Number),
    }),
  ),
);

// Words that shape Blender's viewport window.
export const encodeTimeline = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ type: Schema.Literal("timeline"), shown: Schema.Boolean })),
);
export const encodeViewportWord = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literals(["viewportExpected", "viewportShown"]),
      generation: Schema.Int,
    }),
  ),
);
export const encodeDisplay = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("display"),
      width: Schema.NullOr(Schema.Number),
      height: Schema.NullOr(Schema.Number),
    }),
  ),
);

/**
 * Blender's control hook: T3's add-on, which was the only hook before hosted programs and keeps
 * every rule it had then.
 */
export const BLENDER_HOOK: ProgramHook = {
  // Taken as unsaved until it first reports, and its last report stands once it goes.
  stateForWholeRun: true,
  reportsLoads: true,
  // A large file takes as long as it takes in Blender.
  untimedAnswers: true,
  stopsOnItsWord: true,
  // It saves, quits and switches files for one thread.
  sharesDirectOpens: false,
  restoresAtLaunch: true,
  legacyRecords: true,
  // The helper streams the viewport window; Blender's main window never shows.
  hidesMainWindow: true,
  // Blender Lab's listener, which agents reach as `blender-hosted` and `blender-master`.
  ownsAgentListener: true,
  quitsIfClean: true,
  requests: ["view", "hits", "setView"],
  stateOf: (_profile, state) => state,
  quitLine: (quit) => {
    const filepath = quit.filepath === undefined ? {} : { filepath: quit.filepath };
    if (quit.kind === "ifClean") {
      return `${encodeQuitRequest({ type: "quitIfClean", id: quit.id })}\n`;
    }
    if (quit.kind === "save") {
      return `${encodeBlenderQuit({ type: "quit", id: quit.id, save: true, ...filepath, hold: true })}\n`;
    }
    return `${encodeBlenderQuit({
      type: "quit",
      id: quit.id,
      save: false,
      ...filepath,
      ...(quit.hold ? { hold: true } : {}),
      ...(quit.kind === "discard" || quit.hold ? { deadline: quit.deadline } : {}),
    })}\n`;
  },
};
