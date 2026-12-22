import type { FieldDescribe, GlobalSObject, SObjectDescribe } from '../discovery/types.js';
import type { HttpRequest } from '../safe/types.js';
import { FakeTransport, json } from './fake-transport.js';

export type FakeRecord = Record<string, string | number | boolean | null>;

export type FakeObject = {
  describe: SObjectDescribe;
  records: FakeRecord[];
  /** Count reported by /limits/recordCount (drives REST vs Bulk). Defaults to records.length. */
  approxCount?: number;
  global?: Partial<GlobalSObject>;
  /** Make Bulk job creation fail as unsupported. */
  bulkUnsupported?: boolean;
  /** Reject ORDER BY Id, like Event Monitoring logs and FormulaFunction. */
  unsortable?: boolean;
  /** Refuse queries without `<field> IN (…)` or `<field> = …`, as Salesforce does for ContentDocumentLink. */
  requireFilterOn?: string;
  /** Make every SELECT on this object fail with this error. */
  queryError?: { status: number; errorCode: string; message: string };
  /** Fields a SELECT may not name (as field-level security or a missing licence would refuse). */
  deniedFields?: string[];
  /** What COUNT() reports, instead of the number of records (to fake a large object cheaply). */
  count?: number;
  /** Make COUNT() on this object fail with this error (as RecordActionHistory's 500 does). */
  countError?: { status: number; errorCode: string; message: string };
};

type Job = { id: string; object: string; fields: string[]; state: string; polls: number; createdRecords: FakeRecord[]; deleted: boolean };

const V = String.raw`/services/data/v62\.0`;

/** In-memory Salesforce org that understands the SOQL sf-exfil generates. */
export class FakeOrg {
  public readonly transport = new FakeTransport();
  public readonly objects = new Map<string, FakeObject>();
  public api = { used: 0, max: 100_000 };
  /** Extra API usage added per request (simulate other integrations). */
  public usagePerCall = 1;
  /** Daily Bulk API 2.0 query jobs, as reported by /limits. */
  public bulkJobs = { used: 0, max: 10_000 };
  /** Set false to simulate an org whose API allowance can't be read (no /limits entry, no header). */
  public reportsLimits = true;
  public readonly jobs = new Map<string, Job>();
  public perms = { PermissionsViewAllData: true, PermissionsApiEnabled: true };
  #jobSeq = 0;

  public constructor() {
    const t = this.transport;
    const r = (re: string) => new RegExp(`^${V}${re}$`);
    t.on('GET', r('/sobjects'), () => this.#ok({ sobjects: [...this.objects.values()].map((o) => this.#global(o)) }));
    t.on('POST', r('/composite/batch'), (req) => this.#composite(req));
    t.on('GET', r(String.raw`/limits/recordCount\?sObjects=(.*)`), (_q, m) =>
      this.#ok({
        sObjects: decodeURIComponent(m[1] ?? '')
          .split(',')
          .map((n) => this.objects.get(n))
          .filter((o): o is FakeObject => !!o)
          .map((o) => ({ name: o.describe.name, count: o.approxCount ?? o.records.length })),
      }),
    );
    t.on('GET', r('/limits'), () =>
      this.#ok(
        this.reportsLimits
          ? {
              DailyApiRequests: { Max: this.api.max, Remaining: this.api.max - this.api.used },
              DailyBulkV2QueryJobs: { Max: this.bulkJobs.max, Remaining: this.bulkJobs.max - this.bulkJobs.used },
            }
          : {},
      ),
    );
    t.on('GET', r(String.raw`/(query|queryAll)\?q=(.*)`), (_q, m) => this.#query(decodeURIComponent(m[2] ?? '')));
    t.on('POST', r('/jobs/query'), (req) => this.#createJob(req));
    t.on('GET', r(String.raw`/jobs/query/(\w+)`), (_q, m) => this.#getJob(m[1] ?? ''));
    t.on('GET', r(String.raw`/jobs/query/(\w+)/results\?(.*)`), (_q, m) => this.#results(m[1] ?? '', new URLSearchParams(m[2])));
    t.on('DELETE', r(String.raw`/jobs/query/(\w+)`), (_q, m) => {
      const j = this.jobs.get(m[1] ?? '');
      if (j) j.deleted = true;
      return this.#tick(new Response(null, { status: 204 }));
    });
  }

  public add(o: FakeObject): this {
    this.objects.set(o.describe.name, o);
    return this;
  }

  public jobCreates(): number {
    return this.transport.requests.filter((q) => q.method === 'POST' && q.path.endsWith('/jobs/query')).length;
  }

  #tick(res: Response): Response {
    this.api.used += this.usagePerCall;
    if (this.reportsLimits) res.headers.set('Sforce-Limit-Info', `api-usage=${this.api.used}/${this.api.max}`);
    return res;
  }

  #ok(body: unknown, status = 200): Response {
    return this.#tick(json(body, status));
  }

  #global(o: FakeObject): GlobalSObject {
    const name = o.describe.name;
    return { name, label: name, custom: name.includes('__'), queryable: true, deprecatedAndHidden: false, ...o.global };
  }

