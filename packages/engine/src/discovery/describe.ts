import type { SafeConnection } from '../safe/safe-connection.js';
import type { FieldDescribe, GlobalSObject, SObjectDescribe } from './types.js';

const BATCH = 25;

export async function describeGlobal(conn: SafeConnection, signal?: AbortSignal): Promise<GlobalSObject[]> {
  const res = await conn.getData<{ sobjects: GlobalSObject[] }>('sobjects', signal);
  return res.sobjects.map((s) => ({
    name: s.name,
    label: s.label,
    custom: s.custom,
    queryable: s.queryable,
    retrieveable: s.retrieveable,
    deprecatedAndHidden: s.deprecatedAndHidden,
    customSetting: s.customSetting,
    layoutable: s.layoutable,
    keyPrefix: s.keyPrefix ?? null,
  }));
}

const FIELD_KEYS: Array<keyof FieldDescribe> = [
  'name',
  'label',
  'type',
  'soapType',
  'length',
  'precision',
  'scale',
  'digits',
  'nillable',
  'calculated',
  'compoundFieldName',
  'referenceTo',
  'relationshipName',
  'deprecatedAndHidden',
  'externalId',
  'unique',
  'idLookup',
  'filterable',
];

/** Keep only the describe properties sf-exfil uses (keeps the cache small). */
export function trimDescribe(d: SObjectDescribe): SObjectDescribe {
  return {
    name: d.name,
    label: d.label,
    custom: d.custom,
    queryable: d.queryable,
    fields: d.fields.map((f) => {
      const out: Record<string, unknown> = {};
      for (const k of FIELD_KEYS) if (f[k] !== undefined) out[k] = f[k];
      return out as FieldDescribe;
    }),
    childRelationships: (d.childRelationships ?? []).map((c) => ({
      childSObject: c.childSObject,
      field: c.field,
      relationshipName: c.relationshipName ?? null,
    })),
  };
}

export type DescribeResult = { describes: Map<string, SObjectDescribe>; errors: Map<string, string> };

/** Describe many objects using composite batch (25 per API call). */
export async function describeObjects(
  conn: SafeConnection,
  names: string[],
  opts: { signal?: AbortSignal; onProgress?: (done: number, total: number) => void } = {},
): Promise<DescribeResult> {
  const describes = new Map<string, SObjectDescribe>();
  const errors = new Map<string, string>();
  for (let i = 0; i < names.length; i += BATCH) {
    const chunk = names.slice(i, i + BATCH);
    const results = await conn.compositeBatchGet(
      chunk.map((n) => `sobjects/${encodeURIComponent(n)}/describe`),
      opts.signal,
    );
    chunk.forEach((name, j) => {
      const r = results[j];
      if (r && r.statusCode >= 200 && r.statusCode < 300) {
        describes.set(name, trimDescribe(r.result as SObjectDescribe));
      } else {
        const body = r?.result as Array<{ message?: string }> | undefined;
        errors.set(name, body?.[0]?.message ?? `HTTP ${r?.statusCode ?? 'missing result'}`);
      }
    });
    opts.onProgress?.(Math.min(i + BATCH, names.length), names.length);
  }
  return { describes, errors };
}

/**
 * Approximate record counts from /limits/recordCount (fast, cached by Salesforce, may lag).
 * Objects Salesforce has no count for are absent from the map.
 */
export async function approximateCounts(
  conn: SafeConnection,
  names: string[],
  signal?: AbortSignal,
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  const maxUrl = 4000;
  let chunk: string[] = [];
  const flush = async () => {
    if (chunk.length === 0) return;
    const res = await conn.getData<{ sObjects: Array<{ name: string; count: number }> }>(
      `limits/recordCount?sObjects=${chunk.map(encodeURIComponent).join(',')}`,
      signal,
    );
    for (const o of res.sObjects) counts.set(o.name, o.count);
    chunk = [];
  };
  for (const n of names) {
    if (chunk.join(',').length + n.length + 1 > maxUrl) await flush();
    chunk.push(n);
  }
  await flush();
  return counts;
}

export type CountRequest = { name: string; where?: string; includeDeleted?: boolean };

/**
 * Exact `COUNT()` for many objects, 25 per API call through composite/batch. A count is advisory:
 * an object whose sub-request fails (some return a 500 for COUNT()) maps to null instead of failing
 * the batch.
 */
export async function exactCounts(
  conn: SafeConnection,
  objects: CountRequest[],
  opts: { signal?: AbortSignal; onProgress?: (done: number, total: number) => void } = {},
): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>();
  for (let i = 0; i < objects.length; i += BATCH) {
    const chunk = objects.slice(i, i + BATCH);
    const results = await conn.compositeBatchGet(
      chunk.map((o) => {
        const soql = `SELECT COUNT() FROM ${o.name}${o.where ? ` WHERE ${o.where}` : ''}`;
        return `${o.includeDeleted ? 'queryAll' : 'query'}?q=${encodeURIComponent(soql)}`;
      }),
      opts.signal,
    );
    chunk.forEach((o, j) => {
      const r = results[j];
      const total = (r?.result as { totalSize?: unknown } | undefined)?.totalSize;
      out.set(o.name, r && r.statusCode >= 200 && r.statusCode < 300 && typeof total === 'number' ? total : null);
    });
    opts.onProgress?.(Math.min(i + BATCH, objects.length), objects.length);
  }
  return out;
}

