import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';
import type { Checkpoint } from '../query/source.js';

const require = createRequire(import.meta.url);

export type RunStatus = 'running' | 'paused' | 'complete' | 'partial' | 'failed';
export type ObjectStatus = 'pending' | 'running' | 'done' | 'failed' | 'paused';
export type FileStatus = 'pending' | 'done' | 'failed' | 'skipped';

export type RunRow = {
  runId: string;
  configHash: string;
  startedAt: string;
  status: RunStatus;
  orgId: string;
  /** When the run last stopped as complete or partial. */
  finishedAt: string | null;
};

/** How long a partial run (some objects or files failed) stays resumable, counted from its start. */
export const PARTIAL_RESUME_WINDOW_MS = 7 * 24 * 3600_000;

/** Whether a re-run continues the journalled run, and if not, why. */
export type ResumeCheck =
  | { resumable: true; run: RunRow; objects: string[] }
  | {
      resumable: false;
      /** Why an earlier run in this folder is not continued; undefined when there was none. */
      reason?: string;
    };

export type ObjectRow = {
  object: string;
  status: ObjectStatus;
  api: string | null;
  jobId: string | null;
  jobCreatedAt: string | null;
  checkpoint: Checkpoint | null;
  lastPage: number;
  rows: number;
  expected: number | null;
  error: string | null;
};

export type FileRow = {
  id: string;
  status: FileStatus;
  path: string | null;
  size: number | null;
  sha256: string | null;
  checksumOk: number | null;
  error: string | null;
};

function canon(v: unknown): unknown {
  return Array.isArray(v)
    ? v.map(canon)
    : v && typeof v === 'object'
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, canon(x)]))
      : v;
}

/** Stable hash of a run config (order-insensitive object keys). */
export function hashConfig(cfg: unknown): string {
  return createHash('sha256').update(JSON.stringify(canon(cfg))).digest('hex');
}

/** Top-level keys whose values differ between two configs, for "the settings changed" messages. */
export function changedKeys(a: unknown, b: unknown): string[] {
  const x = (a ?? {}) as Record<string, unknown>;
  const y = (b ?? {}) as Record<string, unknown>;
  return [...new Set([...Object.keys(x), ...Object.keys(y)])]
    .filter((k) => JSON.stringify(canon(x[k])) !== JSON.stringify(canon(y[k])))
    .sort();
}

export type JournalSummary = {
  run: RunRow;
  /** The full run config as given to the run that created this journal. */
  config: unknown;
  /** The objects that run resolved its selection to (null for journals of older versions). */
  objectList: string[] | null;
  objects: { total: number; done: number; failed: number; pending: number };
  files: { done: number; failed: number };
};

/**
 * Resume journal: `<workDir>/run.db`. Holds run config, per-object progress (Bulk job id, locator or
 * last Id, page number, rows) and per-file status. Never holds tokens or passwords.
 */
export class Journal {
  readonly #db: BetterSqlite3.Database;
  /** False for a read-only journal written by an older version (no object list or finish time). */
  readonly #current: boolean;

  private constructor(db: BetterSqlite3.Database, current = true) {
    this.#db = db;
    this.#current = current;
  }

  public static open(workDir: string): Journal {
    mkdirSync(workDir, { recursive: true, mode: 0o700 });
    const Database = require('better-sqlite3-multiple-ciphers') as typeof BetterSqlite3;
    const db = new Database(path.join(workDir, 'run.db'));
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = FULL');
    db.exec(`
      CREATE TABLE IF NOT EXISTS run (run_id TEXT PRIMARY KEY, config_hash TEXT NOT NULL, config TEXT NOT NULL,
        started_at TEXT NOT NULL, status TEXT NOT NULL, org_id TEXT NOT NULL, objects TEXT, finished_at TEXT);
      CREATE TABLE IF NOT EXISTS objects (object TEXT PRIMARY KEY, status TEXT NOT NULL, api TEXT, job_id TEXT,
        job_created_at TEXT, checkpoint TEXT, last_page INTEGER NOT NULL DEFAULT 0, rows INTEGER NOT NULL DEFAULT 0,
        expected INTEGER, error TEXT, updated_at TEXT);
      CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, status TEXT NOT NULL, path TEXT, size INTEGER,
        sha256 TEXT, checksum_ok INTEGER, error TEXT);
      CREATE TABLE IF NOT EXISTS exported_id (id TEXT PRIMARY KEY) WITHOUT ROWID;
    `);
    // Journals written by older versions lack these columns.
    const cols = new Set((db.prepare('PRAGMA table_info(run)').all() as Array<{ name: string }>).map((c) => c.name));
    if (!cols.has('objects')) db.exec('ALTER TABLE run ADD COLUMN objects TEXT');
    if (!cols.has('finished_at')) db.exec('ALTER TABLE run ADD COLUMN finished_at TEXT');
    return new Journal(db);
  }