  async #composite(req: HttpRequest): Promise<Response> {
    const { batchRequests } = JSON.parse(req.body ?? '{}') as { batchRequests: Array<{ url: string }> };
    const results = await Promise.all(
      batchRequests.map(async (b) => {
        const q = /\/(?:query|queryAll)\?q=([^&]+)/.exec(b.url)?.[1];
        if (q !== undefined) {
          const soql = decodeURIComponent(q.replace(/\+/g, ' '));
          if (/^SELECT COUNT\(\) FROM /.test(soql)) {
            const n = this.#countOf(soql);
            return typeof n === 'number'
              ? { statusCode: 200, result: { totalSize: n, done: true, records: [] } as unknown }
              : { statusCode: n.status, result: [{ errorCode: n.errorCode, message: n.message }] as unknown };
          }
          const res = this.#query(soql);
          return { statusCode: res.status, result: (await res.json()) as unknown };
        }
        const name = /sobjects\/([^/]+)\/describe/.exec(b.url)?.[1] ?? '';
        const o = this.objects.get(decodeURIComponent(name));
        return o ? { statusCode: 200, result: o.describe } : { statusCode: 404, result: [{ message: 'not found' }] };
      }),
    );
    return this.#ok({ hasErrors: results.some((r) => r.statusCode >= 400), results });
  }

  /** `SELECT COUNT() FROM X [WHERE …]`: the count, or the error Salesforce would return. */
  #countOf(soql: string): number | { status: number; errorCode: string; message: string } {
    const count = /^SELECT COUNT\(\) FROM (\w+)(?: WHERE (.+))?$/.exec(soql);
    const o = count ? this.objects.get(count[1] ?? '') : undefined;
    if (!count || !o) return { status: 400, errorCode: 'INVALID_TYPE', message: 'nope' };
    if (o.countError) return { status: o.countError.status, errorCode: o.countError.errorCode, message: o.countError.message };
    if (o.count !== undefined) return o.count;
    const preds = whereToPredicates(count[2]);
    return o.records.filter((r) => preds.every((p) => p(r))).length;
  }

  #select(soql: string): { object: FakeObject; fields: string[]; rows: FakeRecord[]; limit?: number } | Response {
    const m = /^SELECT (.+?) FROM (\w+)(?: WHERE (.+?))?(?: ORDER BY Id)?(?: LIMIT (\d+))?$/.exec(soql);
    if (!m) return this.#ok([{ errorCode: 'MALFORMED_QUERY', message: `fake cannot parse: ${soql}` }], 400);
    const object = this.objects.get(m[2] ?? '');
    if (!object) return this.#ok([{ errorCode: 'INVALID_TYPE', message: `sObject type '${m[2]}' is not supported.` }], 400);
    if (object.queryError) return this.#ok([object.queryError], object.queryError.status);
    const denied = (m[1] ?? '').split(', ').find((f) => object.deniedFields?.includes(f));
    if (denied) return this.#ok([{ errorCode: 'INVALID_FIELD', message: `No such column '${denied}' on entity '${object.describe.name}'.` }], 400);
    if (object.requireFilterOn && !new RegExp(`\\b${object.requireFilterOn} (IN|=)`).test(m[3] ?? '')) {
      return this.#ok([{ errorCode: 'MALFORMED_QUERY', message: `Implementation restriction: ${m[2]} requires a filter by a single Id on ${object.requireFilterOn}` }], 400);
    }
    const preds = whereToPredicates(m[3]);
    const sorted = [...object.records].sort((a, b) => String(a['Id']).localeCompare(String(b['Id'])));
    const rows = sorted.filter((r) => preds.every((p) => p(r)));
    return { object, fields: (m[1] ?? '').split(', '), rows, ...(m[4] ? { limit: Number(m[4]) } : {}) };
  }

  #query(soql: string): Response {
    if (soql.startsWith('SELECT PermissionsViewAllData')) return this.#ok({ totalSize: 1, done: true, records: [{ attributes: {}, ...this.perms }] });
    if (/^SELECT COUNT\(\) FROM /.test(soql)) {
      const n = this.#countOf(soql);
      return typeof n === 'number' ? this.#ok({ totalSize: n, done: true, records: [] }) : this.#ok([{ errorCode: n.errorCode, message: n.message }], n.status);
    }
    const sel = this.#select(soql);
    if (sel instanceof Response) return sel;
    if (sel.object.unsortable && soql.includes('ORDER BY')) {
      return this.#ok([{ errorCode: 'MALFORMED_QUERY', message: `${sel.object.describe.name}: column Id is not supported in ORDER BY clause` }], 400);
    }
    const rows = sel.rows.slice(0, sel.limit ?? sel.rows.length);
    return this.#ok({
      totalSize: rows.length,
      done: true,
      records: rows.map((r) => ({ attributes: { type: sel.object.describe.name }, ...Object.fromEntries(sel.fields.map((f) => [f, r[f] ?? null])) })),
    });
  }

  #createJob(req: HttpRequest): Response {
    const body = JSON.parse(req.body ?? '{}') as { query: string };
    const sel = this.#select(body.query);
    if (sel instanceof Response) return sel;
    if (sel.object.bulkUnsupported) {
      return this.#ok([{ errorCode: 'INVALIDENTITY', message: `Entity '${sel.object.describe.name}' is not supported by the Bulk API.` }], 400);
    }
    const id = `750${String(++this.#jobSeq).padStart(15, '0')}`;
    this.jobs.set(id, { id, object: sel.object.describe.name, fields: sel.fields, state: 'UploadComplete', polls: 0, createdRecords: sel.rows, deleted: false });
    return this.#ok({ id, operation: 'query', object: sel.object.describe.name, state: 'UploadComplete' });
  }

  #getJob(id: string): Response {
    const j = this.jobs.get(id);
    if (!j || j.deleted) return this.#ok([{ errorCode: 'NOT_FOUND', message: 'job not found' }], 404);
    j.polls++;
    j.state = j.polls >= 2 ? 'JobComplete' : 'InProgress';
    return this.#ok({ id, operation: 'query', object: j.object, state: j.state });
  }

  #results(id: string, params: URLSearchParams): Response {
    const j = this.jobs.get(id);
    if (!j || j.deleted) return this.#ok([{ errorCode: 'NOT_FOUND', message: 'job not found' }], 404);
    const max = Number(params.get('maxRecords') ?? '1000');
    const from = Number(params.get('locator') ?? '0');
    const chunk = j.createdRecords.slice(from, from + max);
    const next = from + max < j.createdRecords.length ? String(from + max) : 'null';
    const esc = (v: unknown) => (v === null || v === undefined ? '' : `"${String(v).replace(/"/g, '""')}"`);
    const csv = [j.fields.map(esc).join(','), ...chunk.map((r) => j.fields.map((f) => esc(r[f])).join(','))].join('\n') + '\n';
    return this.#tick(new Response(csv, { status: 200, headers: { 'Content-Type': 'text/csv', 'Sforce-Locator': next } }));
  }
}

