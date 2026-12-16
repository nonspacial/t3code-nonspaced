import * as NodeSqlite from "node:sqlite";

export interface RunRow {
  readonly id: string;
  readonly holder: string;
  readonly job: string;
  /** The holder and script file a budget is learned for; null without a script file. */
  readonly jobKey: string | null;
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

const RECENT_PEAKS = 3;
const JOB_KEY_SEPARATOR = " :: ";

/** A learned budget belongs to who ran the job and its script. */
export const jobKeyOf = (holder: string, script: string) =>
  `${holder}${JOB_KEY_SEPARATOR}${script}`;

// A holder no thread id or label has, marking peaks imported from the stopgap. Not NUL:
// SQLite's length() stops at one.
const SEED_HOLDER_PREFIX = "\u001fstopgap ";

/**
 * An imported stopgap peak. The stopgap keyed a script run by its path by file name alone, so
 * only such peaks may match a script by name, after everything measured for its path.
 */
export const seedKeyOf = (holder: string, script: string) =>
  jobKeyOf(`${SEED_HOLDER_PREFIX}${holder}`, script);

/** Another process holds the file's lock: worth trying again shortly. */
export const isBusy = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "errcode" in error &&
  typeof error.errcode === "number" &&
  (error.errcode & 0xff) === 5;

/**
 * No busy timeout: SQLite waits for a lock synchronously, which would stall the whole server
 * behind another process's transaction. A busy call throws at once and the caller retries.
 */
const openShared = (file: string, schema: string) => {
  const db = new NodeSqlite.DatabaseSync(file, { timeout: 0 });
  try {
    db.exec(schema);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
};

/** A server process, told apart from a later one that reuses its pid. */
export interface Owner {
  readonly pid: number;
  readonly startTime: string;
}

/**
 * Who adopted a run that has no row any more, such as one another home swept once it ended:
 * a file of its own beside queue.sqlite, whose schema every T3 build on the machine shares.
 */
export class HeavyRunClaims {
  private readonly db: NodeSqlite.DatabaseSync;

  private constructor(db: NodeSqlite.DatabaseSync) {
    this.db = db;
  }

  static open(file: string): HeavyRunClaims {
    return new HeavyRunClaims(
      openShared(
        file,
        "CREATE TABLE IF NOT EXISTS claims (id TEXT PRIMARY KEY, ownerPid INTEGER NOT NULL, ownerStart TEXT NOT NULL)",
      ),
    );
  }

  close(): void {
    this.db.close();
  }

  owner(id: string): Owner | undefined {
    const row = this.db.prepare("SELECT ownerPid, ownerStart FROM claims WHERE id = ?").get(id) as
      | { ownerPid: number; ownerStart: string }
      | undefined;
    return row === undefined ? undefined : { pid: row.ownerPid, startTime: row.ownerStart };
  }

  /** Takes it if unclaimed (`from` undefined) or still claimed by `from`: true if this call did. */
  claim(id: string, from: Owner | undefined, to: Owner): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const changes =
        from === undefined
          ? this.db
              .prepare("INSERT OR IGNORE INTO claims (id, ownerPid, ownerStart) VALUES (?, ?, ?)")
              .run(id, to.pid, to.startTime).changes
          : this.db
              .prepare(
                `UPDATE claims SET ownerPid = :toPid, ownerStart = :toStart
                  WHERE id = :id AND ownerPid = :fromPid AND ownerStart = :fromStart`,
              )
              .run({
                id,
                toPid: to.pid,
                toStart: to.startTime,
                fromPid: from.pid,
                fromStart: from.startTime,
              }).changes;
      this.db.exec("COMMIT");
      return changes === 1;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Done with it: its report reached its thread, or was dropped. */
  release(id: string, owner: Owner): void {
    this.db
      .prepare("DELETE FROM claims WHERE id = ? AND ownerPid = ? AND ownerStart = ?")
      .run(id, owner.pid, owner.startTime);
  }
}

/** A hosted program holding memory, in the same file so every home and the CLI see it. */
export interface ProgramRow {
  readonly id: string;
  readonly holder: string;
  readonly program: string;
  readonly profile: string;
  readonly budget: number;
  readonly gpuBudget: number | null;
  readonly used: number | null;
  readonly gpuUsed: number | null;
  readonly startedAt: number;
  readonly ownerPid: number;
  readonly ownerStart: string;
  /** The program's own process, once known: it can outlive its server. */
  readonly pid: number | null;
  readonly pidStart: string | null;
  /** 1 once the program's own hold has it; 0 while only an admitted open keeps its place. */
  readonly held: number;
}

export interface ProgramPeaks {
  readonly peakBytes?: number;
  readonly gpuPeakBytes?: number;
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
  jobKey TEXT,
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
CREATE TABLE IF NOT EXISTS peaks (
  jobKey TEXT NOT NULL,
  peak INTEGER NOT NULL,
  durationMs INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS peaksByJob ON peaks (jobKey);
-- Hosted programs' tables, named apart from those an unreleased build made with other columns.
CREATE TABLE IF NOT EXISTS programHolds (
  id TEXT PRIMARY KEY,
  holder TEXT NOT NULL,
  program TEXT NOT NULL,
  profile TEXT NOT NULL,
  budget INTEGER NOT NULL,
  gpuBudget INTEGER,
  used INTEGER,
  gpuUsed INTEGER,
  startedAt INTEGER NOT NULL,
  ownerPid INTEGER NOT NULL,
  ownerStart TEXT NOT NULL,
  pid INTEGER,
  pidStart TEXT,
  held INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS programPeaksV2 (
  profile TEXT NOT NULL,
  peak INTEGER NOT NULL,
  -- Null where no GPU could be read: unknown, not none.
  gpuPeak INTEGER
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
    // The default rollback journal: switching a new file to WAL fails with SQLITE_BUSY when
    // two processes open it at once, before any retry can help.
    return new HeavyRunState(openShared(file, SCHEMA));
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
        `INSERT INTO runs (id, holder, job, jobKey, state, budget, askedAt, startedAt,
          ownerPid, ownerStart, runPid, runStart, controlGroup, cancelled)
         VALUES (:id, :holder, :job, :jobKey, :state, :budget, :askedAt, :startedAt,
          :ownerPid, :ownerStart, :runPid, :runStart, :controlGroup, :cancelled)`,
      )
      .run({ ...row });
  }

  run(id: string): RunRow | undefined {
    return this.db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as unknown as
      | RunRow
      | undefined;
  }

  setBudget(id: string, budget: number): void {
    this.db.prepare("UPDATE runs SET budget = ? WHERE id = ?").run(budget, id);
  }

  delete(id: string): void {
    this.db.prepare("DELETE FROM runs WHERE id = ?").run(id);
  }

  admit(id: string, startedAt: number): void {
    this.db
      .prepare("UPDATE runs SET state = 'running', startedAt = ? WHERE id = ?")
      .run(startedAt, id);
  }

  setRunProcess(id: string, pid: number, start: string): void {
    this.db.prepare("UPDATE runs SET runPid = ?, runStart = ? WHERE id = ?").run(pid, start, id);
  }

  /**
   * Hands a run to a new owner if its owner is still `from`, as read before: true when this
   * call made the change, so of two servers adopting it at once only one is told it won.
   */
  claimRun(id: string, from: Owner, to: Owner): boolean {
    return (
      this.db
        .prepare(
          `UPDATE runs SET ownerPid = :toPid, ownerStart = :toStart
            WHERE id = :id AND ownerPid = :fromPid AND ownerStart = :fromStart`,
        )
        .run({
          id,
          toPid: to.pid,
          toStart: to.startTime,
          fromPid: from.pid,
          fromStart: from.startTime,
        }).changes === 1
    );
  }

  setControlGroup(id: string, controlGroup: string): void {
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

  /** The largest of the job's recent peaks, so one short or small run can't shrink its budget. */
  learned(jobKey: string): LearnedJob | undefined {
    const recent = this.db
      .prepare("SELECT peak, durationMs FROM peaks WHERE jobKey = ? ORDER BY rowid DESC")
      .all(jobKey) as unknown as ReadonlyArray<LearnedJob>;
    const latest = recent[0];
    if (latest === undefined) return undefined;
    return { peak: Math.max(...recent.map((run) => run.peak)), durationMs: latest.durationMs };
  }

  /**
   * The largest recent peak the queue measured for a script under any holder, for a holder new
   * to it. A key's script is all of it after the last separator: a holder label may hold one,
   * while a file name or path practically never does.
   */
  largestPeakOf(script: string): number | undefined {
    if (script.includes(JOB_KEY_SEPARATOR)) return undefined;
    const row = this.db
      .prepare(
        `SELECT MAX(peak) AS peak FROM peaks
          WHERE substr(jobKey, 1, length(:prefix)) != :prefix
          AND length(jobKey) > length(:suffix)
          AND substr(jobKey, length(jobKey) - length(:suffix) + 1) = :suffix`,
      )
      .get({ prefix: SEED_HOLDER_PREFIX, suffix: `${JOB_KEY_SEPARATOR}${script}` }) as
      | { peak: number | null }
      | undefined;
    return row?.peak ?? undefined;
  }

  /** The largest imported stopgap peak for a script path or file name, under any holder. */
  largestSeedPeakOf(name: string): number | undefined {
    if (name.includes(JOB_KEY_SEPARATOR)) return undefined;
    const row = this.db
      .prepare(
        `SELECT MAX(peak) AS peak FROM peaks
          WHERE substr(jobKey, 1, length(:prefix)) = :prefix
          AND length(jobKey) > length(:suffix)
          AND substr(jobKey, length(jobKey) - length(:suffix) + 1) = :suffix`,
      )
      .get({ prefix: SEED_HOLDER_PREFIX, suffix: `${JOB_KEY_SEPARATOR}${name}` }) as
      | { peak: number | null }
      | undefined;
    return row?.peak ?? undefined;
  }

  /**
   * The peak a job's budget rests on: its own, else the largest another holder measured for its
   * script, else a stopgap peak for its path or its file name.
   */
  basisPeak(jobKey: string): number | undefined {
    const own = this.learned(jobKey)?.peak;
    if (own !== undefined) return own;
    const script = jobKey.slice(jobKey.lastIndexOf(JOB_KEY_SEPARATOR) + JOB_KEY_SEPARATOR.length);
    const name = script.split(/[\\/]/).pop() ?? script;
    return (
      this.largestPeakOf(script) ?? this.largestSeedPeakOf(script) ?? this.largestSeedPeakOf(name)
    );
  }

  programs(): ReadonlyArray<ProgramRow> {
    return this.db
      .prepare("SELECT * FROM programHolds ORDER BY startedAt, rowid")
      .all() as unknown as ReadonlyArray<ProgramRow>;
  }

  /** Inserted, or its row taken over as it stands: one id is one program. */
  holdProgram(row: ProgramRow): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO programHolds (id, holder, program, profile, budget, gpuBudget, used,
          gpuUsed, startedAt, ownerPid, ownerStart, pid, pidStart, held)
         VALUES (:id, :holder, :program, :profile, :budget, :gpuBudget, :used, :gpuUsed,
          :startedAt, :ownerPid, :ownerStart, :pid, :pidStart, :held)`,
      )
      .run({ ...row });
  }

  updateProgram(
    id: string,
    update: Pick<ProgramRow, "holder" | "used" | "gpuUsed" | "pid" | "pidStart">,
  ): void {
    this.db
      .prepare(
        `UPDATE programHolds SET holder = :holder, used = :used, gpuUsed = :gpuUsed, pid = :pid,
          pidStart = :pidStart WHERE id = :id`,
      )
      .run({ id, ...update });
  }

  releaseProgram(id: string): void {
    this.db.prepare("DELETE FROM programHolds WHERE id = ?").run(id);
  }

  /** An admitted open's place, unless the program's own hold has taken it over. */
  releaseAdmission(id: string): void {
    this.db.prepare("DELETE FROM programHolds WHERE id = ? AND held = 0").run(id);
  }

  /** The largest of a profile's recent peaks, as for a job. */
  programPeaks(profile: string): ProgramPeaks {
    const row = this.db
      .prepare(
        `SELECT MAX(peak) AS peak, MAX(gpuPeak) AS gpuPeak FROM (SELECT peak, gpuPeak FROM programPeaksV2 WHERE profile = ? ORDER BY rowid DESC LIMIT ?)`,
      )
      .get(profile, RECENT_PEAKS) as { peak: number | null; gpuPeak: number | null } | undefined;
    return {
      ...(row?.peak == null ? {} : { peakBytes: row.peak }),
      ...(row?.gpuPeak == null ? {} : { gpuPeakBytes: row.gpuPeak }),
    };
  }

  learnProgram(profile: string, peak: number, gpuPeak: number | null): void {
    this.db
      .prepare("INSERT INTO programPeaksV2 (profile, peak, gpuPeak) VALUES (?, ?, ?)")
      .run(profile, peak, gpuPeak);
    this.db
      .prepare(
        `DELETE FROM programPeaksV2 WHERE profile = ? AND rowid NOT IN
          (SELECT rowid FROM programPeaksV2 WHERE profile = ? ORDER BY rowid DESC LIMIT ?)`,
      )
      .run(profile, profile, RECENT_PEAKS);
  }

  learn(jobKey: string, job: LearnedJob): void {
    this.db
      .prepare("INSERT INTO peaks (jobKey, peak, durationMs) VALUES (?, ?, ?)")
      .run(jobKey, job.peak, job.durationMs);
    this.db
      .prepare(
        `DELETE FROM peaks WHERE jobKey = ? AND rowid NOT IN
          (SELECT rowid FROM peaks WHERE jobKey = ? ORDER BY rowid DESC LIMIT ?)`,
      )
      .run(jobKey, jobKey, RECENT_PEAKS);
  }
}
