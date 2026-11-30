import type { SafeConnection } from '../safe/safe-connection.js';

export type QueryPage<T> = { totalSize: number; done: boolean; records: T[]; nextRecordsUrl?: string };

/**
 * Simple REST SOQL query that follows nextRecordsUrl. Fine for small, bounded result sets
 * (permissions, ContentDocumentLink batches). Large objects use keyset pagination or Bulk 2.0.
 */
export async function* restQuery<T = Record<string, unknown>>(
  conn: SafeConnection,
  soql: string,
  opts: { all?: boolean; signal?: AbortSignal } = {},
): AsyncGenerator<T[]> {
  let path: string | undefined = conn.dataPath(`${opts.all ? 'queryAll' : 'query'}?q=${encodeURIComponent(soql)}`);
  while (path) {
    const page: QueryPage<T> = await conn.getJson<QueryPage<T>>(path, opts.signal);
    yield page.records.map(stripAttributes) as T[];
    path = page.done ? undefined : page.nextRecordsUrl;
  }
}

export async function restQueryAll<T = Record<string, unknown>>(
  conn: SafeConnection,
  soql: string,
  opts: { all?: boolean; signal?: AbortSignal } = {},
): Promise<T[]> {
  const out: T[] = [];
  for await (const page of restQuery<T>(conn, soql, opts)) out.push(...page);
  return out;
}

/** Remove the `attributes` key the REST API adds to each record. */
export function stripAttributes<T>(r: T): T {
  if (r && typeof r === 'object' && 'attributes' in r) {
    const { attributes: _a, ...rest } = r as Record<string, unknown>;
    return rest as T;
  }
  return r;
}
