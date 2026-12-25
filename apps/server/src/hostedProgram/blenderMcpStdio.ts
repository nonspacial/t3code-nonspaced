import type { HostedProgramMcpPreview } from "@t3tools/contracts/hostedProgram";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { BLENDER_PROFILE } from "./blenderProfile.ts";
import {
  fillPlaceholders,
  launchParts,
  markLaunchValue,
  passedEnvironment,
} from "./programProfile.ts";

type JsonObject = Readonly<Record<string, unknown>>;

// Every value written comes from parsed JSON or T3's own literals, so encoding can't fail.
export const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export const BlenderMcpAnswer = Schema.Struct({
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(Schema.Unknown),
});
export type BlenderMcpAnswer = typeof BlenderMcpAnswer.Type;

/** What is run: the console script's real path, and the installed distribution it imports. */
export const BlenderMcpBuild = Schema.Struct({
  realPath: Schema.String,
  size: Schema.Number,
  modifiedMs: Schema.Number,
  version: Schema.NullOr(Schema.String),
  versionModifiedMs: Schema.NullOr(Schema.Number),
});
export type BlenderMcpBuild = typeof BlenderMcpBuild.Type;

/**
 * The official server's answers to `initialize` and its lists, by the protocol version asked
 * for; `*` is its answer to a version it doesn't know.
 */
export const BlenderMcpCapture = Schema.Struct({
  command: Schema.String,
  build: BlenderMcpBuild,
  answers: Schema.Record(Schema.String, Schema.Record(Schema.String, BlenderMcpAnswer)),
});
export type BlenderMcpCapture = typeof BlenderMcpCapture.Type;

// The MCP spec's published versions, and one no server knows.
const CAPTURED_PROTOCOL_VERSIONS = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];
const UNKNOWN_PROTOCOL_VERSION = "0000-00-00";

export const capturedAnswersFor = (capture: BlenderMcpCapture, protocolVersion: string) =>
  capture.answers[protocolVersion] ?? capture.answers["*"];

/** Answered from a capture, never by Blender: listed only when `initialize` advertised them. */
export const LIST_METHODS: ReadonlyArray<readonly [method: string, capability: string]> = [
  ["tools/list", "tools"],
  ["prompts/list", "prompts"],
  ["resources/list", "resources"],
  ["resources/templates/list", "resources"],
];

/**
 * T3's environment without its own variables or any Blender setting a user's shell carries. The
 * official server runs from a uv or pipx environment that may need any of the person's own.
 */
const inherited = (environment: Readonly<Record<string, string | undefined>>) =>
  passedEnvironment(
    environment,
    (name) => !name.startsWith("T3CODE_") && !name.startsWith("BLENDER_"),
  );

/** The Blender profile's MCP environment, pointed at `port`. */
const profileEnvironment = (port: number) =>
  Object.fromEntries(
    Object.entries(BLENDER_PROFILE.mcp.env).map(([name, value]) => [
      name,
      fillPlaceholders(value, { port }),
    ]),
  );

/**
 * For a server that only answers `initialize` and lists: no Blender to reach (nothing ever
 * listens on port 0) and no Blender binary to run.
 */
export const discoveryEnvironment = (
  environment: Readonly<Record<string, string | undefined>>,
  tmpDir: string,
): Record<string, string> => ({
  ...inherited(environment),
  ...profileEnvironment(0),
  BLENDER_PATH: "/dev/null",
  TMPDIR: tmpDir,
});

/**
 * For a session's server: only the port T3 granted. `localhost` is Blender Lab's own default and
 * what its add-on listens on, so both ends resolve it alike.
 */
export const roleEnvironment = (
  environment: Readonly<Record<string, string | undefined>>,
  target: { readonly port: number; readonly blenderPath: string; readonly tmpDir: string },
): Record<string, string> => ({
  ...inherited(environment),
  ...profileEnvironment(target.port),
  BLENDER_PATH: target.blenderPath,
  TMPDIR: target.tmpDir,
});

/**
 * What a thread's session runs for Blender's MCP, for Settings: `openBlenderMcp`'s command (the
 * `blender-mcp` setup resolved, with no arguments) and `roleEnvironment`'s variables beyond the
 * person's own. Values only a launch knows are named, as is the program until setup found it.
 */
export const mcpPreview = (
  resolved: { readonly command: string; readonly blenderPath: string } | null,
): HostedProgramMcpPreview => ({
  command: [{ parts: launchParts(resolved?.command ?? markLaunchValue("mcpProgram")) }],
  env: Object.entries(
    roleEnvironment(
      {},
      {
        // Only ever written out as text.
        port: markLaunchValue("mcpPort") as unknown as number,
        blenderPath: resolved?.blenderPath ?? markLaunchValue("program"),
        tmpDir: markLaunchValue("mcpTemp"),
      },
    ),
  ).map(([name, value]) => ({ name, parts: launchParts(value) })),
  resolved: resolved !== null,
});

