// @effect-diagnostics nodeBuiltinImport:off -- SQLite's own file lock is the queue's admission lock, shared by every process on the machine.
import * as NodeSqlite from "node:sqlite";

export interface RunRow {
  readonly id: string;
  readonly holder: string;
  readonly job: string;
  /** Learned budgets are kept per holder and job. */
  readonly jobKey: string;
  readonly command: string;
  readonly state: "waiting" | "running";
  readonly budget: number;
  readonly askedAt: number;
  readonly startedAt: number | null;
  readonly ownerPid: number;
  readonly ownerStart: string;
  readonly runPid: number | null;
  readonly runStart: string | null;
  readonly controlGroup: string | null;
  readonly cancelled: number;
}

export interface LearnedJob {
  readonly peak: number;
  readonly durationMs: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  holder TEXT NOT NULL,
  job TEXT NOT NULL,
  jobKey TEXT NOT NULL,
  command TEXT NOT NULL,
  state TEXT NOT NULL,
  budget INTEGER NOT NULL,
  askedAt INTEGER NOT NULL,
  startedAt INTEGER,
  ownerPid INTEGER NOT NULL,
  ownerStart TEXT NOT NULL,
  runPid INTEGER,
  runStart TEXT,
  controlGroup TEXT,
  cancelled INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS jobs (
  jobKey TEXT PRIMARY KEY,
  peak INTEGER NOT NULL,
  durationMs INTEGER NOT NULL
);
`;

/**
 * The queue's shared state. Every method runs synchronously, so a transaction never spans an
 * await and the lock is held for microseconds.
 */
export class HeavyRunState {
  private readonly db: NodeSqlite.DatabaseSync;

  private constructor(db: NodeSqlite.DatabaseSync) {
    this.db = db;
  }

  static open(file: string): HeavyRunState {
    const db = new NodeSqlite.DatabaseSync(file, { timeout: 5_000 });
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    db.exec(SCHEMA);
    return new HeavyRunState(db);
  }

  close(): void {
    this.db.close();
  }

  /** BEGIN IMMEDIATE takes the write lock up front, so two processes never decide at once. */
  transaction<A>(body: () => A): A {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = body();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  runs(): ReadonlyArray<RunRow> {
    return this.db
      .prepare("SELECT * FROM runs ORDER BY askedAt, rowid")
      .all() as unknown as ReadonlyArray<RunRow>;
  }

  insert(row: RunRow): void {
    this.db
      .prepare(
        `INSERT INTO runs (id, holder, job, jobKey, command, state, budget, askedAt, startedAt,
          ownerPid, ownerStart, runPid, runStart, controlGroup, cancelled)
         VALUES (:id, :holder, :job, :jobKey, :command, :state, :budget, :askedAt, :startedAt,
          :ownerPid, :ownerStart, :runPid, :runStart, :controlGroup, :cancelled)`,
      )
      .run({ ...row });
  }

  delete(id: string): void {
    this.db.prepare("DELETE FROM runs WHERE id = ?").run(id);
  }

  admit(id: string, startedAt: number): void {
    this.db
      .prepare("UPDATE runs SET state = 'running', startedAt = ? WHERE id = ?")
      .run(startedAt, id);
  }

  launched(id: string, pid: number, start: string): void {
    this.db.prepare("UPDATE runs SET runPid = ?, runStart = ? WHERE id = ?").run(pid, start, id);
  }

  measured(id: string, controlGroup: string): void {
    this.db.prepare("UPDATE runs SET controlGroup = ? WHERE id = ?").run(controlGroup, id);
  }

  cancel(id: string): boolean {
    return this.db.prepare("UPDATE runs SET cancelled = 1 WHERE id = ?").run(id).changes > 0;
  }

  /** Undefined when the run is no longer queued. */
  cancelled(id: string): boolean | undefined {
    const row = this.db.prepare("SELECT cancelled FROM runs WHERE id = ?").get(id) as
      | { cancelled: number }
      | undefined;
    return row === undefined ? undefined : row.cancelled === 1;
  }

  learned(jobKey: string): LearnedJob | undefined {
    return this.db
      .prepare("SELECT peak, durationMs FROM jobs WHERE jobKey = ?")
      .get(jobKey) as unknown as LearnedJob | undefined;
  }

  learn(jobKey: string, job: LearnedJob): void {
    this.db
      .prepare(
        `INSERT INTO jobs (jobKey, peak, durationMs) VALUES (?, ?, ?)
         ON CONFLICT (jobKey) DO UPDATE SET peak = excluded.peak, durationMs = excluded.durationMs`,
      )
      .run(jobKey, job.peak, job.durationMs);
  }
}
