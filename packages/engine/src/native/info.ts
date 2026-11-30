import { createRequire } from 'node:module';
import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';

export type NativeModuleInfo = {
  name: string;
  ok: boolean;
  version?: string;
  /** Error class name only (diagnostics must not leak paths). */
  error?: string;
};

const require = createRequire(import.meta.url);

/** Load each native dependency and report its engine version. Used by `sf exfil diag`. */
export async function nativeModuleInfo(): Promise<NativeModuleInfo[]> {
  const out: NativeModuleInfo[] = [];

  try {
    const Database = require('better-sqlite3-multiple-ciphers') as typeof BetterSqlite3;
    const db = new Database(':memory:');
    const row = db.prepare('select sqlite_version() as v').get() as { v: string };
    const cipher = db.pragma('cipher', { simple: true }) as string;
    db.close();
    out.push({ name: 'sqlite', ok: true, version: `${row.v} (cipher: ${cipher})` });
  } catch (e) {
    out.push({ name: 'sqlite', ok: false, error: (e as Error).name });
  }

  try {
    const { DuckDBInstance } = await import('@duckdb/node-api');
    const instance = await DuckDBInstance.create(':memory:');
    const conn = await instance.connect();
    const reader = await conn.runAndReadAll('select version() as v');
    const v = String(reader.getRowObjects()[0]?.['v']);
    conn.closeSync();
    instance.closeSync();
    out.push({ name: 'duckdb', ok: true, version: v });
  } catch (e) {
    out.push({ name: 'duckdb', ok: false, error: (e as Error).name });
  }

  return out;
}
