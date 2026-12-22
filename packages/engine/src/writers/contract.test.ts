import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RecordBatch } from '../query/source.js';
import { describe as d, f } from '../test/fixtures/global.js';
import {
  type Table,
  duckTables,
  has7z,
  readCsvZipTable,
  readDuckTable,
  readSqliteTable,
  readZip,
  sqliteTables,
} from '../test/read-output.js';
import { WRITERS } from './registry.js';
import type { ColumnMode, RunRecord, Writer, WriterContext, WriterId } from './types.js';

const SCHEMA = d('Account', [
  f('Id', 'id'),
  f('Name'),
  f('Amount', 'currency', { precision: 18, scale: 2 }),
  f('Employees', 'int'),
  f('Active', 'boolean'),
  f('Founded', 'date'),
  f('LastSeen', 'datetime'),
  f('Ratio', 'double'),
]);
const schema = { object: 'Account', fields: SCHEMA.fields };
const COLS = SCHEMA.fields.map((x) => x.name);

const row = (n: number, name = `Acme ${n}`) => [
  `001${String(n).padStart(15, '0')}`,
  name,
  '1234.5',
  String(n * 10),
  n % 2 ? 'true' : 'false',
  '2020-02-29',
  '2024-01-02T03:04:05.000Z',
  '0.25',
];
const page = (...ns: number[]): RecordBatch => ({ columns: COLS, rows: ns.map((n) => row(n)) });
const run = (rows: number, id = 'run-1'): RunRecord => ({
  runId: id,
  startedAt: '2026-01-01T00:00:00Z',
  finishedAt: '2026-01-01T00:01:00Z',
  status: 'complete',
  orgId: '00D000000000000AAA',
  username: 'user@example.com',
  toolVersion: '0.0.0-test',
  objects: 1,
  rows,
});

let outDir: string;
beforeEach(async () => {
  outDir = await mkdtemp(path.join(tmpdir(), 'sfx-writer-'));
});
afterEach(async () => {
  await rm(outDir, { recursive: true, force: true });
});

function ctx(mode: ColumnMode = 'typed', password?: string): WriterContext {
  return { outDir, baseName: 'test-export', workDir: path.join(outDir, '.sf-exfil'), columnMode: mode, ...(password ? { password } : {}) };
}

async function readTable(w: Writer, id: WriterId, table: string, password?: string): Promise<Table> {
  if (id === 'csv-zip') return readCsvZipTable(w.outputPath, table, password);
  if (id === 'sqlite') return readSqliteTable(w.outputPath, table, password);
  return readDuckTable(w.outputPath, table, password);
}

const ids = Object.keys(WRITERS) as WriterId[];

