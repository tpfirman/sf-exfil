import { mkdir, rm } from 'node:fs/promises';
import { FILE_RECORDS_VIEW, fileRecordsViewSql } from './file-views.js';
import path from 'node:path';
import { makePrivate, PRIVATE_DIR } from '../util/private-fs.js';
import type { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';
import { createLockedInstance, loadCrypto, lockConfiguration, setTempDirectory } from './duckdb-instance.js';
import type { Cell, RecordBatch } from '../query/source.js';
import { duckdb, logicalType, quoteIdent, quoteLiteral } from './type-mapper.js';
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
import { Mutex } from '../util/mutex.js';

const CATALOG = 'exfil';
const stageName = (o: string) => `_stage_${o}`;
const newName = (o: string) => `_new_${o}`;

async function useCatalog(conn: DuckDBConnection): Promise<void> {
  await conn.run(`USE ${CATALOG}`);
}

class DuckSink implements ObjectSink {
  #seq: number;
  #rowSeq = 0;

  public constructor(
    private readonly conn: DuckDBConnection,
    private readonly schema: ObjectSchema,
    private readonly ctx: WriterContext,
    startSeq: number,
    private readonly ddl: Mutex,
  ) {
    this.#seq = startSeq;
  }

  /** Continue the row sequence after resumed rows so dedupe keeps the newest copy. */
  public async resumeSeq(): Promise<void> {
    const r = await this.conn.runAndReadAll(`SELECT coalesce(max("_seq"), 0)::BIGINT FROM ${quoteIdent(stageName(this.schema.object))}`);
    this.#rowSeq = Number(r.getRows()[0]?.[0] ?? 0);
  }

  public async writePage(batch: RecordBatch): Promise<number> {
    const map = columnMapper(this.schema, batch.columns);
    const seq = ++this.#seq;
    const appender = await this.conn.createAppender(stageName(this.schema.object), 'main', CATALOG);
    try {
      for (const raw of batch.rows) {
        const row = map(raw);
        appender.appendInteger(seq);
        appender.appendBigInt(BigInt(++this.#rowSeq));
        for (const v of row) {
          if (v === null) appender.appendNull();
          else appender.appendVarchar(v);
        }
        appender.endRow();
      }
      appender.flushSync();
    } finally {
      appender.closeSync();
    }
    return seq;
  }

  public async commit(): Promise<{ rows: number }> {
    const o = this.schema.object;
    const defs = this.schema.fields.map((f) => `${quoteIdent(f.name)} ${duckdb.type(logicalType(f, this.ctx.columnMode))}`);
    const casts = this.schema.fields.map((f) => duckdb.cast(f.name, logicalType(f, this.ctx.columnMode)));
    const stage = quoteIdent(stageName(o));
    await this.ddl.run(async () => {
      await this.conn.run('BEGIN TRANSACTION');
      try {
        await this.conn.run(`DROP TABLE IF EXISTS ${quoteIdent(newName(o))}`);
        await this.conn.run(`CREATE TABLE ${quoteIdent(newName(o))} (${defs.join(', ')})`);
        // Deduplicate by the row key, keeping the most recently written copy (pages can be replayed on
        // resume). Objects without a unique key are copied as they are.
        const key = rowKey(this.schema);
        await this.conn.run(
          `INSERT INTO ${quoteIdent(newName(o))} SELECT ${casts.join(', ')} FROM ${stage}` +
            (key ? ` QUALIFY row_number() OVER (PARTITION BY ${quoteIdent(key)} ORDER BY "_page" DESC, "_seq" DESC) = 1` : ''),
        );
        await this.conn.run(`DROP TABLE IF EXISTS ${quoteIdent(o)}`);
        await this.conn.run(`ALTER TABLE ${quoteIdent(newName(o))} RENAME TO ${quoteIdent(o)}`);
        await this.conn.run(`DROP TABLE ${stage}`);
        await this.conn.run('COMMIT');
      } catch (e) {
        await this.conn.run('ROLLBACK').catch(() => {});
        throw e;
      }
    });
    const r = await this.conn.runAndReadAll(`SELECT count(*)::BIGINT AS n FROM ${quoteIdent(o)}`);
    this.conn.closeSync();
    return { rows: Number(r.getRows()[0]?.[0] ?? 0) };
  }

  public async abort(): Promise<void> {
    await this.ddl.run(() => this.conn.run(`DROP TABLE IF EXISTS ${quoteIdent(stageName(this.schema.object))}`));
    this.conn.closeSync();
  }

  public async release(): Promise<void> {
    this.conn.closeSync();
  }
}

export class DuckDbWriter implements Writer {
  public readonly id = 'duckdb' as const;
  public readonly outputPath: string;
  #instance: DuckDBInstance | undefined;
  #conn: DuckDBConnection | undefined;
  readonly #ddl = new Mutex();

  public constructor(private readonly ctx: WriterContext) {
    this.outputPath = path.join(ctx.outDir, `${ctx.baseName}.duckdb`);
  }

  async #connect(): Promise<DuckDBConnection> {
    if (!this.#instance) throw new Error('DuckDB writer is not open');
    const c = await this.#instance.connect();
    await useCatalog(c);
    return c;
  }

  get #main(): DuckDBConnection {
    if (!this.#conn) throw new Error('DuckDB writer is not open');
    return this.#conn;
  }

  public async open(): Promise<void> {
    await mkdir(this.ctx.outDir, { recursive: true, mode: PRIVATE_DIR });
    // Updated in place: an older run may have left the file readable by others.
    await makePrivate(this.outputPath);
    this.#instance = await createLockedInstance();
    const c = await this.#instance.connect();
    // Before ATTACH, so a missing extension fails here rather than after data has been exported.
    if (this.ctx.password) await loadCrypto(c);
    const key = this.ctx.password ? ` (ENCRYPTION_KEY ${quoteLiteral(this.ctx.password)})` : '';
    await c.run(`ATTACH ${quoteLiteral(this.outputPath)} AS ${CATALOG}${key}`);
    await setTempDirectory(c, path.join(this.ctx.workDir, 'duckdb-tmp'));
    await lockConfiguration(c);
    await useCatalog(c);
    await c.run(`CREATE TABLE IF NOT EXISTS "_runs" (
      run_id VARCHAR PRIMARY KEY, started_at TIMESTAMP, finished_at TIMESTAMP, status VARCHAR,
      org_id VARCHAR, username VARCHAR, tool_version VARCHAR, objects INTEGER, "rows" BIGINT)`);
    await c.run(`CREATE TABLE IF NOT EXISTS "_manifest" (run_id VARCHAR PRIMARY KEY, manifest JSON)`);
    this.#conn = c;
  }

  public async beginObject(schema: ObjectSchema, opts: BeginOptions = {}): Promise<ObjectSink> {
    const conn = await this.#connect();
    const stage = quoteIdent(stageName(schema.object));
    const cols = schema.fields.map((f) => `${quoteIdent(f.name)} VARCHAR`);
    await this.#ddl.run(async () => {
      if (opts.afterPage === undefined) await conn.run(`DROP TABLE IF EXISTS ${stage}`);
      await conn.run(`CREATE TABLE IF NOT EXISTS ${stage} ("_page" INTEGER NOT NULL, "_seq" BIGINT NOT NULL, ${cols.join(', ')})`);
      if (opts.afterPage !== undefined) await conn.run(`DELETE FROM ${stage} WHERE "_page" > ${Math.trunc(opts.afterPage)}`);
    });
    const sink = new DuckSink(conn, schema, this.ctx, opts.afterPage ?? 0, this.#ddl);
    if (opts.afterPage !== undefined) await sink.resumeSeq();
    return sink;
  }

  public async writeMetaTable(name: MetaTable, columns: string[], rows: Cell[][]): Promise<void> {
    const c = this.#main;
    await c.run(`DROP VIEW IF EXISTS "${FILE_RECORDS_VIEW}"`);
    await c.run(`CREATE OR REPLACE TABLE ${quoteIdent(name)} (${columns.map((n) => `${quoteIdent(n)} VARCHAR`).join(', ')})`);
    const appender = await c.createAppender(name, 'main', CATALOG);
    try {
      for (const r of rows) {
        for (const v of r) {
          if (v === null) appender.appendNull();
          else appender.appendVarchar(v);
        }
        appender.endRow();
      }
      appender.flushSync();
    } finally {
      appender.closeSync();
    }
  }

  async #tables(): Promise<string[]> {
    const r = await this.#main.runAndReadAll(
      `SELECT table_name FROM duckdb_tables() WHERE database_name = ${quoteLiteral(CATALOG)} AND schema_name = 'main'`,
    );
    return r.getRows().map((x) => String(x[0]));
  }

  public async hasTable(object: string): Promise<boolean> {
    return (await this.#tables()).includes(object);
  }

  public async hasStage(object: string): Promise<boolean> {
    return (await this.#tables()).includes(stageName(object));
  }

  public async writeObjectStatus(input: ObjectStatusInput): Promise<string[]> {
    const c = this.#main;
    const pruned: string[] = [];
    await this.#ddl.run(async () => {
      await c.run(`CREATE TABLE IF NOT EXISTS "_objects" (
        object VARCHAR PRIMARY KEY, status_last_run VARCHAR, last_run_id VARCHAR, last_success_run_id VARCHAR,
        last_success_at TIMESTAMP, "rows" BIGINT, error VARCHAR)`);
      const tables = new Set(await this.#tables());
      const count = async (o: string): Promise<number | null> => {
        if (!tables.has(o)) return null;
        const r = await c.runAndReadAll(`SELECT count(*)::BIGINT FROM ${quoteIdent(o)}`);
        return Number(r.getRows()[0]?.[0] ?? 0);
      };
      const prev = new Map<string, { run: string | null; at: string | null }>();
      const existing = await c.runAndReadAll(`SELECT object, last_success_run_id, CAST(last_success_at AS VARCHAR) FROM "_objects"`);
      for (const [o, run, at] of existing.getRows()) prev.set(String(o), { run: run === null ? null : String(run), at: at === null ? null : String(at) });

      const put = async (object: string, status: string, rows: number | null, error: string | null, success: { run: string | null; at: string | null }) => {
        const p = await c.prepare(`INSERT OR REPLACE INTO "_objects" VALUES ($1, $2, $3, $4, $5::TIMESTAMP, $6, $7)`);
        p.bindVarchar(1, object);
        p.bindVarchar(2, status);
        p.bindVarchar(3, input.runId);
        if (success.run === null) p.bindNull(4);
        else p.bindVarchar(4, success.run);
        if (success.at === null) p.bindNull(5);
        else p.bindVarchar(5, success.at);
        if (rows === null) p.bindNull(6);
        else p.bindBigInt(6, BigInt(rows));
        if (error === null) p.bindNull(7);
        else p.bindVarchar(7, error);
        await p.run();
      };
      const inRun = new Set<string>();
      for (const e of input.entries) {
        inRun.add(e.object);
        const done = e.status === 'done';
        const success = done ? { run: input.runId, at: input.finishedAt } : (prev.get(e.object) ?? { run: null, at: null });
        await put(e.object, e.status, done ? e.rows : await count(e.object), e.error, success);
      }
      for (const [object, success] of prev) {
        if (inRun.has(object)) continue;
        if (input.prune) {
          if (tables.has(object)) pruned.push(object);
          await c.run(`DROP TABLE IF EXISTS ${quoteIdent(object)}`);
          const d = await c.prepare(`DELETE FROM "_objects" WHERE object = $1`);
          d.bindVarchar(1, object);
          await d.run();
        } else {
          await put(object, 'not_selected', await count(object), null, success);
        }
      }
    });
    return pruned;
  }

  public async close(input: FinalizeInput): Promise<string[]> {
    const c = this.#main;
    // Leftover staging, except what a resumable (partial) run still needs.
    const keep = new Set(input.resumable ? (input.keepStages ?? []).map(stageName) : []);
    await this.#ddl.run(async () => {
      for (const t of await this.#tables()) {
        if ((t.startsWith('_stage_') || t.startsWith('_new_')) && !keep.has(t)) await c.run(`DROP TABLE IF EXISTS ${quoteIdent(t)}`);
      }
    });
    const r = input.run;
    const prep = await c.prepare(`INSERT OR REPLACE INTO "_runs" VALUES ($1, $2::TIMESTAMP, $3::TIMESTAMP, $4, $5, $6, $7, $8, $9)`);
    prep.bindVarchar(1, r.runId);
    prep.bindVarchar(2, r.startedAt);
    prep.bindVarchar(3, r.finishedAt);
    prep.bindVarchar(4, r.status);
    prep.bindVarchar(5, r.orgId);
    prep.bindVarchar(6, r.username);
    prep.bindVarchar(7, r.toolVersion);
    prep.bindInteger(8, r.objects);
    prep.bindBigInt(9, BigInt(r.rows));
    await prep.run();
    const m = await c.prepare(`INSERT OR REPLACE INTO "_manifest" VALUES ($1, $2::JSON)`);
    m.bindVarchar(1, r.runId);
    m.bindVarchar(2, JSON.stringify(input.manifest));
    await m.run();
    const tables = await this.#tables();
    await c.run(`DROP VIEW IF EXISTS "${FILE_RECORDS_VIEW}"`);
    if (tables.includes('_files')) await c.run(fileRecordsViewSql(tables.includes('_file_links')));
    await c.run('CHECKPOINT');
    await this.dispose();
    await makePrivate(`${this.outputPath}.wal`);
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
    if (this.#conn) {
      await this.#conn.run(`USE memory`).catch(() => {});
      await this.#conn.run(`DETACH ${CATALOG}`).catch(() => {});
      this.#conn.closeSync();
    }
    this.#instance?.closeSync();
    this.#conn = undefined;
    this.#instance = undefined;
  }
}

export const duckdbFactory: WriterFactory = {
  id: 'duckdb',
  label: 'DuckDB',
  description: 'Single DuckDB file with typed columns, one table per object. Re-runs replace tables in place. Optional encryption.',
  capabilities: { typed: true, inPlace: true, encryption: true },
  optionsSchema: { type: 'object', properties: {} },
  create: (ctx) => new DuckDbWriter(ctx),
};
