import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';
import type { Checkpoint } from '../query/source.js';

const require = createRequire(import.meta.url);

export type RunStatus = 'running' | 'paused' | 'complete' | 'partial' | 'failed';
export type ObjectStatus = 'pending' | 'running' | 'done' | 'failed' | 'paused';
export type FileStatus = 'pending' | 'done' | 'failed' | 'skipped';

export type RunRow = { runId: string; configHash: string; startedAt: string; status: RunStatus; orgId: string };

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

/** Stable hash of a run config (order-insensitive object keys). */
export function hashConfig(cfg: unknown): string {
  const canon = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canon)
      : v && typeof v === 'object'
        ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, canon(x)]))
        : v;
  return createHash('sha256').update(JSON.stringify(canon(cfg))).digest('hex');
}

/**
 * Resume journal: `<workDir>/run.db`. Holds run config, per-object progress (Bulk job id, locator or
 * last Id, page number, rows) and per-file status. Never holds tokens or passwords.
 */
export class Journal {
  readonly #db: BetterSqlite3.Database;

  private constructor(db: BetterSqlite3.Database) {
    this.#db = db;
  }

  public static open(workDir: string): Journal {
    mkdirSync(workDir, { recursive: true, mode: 0o700 });
    const Database = require('better-sqlite3-multiple-ciphers') as typeof BetterSqlite3;
    const db = new Database(path.join(workDir, 'run.db'));
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = FULL');
    db.exec(`
      CREATE TABLE IF NOT EXISTS run (run_id TEXT PRIMARY KEY, config_hash TEXT NOT NULL, config TEXT NOT NULL,
        started_at TEXT NOT NULL, status TEXT NOT NULL, org_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS objects (object TEXT PRIMARY KEY, status TEXT NOT NULL, api TEXT, job_id TEXT,
        job_created_at TEXT, checkpoint TEXT, last_page INTEGER NOT NULL DEFAULT 0, rows INTEGER NOT NULL DEFAULT 0,
        expected INTEGER, error TEXT, updated_at TEXT);
      CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, status TEXT NOT NULL, path TEXT, size INTEGER,
        sha256 TEXT, checksum_ok INTEGER, error TEXT);
    `);
    return new Journal(db);
  }

  public close(): void {
    this.#db.close();
  }

  public get run(): RunRow | undefined {
    const r = this.#db.prepare('SELECT run_id, config_hash, started_at, status, org_id FROM run LIMIT 1').get() as
      | { run_id: string; config_hash: string; started_at: string; status: RunStatus; org_id: string }
      | undefined;
    return r && { runId: r.run_id, configHash: r.config_hash, startedAt: r.started_at, status: r.status, orgId: r.org_id };
  }

  /**
   * Resume the journalled run if it is unfinished and has the same config and org; otherwise start
   * a fresh run (clearing old state). Returns whether this is a resume.
   */
  public begin(config: unknown, orgId: string, now: Date, forceFresh = false): { run: RunRow; resumed: boolean } {
    const hash = hashConfig(config);
    const prev = this.run;
    const resumable = prev && !forceFresh && prev.configHash === hash && prev.orgId === orgId && (prev.status === 'running' || prev.status === 'paused');
    if (resumable) {
      this.#db.prepare(`UPDATE run SET status = 'running'`).run();
      this.#db.prepare(`UPDATE objects SET status = 'pending' WHERE status IN ('running', 'paused')`).run();
      return { run: { ...prev, status: 'running' }, resumed: true };
    }
    const run: RunRow = { runId: randomUUID(), configHash: hash, startedAt: now.toISOString(), status: 'running', orgId };
    this.#db.transaction(() => {
      this.#db.exec('DELETE FROM run; DELETE FROM objects; DELETE FROM files;');
      this.#db
        .prepare('INSERT INTO run VALUES (?, ?, ?, ?, ?, ?)')
        .run(run.runId, hash, JSON.stringify(config), run.startedAt, run.status, orgId);
    })();
    return { run, resumed: false };
  }

  public setRunStatus(status: RunStatus): void {
    this.#db.prepare('UPDATE run SET status = ?').run(status);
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

  public checkpoint(name: string, cp: Checkpoint, page: number, rows: number): void {
    this.#db
      .prepare(`UPDATE objects SET checkpoint = ?, last_page = ?, rows = ?, updated_at = datetime('now') WHERE object = ?`)
      .run(JSON.stringify(cp), page, rows, name);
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