export class BlenderMcpTransportError extends Schema.TaggedError<BlenderMcpTransportError>()(
  "BlenderMcpTransportError",
  { cause: Schema.optional(Schema.Defect()) },
) {}

/** One `blender-mcp` over stdio: newline-delimited JSON-RPC both ways. */
export interface BlenderMcpConnection {
  readonly send: (message: JsonObject) => Effect.Effect<void, BlenderMcpTransportError>;
}

// A server that takes no input for this long is wedged.
const WRITE_TIMEOUT = Duration.seconds(10);

/**
 * Starts `blender-mcp` in `scope` and hands every message it writes to `onMessage`. `onExit` runs
 * once if it exits on its own.
 */
export const openBlenderMcp = Effect.fnUntraced(function* (input: {
  readonly command: string;
  readonly args?: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  readonly scope: Scope.Scope;
  readonly onMessage: (message: JsonObject) => Effect.Effect<void>;
  readonly onExit: (exitCode: number | null) => Effect.Effect<void>;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const handle = yield* spawner
    .spawn(
      ChildProcess.make(input.command, [...(input.args ?? [])], {
        env: input.env,
        extendEnv: false,
        stdin: { stream: "pipe", endOnDone: false },
        stdout: "pipe",
        stderr: "pipe",
        killSignal: "SIGTERM",
        forceKillAfter: Duration.seconds(2),
      }),
    )
    .pipe(Scope.provide(input.scope));
  // Its log goes to stderr; unread, the pipe would fill and stop it.
  yield* Stream.runDrain(handle.stderr).pipe(Effect.ignore, Effect.forkIn(input.scope));
  yield* handle.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((line) => {
      const parsed = decodeJson(line);
      return Option.isSome(parsed) && Predicate.isReadonlyObject(parsed.value)
        ? input.onMessage(parsed.value)
        : Effect.void;
    }),
    Effect.ignore,
    Effect.andThen(handle.exitCode.pipe(Effect.option)),
    Effect.flatMap((code) => input.onExit(Option.isSome(code) ? Number(code.value) : null)),
    Effect.forkIn(input.scope),
  );
  const encoder = new TextEncoder();
  return {
    send: (message) =>
      Stream.run(Stream.make(encoder.encode(`${encodeJson(message)}\n`)), handle.stdin).pipe(
        Effect.timeoutOrElse({
          duration: WRITE_TIMEOUT,
          orElse: () => Effect.fail(new BlenderMcpTransportError()),
        }),
        Effect.mapError((cause) => new BlenderMcpTransportError({ cause })),
      ),
  } satisfies BlenderMcpConnection;
});

export const initializeParams = (protocolVersion: string) => ({
  protocolVersion,
  capabilities: {},
  clientInfo: { name: "t3-code", version: "1" },
});

// Long enough for a cold Python start that imports Blender Lab's docs search.
export const START_TIMEOUT = Duration.seconds(30);

/** One process's answers to `initialize` and the lists it advertises, for one version. */
const answersOnce = (
  command: string,
  args: ReadonlyArray<string>,
  env: Record<string, string>,
  protocolVersion: string,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const waiting = new Map<number, Deferred.Deferred<BlenderMcpAnswer>>();
      const exited = yield* Deferred.make<void>();
      const connection = yield* openBlenderMcp({
        command,
        args,
        env,
        scope,
        onMessage: (message) => {
          const waiter = typeof message.id === "number" ? waiting.get(message.id) : undefined;
          return waiter === undefined
            ? Effect.void
            : Deferred.succeed(waiter, {
                ...("result" in message ? { result: message.result } : {}),
                ...("error" in message ? { error: message.error } : {}),
              });
        },
        onExit: () => Deferred.succeed(exited, undefined),
      });
      let nextId = 0;
      const ask = Effect.fnUntraced(function* (method: string, params?: JsonObject) {
        const id = nextId++;
        const answer = yield* Deferred.make<BlenderMcpAnswer>();
        waiting.set(id, answer);
        yield* connection.send({
          jsonrpc: "2.0",
          id,
          method,
          ...(params === undefined ? {} : { params }),
        });
        const settled = yield* Deferred.await(answer).pipe(
          Effect.raceFirst(Deferred.await(exited).pipe(Effect.as(undefined))),
        );
        if (settled === undefined) return yield* Effect.fail("it exited while answering");
        return settled;
      });
      const answers: Record<string, BlenderMcpAnswer> = {};
      const initialized = yield* ask("initialize", initializeParams(protocolVersion));
      answers.initialize = initialized;
      if (initialized.error !== undefined || !Predicate.isReadonlyObject(initialized.result)) {
        return yield* Effect.fail("it did not initialize");
      }
      yield* connection.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      const capabilities = Predicate.isReadonlyObject(initialized.result)
        ? initialized.result.capabilities
        : undefined;
      for (const [method, capability] of LIST_METHODS) {
        if (Predicate.isReadonlyObject(capabilities) && capability in capabilities) {
          answers[method] = yield* ask(method);
        }
      }
      return answers;
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: START_TIMEOUT,
      orElse: () => Effect.fail("it did not answer in time"),
    }),
    Effect.mapError((reason) => (typeof reason === "string" ? reason : "it could not start")),
  );

