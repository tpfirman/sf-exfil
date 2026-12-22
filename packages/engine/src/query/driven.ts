import { CancelledError } from '../errors.js';
import type { FieldDescribe } from '../discovery/types.js';
import type { SafeConnection } from '../safe/safe-connection.js';
import { isSalesforceId } from '../util/sf-id.js';
import { type QueryPage, stripAttributes } from './rest.js';
import { readRestKeyset } from './rest-keyset.js';
import { buildSoql, soqlString } from './soql.js';
import { type SourceItem, toCell } from './source.js';

/**
 * An object Salesforce only lets you query filtered on the IDs of another object (from the
 * registry's `drivenBy`): ContentDocumentLink needs `ContentDocumentId IN (…)`.
 */
export type DrivenBy = { keyObject: string; field: string; batch: number };

export type DrivenOptions = {
  object: string;
  fields: FieldDescribe[];
  drivenBy: DrivenBy;
  includeDeleted?: boolean;
  /** Resume after this key object Id (the last one whose rows were all read). */
  afterKeyId?: string;
  /** Read only for these key IDs instead of every record of the key object. */
  keyIds?: string[];
  /** Page size for reading the key object's IDs. */
  keyPageSize?: number;
  signal?: AbortSignal;
};

/**
 * Read a driven object: page through the key object's IDs (keyset, resumable), and for each batch
 * of them query the object with `<field> IN (…)`, following nextRecordsUrl. One item is yielded per
 * batch, with a checkpoint at the last key Id, and a final `done` item, as REST does.
 */
export async function* readDriven(conn: SafeConnection, o: DrivenOptions): AsyncGenerator<SourceItem> {
  const columns = o.fields.map((f) => f.name);
  const endpoint = o.includeDeleted ? 'queryAll' : 'query';
  let lastKeyId = o.afterKeyId ?? '';

  const batches = async function* (): AsyncGenerator<string[]> {
    if (o.keyIds) {
      const ids = [...new Set(o.keyIds)].filter(isSalesforceId).sort();
      const from = ids.findIndex((id) => id > lastKeyId);
      const rest = from < 0 ? [] : ids.slice(from);
      for (let i = 0; i < rest.length; i += o.drivenBy.batch) yield rest.slice(i, i + o.drivenBy.batch);
      return;
    }
    let pending: string[] = [];
    for await (const page of readRestKeyset(conn, {
      object: o.drivenBy.keyObject,
      fields: [{ name: 'Id', label: 'Id', type: 'id' }],
      includeDeleted: o.includeDeleted ?? false,
      ...(o.afterKeyId ? { afterId: o.afterKeyId } : {}),
      ...(o.keyPageSize ? { pageSize: o.keyPageSize } : {}),
      ...(o.signal ? { signal: o.signal } : {}),
    })) {
      for (const [id] of page.batch.rows) if (isSalesforceId(id)) pending.push(id);
      while (pending.length >= o.drivenBy.batch) {
        yield pending.slice(0, o.drivenBy.batch);
        pending = pending.slice(o.drivenBy.batch);
      }
    }
    if (pending.length > 0) yield pending;
  };

  for await (const keys of batches()) {
    if (o.signal?.aborted) throw new CancelledError();
    const soql = buildSoql(o.object, columns, { where: `${o.drivenBy.field} IN (${keys.map(soqlString).join(', ')})` });
    const rows: Array<Array<string | null>> = [];
    let path: string | undefined = conn.dataPath(`${endpoint}?q=${encodeURIComponent(soql)}`);
    while (path) {
      const page: QueryPage<Record<string, unknown>> = await conn.getJson(path, o.signal);
      for (const r of page.records) {
        const rec = stripAttributes(r);
        rows.push(o.fields.map((f) => toCell(rec[f.name], f)));
      }
      path = page.done ? undefined : page.nextRecordsUrl;
    }
    lastKeyId = keys[keys.length - 1] ?? lastKeyId;
    yield { batch: { columns, rows }, checkpoint: { kind: 'driven', lastKeyId }, done: false };
  }
  yield { batch: { columns, rows: [] }, checkpoint: { kind: 'driven', lastKeyId }, done: true };
}
