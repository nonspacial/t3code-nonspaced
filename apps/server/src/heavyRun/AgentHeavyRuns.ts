import { CommandId, type HeavyRunToolResult, MessageId, type ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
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
import * as ServerSettings from "../serverSettings.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as HeavyRunQueue from "./HeavyRunQueue.ts";

/** A request T3 refuses, each with what the agent can do instead. */
export class AgentHeavyRunError extends Schema.TaggedError<AgentHeavyRunError>()(
  "AgentHeavyRunError",
  {
    reason: Schema.Literals([
      "noQueue",
      "threadGone",
      "modeUnread",
      "planMode",
      "belowFullAccess",
      "noWorkspace",
      "badMemory",
      "badCwd",
      "notOwnRun",
    ]),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "noQueue":
        return "This T3 server has no heavy-run queue (its state folder could not be opened), so heavy_run is unavailable. Run the command in your shell.";
      case "threadGone":
        return "This thread is archived or deleted, so it runs no heavy commands.";
      case "modeUnread":
        return "heavy_run needs this thread's mode, which T3 could not read. Try again.";
      case "planMode":
        return "heavy_run runs a command, and Plan mode is read-only. Ask the user to leave Plan mode first.";
      case "belowFullAccess":
        return "heavy_run runs commands without asking the user, so it needs Full access. Run the command in your shell instead.";
      case "noWorkspace":
        return "This thread has no workspace folder to run the command in.";
      case "badMemory":
        return "`mem` takes a size such as `13G` or `500M`.";
      case "badCwd":
        return "`cwd` must be a folder inside the thread's workspace.";
      case "notOwnRun":
        return "This thread has no waiting or running heavy run with that id.";
    }
  }
}

export class AgentHeavyRunFailedError extends Schema.TaggedError<AgentHeavyRunFailedError>()(
  "AgentHeavyRunFailedError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The heavy run could not start or be tracked. Check the command, or run it in your shell.";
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
    ) => Effect.Effect<HeavyRunToolResult, AgentHeavyRunError | AgentHeavyRunFailedError>;
    /** Cancels one of the thread's own waiting or running runs. */
    readonly cancel: (input: {
      readonly threadId: ThreadId;
      readonly id: string;
    }) => Effect.Effect<HeavyRunToolResult, AgentHeavyRunError | AgentHeavyRunFailedError>;
  }
>()("t3/heavyRun/AgentHeavyRuns") {}

// Returns before common MCP client timeouts, as delegate_task's waits do.
const CALL_BUDGET = Duration.seconds(30);
const THREAD_CHECK = Duration.seconds(30);
const KEPT_OUTPUT_BYTES = 64 * 1024;
const TAIL_LINES = 40;
const TAIL_CHARS = 4000;
const LABEL_CHARS = 60;
const NEXT =
  "T3 sends this run's result to this thread when it ends. Carry on with other work meanwhile.";
const CANCEL_REQUESTED =
  "Cancel requested. T3 sends this run's result to this thread when it has stopped.";
const THREAD_GONE = "Its thread was archived or deleted.";

/**
 * Who hears how a run ended, changed in one step so it is told exactly once: `call` while an
 * MCP call waits for it, `detached` once its result goes to the thread, `done` once told.
 */
type Phase = "call" | "detached" | "done";

type Ended =
  | { readonly _tag: "result"; readonly result: HeavyRunToolResult }
  | { readonly _tag: "failed"; readonly cause: unknown };

interface LocalRun {
  readonly phase: Ref.Ref<Phase>;
  readonly ended: Deferred.Deferred<Ended>;
}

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

const toResult = (
  event: HeavyRunQueue.HeavyRunProgress,
  nowMs: number,
  output: () => string,
): HeavyRunToolResult => {
  switch (event.type) {
    case "waiting":
      return {
        id: event.id,
        status: "waiting",
        waiting: HeavyRunQueue.describeWaiting(event, nowMs),
        next: NEXT,
      };
    case "started":
      return { id: event.id, status: "running", next: NEXT };
    case "cancelled":
      return {
        id: event.id,
        status: "cancelled",
        waited: HeavyRunQueue.preciseDuration(event.waitedMs),
        ...(event.refused === undefined ? {} : { reason: event.refused }),
      };
    case "finished": {
      const { peak, ...times } = HeavyRunQueue.describeFinished(event);
      return {
        id: event.id,
        status: event.cancelled ? "cancelled" : "finished",
        exitCode: event.exitCode,
        ...times,
        ...(peak === undefined ? {} : { peak }),
        output: output(),
      };
    }
  }
};

