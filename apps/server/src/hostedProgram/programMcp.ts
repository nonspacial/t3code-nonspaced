import type { HostedProgramProfile } from "@t3tools/contracts/hostedProgram";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  type BlenderMcpBuild,
  blenderMcpBuild,
  type BlenderMcpCapture,
  encodeJson,
} from "./blenderMcpStdio.ts";
import { fillPlaceholders, passedEnvironment, type Placeholders } from "./programProfile.ts";

/** A profile's MCP command as T3 runs it: the program found for it, and its unfilled arguments. */
export interface ProgramMcpCommand {
  readonly program: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
}

/** A profile's MCP read once: its answers, and the command and build they describe. */
export interface ProgramMcpCaptured {
  readonly command: ProgramMcpCommand;
  readonly build: BlenderMcpBuild;
  readonly capture: BlenderMcpCapture;
  /** Changes whenever the command, its arguments, its variables or the installed build do. */
  readonly key: string;
}

/** T3 couldn't read a profile's MCP server, or may not run it. */
export class ProgramMcpCaptureError extends Schema.TaggedError<ProgramMcpCaptureError>()(
  "ProgramMcpCaptureError",
  { profile: Schema.String, program: Schema.String, reason: Schema.String },
) {
  override get message(): string {
    return `T3 couldn't read ${this.program}'s MCP server: ${this.reason}. Ask the user to check its MCP command in Settings › Hosted programs.`;
  }
}

export const captureError = (profile: HostedProgramProfile, reason: string) =>
  new ProgramMcpCaptureError({ profile: profile.id, program: profile.name, reason });

/** The program a profile's MCP command runs: the person's own path for it, or its first word. */
export const resolveProgramMcp = Effect.fn("programMcp.resolveProgramMcp")(function* (
  profile: HostedProgramProfile,
  mcp: NonNullable<HostedProgramProfile["mcp"]>,
  mcpPath: string,
) {
  const resolve = yield* SpawnExecutableResolution;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const wanted = mcpPath === "" ? mcp.command[0] : mcpPath;
  const program = yield* Effect.promise(async () => resolve(wanted, platform, environment));
  if (program === undefined) return yield* captureError(profile, `${wanted} was not found`);
  const command = { program, args: mcp.command.slice(1), env: mcp.env ?? {} };
  const build = yield* blenderMcpBuild(program).pipe(
    Effect.mapError(() => captureError(profile, `${program} could not be read`)),
  );
  return { command, build, key: encodeJson([command, build]) };
});

// What any program needs to find itself, its locale and its displays; nothing that names
// T3's credentials, threads or other secrets a person's shell may carry.
const PASSED = new Set(["PATH", "HOME", "USER", "LANG", "TZ", "DISPLAY", "WAYLAND_DISPLAY"]);
const passes = (name: string) =>
  PASSED.has(name) || name.startsWith("LC_") || name.startsWith("XDG_");

/** What one run of the command is given: its arguments and variables filled for an instance. */
export const programMcpSpawn = (
  command: ProgramMcpCommand,
  environment: Readonly<Record<string, string | undefined>>,
  values: Placeholders,
  tmpDir: string,
) => {
  const fill = (text: string) => fillPlaceholders(text, values);
  return {
    command: command.program,
    args: command.args.map(fill),
    env: {
      ...passedEnvironment(environment, passes),
      TMPDIR: tmpDir,
      ...Object.fromEntries(
        Object.entries(command.env).map(([name, value]) => [name, fill(value)]),
      ),
    },
  };
};

/**
 * For a run that only answers `initialize` and lists: nothing listens on port 0, and no instance
 * has a file or folder.
 */
export const discoveryValues = (tmpDir: string): Placeholders => ({
  port: 0,
  folder: tmpDir,
  file: "",
  instanceId: "discovery",
});
