import { createRequire } from 'node:module';
import { FILE_RECORDS_VIEW, fileRecordsViewSql } from './file-views.js';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { makePrivate, PRIVATE_DIR } from '../util/private-fs.js';
import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';
import type { Cell, RecordBatch } from '../query/source.js';
import { logicalType, quoteIdent, sqlite } from './type-mapper.js';
import {
  type BeginOptions,
  columnMapper,
  type FinalizeInput,
  type MetaTable,
  type ObjectSchema,
  type ObjectSink,
  type ObjectStatusInput,
  rowKey,
  type Writer,
  type WriterContext,
  type WriterFactory,
} from './types.js';
import { writeZip } from './zip.js';

const require = createRequire(import.meta.url);
type DB = BetterSqlite3.Database;

const stageName = (o: string) => `_stage_${o}`;
const newName = (o: string) => `_new_${o}`;

/** Apply SQLCipher v4-compatible encryption (opens in DB Browser for SQLite / sqlcipher). */
export function applySqliteKey(db: DB, password: string): void {
  db.pragma(`cipher='sqlcipher'`);
  db.pragma('legacy=4');
  db.pragma(`key='${password.replace(/'/g, "''")}'`);
}

class SqliteSink implements ObjectSink {
  #seq: number;
  readonly #insert: BetterSqlite3.Statement;
  readonly #cols: string[];

  public constructor(
    private readonly db: DB,
    private readonly schema: ObjectSchema,
    private readonly ctx: WriterContext,
    startSeq: number,
  ) {
    this.#seq = startSeq;
    this.#cols = schema.fields.map((f) => f.name);
    const placeholders = ['?', ...this.#cols.map(() => '?')].join(', ');
    this.#insert = db.prepare(
      `INSERT OR REPLACE INTO ${quoteIdent(stageName(schema.object))} ("_page", ${this.#cols.map(quoteIdent).join(', ')}) VALUES (${placeholders})`,
    );
  }

  public async writePage(batch: RecordBatch): Promise<number> {
    const map = columnMapper(this.schema, batch.columns);
    const seq = ++this.#seq;
    const insert = this.#insert;
    this.db.transaction((rows: Cell[][]) => {
      for (const r of rows) insert.run(seq, ...map(r));
    })(batch.rows);
    return seq;
  }

  public async commit(): Promise<{ rows: number }> {
    const o = this.schema.object;
    const defs = this.schema.fields.map((f) => {
      const t = logicalType(f, this.ctx.columnMode);
      return `${quoteIdent(f.name)} ${sqlite.type(t)}${f.name === rowKey(this.schema) ? ' PRIMARY KEY' : ''}`;
    });
    const casts = this.schema.fields.map((f) => sqlite.cast(f.name, logicalType(f, this.ctx.columnMode)));
    let rows = 0;
    this.db.transaction(() => {
      this.db.exec(`DROP TABLE IF EXISTS ${quoteIdent(newName(o))}`);
      this.db.exec(`CREATE TABLE ${quoteIdent(newName(o))} (${defs.join(', ')})`);
      this.db.exec(
        `INSERT INTO ${quoteIdent(newName(o))} SELECT ${casts.join(', ')} FROM ${quoteIdent(stageName(o))}`,
      );
      this.db.exec(`DROP TABLE IF EXISTS ${quoteIdent(o)}`);
      this.db.exec(`ALTER TABLE ${quoteIdent(newName(o))} RENAME TO ${quoteIdent(o)}`);
      this.db.exec(`DROP TABLE ${quoteIdent(stageName(o))}`);
      rows = (this.db.prepare(`SELECT count(*) AS n FROM ${quoteIdent(o)}`).get() as { n: number }).n;
    })();
    return { rows };
  }

  public async abort(): Promise<void> {
    this.db.exec(`DROP TABLE IF EXISTS ${quoteIdent(stageName(this.schema.object))}`);
  }

  public async release(): Promise<void> {}
}