const completionText = (label: string, ended: Ended) => {
  if (ended._tag === "failed") {
    return `heavy_run (${label}) failed before it could finish: T3 could not start or track it.`;
  }
  const { result } = ended;
  if (result.status === "cancelled" && result.exitCode === undefined) {
    const why = result.reason === undefined ? "" : `: ${result.reason}`;
    return `heavy_run ${result.id} (${label}) was cancelled before it started, after waiting ${result.waited}${why}`;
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

const answer = (end: Ended) =>
  end._tag === "failed"
    ? Effect.fail(new AgentHeavyRunFailedError({ cause: end.cause }))
    : Effect.succeed(end.result);

const make = Effect.gen(function* () {
  const queue = yield* Effect.serviceOption(HeavyRunQueue.HeavyRunQueue);
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const windows = yield* HostProcess.isWindows;
  // Runs outlive the call that started them; closing the server stops them as cancelled.
  const runs = yield* FiberSet.make<void, never>();
  const localRuns = new Map<string, LocalRun>();

  /**
   * The command runs as the server's user with no approval prompt, so it follows the rule for
   * the project's own commands: a live thread in Full access, never in Plan mode.
   */
  const access = Effect.fn("AgentHeavyRuns.access")(function* (threadId: ThreadId) {
    const shell = yield* threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError(() => new AgentHeavyRunError({ reason: "modeUnread" })));
    if (shell === null || shell.deletedAt !== null || shell.archivedAt !== null) {
      return yield* new AgentHeavyRunError({ reason: "threadGone" });
    }
    if (shell.interactionMode === "plan") {
      return yield* new AgentHeavyRunError({ reason: "planMode" });
    }
    const maxRuntimeMode = settings.managedPolicy?.limits?.maxRuntimeMode;
    if (
      TaskFolders.projectCommandsForAgent(shell.linkOrigin, shell, maxRuntimeMode) !== "permitted"
    ) {
      return yield* new AgentHeavyRunError({ reason: "belowFullAccess" });
    }
  });

  /** Ends once the thread is archived or deleted; a read that fails is tried again later. */
  const threadGone = Effect.fn("AgentHeavyRuns.threadGone")(function* (threadId: ThreadId) {
    while (true) {
      yield* Effect.sleep(THREAD_CHECK);
      const shell = yield* threads.getThreadShell(threadId).pipe(Effect.option);
      if (Option.isNone(shell)) continue;
      const found = shell.value;
      if (found === null || found.deletedAt !== null || found.archivedAt !== null) return;
    }
  });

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
    if (shell === null || shell.deletedAt !== null || shell.archivedAt !== null) return;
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
    yield* access(input.threadId);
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
    const takeOutput = () => {
      const output = outputTail(kept);
      kept = [];
      return output;
    };

    // Where the run stands while it waits or runs, and how it ended.
    let progress: HeavyRunToolResult | undefined;
    let ending: HeavyRunToolResult | undefined;
    let runId: string | undefined;
    const known = yield* Deferred.make<void>();
    const ended = yield* Deferred.make<Ended>();
    const phase = yield* Ref.make<Phase>("call");

    // Per progress event, inside the run's span.
    const onEvent = Effect.fnUntraced(function* (event: HeavyRunQueue.HeavyRunProgress) {
      const result = toResult(event, yield* Clock.currentTimeMillis, takeOutput);
      if (event.type === "finished" || event.type === "cancelled") {
        ending = result;
        return;
      }
      progress = result;
      if (runId === undefined) {
        runId = event.id;
        localRuns.set(event.id, { phase, ended });
      }
      yield* Deferred.succeed(known, undefined);
    });

    const settle = Effect.fn("AgentHeavyRuns.settle")(function* (end: Ended) {
      const before = yield* Ref.getAndSet(phase, "done");
      yield* Deferred.succeed(ended, end);
      yield* Deferred.succeed(known, undefined);
      if (before !== "detached") return;
      const key = runId ?? String(yield* Clock.currentTimeMillis);
      yield* deliver(input.threadId, key, completionText(shownAs, end)).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("heavy_run could not report a finished run to its thread", cause),
        ),
      );
    });

    const mayStart = access(input.threadId).pipe(
      Effect.as(undefined),
      Effect.catchTags({ AgentHeavyRunError: (refusal) => Effect.succeed(refusal.message) }),
    );
    const background = Effect.raceFirst(
      queue.value
        .request({
          holder: input.threadId,
          command: command!,
          args,
          cwd,
          budgetBytes,
          label,
          onOutput,
          mayStart,
        })
        .pipe(Stream.runForEach(onEvent), Effect.as(false)),
      // A run whose thread is gone stops counting against the machine: losing the race cancels it.
      threadGone(input.threadId).pipe(Effect.as(true)),
    ).pipe(
      Effect.matchCauseEffect({
        onSuccess: (gone) =>
          gone
            ? settle({
                _tag: "result",
                result: { id: runId ?? "", status: "cancelled", reason: THREAD_GONE },
              })
            : settle(
                ending === undefined
                  ? { _tag: "failed", cause: "The queue ended the run without a result." }
                  : { _tag: "result", result: ending },
              ),
        onFailure: (cause) =>
          Effect.logWarning("heavy_run failed", cause).pipe(
            Effect.andThen(settle({ _tag: "failed", cause })),
          ),
      }),
      Effect.ensuring(
        Effect.sync(() => {
          if (runId !== undefined) localRuns.delete(runId);
        }),
      ),
    );
    const fiber = yield* FiberSet.run(runs)(background);

    // A caller that goes away while its run waits takes the run with it; a running one carries on.
    const callerLeft = Effect.gen(function* () {
      if (progress?.status === "running") {
        yield* Ref.update(phase, (now) => (now === "call" ? "detached" : now));
        return;
      }
      if ((yield* Ref.getAndSet(phase, "done")) === "call") yield* Fiber.interrupt(fiber);
    });

    const answered = yield* Deferred.await(ended).pipe(
      Effect.timeoutOption(CALL_BUDGET),
      Effect.onInterrupt(() => callerLeft),
    );
    if (Option.isNone(answered)) {
      // The queue names the run in its first event, which comes before any wait.
      yield* Deferred.await(known).pipe(Effect.onInterrupt(() => callerLeft));
      const handedOff = yield* Ref.modify(phase, (now): readonly [boolean, Phase] =>
        now === "call" && progress !== undefined ? [true, "detached"] : [false, now],
      );
      // From here `settle` reports the end to the thread, so this call reports only progress.
      if (handedOff && progress !== undefined) return progress;
    }
    return yield* answer(yield* Deferred.await(ended));
  });

  const cancel: AgentHeavyRuns["Service"]["cancel"] = Effect.fn("AgentHeavyRuns.cancel")(
    function* ({ threadId, id }) {
      if (Option.isNone(queue)) return yield* new AgentHeavyRunError({ reason: "noQueue" });
      yield* access(threadId);
      const status = yield* queue.value.status.pipe(
        Effect.mapError((cause) => new AgentHeavyRunFailedError({ cause })),
      );
      const own = [...status.running, ...status.waiting].find(
        (candidate) => candidate.id === id && candidate.holder === threadId,
      );
      if (own === undefined) return yield* new AgentHeavyRunError({ reason: "notOwnRun" });
      const local = localRuns.get(id);
      // This call answers for a run whose result would have gone to the thread.
      const tookOver =
        local === undefined
          ? false
          : yield* Ref.modify(local.phase, (now): readonly [boolean, Phase] =>
              now === "detached" ? [true, "call"] : [false, now],
            );
      yield* queue.value
        .cancel(id)
        .pipe(Effect.mapError((cause) => new AgentHeavyRunFailedError({ cause })));
      const requested = { id, status: own.state, next: CANCEL_REQUESTED } as const;
      if (local === undefined) return requested;
      const end = yield* Deferred.await(local.ended).pipe(Effect.timeoutOption(CALL_BUDGET));
      if (Option.isSome(end)) return yield* answer(end.value);
      // Still stopping: the thread hears how it ended, unless it ended just now.
      const handedBack =
        !tookOver ||
        (yield* Ref.modify(local.phase, (now): readonly [boolean, Phase] =>
          now === "call" ? [true, "detached"] : [false, now],
        ));
      return handedBack ? requested : yield* answer(yield* Deferred.await(local.ended));
    },
  );

  return AgentHeavyRuns.of({ run, cancel });
});

export const layer = Layer.effect(AgentHeavyRuns, make);