export function fields(...defs: Array<[string, string]>): FieldDescribe[] {
  return defs.map(([name, type]) => ({ name, label: name, type, nillable: true, calculated: false, compoundFieldName: null }));
}

export function makeRecords(prefix: string, n: number, extra: (i: number) => FakeRecord = () => ({})): FakeRecord[] {
  return Array.from({ length: n }, (_, i) => ({ Id: `${prefix}${String(i + 1).padStart(15 - prefix.length + 3, '0')}`, ...extra(i) }));
}

type Pred = (r: FakeRecord) => boolean;

function literal(v: string): string | number | boolean {
  const t = v.trim();
  if (t === 'true' || t === 'false') return t === 'true';
  if (/^'.*'$/.test(t)) return t.slice(1, -1).replace(/\\'/g, "'");
  if (/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(t)) return t; // datetime literal; compared as ISO text
  return Number(t);
}

/** Tiny WHERE evaluator for the clauses sf-exfil generates: =, >, >=, <=, IN, NOT IN joined by AND. */
export function whereToPredicates(where: string | undefined): Pred[] {
  if (!where) return [];
  return where.split(' AND ').map((raw): Pred => {
    let c = raw.trim();
    let negate = false;
    const count = (ch: string) => c.split(ch).length - 1;
    while (c.startsWith('(')) c = c.slice(1).trim();
    while (c.endsWith(')') && count(')') > count('(')) c = c.slice(0, -1).trim();
    if (c.startsWith('NOT ')) {
      negate = true;
      c = c.slice(4).trim();
    }
    const inm = /^(\w+) IN \((.*)\)$/.exec(c);
    if (inm) {
      const vals = (inm[2] ?? '').split(',').map((x) => String(literal(x)).toUpperCase());
      return (r) => vals.includes(String(r[inm[1] ?? ''] ?? '').toUpperCase()) !== negate;
    }
    const m = /^(\w+) (=|>=|>|<=) (.+)$/.exec(c);
    if (!m) return () => true; // unknown clause (e.g. registry filters) — ignore in the fake
    const [, field = '', op, v = ''] = m;
    const want = literal(v);
    return (r) => {
      const got = r[field];
      const ok = op === '=' ? got === want : op === '>' ? String(got) > String(want) : op === '>=' ? String(got) >= String(want) : Number(got) <= Number(want);
      return ok !== negate;
    };
  });
}