  /** Open an existing journal read-only (for inspecting it). Undefined when the folder has none. */
  public static openReadOnly(workDir: string): Journal | undefined {
    const file = path.join(workDir, 'run.db');
    if (!existsSync(file)) return undefined;
    const Database = require('better-sqlite3-multiple-ciphers') as typeof BetterSqlite3;
    try {
      const db = new Database(file, { readonly: true, fileMustExist: true });
      const cols = new Set((db.prepare('PRAGMA table_info(run)').all() as Array<{ name: string }>).map((c) => c.name));
      if (!cols.has('config')) {
        db.close();
        return undefined;
      }
      return new Journal(db, cols.has('objects') && cols.has('finished_at'));
    } catch {
      // An unreadable or foreign file: treat it as no journal.
      return undefined;
    }
  }

  /** Read a journal without changing it. Undefined when the folder holds none (or an empty one). */
  public static inspect(workDir: string): JournalSummary | undefined {
    const j = Journal.openReadOnly(workDir);
    if (!j) return undefined;
    try {
      return j.summary();
    } finally {
      j.close();
    }
  }

  public summary(): JournalSummary | undefined {
    const db = this.#db;
    const run = this.run;
    if (!run) return undefined;
    const r = db.prepare('SELECT config FROM run LIMIT 1').get() as { config: string };
    const counts = (sql: string) => db.prepare(sql).all() as Array<{ status: string; n: number }>;
    const by = (rows: Array<{ status: string; n: number }>, s: string) => rows.find((x) => x.status === s)?.n ?? 0;
    const o = counts('SELECT status, count(*) AS n FROM objects GROUP BY status');
    const f = counts('SELECT status, count(*) AS n FROM files GROUP BY status');
    const objectList = this.#objectList();
    const total = objectList?.length ?? o.reduce((s, x) => s + x.n, 0);
    const done = by(o, 'done');
    const failed = by(o, 'failed');
    return {
      run,
      config: JSON.parse(r.config) as unknown,
      objectList,
      objects: { total, done, failed, pending: Math.max(0, total - done - failed) },
      files: { done: by(f, 'done'), failed: by(f, 'failed') },
    };
  }

  #objectList(): string[] | null {
    if (!this.#current) return null;
    const r = this.#db.prepare('SELECT objects FROM run LIMIT 1').get() as { objects: string | null } | undefined;
    return r?.objects ? (JSON.parse(r.objects) as string[]) : null;
  }

  public close(): void {
    this.#db.close();
  }

  public get run(): RunRow | undefined {
    const finished = this.#current ? 'finished_at' : 'NULL AS finished_at';
    const r = this.#db.prepare(`SELECT run_id, config_hash, started_at, status, org_id, ${finished} FROM run LIMIT 1`).get() as
      | { run_id: string; config_hash: string; started_at: string; status: RunStatus; org_id: string; finished_at: string | null }
      | undefined;
    return (
      r && {
        runId: r.run_id,
        configHash: r.config_hash,
        startedAt: r.started_at,
        status: r.status,
        orgId: r.org_id,
        finishedAt: r.finished_at ?? null,
      }
    );
  }

