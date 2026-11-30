import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';
import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';
import yauzl from 'yauzl';
import { parse } from 'csv-parse/sync';
import { applySqliteKey } from '../writers/sqlite.js';

const require = createRequire(import.meta.url);

export type Table = { columns: Array<{ name: string; type: string }>; rows: Array<Record<string, unknown>> };

/** Read every entry of an unencrypted zip into memory (test helper only). */
export function readZip(file: string): Promise<Map<string, Buffer>> {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true }, (err, zip) => {
      if (err || !zip) return reject(err ?? new Error('cannot open zip'));
      const out = new Map<string, Buffer>();
      zip.on('error', reject);
      zip.on('end', () => resolve(out));
      zip.on('entry', (entry: yauzl.Entry) => {
        if (entry.fileName.endsWith('/')) return zip.readEntry();
        zip.openReadStream(entry, (e, stream) => {
          if (e || !stream) return reject(e ?? new Error('cannot read entry'));
          const chunks: Buffer[] = [];
          stream.on('data', (c: Buffer) => chunks.push(c));
          stream.on('error', reject);
          stream.on('end', () => {
            out.set(entry.fileName, Buffer.concat(chunks));
            zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
  });
}

export function has7z(): boolean {
  return spawnSync('7z', ['i'], { stdio: 'ignore' }).status === 0;
}

/** Extract an AES zip with 7-Zip into a temp dir and return the dir. */
export function extract7z(file: string, password: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'sfx-7z-'));
  execFileSync('7z', ['x', `-p${password}`, `-o${dir}`, '-y', file], { stdio: 'ignore' });
  return dir;
}

export function csvTable(buf: Buffer): Table {
  const rows = parse(buf, { columns: true }) as Array<Record<string, string>>;
  const header = (parse(buf, { to_line: 1 }) as string[][])[0] ?? [];
  return { columns: header.map((name) => ({ name, type: 'TEXT' })), rows: rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v === '' ? null : v]))) };
}

export async function readCsvZipTable(file: string, table: string, password?: string): Promise<Table> {
  if (password) {
    const dir = extract7z(file, password);
    return csvTable(await readFile(path.join(dir, `${table}.csv`)));
  }
  const entries = await readZip(file);
  const buf = entries.get(`${table}.csv`);
  if (!buf) throw new Error(`no ${table}.csv in zip`);
  return csvTable(buf);
}

export function readSqliteTable(file: string, table: string, password?: string): Table {
  const Database = require('better-sqlite3-multiple-ciphers') as typeof BetterSqlite3;
  const db = new Database(file, { readonly: true });
  try {
    if (password) applySqliteKey(db, password);
    const columns = (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string; type: string }>).map((c) => ({ name: c.name, type: c.type }));
    const rows = db.prepare(`SELECT * FROM "${table}" ORDER BY 1`).all() as Array<Record<string, unknown>>;
    return { columns, rows };
  } finally {
    db.close();
  }
}

export function sqliteTables(file: string, password?: string): string[] {
  const Database = require('better-sqlite3-multiple-ciphers') as typeof BetterSqlite3;
  const db = new Database(file, { readonly: true });
  try {
    if (password) applySqliteKey(db, password);
    return (db.prepare(`SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`).all() as Array<{ name: string }>).map((r) => r.name);
  } finally {
    db.close();
  }
}

export async function readDuckTable(file: string, table: string, password?: string): Promise<Table> {
  const inst = await DuckDBInstance.create(':memory:');
  const c = await inst.connect();
  try {
    const key = password ? `, ENCRYPTION_KEY '${password}'` : '';
    await c.run(`ATTACH '${file}' AS t (READ_ONLY${key})`);
    const cols = await c.runAndReadAll(`SELECT column_name, data_type FROM duckdb_columns() WHERE database_name='t' AND table_name='${table}' ORDER BY column_index`);
    const columns = cols.getRows().map((r) => ({ name: String(r[0]), type: String(r[1]) }));
    const res = await c.runAndReadAll(`SELECT * FROM t."${table}" ORDER BY 1`);
    const rows = res.getRowObjectsJS() as Array<Record<string, unknown>>;
    return { columns, rows };
  } finally {
    c.closeSync();
    inst.closeSync();
  }
}

export async function duckTables(file: string, password?: string): Promise<string[]> {
  const inst = await DuckDBInstance.create(':memory:');
  const c = await inst.connect();
  try {
    const key = password ? `, ENCRYPTION_KEY '${password}'` : '';
    await c.run(`ATTACH '${file}' AS t (READ_ONLY${key})`);
    const r = await c.runAndReadAll(`SELECT table_name FROM duckdb_tables() WHERE database_name='t' ORDER BY 1`);
    return r.getRows().map((x) => String(x[0]));
  } finally {
    c.closeSync();
    inst.closeSync();
  }
}