const OBJECTS_DDL = `CREATE TABLE IF NOT EXISTS "_objects" (
  object TEXT PRIMARY KEY, status_last_run TEXT, last_run_id TEXT, last_success_run_id TEXT,
  last_success_at TEXT, rows INTEGER, error TEXT)`;

export class SqliteWriter implements Writer {
  public readonly id = 'sqlite' as const;
  public readonly outputPath: string;
  #db: DB | undefined;

  public constructor(private readonly ctx: WriterContext) {
    this.outputPath = path.join(ctx.outDir, `${ctx.baseName}.sqlite`);
  }

  get #conn(): DB {
    if (!this.#db) throw new Error('SQLite writer is not open');
    return this.#db;
  }

  public async open(): Promise<void> {
    await mkdir(this.ctx.outDir, { recursive: true, mode: PRIVATE_DIR });
    // Updated in place: an older run may have left the file readable by others.
    await makePrivate(this.outputPath);
    const Database = require('better-sqlite3-multiple-ciphers') as typeof BetterSqlite3;
    const db = new Database(this.outputPath);
    if (this.ctx.password) applySqliteKey(db, this.ctx.password);
    // Fails here (not later) when the password is wrong for an existing file.
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.exec(`CREATE TABLE IF NOT EXISTS "_runs" (
      run_id TEXT PRIMARY KEY, started_at TEXT, finished_at TEXT, status TEXT,
      org_id TEXT, username TEXT, tool_version TEXT, objects INTEGER, rows INTEGER)`);
    db.exec(`CREATE TABLE IF NOT EXISTS "_manifest" (run_id TEXT PRIMARY KEY, manifest TEXT)`);
    this.#db = db;
  }

  public async beginObject(schema: ObjectSchema, opts: BeginOptions = {}): Promise<ObjectSink> {
    const db = this.#conn;
    const stage = quoteIdent(stageName(schema.object));
    const cols = schema.fields.map((f) => `${quoteIdent(f.name)} TEXT${f.name === rowKey(schema) ? ' PRIMARY KEY' : ''}`);
    if (opts.afterPage === undefined) db.exec(`DROP TABLE IF EXISTS ${stage}`);
    db.exec(`CREATE TABLE IF NOT EXISTS ${stage} ("_page" INTEGER NOT NULL, ${cols.join(', ')})`);
    if (opts.afterPage !== undefined) db.prepare(`DELETE FROM ${stage} WHERE "_page" > ?`).run(opts.afterPage);
    return new SqliteSink(db, schema, this.ctx, opts.afterPage ?? 0);
  }

  public async writeMetaTable(name: MetaTable, columns: string[], rows: Cell[][]): Promise<void> {
    const db = this.#conn;
    db.transaction(() => {
      db.exec(`DROP VIEW IF EXISTS "${FILE_RECORDS_VIEW}"`);
      db.exec(`DROP TABLE IF EXISTS ${quoteIdent(name)}`);
      db.exec(`CREATE TABLE ${quoteIdent(name)} (${columns.map((c) => `${quoteIdent(c)} TEXT`).join(', ')})`);
      const ins = db.prepare(`INSERT INTO ${quoteIdent(name)} VALUES (${columns.map(() => '?').join(', ')})`);
      for (const r of rows) ins.run(...r);
    })();
  }

