import { CommandId, type HeavyRunToolResult, MessageId, type ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { threadWorkspaceRoot } from "../project/threadWorkspaceRoot.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import * as HeavyRunQueue from "./HeavyRunQueue.ts";

export class AgentHeavyRunError extends Schema.TaggedError<AgentHeavyRunError>()(
  "AgentHeavyRunError",
  {
    reason: Schema.Literals(["noQueue", "noWorkspace", "badMemory", "badCwd", "failed"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "noQueue":
        return "This T3 server has no heavy-run queue (its state folder could not be opened), so heavy_run is unavailable. Run the command in your shell.";
      case "noWorkspace":
        return "This thread has no workspace folder to run the command in.";
      case "badMemory":
        return "`mem` takes a size such as `13G` or `500M`.";
      case "badCwd":
        return "`cwd` must be a folder inside the thread's workspace.";
      case "failed":
        return "The heavy run could not start or be tracked. Check the command, or run it in your shell.";
    }
  }
}

export interface AgentHeavyRunInput {
  readonly threadId: ThreadId;
  readonly command: string;
  readonly cwd?: string | undefined;
  readonly mem?: string | undefined;
  readonly label?: string | undefined;
}

/** Heavy commands an agent runs through the machine's queue, reported back to its thread. */
export class AgentHeavyRuns extends Context.Service<
  AgentHeavyRuns,
  {
    /**
     * The run's result when it ends within the call's budget; otherwise where it stands, and
     * the result is sent to the thread when the run ends.
     */
    readonly run: (
      input: AgentHeavyRunInput,
    ) => Effect.Effect<HeavyRunToolResult, AgentHeavyRunError>;
  }
>()("t3/heavyRun/AgentHeavyRuns") {}

// Returns before common MCP client timeouts, as delegate_task's waits do.
const CALL_BUDGET = Duration.seconds(30);
const KEPT_OUTPUT_BYTES = 64 * 1024;
const TAIL_LINES = 40;
const TAIL_CHARS = 4000;
const LABEL_CHARS = 60;
const NEXT =
  "T3 sends this run's result to this thread when it ends. Carry on with other work meanwhile.";

const GiB = 1024 ** 3;
const gigabytes = (bytes: number) => `${(bytes / GiB).toFixed(1)} GB`;

/**
 * The words of a command line that needs no shell: plain words and simple quotes. Anything a
 * shell would expand, redirect or chain returns undefined and runs through a shell instead.
 */
function commandWords(line: string): ReadonlyArray<string> | undefined {
  const words: Array<string> = [];
  let word: string | undefined;
  for (let index = 0; index < line.length; index++) {
    const char = line[index]!;
    if (/\s/.test(char)) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else if (char === "'" || char === '"') {
      const end = line.indexOf(char, index + 1);
      const quoted = end === -1 ? undefined : line.slice(index + 1, end);
      if (quoted === undefined || (char === '"' && /[$`\\!]/.test(quoted))) return undefined;
      word = (word ?? "") + quoted;
      index = end;
    } else if ("|&;<>()$`\\*?[]{}~#!".includes(char)) {
      return undefined;
    } else {
      word = (word ?? "") + char;
    }
  }
  if (word !== undefined) words.push(word);
  // `NAME=value command` sets the command's environment, which only a shell does.
  return words.length === 0 || words[0]!.includes("=") ? undefined : words;
}

const compact = (text: string, length: number) => {
  const flat = text.replaceAll(/\s+/g, " ").trim();
  return flat.length <= length ? flat : `${flat.slice(0, length - 1)}…`;
};

/** The end of what the run printed, as the agent would see it at the bottom of a terminal. */
const outputTail = (chunks: ReadonlyArray<Uint8Array>) => {
  const text = new TextDecoder()
    .decode(Buffer.concat(chunks))
    .replaceAll(/\u001b\[[0-9;?]*[A-Za-z]/g, "")
    // A progress line redrawn with \r keeps only its last state.
    .replaceAll(/[^\n]*\r(?!\n)/g, "");
  const tail = text.trimEnd().split("\n").slice(-TAIL_LINES).join("\n");
  return tail.length <= TAIL_CHARS ? tail : `…${tail.slice(-TAIL_CHARS)}`;
};

type Ended =
  | { readonly _tag: "result"; readonly result: HeavyRunToolResult }
  | { readonly _tag: "failed"; readonly cause: unknown };

const completionText = (label: string, ended: Ended) => {
  if (ended._tag === "failed") {
    return `heavy_run (${label}) failed before it could finish: T3 could not start or track it.`;
  }
  const { result } = ended;
  if (result.status === "cancelled" && result.exitCode === undefined) {
    return `heavy_run ${result.id} (${label}) was cancelled after waiting ${result.waited}.`;
  }
  const facts = [
    `waited ${result.waited}`,
    `ran ${result.ran}`,
    ...(result.peak === undefined ? [] : [`peak ${result.peak}`]),
  ].join(", ");
  const ending =
    result.status === "cancelled"
      ? `was cancelled (exit code ${result.exitCode})`
      : `finished with exit code ${result.exitCode}`;
  const output =
    result.output === undefined || result.output.length === 0
      ? "\n\nIt printed nothing."
      : `\n\nEnd of its output:\n\`\`\`\n${result.output}\n\`\`\``;
  return `heavy_run ${result.id} (${label}) ${ending}: ${facts}.${output}`;
};

const make = Effect.gen(function* () {
  const queue = yield* Effect.serviceOption(HeavyRunQueue.HeavyRunQueue);
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const windows = yield* HostProcess.isWindows;
  // Runs outlive the call that started them; closing the server stops them as cancelled.
  const runs = yield* FiberSet.make<void, never>();

  const resolveCwd = Effect.fn("AgentHeavyRuns.resolveCwd")(function* (
    threadId: ThreadId,
    cwd: string | undefined,
  ) {
    const root = yield* threadWorkspaceRoot(threadId).pipe(
      Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
      Effect.provideService(ProjectService.ProjectService, projects),
    );
    if (root === undefined) return yield* new AgentHeavyRunError({ reason: "noWorkspace" });
    if (cwd === undefined) return root;
    const candidate = path.resolve(root, cwd);
    const realRoot = yield* fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root));
    const real = yield* fileSystem
      .realPath(candidate)
      .pipe(Effect.mapError(() => new AgentHeavyRunError({ reason: "badCwd" })));
    const info = yield* fileSystem
      .stat(real)
      .pipe(Effect.mapError(() => new AgentHeavyRunError({ reason: "badCwd" })));
    if (info.type !== "Directory" || !isWithinRoot(path, real, realRoot)) {
      return yield* new AgentHeavyRunError({ reason: "badCwd" });
    }
    return candidate;
  });

  const deliver = Effect.fn("AgentHeavyRuns.deliver")(function* (
    threadId: ThreadId,
    key: string,
    text: string,
  ) {
    const shell = yield* threads.getThreadShell(threadId);
    if (shell === null || shell.deletedAt !== null) return;
    // Steers a running turn and starts an idle one, as a delegated task's result does.
    yield* threads.sendToThread({
      projectId: shell.projectId,
      commandId: CommandId.make(`heavy-run:${key}`),
      threadId,
      messageId: MessageId.make(`heavy-run-message:${key}`),
      text,
      attachments: [],
      mode: "auto",
      createdBy: "system",
      creationSource: "server",
    });
  });

  const run: AgentHeavyRuns["Service"]["run"] = Effect.fn("AgentHeavyRuns.run")(function* (input) {
    if (Option.isNone(queue)) return yield* new AgentHeavyRunError({ reason: "noQueue" });
    const budgetBytes =
      input.mem === undefined ? undefined : HeavyRunQueue.parseMemorySize(input.mem);
    if (input.mem !== undefined && budgetBytes === undefined) {
      return yield* new AgentHeavyRunError({ reason: "badMemory" });
    }
    const cwd = yield* resolveCwd(input.threadId, input.cwd);
    const words = commandWords(input.command);
    const [command, ...args] =
      words ??
      (windows ? ["cmd.exe", "/d", "/s", "/c", input.command] : ["sh", "-c", input.command]);
    // A shell line has no script to name it by, so others see the line itself.
    const label =
      input.label === undefined
        ? words === undefined
          ? compact(input.command, LABEL_CHARS)
          : undefined
        : compact(input.label, LABEL_CHARS);
    const shownAs = label ?? compact(input.command, LABEL_CHARS);

    let kept: Array<Uint8Array> = [];
    let keptBytes = 0;
    const onOutput = (chunk: Uint8Array) =>
      Effect.sync(() => {
        kept.push(chunk);
        keptBytes += chunk.byteLength;
        while (keptBytes - (kept[0]?.byteLength ?? 0) >= KEPT_OUTPUT_BYTES) {
          keptBytes -= kept.shift()!.byteLength;
        }
      });

    let latest: HeavyRunToolResult | undefined;
    const known = yield* Deferred.make<void>();
    const ended = yield* Deferred.make<Ended>();
    // `call` until the call returns: then the result goes to the thread instead.
    const phase = yield* Ref.make<"call" | "detached" | "done">("call");

    const toResult = Effect.fnUntraced(function* (event: HeavyRunQueue.HeavyRunProgress) {
      switch (event.type) {
        case "waiting":
          return {
            id: event.id,
            status: "waiting",
            waiting: HeavyRunQueue.describeWaiting(event, yield* Clock.currentTimeMillis),
            next: NEXT,
          } satisfies HeavyRunToolResult;
        case "started":
          return { id: event.id, status: "running", next: NEXT } satisfies HeavyRunToolResult;
        case "cancelled":
          return {
            id: event.id,
            status: "cancelled",
            waited: HeavyRunQueue.preciseDuration(event.waitedMs),
          } satisfies HeavyRunToolResult;
        case "finished": {
          const output = outputTail(kept);
          kept = [];
          return {
            id: event.id,
            status: event.cancelled ? "cancelled" : "finished",
            exitCode: event.exitCode,
            waited: HeavyRunQueue.preciseDuration(event.waitedMs),
            ran: HeavyRunQueue.preciseDuration(event.ranMs),
            ...(event.peakBytes === undefined
              ? {}
              : {
                  peak: `${gigabytes(event.peakBytes)} of a ${gigabytes(event.budgetBytes)} budget`,
                }),
            output,
          } satisfies HeavyRunToolResult;
        }
      }
    });

    const settle = Effect.fnUntraced(function* (end: Ended) {
      yield* Deferred.succeed(ended, end);
      yield* Deferred.succeed(known, undefined);
      const before = yield* Ref.getAndSet(phase, "done");
      if (before !== "detached") return;
      yield* deliver(
        input.threadId,
        latest?.id ?? (yield* Clock.currentTimeMillis).toString(),
        completionText(shownAs, end),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("heavy_run could not report a finished run to its thread", cause),
        ),
      );
    });

    const background = queue.value
      .request({
        holder: input.threadId,
        command: command!,
        args,
        cwd,
        budgetBytes,
        label,
        onOutput,
      })
      .pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            latest = yield* toResult(event);
            yield* Deferred.succeed(known, undefined);
          }),
        ),
        Effect.matchCauseEffect({
          onSuccess: () =>
            latest === undefined
              ? settle({ _tag: "failed", cause: "no result" })
              : settle({ _tag: "result", result: latest }),
          onFailure: (cause) =>
            Effect.logWarning("heavy_run failed", cause).pipe(
              Effect.andThen(settle({ _tag: "failed", cause })),
            ),
        }),
      );
    yield* FiberSet.run(runs)(background);

    const detach = Ref.update(phase, (now) => (now === "call" ? "detached" : now));
    const waited = yield* Deferred.await(ended).pipe(
      Effect.timeoutOption(CALL_BUDGET),
      // A call the client gave up on still gets its result, in the thread.
      Effect.onInterrupt(() => detach),
    );
    type Phase = "call" | "detached" | "done";
    const handedOff = Option.isNone(waited)
      ? yield* Ref.modify(phase, (now): readonly [boolean, Phase] =>
          now === "call" ? [true, "detached"] : [false, now],
        )
      : false;
    if (handedOff) {
      // The queue names the run in its first event, which comes before any wait.
      yield* Deferred.await(known);
      if (latest !== undefined && latest.status !== "finished" && latest.status !== "cancelled") {
        return latest;
      }
    }
    const end = yield* Deferred.await(ended);
    if (end._tag === "failed") {
      return yield* new AgentHeavyRunError({ reason: "failed", cause: end.cause });
    }
    return end.result;
  });

  return AgentHeavyRuns.of({ run });
});

export const layer = Layer.effect(AgentHeavyRuns, make);
