import type { FieldDescribe } from '../discovery/types.js';
import type { Cell, RecordBatch } from '../query/source.js';

export type WriterId = 'csv-zip' | 'duckdb' | 'sqlite';
export type ColumnMode = 'typed' | 'text';

export type WriterContext = {
  /** Absolute output folder. */
  outDir: string;
  /** File name stem for outputs, e.g. `myorg-2026-11-30`. */
  baseName: string;
  /** Working folder for resumable state (`<outDir>/.sf-exfil`). */
  workDir: string;
  columnMode: ColumnMode;
  /** When set, outputs are encrypted with this password. Never persisted. */
  password?: string;
};

export type ObjectSchema = {
  object: string;
  fields: FieldDescribe[];
  /**
   * Column that uniquely identifies a row, used to drop copies of replayed pages. Defaults to `Id`.
   * `null` means rows have no unique key (e.g. setup objects whose Id is a placeholder such as
   * 000000000000000AAA), so nothing is deduplicated.
   */
  key?: string | null;
};

/** The dedupe key for a schema (`Id` unless the schema says otherwise). */
export function rowKey(schema: ObjectSchema): string | null {
  return schema.key === undefined ? 'Id' : schema.key;
}

export type BeginOptions = {
  /**
   * Resume: keep pages already written up to and including this sequence number (as recorded in the
   * journal) and discard anything written after it. Omit to start the object from scratch.
   */
  afterPage?: number;
  /** Rows already written in the kept pages (from the journal), so `commit` can report a total. */
  rowsSoFar?: number;
};

export interface ObjectSink {
  /** Durably write one page; returns its sequence number (record it in the journal). */
  writePage(batch: RecordBatch): Promise<number>;
  /** Atomically publish the object (replacing any previous run's data). Returns the row count. */
  commit(): Promise<{ rows: number }>;
  /** Discard staged data for this object. */
  abort(): Promise<void>;
}

export type RunRecord = {
  runId: string;
  startedAt: string;
  finishedAt: string;
  status: 'complete' | 'partial' | 'failed';
  orgId: string;
  username: string;
  toolVersion: string;
  objects: number;
  rows: number;
};

export type FinalizeInput = {
  manifest: unknown;
  run: RunRecord;
  /** Folder of downloaded files (`<outDir>/files`), if any. */
  filesDir?: string;
};

export type WriterCapabilities = {
  /** Produces typed columns when columnMode is 'typed'. */
  typed: boolean;
  /** Re-runs update the same output in place. */
  inPlace: boolean;
  encryption: boolean;
};

export interface Writer {
  readonly id: WriterId;
  /** The main output artefact path. */
  readonly outputPath: string;
  open(): Promise<void>;
  beginObject(schema: ObjectSchema, opts?: BeginOptions): Promise<ObjectSink>;
  /** Replace a metadata table (`_relationships`, `_files`, `_fields`) with these rows (all text). */
  writeMetaTable(name: MetaTable, columns: string[], rows: Cell[][]): Promise<void>;
  /** Finalise outputs (zip, encryption, run history). */
  close(input: FinalizeInput): Promise<string[]>;
  /** Release resources without finalising; staged state stays resumable. */
  dispose(): Promise<void>;
}

export type MetaTable = '_relationships' | '_files' | '_file_links' | '_fields';

export type JsonSchema = Record<string, unknown>;

export type WriterFactory = {
  id: WriterId;
  label: string;
  description: string;
  capabilities: WriterCapabilities;
  /** Writer-specific options; the UI renders its settings form from this. */
  optionsSchema: JsonSchema;
  create(ctx: WriterContext): Writer;
};

/** Map a batch's columns onto the schema's field order; returns a reorder function. */
export function columnMapper(schema: ObjectSchema, columns: string[]): (row: Cell[]) => Cell[] {
  const idx = new Map(columns.map((c, i) => [c.toLowerCase(), i]));
  const positions = schema.fields.map((f) => idx.get(f.name.toLowerCase()));
  const missing = schema.fields.filter((_, i) => positions[i] === undefined).map((f) => f.name);
  if (missing.length > 0 && columns.length > 0) {
    throw new Error(`Page for ${schema.object} is missing columns: ${missing.join(', ')}`);
  }
  const identity = positions.every((p, i) => p === i) && columns.length === positions.length;
  if (identity) return (row) => row;
  return (row) => positions.map((p) => (p === undefined ? null : (row[p] ?? null)));
}
