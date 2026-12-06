import { mkdir, rm } from 'node:fs/promises';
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
    await this.conn.run(`DROP TABLE IF EXISTS ${quoteIdent(stageName(this.schema.object))}`);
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

  public async close(input: FinalizeInput): Promise<string[]> {
    const c = this.#main;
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
