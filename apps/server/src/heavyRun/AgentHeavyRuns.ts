import { CommandId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type HeavyRunToolResult } from "@t3tools/contracts/heavyRun";
import { AgentScope, prependPath } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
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
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../config.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { threadWorkspaceRoot } from "../project/threadWorkspaceRoot.ts";
import * as ServerSettings from "../serverSettings.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as HeavyRunHost from "./HeavyRunHost.ts";
import * as HeavyRunQueue from "./HeavyRunQueue.ts";
import { outputTail } from "./outputTail.ts";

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
    cause: Schema.optional(Schema.Defect()),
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
     * the result is sent to the thread when the run ends, even after a server restart.
     */
    readonly run: (
      input: AgentHeavyRunInput,
    ) => Effect.Effect<HeavyRunToolResult, AgentHeavyRunError | AgentHeavyRunFailedError>;
    /** Asks for one of the thread's own runs to stop; how it ended is reported as usual. */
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
const LABEL_CHARS = 60;
const SHELL_LABEL = "shell command";
const DELIVERY_RETRIES = 8;
/**
 * Failures that confirm T3 holds the command id as rejected, so a retry needs a fresh one. A
 * dispatch error is not among them: it can follow a commit, or a failed read of an accepted
 * receipt, so it is retried with the same ids, and a rejection behind it then shows as one of these.
 */
export const SPENT_ID: ReadonlySet<string> = new Set([
  "OrchestratorCommandRejectedError",
  "OrchestratorCommandPreviouslyRejectedError",
  "OrchestratorCommandIdConflictError",
]);
const NEXT =
  "T3 sends this run's result to this thread when it ends. Carry on with other work meanwhile.";
const CANCEL_REQUESTED =
  "Cancel requested. T3 sends this run's result to this thread once it has stopped.";
const THREAD_GONE = "Its thread was archived or deleted.";
const TURN_STOPPED = "The turn that started it was stopped.";
const CALLER_LEFT = "The call that asked for it went away.";
const STOP_UNREAD =
  "T3 could not read whether the turn that asked for it was stopped. Run it again if it is still needed.";
// How often a server looks for runs whose server died since its last look, as at a start.
const RESCAN = Duration.minutes(1);
/** A journal this old, or of a home that's gone, is left by a run no start will report. */
const JOURNAL_KEPT = Duration.days(7);
const RESTART_DROPPED = "T3 restarted while it waited. Run it again if it is still needed.";
const RESTART_LOST =
  "T3 restarted, and the run left no exit code: it was stopped, or never started. Run it again if it is still needed.";

/**
 * Who hears how a run ended, changed in one step so it is told exactly once: `call` while an
 * MCP call waits for it, `starting` once the queue is launching it with the call still waiting,
 * `detached` once its result goes to the thread, `done` once told.
 */
type Phase = "call" | "starting" | "detached" | "done";

type Ended =
  | { readonly _tag: "result"; readonly result: HeavyRunToolResult }
  | { readonly _tag: "failed"; readonly cause: unknown };

/**
 * Kept beside a run's output, so the home that started it can report it after a restart. A
 * file, not a queue column: every T3 build on the machine opens queue.sqlite.
 */
