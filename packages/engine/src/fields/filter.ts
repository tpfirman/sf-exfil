import type { FieldDescribe, SObjectDescribe } from '../discovery/types.js';

export type FieldFilterOptions = {
  /** Include formula and roll-up summary fields (default true). */
  includeFormula?: boolean;
};

export type SkipReason = 'compound' | 'binary' | 'formula' | 'deprecated';
export type SkippedField = { name: string; reason: SkipReason; detail: string };
export type FieldSelection = { fields: FieldDescribe[]; skipped: SkippedField[] };

const COMPOUND_TYPES = new Set(['address', 'location']);

/**
 * Choose which fields to query for an object.
 *  - compound address/location fields are skipped (Bulk rejects them); their components are kept
 *  - base64 fields are never queried as records (the files pipeline downloads them)
 *  - formula / roll-up fields are optional
 * Fields hidden by field-level security are already absent from describe; the manifest reports
 * that as "not visible" by comparing with the full field list where available.
 * `Id` is always first.
 */
export function selectFields(d: SObjectDescribe, opts: FieldFilterOptions = {}): FieldSelection {
  const includeFormula = opts.includeFormula ?? true;
  const fields: FieldDescribe[] = [];
  const skipped: SkippedField[] = [];
  for (const f of d.fields) {
    if (f.deprecatedAndHidden) {
      skipped.push({ name: f.name, reason: 'deprecated', detail: 'Deprecated and hidden' });
    } else if (COMPOUND_TYPES.has(f.type)) {
      skipped.push({ name: f.name, reason: 'compound', detail: 'Compound field; its component fields are exported' });
    } else if (f.type === 'base64') {
      skipped.push({ name: f.name, reason: 'binary', detail: 'Binary content; handled by the files pipeline' });
    } else if (f.calculated && !includeFormula) {
      skipped.push({ name: f.name, reason: 'formula', detail: 'Formula/roll-up field excluded by option' });
    } else {
      fields.push(f);
    }
  }
  const idIdx = fields.findIndex((f) => f.name === 'Id');
  if (idIdx > 0) fields.unshift(...fields.splice(idIdx, 1));
  return { fields, skipped };
}

/** Bulk API 2.0 SOQL limit. */
export const BULK_SOQL_MAX = 100_000;
/** REST GET URLs are limited to ~16k; leave room for the path and encoding overhead. */
export const REST_SOQL_MAX = 12_000;

/** Encoded length of `SELECT a, b FROM X WHERE …` as it would appear in a REST URL. */
export function soqlLength(object: string, fieldNames: string[], whereLen = 0, encoded = false): number {
  const base = `SELECT ${fieldNames.join(', ')} FROM ${object}`;
  const len = encoded ? encodeURIComponent(base).length : base.length;
  return len + whereLen;
}

/**
 * Split fields into groups whose SOQL stays under `maxLen`; every group starts with Id so the
 * writer can re-join them. Returns a single group when everything fits.
 */
export function splitFieldGroups(object: string, fieldNames: string[], maxLen: number, reserve = 200): string[][] {
  const rest = fieldNames.filter((n) => n !== 'Id');
  const groups: string[][] = [];
  let cur: string[] = ['Id'];
  for (const n of rest) {
    if (soqlLength(object, [...cur, n]) + reserve > maxLen && cur.length > 1) {
      groups.push(cur);
      cur = ['Id'];
    }
    cur.push(n);
  }
  groups.push(cur);
  return groups;
}