const millisOf = (time: Option.Option<{ readonly getTime: () => number }>) =>
  Option.match(time, { onNone: () => 0, onSome: (value) => value.getTime() });

/**
 * The installed build `command` runs. uv and pipx give each version its own environment, whose
 * `<name>.dist-info` names the version; a reinstall in place changes the times.
 */
export const blenderMcpBuild = Effect.fnUntraced(function* (command: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const realPath = yield* fileSystem.realPath(command);
  const info = yield* fileSystem.stat(realPath);
  const libDir = path.join(path.dirname(path.dirname(realPath)), "lib");
  // Each candidate on its own: one unreadable or non-Python entry doesn't hide the rest.
  const listed = (dir: string) =>
    fileSystem.readDirectory(dir).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const findDistInfo = Effect.fnUntraced(function* () {
    for (const python of yield* listed(libDir)) {
      const sitePackages = path.join(libDir, python, "site-packages");
      for (const entry of yield* listed(sitePackages)) {
        const match = /^blender_mcp-(.+)\.dist-info$/.exec(entry);
        if (match === null) continue;
        const metadata = yield* fileSystem
          .stat(path.join(sitePackages, entry, "METADATA"))
          .pipe(Effect.option);
        if (Option.isNone(metadata)) continue;
        return { version: match[1]!, versionModifiedMs: millisOf(metadata.value.mtime) };
      }
    }
    return null;
  });
  const distInfo = yield* findDistInfo();
  return {
    realPath,
    size: Number(info.size),
    modifiedMs: millisOf(info.mtime),
    version: distInfo?.version ?? null,
    versionModifiedMs: distInfo?.versionModifiedMs ?? null,
  } satisfies BlenderMcpBuild;
});

/** Runs the official server once per protocol version, with nothing for it to reach. */
export const captureBlenderMcp = Effect.fnUntraced(function* (input: {
  readonly command: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly tmpDir: string;
}) {
  const build = yield* blenderMcpBuild(input.command).pipe(
    Effect.mapError(() => "it could not be read"),
  );
  return yield* captureMcp({
    command: input.command,
    args: [],
    env: discoveryEnvironment(input.environment, input.tmpDir),
    build,
  });
});

/**
 * Runs an MCP server once per protocol version and keeps its answers to `initialize` and its
 * lists, refused unless every version answered with tools an agent can use.
 */
export const captureMcp = Effect.fn("blenderMcpStdio.captureMcp")(function* (input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Record<string, string>;
  readonly build: BlenderMcpBuild;
}) {
  const { build, env } = input;
  const versions = [...CAPTURED_PROTOCOL_VERSIONS, UNKNOWN_PROTOCOL_VERSION];
  const answers = yield* Effect.forEach(
    versions,
    (version) => answersOnce(input.command, input.args, env, version),
    { concurrency: "unbounded" },
  );
  const capture = {
    command: input.command,
    build,
    answers: Object.fromEntries(
      versions.map((version, index) => [
        version === UNKNOWN_PROTOCOL_VERSION ? "*" : version,
        answers[index]!,
      ]),
    ),
  } satisfies BlenderMcpCapture;
  if (!usableCapture(capture)) return yield* Effect.fail("it listed no tools");
  return capture;
});

const answered = (answer: BlenderMcpAnswer | undefined) =>
  answer !== undefined && answer.error === undefined && Predicate.isReadonlyObject(answer.result)
    ? answer.result
    : undefined;

/**
 * Every version initialized, with a named and versioned server and tools an MCP client can
 * list (each named, with an object input schema): what agents can use. Checked, never changed,
 * so replies stay the server's own bytes. Anything else, fresh or kept, didn't answer.
 */
export const usableCapture = (capture: BlenderMcpCapture) =>
  [...CAPTURED_PROTOCOL_VERSIONS, "*"].every((version) => {
    const initialized = answered(capture.answers[version]?.initialize);
    const tools = answered(capture.answers[version]?.["tools/list"])?.tools;
    return (
      typeof initialized?.protocolVersion === "string" &&
      Predicate.isReadonlyObject(initialized.serverInfo) &&
      typeof initialized.serverInfo.name === "string" &&
      typeof initialized.serverInfo.version === "string" &&
      Predicate.isReadonlyObject(initialized.capabilities) &&
      Array.isArray(tools) &&
      tools.length > 0 &&
      tools.every(
        (tool) =>
          Predicate.isReadonlyObject(tool) &&
          typeof tool.name === "string" &&
          Predicate.isReadonlyObject(tool.inputSchema) &&
          tool.inputSchema.type === "object",
      )
    );
  });

export const sameBuild = (a: BlenderMcpBuild, b: BlenderMcpBuild) =>
  a.realPath === b.realPath &&
  a.size === b.size &&
  a.modifiedMs === b.modifiedMs &&
  a.version === b.version &&
  a.versionModifiedMs === b.versionModifiedMs;
