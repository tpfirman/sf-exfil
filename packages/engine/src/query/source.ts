import type { FieldDescribe } from '../discovery/types.js';

export type Cell = string | null;

/** A batch of records as string cells aligned to `columns` (Salesforce API names). */
export type RecordBatch = { columns: string[]; rows: Cell[][] };

/** Where to resume reading an object. Only emitted at boundaries where resuming is safe. */
export type Checkpoint =
  /** `unordered`: the object can't be sorted by Id, so there is no resumable position (restart it). */
  | { kind: 'rest'; lastId: string; unordered?: true }
  | { kind: 'bulk'; jobId: string; /** Locator of the NEXT page; null when finished. */ nextLocator: string | null }
  /** A driven object (ContentDocumentLink): every key Id up to `lastKeyId` has been read. */
  | { kind: 'driven'; lastKeyId: string };

export type SourceItem = { batch: RecordBatch; checkpoint: Checkpoint; done: boolean };

/** Salesforce REST datetimes use `+0000`; Bulk uses `Z`. Normalise to `Z` so both sources match. */
const REST_DATETIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?)\+0000$/;

/** Normalise a REST JSON value to the same string form Bulk 2.0 CSV produces. */
export function toCell(v: unknown, field?: Pick<FieldDescribe, 'type'>): Cell {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'string') {
    if (field?.type === 'datetime') {
      const m = REST_DATETIME.exec(v);
      if (m) return `${m[1]}Z`;
    }
    return v;
  }
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : null;
  return JSON.stringify(v);
}
