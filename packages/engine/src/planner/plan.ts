import type { ClassifiedObject, FieldDescribe, SObjectDescribe } from '../discovery/types.js';
import { BULK_SOQL_MAX, REST_SOQL_MAX, selectFields, type SkippedField, soqlLength } from '../fields/filter.js';
import { buildSoql } from '../query/soql.js';
import { CUTOFF_FIELDS, soqlDateTime } from '../util/cutoff.js';

/** `driven`: REST queries filtered on batches of another object's IDs (ContentDocumentLink). */
export type QueryApi = 'rest' | 'bulk' | 'driven';

export type PlanOptions = {
  /** Objects estimated below this many records use REST (default 50,000). */
  bulkThreshold?: number;
  includeDeleted?: boolean;
  includeFormula?: boolean;
  restPageSize?: number;
  bulkMaxRecords?: number;
  /** Only records modified on or after this time (the first date field the object has). */
  cutoffAt?: Date;
  /** Approximate record counts of driven objects' key objects (ContentDocument), for the estimate. */
  drivenKeys?: Record<string, number>;
};

export type ObjectPlan = {
  object: string;
  api: QueryApi;
  /** Why this API was chosen (shown in the review screen and manifest). */
  reason: string;
  includeDeleted: boolean;
  fields: FieldDescribe[];
  skipped: SkippedField[];
  where?: string;
  /** Full SOQL (for Bulk) / base SOQL without keyset predicate (for REST). Recorded in the manifest. */
  soql: string;
  estimatedRecords?: number;
  /**
   * False for setup objects identified by DurableId, whose Id is a shared placeholder
   * (000000000000000AAA): they can't be paged by Id or deduplicated on it.
   */
  idIsKey: boolean;
  /** The date field the cut-off filters on. */
  cutoffField?: string;
  /** Set when a cut-off is in force but the object has no date field to filter on. */
  cutoffNote?: string;
  /** For a driven object: how it is read, and roughly how many key IDs there are. */
  drivenBy?: { keyObject: string; field: string; batch: number };
  drivenKeys?: number;
};

export type PlanProblem = { object: string; problem: string };

export const DEFAULTS = {
  bulkThreshold: 50_000,
  restPageSize: 2000,
  bulkMaxRecords: 25_000,
} as const;

/** Decide how to export one object. Returns a problem instead when the object cannot be exported. */
export function planObject(
  obj: ClassifiedObject,
  describe: SObjectDescribe,
  approxCount: number | undefined,
  opts: PlanOptions = {},
): ObjectPlan | PlanProblem {
  const threshold = opts.bulkThreshold ?? DEFAULTS.bulkThreshold;
  const includeDeleted = opts.includeDeleted ?? false;
  const { fields, skipped } = selectFields(describe, { includeFormula: opts.includeFormula });
  if (fields[0]?.name !== 'Id') return { object: obj.name, problem: 'Object has no visible Id field' };

  const names = fields.map((f) => f.name);
  // The first date field that can be filtered on (history objects like ActivityFieldHistory have none).
  const cutoffField =
    opts.cutoffAt && !obj.cutoffUnsupported
      ? CUTOFF_FIELDS.find((n) => describe.fields.some((f) => f.name === n && f.type === 'datetime' && f.filterable !== false))
      : undefined;
  const clauses = [obj.requiredFilter, cutoffField && opts.cutoffAt ? `${cutoffField} >= ${soqlDateTime(opts.cutoffAt)}` : undefined].filter((c): c is string => !!c);
  const where = clauses.length > 1 ? clauses.map((c) => `(${c})`).join(' AND ') : clauses[0];
  const whereLen = where ? where.length + 7 : 0;
  // REST adds ` AND Id > '…' ORDER BY Id LIMIT n` and URL-encodes the whole query.
  const restLen = soqlLength(obj.name, names, whereLen + 80, true);
  const bulkLen = soqlLength(obj.name, names, whereLen);

  const restFits = restLen <= REST_SOQL_MAX;
  const bulkFits = bulkLen <= BULK_SOQL_MAX;

  let api: QueryApi;
  let reason: string;
  if (obj.drivenBy) {
    if (!restFits) return { object: obj.name, problem: `Too many fields for one SOQL query (${names.length} fields).` };
    const keys = opts.drivenKeys?.[obj.drivenBy.keyObject];
    return {
      object: obj.name,
      api: 'driven',
      reason: `Read in batches of ${obj.drivenBy.batch} ${obj.drivenBy.keyObject} IDs (Salesforce requires the filter)`,
      includeDeleted,
      fields,
      skipped,
      soql: buildSoql(obj.name, names, { where: `${obj.drivenBy.field} IN (…)` }),
      idIsKey: true,
      drivenBy: obj.drivenBy,
      ...(keys !== undefined ? { drivenKeys: keys } : {}),
      // Links are read by document, and the files view needs every one of them.
      ...(opts.cutoffAt ? { cutoffNote: `Read by ${obj.drivenBy.keyObject} IDs; exported in full.` } : {}),
    };
  }
  if (obj.bulkUnsupported) {
    api = 'rest';
    reason = 'Bulk API does not support this object';
  } else if (approxCount === undefined) {
    api = 'rest';
    reason = 'No record count available (usually small)';
  } else if (approxCount < threshold) {
    api = 'rest';
    reason = `About ${approxCount.toLocaleString('en-US')} records (< ${threshold.toLocaleString('en-US')})`;
  } else {
    api = 'bulk';
    reason = `About ${approxCount.toLocaleString('en-US')} records`;
  }
  if (api === 'rest' && !restFits && !obj.bulkUnsupported && bulkFits) {
    api = 'bulk';
    reason = `Too many fields for a REST query URL (${names.length} fields)`;
  }
  if ((api === 'rest' && !restFits) || (api === 'bulk' && !bulkFits)) {
    return {
      object: obj.name,
      problem: `Too many fields for one SOQL query (${names.length} fields). Wide-object splitting is planned.`,
    };
  }

  return {
    object: obj.name,
    api,
    reason,
    includeDeleted,
    fields,
    skipped,
    ...(where ? { where } : {}),
    soql: buildSoql(obj.name, names, where ? { where } : {}),
    ...(approxCount !== undefined ? { estimatedRecords: approxCount } : {}),
    idIsKey: !describe.fields.some((f) => f.name === 'DurableId'),
    ...(cutoffField ? { cutoffField } : {}),
    ...(opts.cutoffAt && !cutoffField ? { cutoffNote: `${obj.cutoffUnsupported ?? 'No date field to filter on'}; exported in full.` } : {}),
  };
}

