import { csvZipFactory } from './csv-zip.js';
import { duckdbFactory } from './duckdb.js';
import { sqliteFactory } from './sqlite.js';
import type { WriterFactory, WriterId } from './types.js';

/** All available writers. Adding a destination = one file + one entry here; the UI renders optionsSchema. */
export const WRITERS: Record<WriterId, WriterFactory> = {
  'csv-zip': csvZipFactory,
  duckdb: duckdbFactory,
  sqlite: sqliteFactory,
};

export function getWriter(id: string): WriterFactory {
  const w = (WRITERS as Record<string, WriterFactory | undefined>)[id];
  if (!w) throw new Error(`Unknown writer "${id}". Available: ${Object.keys(WRITERS).join(', ')}`);
  return w;
}