  /**
   * Decide whether a run with this resume key (the user's settings) and org continues the journalled
   * run. A run continues when it was interrupted (running or paused), or finished partial less than
   * `PARTIAL_RESUME_WINDOW_MS` after it started, and the settings and org are the same. Nothing is
   * changed here; `begin` applies the decision.
   */
  public assess(resumeKey: unknown, orgId: string, now: Date, opts: { forceFresh?: boolean; keyOf?: (config: unknown) => unknown } = {}): ResumeCheck {
    const prev = this.run;
    if (!prev) return { resumable: false };
    const row = { config: (this.#db.prepare('SELECT config FROM run LIMIT 1').get() as { config: string }).config, objects: this.#objectList() };
    if (opts.forceFresh) return { resumable: false, reason: 'Starting over, as asked.' };
    if (prev.orgId !== orgId) return { resumable: false, reason: 'The earlier export in this folder is from a different org.' };
    if (prev.status === 'complete' || prev.status === 'failed') return { resumable: false, reason: 'The earlier export in this folder had finished.' };
    if (prev.status === 'partial' && now.getTime() - Date.parse(prev.startedAt) > PARTIAL_RESUME_WINDOW_MS) {
      return { resumable: false, reason: 'The earlier export in this folder finished with errors more than 7 days ago, so the data is pulled again.' };
    }
    if (row.objects === null) return { resumable: false, reason: 'The earlier export in this folder was made by an older version of sf-exfil.' };
    if (prev.configHash !== hashConfig(resumeKey)) {
      let keys: string[] = [];
      try {
        const old = JSON.parse(row.config) as unknown;
        keys = changedKeys(opts.keyOf ? opts.keyOf(old) : old, resumeKey);
      } catch {
        // unreadable old config: report without the key list
      }
      return { resumable: false, reason: `The export settings changed${keys.length ? ` (${keys.join(', ')})` : ''}, so it starts over.` };
    }
    return { resumable: true, run: prev, objects: row.objects };
  }

  /**
   * Continue the journalled run (`resume`), or start a fresh one: clear old state and record the
   * config, its resume-key hash and the objects this run resolved its selection to.
   */
  public begin(i: { config: unknown; resumeKey: unknown; orgId: string; now: Date; objects: string[]; resume: boolean }): { run: RunRow; resumed: boolean } {
    const prev = this.run;
    if (i.resume && prev) {
      this.#db.prepare(`UPDATE run SET status = 'running', finished_at = NULL`).run();
      this.#db.prepare(`UPDATE objects SET status = 'pending' WHERE status IN ('running', 'paused')`).run();
      return { run: { ...prev, status: 'running', finishedAt: null }, resumed: true };
    }
    const hash = hashConfig(i.resumeKey);
    const run: RunRow = { runId: randomUUID(), configHash: hash, startedAt: i.now.toISOString(), status: 'running', orgId: i.orgId, finishedAt: null };
    this.#db.transaction(() => {
      this.#db.exec('DELETE FROM run; DELETE FROM objects; DELETE FROM files; DELETE FROM exported_id;');
      this.#db
        .prepare('INSERT INTO run (run_id, config_hash, config, started_at, status, org_id, objects, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)')
        .run(run.runId, hash, JSON.stringify(i.config), run.startedAt, run.status, i.orgId, JSON.stringify(i.objects));
    })();
    return { run, resumed: false };
  }

  public setRunStatus(status: RunStatus, finishedAt?: Date): void {
    this.#db.prepare('UPDATE run SET status = ?, finished_at = ?').run(status, finishedAt ? finishedAt.toISOString() : null);
  }

  public object(name: string): ObjectRow | undefined {
    const r = this.#db.prepare('SELECT * FROM objects WHERE object = ?').get(name) as Record<string, unknown> | undefined;
    if (!r) return undefined;
    return {
      object: r['object'] as string,
      status: r['status'] as ObjectStatus,
      api: (r['api'] as string | null) ?? null,
      jobId: (r['job_id'] as string | null) ?? null,
      jobCreatedAt: (r['job_created_at'] as string | null) ?? null,
      checkpoint: r['checkpoint'] ? (JSON.parse(r['checkpoint'] as string) as Checkpoint) : null,
      lastPage: r['last_page'] as number,
      rows: r['rows'] as number,
      expected: (r['expected'] as number | null) ?? null,
      error: (r['error'] as string | null) ?? null,
    };
  }