const Journal = Schema.Struct({
  id: Schema.String,
  /** The state folder of the T3 home that started it. */
  home: Schema.String,
  threadId: Schema.String,
  shownAs: Schema.String,
  /** What the thread is told, kept once the run has ended until the thread has it. */
  report: Schema.optionalKey(Schema.String),
  /** Sends whose command id T3 rejected, so the next send takes a fresh one. */
  attempt: Schema.optionalKey(Schema.Int),
  /** When it was asked for and when it started, for its times should its queue row be gone. */
  askedAt: Schema.optionalKey(Schema.Number),
  startedAt: Schema.optionalKey(Schema.Number),
  /** Its job and budget, to record it should another home sweep its row before it is adopted. */
  job: Schema.optionalKey(Schema.String),
  budgetBytes: Schema.optionalKey(Schema.Number),
  /** The turn that asked for it: a later start doesn't tell a turn the user stopped. */
  turn: Schema.optionalKey(Schema.String),
  /** The most it was seen to hold, for an owner after a restart to resume from. */
  peakBytes: Schema.optionalKey(Schema.Number),
  /** `peakBytes` began with an adopter that had no peak to resume from: reported, never learned. */
  partialPeak: Schema.optionalKey(Schema.Boolean),
  /** Kept with its report: whether it ran, or ended before it started. */
  ran: Schema.optionalKey(Schema.Boolean),
  /** What its budget is learned under, for a swept run's peak to be learned still. */
  jobKey: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
type Journal = typeof Journal.Type;
const decodeJournal = Schema.decodeUnknownEffect(Schema.fromJsonString(Journal));
const encodeJournal = Schema.encodeEffect(Schema.fromJsonString(Journal));

/**
 * The words of a command line that needs no shell: plain words and simple quotes. Anything a
 * shell would expand, redirect, chain or split into commands (a newline) returns undefined and
 * runs through a shell instead.
 */
function commandWords(line: string): ReadonlyArray<string> | undefined {
  const words: Array<string> = [];
  let word: string | undefined;
  for (let index = 0; index < line.length; index++) {
    const char = line[index]!;
    if (char === " " || char === "\t") {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else if (char === "'" || char === '"') {
      const end = line.indexOf(char, index + 1);
      const quoted = end === -1 ? undefined : line.slice(index + 1, end);
      if (quoted === undefined || (char === '"' && /[$`\\!]/.test(quoted))) return undefined;
      word = (word ?? "") + quoted;
      index = end;
    } else if (/[\s|&;<>()$`\\*?[\]{}~#!]/.test(char)) {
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

const toResult = (
  event: HeavyRunQueue.HeavyRunProgress,
  nowMs: number,
  output: string,
): HeavyRunToolResult => {
  switch (event.type) {
    case "waiting":
      return {
        id: event.id,
        status: "waiting",
        waiting: HeavyRunQueue.describeWaiting(event, nowMs, { brief: true }),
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
        peak: peak ?? "unknown",
        output,
      };
    }
  }
};

/** A fence longer than any run of backticks in `text`, so the output can't close it early. */
const fenceFor = (text: string) =>
  "`".repeat(Math.max(3, ...Array.from(text.matchAll(/`+/g), (run) => run[0].length + 1)));

const completionText = (label: string, ended: Ended) => {
  if (ended._tag === "failed") {
    return `heavy_run (${label}) failed before it could finish: T3 could not start or track it.`;
  }
  const { result } = ended;
  const why = result.reason === undefined ? "" : `: ${result.reason}`;
  if (result.status === "cancelled" && result.exitCode === undefined) {
    return result.waited === undefined
      ? `heavy_run ${result.id} (${label}) ended without a result${why}`
      : `heavy_run ${result.id} (${label}) was cancelled before it started, after waiting ${result.waited}${why}`;
  }
  const facts = [
    ...(result.waited === undefined ? [] : [`waited ${result.waited}`]),
    ...(result.ran === undefined ? [] : [`ran ${result.ran}`]),
    ...(result.peak === undefined ? [] : [`peak ${result.peak}`]),
  ];
  const ending =
    result.status === "cancelled"
      ? `was cancelled (exit code ${result.exitCode})`
      : `finished with exit code ${result.exitCode}`;
  const output =
    result.output === undefined || result.output.length === 0
      ? "\n\nIt printed nothing."
      : `\n\nEnd of its output:\n${fenceFor(result.output)}\n${result.output}\n${fenceFor(result.output)}`;
  return `heavy_run ${result.id} (${label}) ${ending}${facts.length === 0 ? "" : `: ${facts.join(", ")}`}${why}.${output}`;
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
  const { stateDir: home } = yield* ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const windows = yield* HostProcess.isWindows;
  const hostEnvironment = yield* HostProcess.Environment;
  const agentScope = yield* AgentScope;
  // Runs outlive the call that started them. Closing the server leaves started runs going, for
  // the next server of this home to adopt.
  const runs = yield* FiberSet.make<void, never>();
  /** Runs this server follows, by id: whose they are, and where they stand. */
  const followed = new Map<string, { readonly threadId: ThreadId; status: string }>();

  const outputDir = Option.map(queue, (found) => path.join(found.stateDir, "output"));
  const filesOf = (dir: string, id: string) => ({
    journal: path.join(dir, `${id}.json`),
    files: { output: path.join(dir, `${id}.log`), exit: path.join(dir, `${id}.exit`) },
  });

  /**
   * The command runs as the server's user with no approval prompt, so it follows the rule for
   * the project's own commands: a live thread in Full access, never in Plan mode.
   */
  const access = Effect.fn("AgentHeavyRuns.access")(function* (threadId: ThreadId) {
    const shell = yield* threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError((cause) => new AgentHeavyRunError({ reason: "modeUnread", cause })));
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
    return shell;
  });

  /** Archived or deleted; a read that fails says no, and is tried again later. */
  const threadGone = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(
      Effect.map(
        (shell) => shell === null || shell.deletedAt !== null || shell.archivedAt !== null,
      ),
      Effect.orElseSucceed(() => false),
    );

  /**
   * Stopped by the user or an interrupt, not ended as it should: a turn that ends normally
   * leaves its waiting runs to report to the thread.
   */
  const readTurnStopped = (threadId: ThreadId, turn: RunId) =>
    threads
      .getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["run_interrupt_request"],
        turnItemRunIds: [turn],
      })
      .pipe(Effect.map(({ turnItems }) => turnItems.length > 0));
  /** As `readTurnStopped`, where a read that fails says no and is tried again later. */
  const turnStopped = (threadId: ThreadId, turn: RunId) =>
    readTurnStopped(threadId, turn).pipe(Effect.orElseSucceed(() => false));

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
      .pipe(Effect.mapError((cause) => new AgentHeavyRunError({ reason: "badCwd", cause })));
    const info = yield* fileSystem
      .stat(real)
      .pipe(Effect.mapError((cause) => new AgentHeavyRunError({ reason: "badCwd", cause })));
    if (info.type !== "Directory" || !isWithinRoot(path, real, realRoot)) {
      return yield* new AgentHeavyRunError({ reason: "badCwd" });
    }
    return candidate;
  });

  /** The last bytes of a run's output file, without reading a large log whole. */
  const fileTail = (file: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* fileSystem.open(file);
        const { size } = yield* handle.stat;
        const from = size > BigInt(KEPT_OUTPUT_BYTES) ? size - BigInt(KEPT_OUTPUT_BYTES) : 0n;
        yield* handle.seek(from, "start");
        const bytes = yield* handle.readAlloc(KEPT_OUTPUT_BYTES);
        return outputTail(Option.getOrElse(bytes, () => new Uint8Array()));
      }),
    ).pipe(Effect.orElseSucceed(() => ""));

  /** Runs this server follows or reports, so a rescan leaves them be. */
  const handled = new Set<string>();

  /** The journal goes last, so a run whose other files remain is still found at the next start. */
  const forget = (dir: string, id: string) => {
    const { journal, files } = filesOf(dir, id);
    const remove = (file: string) =>
      fileSystem
        .exists(file)
        .pipe(Effect.flatMap((there) => (there ? fileSystem.remove(file) : Effect.void)));
    return Effect.forEach(
      [files.output, files.exit, `${files.exit}.part`, `${journal}.part`],
      remove,
    ).pipe(
      Effect.andThen(remove(journal)),
      Effect.ignore,
      Effect.andThen(Option.isSome(queue) ? queue.value.release(id) : Effect.void),
      Effect.andThen(Effect.sync(() => handled.delete(id))),
    );
  };

  /** Written whole, so a start that reads it mid-write never sees half of it. */
  const writeJournal = (dir: string, journal: Journal) => {
    const file = filesOf(dir, journal.id).journal;
    return encodeJournal(journal).pipe(
      Effect.flatMap((text) =>
        fileSystem.writeFileString(`${file}.part`, text, { mode: HeavyRunQueue.OWNER_ONLY_FILE }),
      ),
      Effect.andThen(fileSystem.rename(`${file}.part`, file)),
    );
  };

  /** A run's journal, changed one write at a time by whatever learns something of the run. */
  const keeperOf = Effect.fnUntraced(function* (dir: string, initial: Journal) {
    const lock = yield* Semaphore.make(1);
    let current = initial;
    return {
      get: () => current,
      // Only for what a later start may need; the run doesn't wait on a write that fails.
      update: (patch: Partial<Journal>) =>
        lock
          .withPermits(1)(
            Effect.suspend(() => {
              current = { ...current, ...patch };
              return writeJournal(dir, current);
            }),
          )
          .pipe(Effect.ignore),
    };
  });
  type Keeper = Effect.Success<ReturnType<typeof keeperOf>>;

  // A send before the orchestrator has recovered its threads is rejected, and the rejection
  // sticks to its command id. Startup is absent where nothing starts, as in tests.
  const startup = yield* Effect.serviceOption(ServerRuntimeStartup.ServerRuntimeStartup);
  const commandsReady = Option.match(startup, {
    onNone: () => Effect.void,
    onSome: (found) => found.awaitCommandReady.pipe(Effect.ignore),
  });

  /**
   * Tells the thread how its run ended, then forgets the run. Until a send lands the journal
   * keeps the report, so a later start of this home tells it instead. Each attempt keeps its
   * ids: a send that landed before a failure replays instead of repeating.
   */
  const report = Effect.fn("AgentHeavyRuns.report")(function* (
    dir: string,
    journal: Journal,
    options: {
      readonly kept: boolean;
      /** Found at a start, after a restart: its turn may have been stopped since. */
      readonly recovered?: boolean;
    },
  ) {
    // After a restart, a run that never started is told only to a turn still going: telling
    // one the user stopped would start it again. A run that started reports as it would have.
    const turn = journal.turn;
    const quietOnStop =
      options.recovered === true &&
      turn !== undefined &&
      !(journal.ran ?? journal.startedAt !== undefined);
    let current = journal;
    let kept = options.kept;
    const send = Effect.gen(function* () {
      // Nothing is sent that a later start couldn't send again.
      if (!kept) {
        yield* writeJournal(dir, current);
        kept = true;
      }
      const threadId = ThreadId.make(current.threadId);
      const shell = yield* threads.getThreadShell(threadId);
      if (shell === null || shell.deletedAt !== null || shell.archivedAt !== null) return;
      // Each try, just before it sends: the turn may be stopped while an earlier one waits. A
      // read that fails fails the try, which is tried again.
      if (
        quietOnStop &&
        turn !== undefined &&
        (yield* readTurnStopped(threadId, RunId.make(turn)))
      ) {
        return;
      }
      const key =
        current.attempt === undefined || current.attempt === 0
          ? current.id
          : `${current.id}:${current.attempt}`;
      yield* threads
        .sendToThread({
          projectId: shell.projectId,
          commandId: CommandId.make(`heavy-run:${key}`),
          threadId,
          messageId: MessageId.make(`heavy-run-message:${key}`),
          text: current.report ?? "",
          attachments: [],
          // Steers a running turn and starts an idle one, as a delegated task's result does.
          mode: "auto",
          createdBy: "system",
          creationSource: "server",
        })
        .pipe(
          Effect.tapError((error) => {
            if (!SPENT_ID.has(error._tag)) return Effect.void;
            // The fresh id is used only once it is kept: a start after a failed write reuses
            // the rejected one, is told so again, and tries once more.
            const next = { ...current, attempt: (current.attempt ?? 0) + 1 };
            return writeJournal(dir, next).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  current = next;
                }),
              ),
            );
          }),
        );
    });
    yield* commandsReady;
    const sent = yield* send.pipe(
      Effect.retry({ times: DELIVERY_RETRIES, schedule: Schedule.exponential("1 second") }),
      Effect.tapError((error) =>
        Effect.logWarning(
          "heavy_run could not report a run to its thread; the next start of this home tries again",
          error,
        ),
      ),
      Effect.option,
    );
    if (Option.isSome(sent)) yield* forget(dir, journal.id);
  });

  /**
   * Follows a run's progress to its end, then tells whoever is waiting: the call while `phase`
   * is `call`, else the thread. Shared by fresh runs and runs adopted after a restart.
   */
  const follow = Effect.fn("AgentHeavyRuns.follow")(function* (run: {
    readonly queue: HeavyRunQueue.HeavyRunQueue["Service"];
    readonly id: string;
    readonly threadId: ThreadId;
    readonly shownAs: string;
    readonly dir: string;
    /** What a later start of this home knows of the run. */
    readonly journal: Keeper;
    /** Found at a start, after a restart. */
    readonly recovered?: boolean;
    readonly progress: Stream.Stream<
      HeavyRunQueue.HeavyRunProgress,
      HeavyRunQueue.HeavyRunStateError | HeavyRunHost.HeavyRunLaunchError
    >;
    readonly phase: Ref.Ref<Phase>;
    readonly ended: Deferred.Deferred<Ended>;
    readonly onProgress: (result: HeavyRunToolResult) => void;
    /** Output a run without scopes hands this process instead of writing a file. */
    readonly chunks?: () => ReadonlyArray<Uint8Array>;
    /** How it ended when the queue no longer knew the run, such as after a restart. */
    readonly unknown: Effect.Effect<Ended>;
    /** Why the queue cancelled it, when the queue gives no reason of its own. */
    readonly cancelReason?: string;
    /** The turn that asked for it: stopping that turn drops the run while it still waits. */
    readonly turn?: RunId | undefined;
    /**
     * Adopted: a queue state that can't be read before anything is known of the run says
     * nothing of how it went, so the run is left for the next look to take.
     */
    readonly retryUnread?: boolean;
  }) {
    const entry = { threadId: run.threadId, status: "waiting" };
    followed.set(run.id, entry);
    const journal = run.journal;
    let heard = false;
    let ending: HeavyRunToolResult | undefined;
    let gone = false;
    // Dropped as its turn was stopped: telling the thread would start the turn the user stopped.
    let stopped = false;
    const outputNow = Effect.gen(function* () {
      const chunks = run.chunks?.() ?? [];
      if (chunks.length > 0) return outputTail(Buffer.concat(chunks));
      return yield* fileTail(filesOf(run.dir, run.id).files.output);
    });
    // Per progress event, inside the run's span.
    const onEvent = Effect.fnUntraced(function* (event: HeavyRunQueue.HeavyRunProgress) {
      heard = true;
      const output = event.type === "finished" ? yield* outputNow : "";
      const result = toResult(event, yield* Clock.currentTimeMillis, output);
      if (event.type === "finished" || event.type === "cancelled") {
        stopped ||= event.type === "cancelled" && event.refused === TURN_STOPPED;
        const reason = gone
          ? THREAD_GONE
          : (result.reason ?? (event.type === "cancelled" ? run.cancelReason : undefined));
        ending = reason === undefined ? result : { ...result, reason };
        return;
      }
      entry.status = result.status;
      run.onProgress(result);
      const started = event.type === "started" && journal.get().startedAt === undefined;
      if (started || event.budgetBytes !== journal.get().budgetBytes) {
        yield* journal.update({
          budgetBytes: event.budgetBytes,
          ...(started ? { startedAt: yield* Clock.currentTimeMillis } : {}),
        });
      }
    });
    // A run whose thread is gone stops counting against the machine; one whose turn was
    // stopped, while it still waits. One that has started goes on.
    const watcher = Effect.gen(function* () {
      while (true) {
        yield* Effect.sleep(THREAD_CHECK);
        if (yield* threadGone(run.threadId)) {
          gone = true;
          return yield* run.queue.cancel(run.id).pipe(Effect.ignore);
        }
        if (
          run.turn !== undefined &&
          entry.status === "waiting" &&
          (yield* turnStopped(run.threadId, run.turn)) &&
          (yield* run.queue
            .cancel(run.id, { waitingOnly: true })
            .pipe(Effect.orElseSucceed(() => false)))
        ) {
          stopped = true;
        }
      }
    });
    const end = yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Effect.forkScoped(watcher);
        return yield* run.progress.pipe(
          Stream.runForEach(onEvent),
          Effect.as(false),
          Effect.catchTags({
            HeavyRunStateError: (error) =>
              run.retryUnread === true && !heard ? Effect.succeed(true) : Effect.fail(error),
          }),
        );
      }),
    ).pipe(
      // However it ends, interrupted with its call included, it is no longer followed here.
      Effect.ensuring(Effect.sync(() => followed.delete(run.id))),
      Effect.matchCauseEffect({
        onSuccess: (unread): Effect.Effect<Ended | "unread"> =>
          unread
            ? Effect.succeed("unread")
            : ending === undefined
              ? run.unknown
              : Effect.succeed<Ended>({ _tag: "result", result: ending }),
        onFailure: (cause) =>
          Effect.logWarning("heavy_run failed", cause).pipe(
            Effect.as<Ended>({ _tag: "failed", cause }),
          ),
      }),
    );
    if (end === "unread") {
      yield* Effect.logWarning(
        `heavy_run could not read the queue to adopt run ${run.id}; the next look tries again`,
      );
      yield* run.queue.release(run.id);
      handled.delete(run.id);
      return;
    }
    const before = yield* Ref.getAndSet(run.phase, "done");
    if (before !== "detached" || stopped) {
      // Forgotten before the call has its answer: a server stopping right after could
      // otherwise find the run's journal and tell the thread again.
      yield* forget(run.dir, run.id);
      return yield* Deferred.succeed(run.ended, end);
    }
    yield* Deferred.succeed(run.ended, end);
    yield* report(
      run.dir,
      {
        ...journal.get(),
        report: completionText(run.shownAs, end),
        ran: end._tag === "result" && end.result.exitCode !== undefined,
      },
      { kept: false, recovered: run.recovered === true },
    );
  });

  /** The exit code the wrapper left, and when: the file is written as the command ends. */
  const exitOf = Effect.fn("AgentHeavyRuns.exitOf")(function* (file: string) {
    const text = (yield* fileSystem.readFileString(file)).trim();
    const code = Number(text);
    if (text.length === 0 || !Number.isInteger(code)) {
      return yield* Effect.fail(`no exit code in ${file}`);
    }
    const info = yield* fileSystem.stat(file);
    return { code, endedAt: Option.getOrUndefined(info.mtime)?.getTime() };
  });

  const run: AgentHeavyRuns["Service"]["run"] = Effect.fn("AgentHeavyRuns.run")(function* (input) {
    if (Option.isNone(queue) || Option.isNone(outputDir)) {
      return yield* new AgentHeavyRunError({ reason: "noQueue" });
    }
    const { activeRunId: turn } = yield* access(input.threadId);
    const budgetBytes =
      input.mem === undefined ? undefined : HeavyRunQueue.parseMemorySize(input.mem);
    if (input.mem !== undefined && budgetBytes === undefined) {
      return yield* new AgentHeavyRunError({ reason: "badMemory" });
    }
    const cwd = yield* resolveCwd(input.threadId, input.cwd);
    // T3's commands come first, as in the agent's shell, so `blender` is the Blender T3 uses.
    const agentBin = yield* agentScope.agentBin;
    const env =
      agentBin === undefined ? undefined : { PATH: prependPath(agentBin, hostEnvironment.PATH) };
    const words = commandWords(input.command);
    const [command, ...args] =
      words ??
      (windows ? ["cmd.exe", "/d", "/s", "/c", input.command] : ["sh", "-c", input.command]);
    // Other threads see the label, so a shell line, which may set a token, is not shown there.
    const label =
      input.label === undefined
        ? words === undefined
          ? SHELL_LABEL
          : undefined
        : compact(input.label, LABEL_CHARS);
    // Only this thread is told the line itself.
    const shownAs = compact(input.label ?? input.command, LABEL_CHARS);

    const id = (yield* random.uuidV4()).replaceAll("-", "").slice(0, 12);
    const dir = outputDir.value;
    const { files } = filesOf(dir, id);
    const journal: Journal = {
      id,
      home,
      threadId: input.threadId,
      shownAs,
      askedAt: yield* Clock.currentTimeMillis,
      job: HeavyRunQueue.jobNameOf({ label, command: command!, args }),
      ...(turn === null ? {} : { turn }),
    };
    // This server's own from before its journal exists until the journal is gone, row or no
    // row: never one for a rescan, or another server of this home, to take.
    handled.add(id);
    if (!(yield* queue.value.claim(id))) {
      handled.delete(id);
      return yield* new AgentHeavyRunFailedError({ cause: `could not claim heavy run ${id}` });
    }
    yield* fileSystem
      .makeDirectory(dir, { recursive: true, mode: HeavyRunQueue.OWNER_ONLY_FOLDER })
      .pipe(
        Effect.andThen(writeJournal(dir, journal)),
        Effect.tapError(() => forget(dir, id)),
        Effect.mapError((cause) => new AgentHeavyRunFailedError({ cause })),
      );
    const keeper = yield* keeperOf(dir, journal);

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

    // Known before the queue answers, so the call can always hand back where the run stands.
    let progress: HeavyRunToolResult = { id, status: "waiting", next: NEXT };
    const ended = yield* Deferred.make<Ended>();
    const phase = yield* Ref.make<Phase>("call");

    // The queue launches the run once this says yes, so a caller that leaves from then on hands
    // the run to the thread instead of taking it along: the two are decided in one step. The
    // journal has what a later start needs before the run exists, should nothing see it start.
    const mayStart = (admitted: {
      readonly budgetBytes: number;
      readonly startedAt: number;
      readonly jobKey: string | null;
    }) =>
      access(input.threadId).pipe(
        Effect.andThen(
          turn === null
            ? Effect.undefined
            : readTurnStopped(input.threadId, turn).pipe(
                // Well within the queue's deadline for this check; a turn whose stop can't be
                // read never has its run started.
                Effect.retry({ times: 4, schedule: Schedule.exponential("500 millis") }),
                Effect.match({
                  onFailure: () => STOP_UNREAD,
                  onSuccess: (stop) => (stop ? TURN_STOPPED : undefined),
                }),
              ),
        ),
        Effect.catchTags({ AgentHeavyRunError: (refusal) => Effect.succeed(refusal.message) }),
        Effect.filterOrElse(
          (refused): refused is string => refused !== undefined,
          () =>
            Ref.modify(phase, (now): readonly [string | undefined, Phase] =>
              now === "done" ? [CALLER_LEFT, now] : [undefined, now === "call" ? "starting" : now],
            ),
        ),
        Effect.tap((refused) => (refused !== undefined ? Effect.void : keeper.update(admitted))),
      );
    const background = follow({
      queue: queue.value,
      id,
      threadId: input.threadId,
      shownAs,
      dir,
      journal: keeper,
      turn: turn ?? undefined,
      progress: queue.value.request({
        id,
        holder: input.threadId,
        command: command!,
        args,
        cwd,
        env,
        budgetBytes,
        label,
        onOutput,
        mayStart,
        detached: files,
        onPeak: (bytes) => keeper.update({ peakBytes: bytes }),
      }),
      phase,
      ended,
      onProgress: (result) => {
        progress = result;
      },
      chunks: () => {
        const chunks = kept;
        kept = [];
        return chunks;
      },
      unknown: Effect.succeed({
        _tag: "failed",
        cause: "The queue ended the run without a result.",
      }),
    });
    const fiber = yield* FiberSet.run(runs)(background);

    // A caller that goes away while its run waits takes the run with it; a running one carries on.
    const callerLeft = Effect.gen(function* () {
      const running = progress.status === "running";
      const takesRun = yield* Ref.modify(phase, (now): readonly [boolean, Phase] =>
        now === "call" && !running
          ? [true, "done"]
          : [false, now === "call" || now === "starting" ? "detached" : now],
      );
      if (!takesRun) return;
      yield* Fiber.interrupt(fiber);
      yield* forget(dir, id);
    });

    const answered = yield* Deferred.await(ended).pipe(
      Effect.timeoutOption(CALL_BUDGET),
      Effect.onInterrupt(() => callerLeft),
    );
    if (Option.isNone(answered)) {
      const handedOff = yield* Ref.modify(phase, (now): readonly [boolean, Phase] =>
        now === "call" || now === "starting" ? [true, "detached"] : [false, now],
      );
      // From here `follow` reports the end to the thread, so this call reports only progress.
      if (handedOff) return progress;
    }
    return yield* answer(yield* Deferred.await(ended));
  });

  const cancel: AgentHeavyRuns["Service"]["cancel"] = Effect.fn("AgentHeavyRuns.cancel")(
    function* ({ threadId, id }) {
      if (Option.isNone(queue)) return yield* new AgentHeavyRunError({ reason: "noQueue" });
      // Stopping takes less than starting: any mode may stop its own thread's run.
      const shell = yield* threads
        .getThreadShell(threadId)
        .pipe(Effect.mapError((cause) => new AgentHeavyRunError({ reason: "modeUnread", cause })));
      if (shell === null || shell.deletedAt !== null) {
        return yield* new AgentHeavyRunError({ reason: "threadGone" });
      }
      const failed = (cause: unknown) => new AgentHeavyRunFailedError({ cause });
      // Runs without scopes are known only here; the thread's shell runs, only to the queue.
      const local = followed.get(id);
      let state: string | undefined;
      if (local !== undefined) {
        state = local.threadId === threadId ? local.status : undefined;
      } else {
        const status = yield* queue.value.status.pipe(Effect.mapError(failed));
        state = [...status.running, ...status.waiting].find(
          (candidate) => candidate.id === id && candidate.holder === threadId,
        )?.state;
      }
      if (state === undefined) return yield* new AgentHeavyRunError({ reason: "notOwnRun" });
      // Gone between the look and the cancel, as when it ended meanwhile.
      if (!(yield* queue.value.cancel(id).pipe(Effect.mapError(failed)))) {
        return yield* new AgentHeavyRunError({ reason: "notOwnRun" });
      }
      // Only acknowledged: how the run ended still goes to its call or its thread, once.
      return {
        id,
        status: state === "running" ? "running" : "waiting",
        next: CANCEL_REQUESTED,
      } satisfies HeavyRunToolResult;
    },
  );

  /** Has a row in the queue; a status that fails says yes, so nothing is cleared on it. */
  const queued = (queue: HeavyRunQueue.HeavyRunQueue["Service"], id: string) =>
    queue.status.pipe(
      Effect.map(({ running, waiting }) => [...running, ...waiting].some((run) => run.id === id)),
      Effect.orElseSucceed(() => true),
    );

  const readJournal = (file: string) =>
    fileSystem.readFileString(file).pipe(Effect.flatMap(decodeJournal), Effect.option);

  /** Why no start will ever report a journal's run, if none will. */
  const staleness = Effect.fnUntraced(function* (file: string, journal: Journal) {
    if (!(yield* fileSystem.exists(journal.home).pipe(Effect.orElseSucceed(() => true)))) {
      return `its T3 home ${journal.home} is gone`;
    }
    const written = yield* fileSystem.stat(file).pipe(
      Effect.map((info) => Option.getOrUndefined(info.mtime)?.getTime()),
      Effect.orElseSucceed(() => undefined),
    );
    const now = yield* Clock.currentTimeMillis;
    return written !== undefined && now - written > Duration.toMillis(JOURNAL_KEPT)
      ? "it is over 7 days old"
      : undefined;
  });

  /**
   * This home's runs whose server is gone, as at a start: finish each and tell its thread how it
   * went. Journals are only mailboxes: who follows a run is settled by the queue's claim.
   */
  const adoptAll = Effect.gen(function* () {
    if (Option.isNone(queue) || Option.isNone(outputDir)) return;
    const dir = outputDir.value;
    yield* fileSystem.chmod(dir, HeavyRunQueue.OWNER_ONLY_FOLDER).pipe(Effect.ignore);
    const names = yield* fileSystem.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
    for (const name of names.filter((file) => file.endsWith(".json"))) {
      const file = path.join(dir, name);
      const read = yield* readJournal(file);
      if (Option.isNone(read) || handled.has(read.value.id)) continue;
      // The folder is every home's, so a journal no start will report is cleared by any that
      // can take it: a live server's never is, nor one whose run is still queued, which stays
      // followed and cancellable until it ends.
      const stale = yield* staleness(file, read.value);
      if (stale !== undefined && !(yield* queued(queue.value, read.value.id))) {
        if (!(yield* queue.value.claim(read.value.id))) continue;
        yield* Effect.logInfo(`Removed heavy-run journal ${read.value.id}: ${stale}.`);
        yield* forget(dir, read.value.id);
        continue;
      }
      if (read.value.home !== home) continue;
      if (!(yield* queue.value.claim(read.value.id))) continue;
      handled.add(read.value.id);
      // Read again now it is this server's: its last owner may have reported it, or learned
      // more of it, since the read above.
      const again = yield* readJournal(file);
      if (Option.isNone(again)) {
        yield* queue.value.release(read.value.id);
        handled.delete(read.value.id);
        continue;
      }
      const found: Journal = again.value;
      // Ended and accounted for; only the thread has yet to hear.
      if (found.report !== undefined) {
        yield* FiberSet.run(runs)(report(dir, found, { kept: true, recovered: true }));
        continue;
      }
      // Adopted with no peak to resume from, what is left to see may be far below what it held,
      // through however many restarts.
      const partialPeak = found.partialPeak === true || found.peakBytes === undefined;
      const keeper = yield* keeperOf(dir, partialPeak ? { ...found, partialPeak } : found);
      const { files } = filesOf(dir, found.id);
      // Without a row the run ended, or never started, while no server of this home was up.
      const { askedAt, startedAt } = found;
      // Its times from its journal and its exit file, as its queue row is gone.
      const timesOf = (endedAt: number | undefined) => ({
        ...(askedAt === undefined || startedAt === undefined
          ? {}
          : { waited: HeavyRunQueue.preciseDuration(Math.max(0, startedAt - askedAt)) }),
        ...(startedAt === undefined || endedAt === undefined
          ? {}
          : { ran: HeavyRunQueue.preciseDuration(Math.max(0, endedAt - startedAt)) }),
      });
      const unknown = Effect.zipWith(
        exitOf(files.exit),
        fileTail(files.output),
        ({ code, endedAt }, output): Ended => ({
          _tag: "result",
          result: {
            id: found.id,
            status: "finished",
            exitCode: code,
            ...timesOf(endedAt),
            // Its row is gone, so only the peak its journal kept is known.
            peak:
              found.peakBytes === undefined
                ? "unknown"
                : HeavyRunQueue.describePeak(found.peakBytes, found.budgetBytes),
            output,
          },
        }),
      ).pipe(
        Effect.orElseSucceed((): Ended => ({
          _tag: "result",
          result: { id: found.id, status: "cancelled", reason: RESTART_LOST },
        })),
      );
      yield* FiberSet.run(runs)(
        follow({
          queue: queue.value,
          id: found.id,
          threadId: ThreadId.make(found.threadId),
          shownAs: found.shownAs,
          dir,
          journal: keeper,
          recovered: true,
          // A run that left no exit code is reported from what is left of it, as `unknown`.
          progress: queue.value
            .adopt({
              id: found.id,
              peakBytes: found.peakBytes,
              partialPeak,
              onPeak: (bytes) => keeper.update({ peakBytes: bytes }),
              output: files.output,
              facts:
                askedAt === undefined || found.job === undefined || found.budgetBytes === undefined
                  ? undefined
                  : {
                      holder: found.threadId,
                      job: found.job,
                      askedAt,
                      startedAt,
                      budgetBytes: found.budgetBytes,
                      jobKey: found.jobKey,
                    },
              exit: exitOf(files.exit).pipe(
                Effect.mapError(
                  (cause) =>
                    new HeavyRunHost.HeavyRunLaunchError({ command: found.shownAs, cause }),
                ),
              ),
            })
            .pipe(Stream.catchTags({ HeavyRunLaunchError: () => Stream.empty })),
          cancelReason: RESTART_DROPPED,
          retryUnread: true,
          phase: yield* Ref.make<Phase>("detached"),
          ended: yield* Deferred.make<Ended>(),
          onProgress: () => {},
          unknown,
        }),
      );
    }
  });
  yield* adoptAll;
  // A server that dies while this one runs leaves its runs for this one to take.
  yield* FiberSet.run(runs)(Effect.sleep(RESCAN).pipe(Effect.andThen(adoptAll), Effect.forever));

  return AgentHeavyRuns.of({ run, cancel });
});

export const layer = Layer.effect(AgentHeavyRuns, make);
