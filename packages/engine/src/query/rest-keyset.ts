import { ApiError, CancelledError } from '../errors.js';
import type { SafeConnection } from '../safe/safe-connection.js';
import { stripAttributes, type QueryPage } from './rest.js';
import { buildSoql, soqlString } from './soql.js';
import type { SourceItem } from './source.js';
import { toCell } from './source.js';
import type { FieldDescribe } from '../discovery/types.js';

export type RestKeysetOptions = {
  object: string;
  fields: FieldDescribe[];
  /** Required filter from the registry, ANDed with the keyset predicate. */
  where?: string;
  includeDeleted?: boolean;
  /** Resume after this Id. */
  afterId?: string;
  pageSize?: number;
  /** Skip keyset paging (the object's Id isn't a usable key) and read with one plain query. */
  unordered?: boolean;
  signal?: AbortSignal;
};

/**
 * Read an object over REST using keyset pagination: `WHERE Id > :last ORDER BY Id LIMIT n`.
 * Each page is a fresh query, so reading can resume after a restart from the last Id.
 */
export async function* readRestKeyset(conn: SafeConnection, o: RestKeysetOptions): AsyncGenerator<SourceItem> {
  const pageSize = o.pageSize ?? 2000;
  const columns = o.fields.map((f) => f.name);
  if (columns[0] !== 'Id') throw new Error('Id must be the first field for keyset pagination');
  const endpoint = o.includeDeleted ? 'queryAll' : 'query';
  let lastId = o.afterId;
  if (o.unordered) {
    yield* readUnordered(conn, o, columns, endpoint);
    return;
  }

  for (;;) {
    if (o.signal?.aborted) throw new CancelledError();
    const predicates = [o.where ? `(${o.where})` : undefined, lastId ? `Id > ${soqlString(lastId)}` : undefined];
    const where = predicates.filter(Boolean).join(' AND ') || undefined;
    const soql = buildSoql(o.object, columns, { where, orderBy: 'Id', limit: pageSize });

    const records: Record<string, unknown>[] = [];
    let path: string | undefined = conn.dataPath(`${endpoint}?q=${encodeURIComponent(soql)}`);
    try {
      while (path) {
        const page: QueryPage<Record<string, unknown>> = await conn.getJson(path, o.signal);
        for (const r of page.records) records.push(stripAttributes(r));
        path = page.done ? undefined : page.nextRecordsUrl;
      }
    } catch (e) {
      // Some objects (Event Monitoring logs, FormulaFunction, some history objects) reject ORDER BY Id.
      if (lastId === undefined && isUnsortable(e)) {
        yield* readUnordered(conn, o, columns, endpoint);
        return;
      }
      throw e;
    }

    const rows = records.map((r) => o.fields.map((f) => toCell(r[f.name], f)));
    const done = records.length < pageSize;
    const newLast = records.length > 0 ? String(records[records.length - 1]?.['Id']) : lastId;
    // Always yield, even when empty, so the consumer sees `done` (e.g. when the total is an exact multiple of pageSize).
    yield { batch: { columns, rows }, checkpoint: { kind: 'rest', lastId: newLast ?? '' }, done };
    if (done) return;
    lastId = newLast;
  }
}

/** Salesforce refuses `ORDER BY Id` for this object. */
export function isUnsortable(e: unknown): boolean {
  return e instanceof ApiError && e.status === 400 && /can ?not be sorted|not supported in ORDER BY/i.test(e.message);
}

/**
 * Fallback for objects that can't be sorted by Id: one plain query, following nextRecordsUrl.
 * There is no resumable position, so checkpoints are marked `unordered` and a resume restarts the object.
 */
async function* readUnordered(
  conn: SafeConnection,
  o: RestKeysetOptions,
  columns: string[],
  endpoint: string,
): AsyncGenerator<SourceItem> {
  const soql = buildSoql(o.object, columns, o.where ? { where: o.where } : {});
  let path: string | undefined = conn.dataPath(`${endpoint}?q=${encodeURIComponent(soql)}`);
  while (path) {
    if (o.signal?.aborted) throw new CancelledError();
    const page: QueryPage<Record<string, unknown>> = await conn.getJson(path, o.signal);
    const rows = page.records.map((r) => {
      const rec = stripAttributes(r);
      return o.fields.map((f) => toCell(rec[f.name], f));
    });
    yield { batch: { columns, rows }, checkpoint: { kind: 'rest', lastId: '', unordered: true }, done: page.done };
    path = page.done ? undefined : page.nextRecordsUrl;
  }
}