export function isPlanProblem(p: ObjectPlan | PlanProblem): p is PlanProblem {
  return 'problem' in p;
}

/**
 * Safety margin applied to every API estimate before it is compared with the org's measured
 * headroom: retries, 401 refreshes, extra Bulk polls and REST nextRecordsUrl pages all cost calls
 * the estimate can't see.
 */
export const BUDGET_OVERHEAD = 1.25;

export type BudgetEstimate = {
  /** apiCalls with BUDGET_OVERHEAD applied; this is what the run is gated on. */
  withOverhead: number;
  apiCalls: number;
  bulkJobs: number;
  /** Percentage of today's remaining API calls this run is expected to use, when known. */
  pctOfRemaining?: number;
  breakdown: { describes: number; rest: number; bulk: number; files: number };
};

/**
 * Conservative estimate of API calls. Bulk: create + ~6 polls + result pages + delete.
 * Files: one call per binary plus link queries.
 */
export function estimateBudget(
  plans: ObjectPlan[],
  extra: { describeObjects?: number; files?: number; linkQueries?: number; remainingApiCalls?: number },
  opts: PlanOptions = {},
): BudgetEstimate {
  const restPage = opts.restPageSize ?? DEFAULTS.restPageSize;
  const bulkPage = opts.bulkMaxRecords ?? DEFAULTS.bulkMaxRecords;
  const describes = Math.ceil((extra.describeObjects ?? plans.length) / 25) + 2;
  let rest = 0;
  let bulk = 0;
  let bulkJobs = 0;
  for (const p of plans) {
    const n = p.estimatedRecords ?? 0;
    if (p.api === 'rest') rest += Math.max(1, Math.ceil((n + 1) / restPage));
    else if (p.api === 'driven') {
      const keys = p.drivenKeys ?? 0;
      // Key ID pages, one query per batch of keys, and the odd follow-up page.
      rest += Math.max(1, Math.ceil((keys + 1) / restPage)) + Math.ceil(keys / (p.drivenBy?.batch ?? 200)) + 1;
    } else {
      bulkJobs++;
      bulk += 8 + Math.max(1, Math.ceil(n / bulkPage));
    }
  }
  const files = (extra.files ?? 0) + (extra.linkQueries ?? 0);
  const apiCalls = describes + rest + bulk + files;
  const out: BudgetEstimate = { apiCalls, withOverhead: Math.ceil(apiCalls * BUDGET_OVERHEAD), bulkJobs, breakdown: { describes, rest, bulk, files } };
  if (extra.remainingApiCalls !== undefined && extra.remainingApiCalls > 0) {
    out.pctOfRemaining = (apiCalls / extra.remainingApiCalls) * 100;
  }
  return out;
}