  public objects(): ObjectRow[] {
    const names = this.#db.prepare('SELECT object FROM objects ORDER BY object').all() as Array<{ object: string }>;
    return names.map((n) => this.object(n.object) as ObjectRow);
  }

  public startObject(name: string, api: string): void {
    this.#db
      .prepare(
        `INSERT INTO objects (object, status, api, updated_at) VALUES (?, 'running', ?, datetime('now'))
         ON CONFLICT(object) DO UPDATE SET status = 'running', api = excluded.api, error = NULL, updated_at = excluded.updated_at`,
      )
      .run(name, api);
  }

  /** Forget progress for an object (e.g. its Bulk job expired) so it restarts from scratch. */
  public resetObject(name: string, api: string): void {
    this.#db
      .prepare(
        `UPDATE objects SET status = 'running', api = ?, job_id = NULL, job_created_at = NULL, checkpoint = NULL,
         last_page = 0, rows = 0, error = NULL WHERE object = ?`,
      )
      .run(api, name);
  }

  public setExpected(name: string, expected: number | null): void {
    this.#db.prepare('UPDATE objects SET expected = ? WHERE object = ?').run(expected, name);
  }

  public setJob(name: string, jobId: string, createdAt: string): void {
    this.#db.prepare('UPDATE objects SET job_id = ?, job_created_at = ? WHERE object = ?').run(jobId, createdAt, name);
  }

  /**
   * Record that a page is durable. `ids` (the page's record IDs, for a files scope of `linked`) are
   * saved in the same transaction, so the IDs of every journalled page are always known.
   */
  public checkpoint(name: string, cp: Checkpoint, page: number, rows: number, ids?: Array<string | null>): void {
    const update = this.#db.prepare(`UPDATE objects SET checkpoint = ?, last_page = ?, rows = ?, updated_at = datetime('now') WHERE object = ?`);
    if (!ids || ids.length === 0) {
      update.run(JSON.stringify(cp), page, rows, name);
      return;
    }
    const insert = this.#db.prepare('INSERT OR IGNORE INTO exported_id (id) VALUES (?)');
    this.#db.transaction(() => {
      update.run(JSON.stringify(cp), page, rows, name);
      for (const id of ids) if (id) insert.run(id);
    })();
  }

  /** Whether a record with this ID was exported by this run (the API's 18-character IDs). */
  public wasExported(id: string): boolean {
    return this.#db.prepare('SELECT 1 FROM exported_id WHERE id = ?').get(id) !== undefined;
  }

  public exportedIdCount(): number {
    return (this.#db.prepare('SELECT count(*) AS n FROM exported_id').get() as { n: number }).n;
  }

  public finishObject(name: string, status: 'done' | 'failed' | 'paused', rows?: number, error?: string): void {
    this.#db
      .prepare(`UPDATE objects SET status = ?, rows = coalesce(?, rows), error = ?, updated_at = datetime('now') WHERE object = ?`)
      .run(status, rows ?? null, error ?? null, name);
  }

  public file(id: string): FileRow | undefined {
    const r = this.#db.prepare('SELECT * FROM files WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!r) return undefined;
    return {
      id: r['id'] as string,
      status: r['status'] as FileStatus,
      path: (r['path'] as string | null) ?? null,
      size: (r['size'] as number | null) ?? null,
      sha256: (r['sha256'] as string | null) ?? null,
      checksumOk: (r['checksum_ok'] as number | null) ?? null,
      error: (r['error'] as string | null) ?? null,
    };
  }

  public files(): FileRow[] {
    const ids = this.#db.prepare('SELECT id FROM files ORDER BY id').all() as Array<{ id: string }>;
    return ids.map((r) => this.file(r.id) as FileRow);
  }

  public setFile(row: FileRow): void {
    this.#db
      .prepare(
        `INSERT INTO files VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status,
         path = excluded.path, size = excluded.size, sha256 = excluded.sha256, checksum_ok = excluded.checksum_ok, error = excluded.error`,
      )
      .run(row.id, row.status, row.path, row.size, row.sha256, row.checksumOk, row.error);
  }
}