  #tableExists(name: string): boolean {
    return this.#conn.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !== undefined;
  }

  public async hasTable(object: string): Promise<boolean> {
    return this.#tableExists(object);
  }

  public async hasStage(object: string): Promise<boolean> {
    return this.#tableExists(stageName(object));
  }

  public async writeObjectStatus(input: ObjectStatusInput): Promise<string[]> {
    const db = this.#conn;
    const pruned: string[] = [];
    db.transaction(() => {
      db.exec(OBJECTS_DDL);
      const count = (o: string) =>
        this.#tableExists(o) ? (db.prepare(`SELECT count(*) AS n FROM ${quoteIdent(o)}`).get() as { n: number }).n : null;
      const upsert = db.prepare(`INSERT INTO "_objects" (object, status_last_run, last_run_id, last_success_run_id, last_success_at, rows, error)
        VALUES (@object, @status, @runId, @successRun, @successAt, @rows, @error)
        ON CONFLICT(object) DO UPDATE SET status_last_run = excluded.status_last_run, last_run_id = excluded.last_run_id,
          last_success_run_id = coalesce(excluded.last_success_run_id, last_success_run_id),
          last_success_at = coalesce(excluded.last_success_at, last_success_at), rows = excluded.rows, error = excluded.error`);
      const inRun = new Set<string>();
      for (const e of input.entries) {
        inRun.add(e.object);
        const done = e.status === 'done';
        upsert.run({
          object: e.object,
          status: e.status,
          runId: input.runId,
          successRun: done ? input.runId : null,
          successAt: done ? input.finishedAt : null,
          rows: done ? e.rows : count(e.object),
          error: e.error,
        });
      }
      const known = db.prepare(`SELECT object FROM "_objects"`).all() as Array<{ object: string }>;
      for (const { object } of known) {
        if (inRun.has(object)) continue;
        if (input.prune) {
          if (this.#tableExists(object)) pruned.push(object);
          db.exec(`DROP TABLE IF EXISTS ${quoteIdent(object)}`);
          db.prepare(`DELETE FROM "_objects" WHERE object = ?`).run(object);
        } else {
          db.prepare(`UPDATE "_objects" SET status_last_run = 'not_selected', last_run_id = ?, rows = ? WHERE object = ?`).run(input.runId, count(object), object);
        }
      }
    })();
    return pruned;
  }

  /** Drop leftover staging tables, except those a resumable run still needs. */
  #dropStages(keep: Set<string>): void {
    const db = this.#conn;
    const rows = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>).filter(
      (t) => t.name.startsWith('_stage_') || t.name.startsWith('_new_'),
    );
    for (const { name } of rows) {
      if (name.startsWith('_stage_') && keep.has(name.slice('_stage_'.length))) continue;
      db.exec(`DROP TABLE IF EXISTS ${quoteIdent(name)}`);
    }
  }

  public async close(input: FinalizeInput): Promise<string[]> {
    const db = this.#conn;
    this.#dropStages(new Set(input.resumable ? (input.keepStages ?? []) : []));
    const r = input.run;
    db.prepare(`INSERT OR REPLACE INTO "_runs" VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      r.runId, r.startedAt, r.finishedAt, r.status, r.orgId, r.username, r.toolVersion, r.objects, r.rows,
    );
    db.prepare(`INSERT OR REPLACE INTO "_manifest" VALUES (?, ?)`).run(r.runId, JSON.stringify(input.manifest));
    db.exec(`DROP VIEW IF EXISTS "${FILE_RECORDS_VIEW}"`);
    if (this.#tableExists('_files')) db.exec(fileRecordsViewSql(this.#tableExists('_file_links')));
    db.pragma('wal_checkpoint(TRUNCATE)');
    // WAL speeds up the export, but a finished backup should be one self-contained file: in WAL mode
    // every later reader would create -wal/-shm side files next to it.
    db.pragma('journal_mode = DELETE');
    db.close();
    this.#db = undefined;
    const outputs = [this.outputPath];
    if (input.filesDir && this.ctx.password) {
      const filesZip = path.join(this.ctx.outDir, `${this.ctx.baseName}-files.zip`);
      await writeZip(filesZip, [{ name: 'files', dir: input.filesDir }], this.ctx.password);
      await rm(input.filesDir, { recursive: true, force: true });
      outputs.push(filesZip);
    }
    return outputs;
  }

  public async dispose(): Promise<void> {
    this.#db?.close();
    this.#db = undefined;
  }
}

export const sqliteFactory: WriterFactory = {
  id: 'sqlite',
  label: 'SQLite',
  description: 'Single SQLite file, one table per object. Re-runs replace tables in place. Optional SQLCipher encryption.',
  capabilities: { typed: true, inPlace: true, encryption: true },
  optionsSchema: { type: 'object', properties: {} },
  create: (ctx) => new SqliteWriter(ctx),
};
