import type { HostedProgramProfile } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";

import {
  type BlenderMcpBuild,
  blenderMcpBuild,
  type BlenderMcpCapture,
  encodeJson,
} from "./blenderMcpStdio.ts";
import { fillPlaceholders, type Placeholders } from "./programProfile.ts";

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

/** The program a profile's MCP command runs: the person's own path for it, or its first word. */
export const resolveProgramMcp = Effect.fnUntraced(function* (
  mcp: NonNullable<HostedProgramProfile["mcp"]>,
  mcpPath: string,
) {
  const resolve = yield* SpawnExecutableResolution;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const wanted = mcpPath === "" ? mcp.command[0] : mcpPath;
  const program = yield* Effect.promise(async () => resolve(wanted, platform, environment));
  if (program === undefined) return yield* Effect.fail(`${wanted} was not found`);
  const command = { program, args: mcp.command.slice(1), env: mcp.env ?? {} };
  const build = yield* blenderMcpBuild(program).pipe(
    Effect.mapError(() => `${program} could not be read`),
  );
  return { command, build, key: encodeJson([command, build]) };
});

/** T3's environment without its own variables, which name its credentials and threads. */
const inherited = (environment: Readonly<Record<string, string | undefined>>) =>
  Object.fromEntries(
    Object.entries(environment).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && !entry[0].startsWith("T3CODE_") && !entry[0].startsWith("T3_"),
    ),
  );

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
      ...inherited(environment),
      ...Object.fromEntries(
        Object.entries(command.env).map(([name, value]) => [name, fill(value)]),
      ),
      TMPDIR: tmpDir,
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
