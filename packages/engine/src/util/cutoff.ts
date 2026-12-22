/**
 * "Only records modified since": a fixed date (`2024-01-01`, or a full UTC timestamp) or a period
 * back from now (`365d`, `24m`, `2y`). A period is resolved once, when a run starts; a resumed
 * run reuses the stored timestamp so its window doesn't slide.
 */
export type Cutoff = { at: Date; source: 'fixed' | 'relative' };

export const CUTOFF_PATTERN = String.raw`^(\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z)?|\d{1,5}[dmy])$`;
const RE = new RegExp(CUTOFF_PATTERN);

export function cutoffProblem(value: string, now: Date = new Date()): string | undefined {
  try {
    resolveCutoff(value, now);
    return undefined;
  } catch (e) {
    return (e as Error).message;
  }
}

export function resolveCutoff(value: string, now: Date = new Date()): Cutoff {
  const v = value.trim();
  if (!RE.test(v)) throw new Error(`"${value}" is not a date (YYYY-MM-DD) or a period like 365d, 24m or 2y.`);
  const rel = /^(\d+)([dmy])$/.exec(v);
  let at: Date;
  if (rel) {
    const n = Number(rel[1]);
    if (n <= 0) throw new Error('The period must be at least 1.');
    at = new Date(now.getTime());
    if (rel[2] === 'd') at.setUTCDate(at.getUTCDate() - n);
    else at = minusMonths(now, rel[2] === 'm' ? n : n * 12);
  } else {
    at = new Date(v.length === 10 ? `${v}T00:00:00Z` : v);
    // Date accepts 2024-02-31 by rolling over; refuse it instead.
    if (Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== v.slice(0, 10)) throw new Error(`"${value}" is not a valid date.`);
  }
  if (at.getTime() > now.getTime()) throw new Error('The cut-off date is in the future, so nothing would be exported.');
  return { at, source: rel ? 'relative' : 'fixed' };
}

/** Calendar months back in UTC, clamped to the month's last day (31 March − 1m = 28/29 February). */
function minusMonths(d: Date, months: number): Date {
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() - months;
  const target = new Date(Date.UTC(y, m, 1, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d.getUTCDate(), last));
  return target;
}

/** SOQL datetime literal (unquoted), built from a Date only, never from user text. */
export function soqlDateTime(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Date fields to filter on, in order of preference. */
export const CUTOFF_FIELDS = ['LastModifiedDate', 'SystemModstamp', 'CreatedDate'] as const;
