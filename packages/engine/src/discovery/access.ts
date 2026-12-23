import { REST_SOQL_MAX } from '../fields/filter.js';
import type { ObjectPlan } from '../planner/plan.js';
import type { SafeConnection } from '../safe/safe-connection.js';

const BATCH = 25;
/** A well-formed ID that no record has. */
const PLACEHOLDER_ID = '000000000000000AAA';

export type AccessFailure = { object: string; errorCode: string; message: string };

export type AccessCheck = {
  /** Objects probed. */
  checked: number;
  failures: AccessFailure[];
  /** API calls the check used (one per 25 objects). */
  apiCalls: number;
};

/**
 * The query an object's export will run, once, with `LIMIT 1`: the same fields and filter, so
 * object access, field-level security and unsupported fields all show up before a run. A query
 * too long for a REST URL (Bulk-only) is probed with `COUNT()` and the same filter instead.
 */
export function probeSoql(plan: Pick<ObjectPlan, 'object' | 'fields' | 'where' | 'drivenBy'>): string {
  // A driven object (ContentDocumentLink) can't be queried without a key filter. A placeholder
  // ID matches nothing but still checks object and field access.
  const filter = plan.drivenBy ? `${plan.drivenBy.field} = '${PLACEHOLDER_ID}'` : plan.where;
  const where = filter ? ` WHERE ${filter}` : '';
  const full = `SELECT ${plan.fields.map((f) => f.name).join(', ')} FROM ${plan.object}${where} LIMIT 1`;
  return encodeURIComponent(full).length <= REST_SOQL_MAX ? full : `SELECT COUNT() FROM ${plan.object}${where}`;
}

/** Probe every planned object, 25 per composite batch call. Read-only: GET query sub-requests only. */
export async function checkAccess(
  conn: SafeConnection,
  plans: Array<Pick<ObjectPlan, 'object' | 'fields' | 'where' | 'includeDeleted'>>,
  opts: { signal?: AbortSignal; onProgress?: (done: number, total: number) => void } = {},
): Promise<AccessCheck> {
  const failures: AccessFailure[] = [];
  let apiCalls = 0;
  for (let i = 0; i < plans.length; i += BATCH) {
    const chunk = plans.slice(i, i + BATCH);
    const results = await conn.compositeBatchGet(
      chunk.map((p) => `${p.includeDeleted ? 'queryAll' : 'query'}?q=${encodeURIComponent(probeSoql(p))}`),
      opts.signal,
    );
    apiCalls++;
    chunk.forEach((p, j) => {
      const r = results[j];
      if (r && r.statusCode >= 200 && r.statusCode < 300) return;
      const err = Array.isArray(r?.result) ? (r.result[0] as { errorCode?: string; message?: string } | undefined) : undefined;
      failures.push({
        object: p.object,
        errorCode: err?.errorCode ?? (r ? `HTTP_${r.statusCode}` : 'NO_RESULT'),
        message: err?.message ?? 'Salesforce returned no result for this object.',
      });
    });
    opts.onProgress?.(Math.min(i + BATCH, plans.length), plans.length);
  }
  return { checked: plans.length, failures, apiCalls };
}