describe.each(ids)('writer contract: %s', (id) => {
  const factory = WRITERS[id];

  it('writes pages and commits a table with every row', async () => {
    const w = factory.create(ctx());
    await w.open();
    const sink = await w.beginObject(schema);
    expect(await sink.writePage(page(1, 2))).toBe(1);
    expect(await sink.writePage(page(3))).toBe(2);
    expect(await sink.commit()).toEqual({ rows: 3 });
    await w.writeMetaTable('_relationships', ['child_object', 'field', 'parent_object'], [['Account', 'OwnerId', 'User']]);
    const outputs = await w.close({ manifest: { hello: 'world' }, run: run(3) });
    expect(outputs).toEqual([w.outputPath]);

    const t = await readTable(w, id, 'Account');
    expect(t.rows).toHaveLength(3);
    expect(t.columns.map((c) => c.name)).toEqual(COLS);
    const rel = await readTable(w, id, '_relationships');
    expect(rel.rows[0]).toMatchObject({ child_object: 'Account', parent_object: 'User' });
     if (id === 'sqlite') {
      // A finished backup is one file: WAL mode would make every reader create -wal/-shm files.
      expect((await readFile(w.outputPath)).subarray(18, 20)).toEqual(Buffer.from([1, 1]));
    }
  });

  it('reorders columns to the schema and preserves nulls and awkward text', async () => {
    const w = factory.create(ctx('text'));
    await w.open();
    const sink = await w.beginObject(schema);
    const awkward = 'quote " comma , newline \n unicode ✓';
    const reversed = [...COLS].reverse();
    const r = row(1, awkward);
    r[3] = null as unknown as string;
    await sink.writePage({ columns: reversed, rows: [[...r].reverse()] });
    await sink.commit();
    await w.close({ manifest: {}, run: run(1) });
    const t = await readTable(w, id, 'Account');
    expect(t.rows[0]?.['Name']).toBe(awkward);
    expect(t.rows[0]?.['Employees']).toBeNull();
    expect(t.rows[0]?.['Id']).toBe(row(1)[0]);
  });

  it('resumes after a crash: keeps journalled pages, drops later ones, no duplicates', async () => {
    const w1 = factory.create(ctx());
    await w1.open();
    const s1 = await w1.beginObject(schema);
    await s1.writePage(page(1, 2)); // page 1 — journalled
    await s1.writePage(page(3, 4)); // page 2 — written but NOT journalled (crash before journal update)
    await w1.dispose();

    const w2 = factory.create(ctx());
    await w2.open();
    const s2 = await w2.beginObject(schema, { afterPage: 1, rowsSoFar: 2 });
    expect(await s2.writePage(page(3, 4))).toBe(2);
    expect(await s2.writePage(page(5))).toBe(3);
    expect(await s2.commit()).toEqual({ rows: 5 });
    await w2.close({ manifest: {}, run: run(5) });
    const t = await readTable(w2, id, 'Account');
    expect(t.rows.map((r) => r['Id'])).toEqual([1, 2, 3, 4, 5].map((n) => row(n)[0]));
  });

  it('release keeps staged pages so a later begin continues them; close cleans up leftovers', async () => {
    const w = factory.create(ctx());
    await w.open();
    expect(await w.hasTable('Account')).toBe(false);
    expect(await w.hasStage('Account')).toBe(false);
    const s1 = await w.beginObject(schema);
    await s1.writePage(page(1, 2));
    await s1.release(); // the object failed partway
    expect(await w.hasStage('Account')).toBe(true);
    const s2 = await w.beginObject(schema, { afterPage: 1, rowsSoFar: 2 });
    await s2.writePage(page(3));
    expect(await s2.commit()).toEqual({ rows: 3 });
    expect(await w.hasTable('Account')).toBe(true);
    expect(await w.hasStage('Account')).toBe(false);
    // A failed object of a partial run keeps its staging; anything else staged is removed.
    const kept = await w.beginObject({ object: 'Contact', fields: [f('Id', 'id')] });
    await kept.writePage({ columns: ['Id'], rows: [['003000000000000001']] });
    await kept.release();
    const stray = await w.beginObject({ object: 'Lead', fields: [f('Id', 'id')] });
    await stray.writePage({ columns: ['Id'], rows: [['00Q000000000000001']] });
    await stray.release();
    await w.writeObjectStatus({
      runId: 'run-1',
      finishedAt: '2026-01-01T00:01:00Z',
      entries: [
        { object: 'Account', status: 'done', rows: 3, error: null },
        { object: 'Contact', status: 'failed', rows: null, error: 'boom' },
      ],
      prune: false,
    });
    await w.close({ manifest: {}, run: run(3), resumable: true, keepStages: ['Contact'] });
    const objects = await readTable(w, id, '_objects');
    expect(objects.rows.find((r) => r['object'] === 'Contact')).toMatchObject({ status_last_run: 'failed', error: 'boom' });
    expect(String(objects.rows.find((r) => r['object'] === 'Account')?.['last_success_run_id'])).toBe('run-1');

    const again = factory.create(ctx());
    await again.open();
    expect(await again.hasStage('Lead')).toBe(false);
    expect(await again.hasStage('Contact')).toBe(true);
    await again.dispose();
  });

  it('keeps rows that share an Id when the schema has no row key', async () => {
    const w = factory.create(ctx());
    await w.open();
    // Setup objects like ApexPageInfo give every row the placeholder Id 000000000000000AAA.
    const s = await w.beginObject({ ...schema, key: null });
    const placeholder = (n: number) => ['000000000000000AAA', ...row(n).slice(1)];
    await s.writePage({ columns: COLS, rows: [placeholder(1), placeholder(2)] });
    await s.writePage({ columns: COLS, rows: [placeholder(3)] });
    expect(await s.commit()).toEqual({ rows: 3 });
    await w.close({ manifest: {}, run: run(3) });
    const t = await readTable(w, id, 'Account');
    expect(t.rows.map((r) => r['Name']).sort()).toEqual(['Acme 1', 'Acme 2', 'Acme 3']);
  });

  it('abort discards staged data and leaves previous output intact', async () => {
    const w = factory.create(ctx());
    await w.open();
    const s = await w.beginObject(schema);
    await s.writePage(page(1));
    await s.commit();
    const s2 = await w.beginObject({ object: 'Contact', fields: [f('Id', 'id')] });
    await s2.writePage({ columns: ['Id'], rows: [['003000000000000001']] });
    await s2.abort();
    await w.close({ manifest: {}, run: run(1) });
    expect((await readTable(w, id, 'Account')).rows).toHaveLength(1);
    await expect(readTable(w, id, 'Contact')).rejects.toThrow();
  });

  if (factory.capabilities.inPlace) {
    it('re-runs update the same file in place and record run history', async () => {
      for (const [runId, ns] of [['run-1', [1, 2, 3]], ['run-2', [2, 3, 4, 5]]] as const) {
        const w = factory.create(ctx());
        await w.open();
        const s = await w.beginObject(schema);
        await s.writePage(page(...ns));
        await s.commit();
        await w.close({ manifest: { runId }, run: run(ns.length, runId) });
      }
      const w = factory.create(ctx());
      const t = await readTable(w, id, 'Account');
      expect(t.rows.map((r) => r['Id'])).toEqual([2, 3, 4, 5].map((n) => row(n)[0]));
      const runs = await readTable(w, id, '_runs');
      expect(runs.rows.map((r) => r['run_id'])).toEqual(['run-1', 'run-2']);
      const tables = id === 'sqlite' ? sqliteTables(w.outputPath) : await duckTables(w.outputPath);
      expect(tables.filter((n) => n.startsWith('_stage_') || n.startsWith('_new_'))).toEqual([]);
    });
  }

  if (factory.capabilities.typed) {
    it('typed mode maps Salesforce types to column types', async () => {
      const w = factory.create(ctx('typed'));
      await w.open();
      const s = await w.beginObject(schema);
      await s.writePage(page(1));
      await s.commit();
      await w.close({ manifest: {}, run: run(1) });
      const t = await readTable(w, id, 'Account');
      const types = Object.fromEntries(t.columns.map((c) => [c.name, c.type]));
      const r = t.rows[0] ?? {};
      if (id === 'duckdb') {
        expect(types).toMatchObject({ Id: 'VARCHAR', Amount: 'DECIMAL(18,2)', Employees: 'BIGINT', Active: 'BOOLEAN', Founded: 'DATE', LastSeen: 'TIMESTAMP', Ratio: 'DOUBLE' });
        expect(r['Active']).toBe(true);
        expect(r['Employees']).toBe(10n);
      } else {
        expect(types).toMatchObject({ Id: 'TEXT', Amount: 'NUMERIC', Employees: 'INTEGER', Active: 'INTEGER', Founded: 'TEXT', Ratio: 'REAL' });
        expect(r['Active']).toBe(1);
        expect(r['Employees']).toBe(10);
        expect(r['Amount']).toBe(1234.5);
      }
    });

    it('text mode stores everything as text', async () => {
      const w = factory.create(ctx('text'));
      await w.open();
      const s = await w.beginObject(schema);
      await s.writePage(page(1));
      await s.commit();
      await w.close({ manifest: {}, run: run(1) });
      const t = await readTable(w, id, 'Account');
      for (const c of t.columns) expect(['VARCHAR', 'TEXT']).toContain(c.type);
      expect(t.rows[0]?.['Amount']).toBe('1234.5');
    });
  }

  it('bundles downloaded files (encrypted outputs never leave plaintext files)', async () => {
    const filesDir = path.join(outDir, 'files');
    await mkdir(path.join(filesDir, '069000000000001AAA'), { recursive: true });
    await writeFile(path.join(filesDir, '069000000000001AAA', '068000000000001AAA_report.pdf'), 'PDFDATA');
    const pw = 'correct horse';
    const encrypted = factory.capabilities.encryption && (id !== 'csv-zip' || has7z());
    const w = factory.create(ctx('typed', encrypted ? pw : undefined));
    await w.open();
    const s = await w.beginObject(schema);
    await s.writePage(page(1));
    await s.commit();
    const outputs = await w.close({ manifest: {}, run: run(1), filesDir });
    if (id === 'csv-zip' && !encrypted) {
      const entries = await readZip(w.outputPath);
      expect(entries.get('files/069000000000001AAA/068000000000001AAA_report.pdf')?.toString()).toBe('PDFDATA');
      expect(entries.has('manifest.json')).toBe(true);
    }
    if (encrypted && id !== 'csv-zip') {
      expect(outputs).toHaveLength(2);
      await expect(readdir(filesDir)).rejects.toThrow();
    }
    if (encrypted) {
      const raw = await readFile(w.outputPath);
      expect(raw.includes(Buffer.from('Acme 1'))).toBe(false);
      expect((await readTable(w, id, 'Account', pw)).rows).toHaveLength(1);
      await expect(readTable(w, id, 'Account', 'wrong password')).rejects.toThrow();
    }
  });
});
