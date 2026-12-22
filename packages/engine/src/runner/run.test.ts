import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { OrgInfo } from '../auth/org.js';
import { SafeConnection } from '../safe/safe-connection.js';
import { FakeOrg, fields, makeRecords } from '../test/fake-org.js';
import { NO_WAIT } from '../test/fake-transport.js';
import { readCsvZipTable, readDuckTable, readSqliteTable, readZip } from '../test/read-output.js';
import type { RunConfig } from './config.js';
import { type FilesStageContext, planExport, type RunEvent, runExport } from './run.js';
import { checkResume, inspectResume } from './resume.js';
import Database from 'better-sqlite3-multiple-ciphers';

const ORG: OrgInfo = {
  orgId: '00D000000000000AAA',
  username: 'user@example.com',
  instanceUrl: 'https://example.my.salesforce.com',
  apiVersion: '62.0',
  isSandbox: false,
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'sfx-run-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function org(): FakeOrg {
  const o = new FakeOrg();
  // The fixtures fake million-record counts with 3-record Bulk pages, so the honest estimate is
  // hundreds of thousands of calls; give the org an allowance that covers it.
  o.api = { used: 0, max: 10_000_000 };
  o.add({
    describe: { name: 'Account', label: 'Account', custom: false, queryable: true, fields: fields(['Id', 'id'], ['Name', 'string'], ['Employees', 'int'], ['OwnerId', 'reference']).map((f) => (f.name === 'OwnerId' ? { ...f, referenceTo: ['User'], relationshipName: 'Owner' } : f)) },
    records: makeRecords('001', 5, (i) => ({ Name: `Acme ${i}`, Employees: i * 10, OwnerId: '005000000000000001' })),
  });
  o.add({
    describe: { name: 'Contact', label: 'Contact', custom: false, queryable: true, fields: fields(['Id', 'id'], ['LastName', 'string'], ['Active__c', 'boolean']) },
    records: makeRecords('003', 7, (i) => ({ LastName: `Smith "${i}"`, Active__c: i % 2 === 0 })),
    approxCount: 1_000_000, // forces Bulk
  });
  o.add({
    describe: { name: 'Invoice__c', label: 'Invoice', custom: true, queryable: true, fields: fields(['Id', 'id'], ['Amount__c', 'currency']) },
    records: makeRecords('a01', 3, (i) => ({ Amount__c: 100 + i })),
  });
  return o;
}

function cfg(over: Partial<RunConfig> = {}): RunConfig {
  return { preset: 'business', writer: 'sqlite', outDir: path.join(dir, 'out'), baseName: 'export', ...over };
}

function deps(o: FakeOrg, extra: Partial<Parameters<typeof runExport>[1]> = {}) {
  const conn = new SafeConnection(o.transport, { apiVersion: '62.0', retry: NO_WAIT });
  return {
    conn,
    org: ORG,
    toolVersion: '0.0.0-test',
    cacheDir: path.join(dir, 'cache'),
    tuning: { restPageSize: 2, bulkMaxRecords: 3, sleep: async () => {} },
    ...extra,
  };
}

describe('runExport', () => {
  it('exports every object (REST and Bulk) to SQLite with a matching manifest', async () => {
    const o = org();
    const events: RunEvent[] = [];
    const r = await runExport(cfg(), deps(o, { onEvent: (e) => events.push(e) }));
    expect(r.status).toBe('complete');
    const out = path.join(dir, 'out', 'export.sqlite');
    expect(readSqliteTable(out, 'Account').rows).toHaveLength(5);
    expect(readSqliteTable(out, 'Contact').rows.map((x) => x['LastName'])).toContain('Smith "3"');
    expect(readSqliteTable(out, 'Invoice__c').rows).toHaveLength(3);
    expect(readSqliteTable(out, '_relationships').rows[0]).toMatchObject({ child_object: 'Account', field: 'OwnerId', parent_object: 'User' });
    expect(readSqliteTable(out, '_runs').rows).toHaveLength(1);

    const byName = Object.fromEntries(r.manifest.objects.map((x) => [x.name, x]));
    expect(byName['Contact']).toMatchObject({ api: 'bulk', expected: 7, exported: 7, delta: 0, status: 'done' });
    expect(byName['Account']).toMatchObject({ api: 'rest', expected: 5, exported: 5, status: 'done' });
    expect(r.manifest.apiCallsUsed).toBeGreaterThan(0);
    expect(o.jobs.size).toBe(1);
    expect([...o.jobs.values()][0]?.deleted).toBe(true);
    // The journal/staging is removed after a completed run; a plaintext manifest is written next to the output.
    await expect(stat(path.join(dir, 'out', '.sf-exfil'))).rejects.toThrow();
    expect(r.outputs).toContain(path.join(dir, 'out', 'export.manifest.json'));
    expect(events.some((e) => e.type === 'plan')).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('keeps outputs private to the user', async () => {
    const mode = async (p: string) => ((await stat(p)).mode & 0o777).toString(8);
    const umaskBefore = process.umask(0o022);
    try {
      const out = path.join(dir, 'out');
      expect((await runExport(cfg(), deps(org()))).status).toBe('complete');
      expect(await mode(out)).toBe('700');
      expect(await mode(path.join(out, 'export.sqlite'))).toBe('600');
      expect(await mode(path.join(out, 'export.manifest.json'))).toBe('600');
      expect(process.umask()).toBe(0o022);

      // An output an older version left readable is made private when it's updated in place.
      await chmod(path.join(out, 'export.sqlite'), 0o644);
      await chmod(path.join(out, 'export.manifest.json'), 0o644);
      expect((await runExport(cfg(), deps(org()))).status).toBe('complete');
      expect(await mode(path.join(out, 'export.sqlite'))).toBe('600');
      expect(await mode(path.join(out, 'export.manifest.json'))).toBe('600');

      const duck = path.join(dir, 'duck');
      expect((await runExport(cfg({ writer: 'duckdb', outDir: duck }), deps(org()))).status).toBe('complete');
      expect(await mode(duck)).toBe('700');
      for (const f of await readdir(duck)) expect(`${f}: ${await mode(path.join(duck, f))}`).toBe(`${f}: 600`);
      expect(process.umask()).toBe(0o022);
    } finally {
      process.umask(umaskBefore);
    }
  });

  it('exports to csv-zip and DuckDB', async () => {
    const r1 = await runExport(cfg({ writer: 'csv-zip' }), deps(org()));
    const zip = await readZip(path.join(dir, 'out', 'export.zip'));
    expect([...zip.keys()].sort()).toEqual(['Account.csv', 'Contact.csv', 'Invoice__c.csv', '_fields.csv', '_objects.csv', '_relationships.csv', 'manifest.json']);
    expect(zip.get('Contact.csv')?.toString().split('\n')[0]).toBe('Id,LastName,Active__c');
    expect(r1.status).toBe('complete');
    expect(r1.manifest.csvFormulasEscaped).toBe(true);
    expect(r1.manifest.notes.some((n) => n.includes('formulas'))).toBe(true);

    const r2 = await runExport(cfg({ writer: 'duckdb', outDir: path.join(dir, 'duck') }), deps(org()));
    expect(r2.status).toBe('complete');
    expect(r2.manifest.csvFormulasEscaped).toBeUndefined();
    const t = await readDuckTable(path.join(dir, 'duck', 'export.duckdb'), 'Contact');
    expect(t.rows).toHaveLength(7);
    expect(t.columns.find((c) => c.name === 'Active__c')?.type).toBe('BOOLEAN');
  });

  it('resumes an interrupted run without duplicates or a second Bulk job', async () => {
    const o = org();
    const ac = new AbortController();
    const first = await runExport(
      cfg({ concurrency: { objects: 1 } }),
      deps(o, {
        signal: ac.signal,
        onEvent: (e) => {
          if (e.type === 'progress' && e.object === 'Contact' && e.rows >= 3) ac.abort();
        },
      }),
    );
    expect(first.status).toBe('paused');
    expect(first.stopReason).toBe('Cancelled');
    expect(o.jobCreates()).toBe(1);

    const second = await runExport(cfg({ concurrency: { objects: 1 } }), deps(o));
    expect(second.status).toBe('complete');
    expect(second.manifest.run.resumed).toBe(true);
    expect(o.jobCreates()).toBe(1);
    const rows = readSqliteTable(path.join(dir, 'out', 'export.sqlite'), 'Contact').rows;
    expect(rows).toHaveLength(7);
    expect(new Set(rows.map((x) => x['Id'])).size).toBe(7);
    // Account finished before the interruption and must not have been re-queried after resume.
    const accountQueriesAfter = o.transport.requests.slice(-60).filter((q) => q.path.includes('FROM+Account+ORDER'));
    expect(accountQueriesAfter.length).toBeLessThanOrEqual(3);
  });

  it('keeps every page of an object that failed midway when the run is later resumed', async () => {
    const o = org();
    // Account reads 5 records in REST pages of 2. Its second page fails once with a
    // non-retryable error, after the first page has been written and journalled.
    let failNext = true;
    const orig = o.transport.request.bind(o.transport);
    o.transport.request = async (req) => {
      const q = decodeURIComponent(req.path.replace(/\+/g, ' '));
      if (failNext && q.includes('FROM Account WHERE Id >')) {
        failNext = false;
        return new Response(JSON.stringify([{ errorCode: 'MALFORMED_QUERY', message: 'page went wrong' }]), { status: 400 });
      }
      return orig(req);
    };
    // Then the run pauses (Ctrl+C) while Contact is exporting.
    const ac = new AbortController();
    const first = await runExport(
      cfg({ concurrency: { objects: 1 } }),
      deps(o, { signal: ac.signal, onEvent: (e) => e.type === 'progress' && e.object === 'Contact' && ac.abort() }),
    );
    expect(first.status).toBe('paused');

    const second = await runExport(cfg({ concurrency: { objects: 1 } }), deps(o));
    expect(second.status).toBe('complete');
    const rows = readSqliteTable(path.join(dir, 'out', 'export.sqlite'), 'Account').rows;
    expect(rows.map((x) => x['Id']).sort()).toEqual(makeRecords('001', 5).map((x) => x['Id']));
    expect(second.manifest.objects.find((x) => x.name === 'Account')).toMatchObject({ status: 'done', exported: 5, expected: 5 });
  });

  it('restarts an object whose Bulk job expired between runs', async () => {
    const o = org();
    const ac = new AbortController();
    await runExport(
      cfg({ concurrency: { objects: 1 } }),
      deps(o, { signal: ac.signal, onEvent: (e) => e.type === 'progress' && e.object === 'Contact' && ac.abort() }),
    );
    for (const j of o.jobs.values()) j.deleted = true; // results expired
    const r = await runExport(cfg({ concurrency: { objects: 1 } }), deps(o));
    expect(r.status).toBe('complete');
    expect(o.jobCreates()).toBe(2);
    expect(readSqliteTable(path.join(dir, 'out', 'export.sqlite'), 'Contact').rows).toHaveLength(7);
  });

  it('pauses below the API safety floor and resumes later', async () => {
    const o = org();
    o.api = { used: 7_000_000, max: 10_000_000 };
    o.usagePerCall = 200_000; // other integrations are busy
    const first = await runExport(cfg({ concurrency: { objects: 1 } }), deps(o));
    expect(first.status).toBe('paused');
    expect(first.stopReason).toMatch(/safety floor/);
    expect(first.outputs).toEqual([]);

    o.api = { used: 0, max: 10_000_000 }; // a new day
    o.usagePerCall = 1;
    const second = await runExport(cfg({ concurrency: { objects: 1 } }), deps(o));
    expect(second.status).toBe('complete');
    expect(second.manifest.run.resumed).toBe(true);
    for (const t of ['Account', 'Contact', 'Invoice__c']) {
      expect(readSqliteTable(path.join(dir, 'out', 'export.sqlite'), t).rows.length).toBeGreaterThan(0);
    }
  });

  it('does not start at all when already below the floor', async () => {
    const o = org();
    o.api = { used: 95_000, max: 100_000 };
    const r = await runExport(cfg(), deps(o));
    expect(r.status).toBe('paused');
    expect(o.transport.requests.some((q) => q.path.includes('/jobs/query'))).toBe(false);
  });

  it('refuses to start when the estimate plus margin exceeds the measured headroom', async () => {
    const o = org();
    o.api = { used: 7_999_900, max: 10_000_000 }; // ~100 calls left above the 20% floor
    const r = await runExport(cfg(), deps(o));
    expect(r.status).toBe('paused');
    expect(r.stopReason).toMatch(/needs about \d+ API calls \(estimate \d+ plus a 25% margin\), but only \d+ can be used before the 20% safety floor/);
    expect(o.transport.requests.some((q) => q.path.includes('/jobs/query'))).toBe(false);
    expect(r.manifest.objects.every((x) => x.exported === 0)).toBe(true);

    o.api = { used: 0, max: 10_000_000 }; // allowance recovered: the same run resumes
    const again = await runExport(cfg(), deps(o));
    expect(again.status).toBe('complete');
  });

  it('fails closed when the API allowance cannot be read', async () => {
    const o = org();
    o.reportsLimits = false;
    const r = await runExport(cfg(), deps(o));
    expect(r.status).toBe('paused');
    expect(r.stopReason).toMatch(/Could not read the org's daily API allowance/);
    expect(o.transport.requests.some((q) => q.path.includes('/jobs/query'))).toBe(false);
  });

  it('checks the daily Bulk job allowance before creating jobs', async () => {
    const o = org();
    o.bulkJobs = { used: 10_000, max: 10_000 };
    const r = await runExport(cfg(), deps(o));
    expect(r.status).toBe('paused');
    expect(r.stopReason).toMatch(/Bulk API jobs .* only 0 are left/);
    expect(o.transport.requests.some((q) => q.path.includes('/jobs/query'))).toBe(false);
  });

  it('planExport previews the run without writing anything', async () => {
    const o = org();
    const plan = await planExport(cfg(), deps(o));
    expect(plan.plans.map((p) => p.object).sort()).toEqual(['Account', 'Contact', 'Invoice__c']);
    expect(plan.budget.apiCalls).toBeGreaterThan(0);
    expect(plan.budgetProblem).toBeUndefined();
    await expect(stat(path.join(dir, 'out'))).rejects.toThrow();
    expect(o.transport.requests.some((q) => q.method !== 'GET' && !q.path.includes('composite/batch'))).toBe(false);

    const r = await runExport(cfg(), deps(o));
    expect(r.manifest.objects.map((x) => x.name).sort()).toEqual(plan.plans.map((p) => p.object).sort());
  });

  it('exports field history only for the selected objects when asked', async () => {
    const o = org();
    for (const name of ['AccountHistory', 'Invoice__History']) {
      o.add({ describe: { name, label: name, custom: name.endsWith('__History'), queryable: true, fields: fields(['Id', 'id'], ['Field', 'string']) }, records: makeRecords('017', 2) });
    }
    const all = await planExport(cfg(), deps(o));
    expect(all.plans.map((p) => p.object)).toEqual(expect.arrayContaining(['AccountHistory', 'Invoice__History']));
    const sel = await planExport(cfg({ preset: 'none', objects: ['Account', 'Invoice__History'], history: 'selected' }), deps(o));
    expect(sel.plans.map((p) => p.object).sort()).toEqual(['Account', 'AccountHistory']);
    expect(sel.warnings.some((w) => w.includes('history objects listed in objects') && w.includes('Invoice__History'))).toBe(true);
    const none = await planExport(cfg({ history: 'none' }), deps(o));
    expect(none.plans.map((p) => p.object).some((n) => n.endsWith('History'))).toBe(false);
  });

  it('planExport reports the budget problem a run would stop on', async () => {
    const o = org();
    o.api = { used: 7_999_900, max: 10_000_000 };
    const plan = await planExport(cfg(), deps(o));
    expect(plan.budgetProblem).toMatch(/needs about \d+ API calls/);
  });

  it('isolates per-object failures and reports them', async () => {
    const o = org();
    o.add({
      describe: { name: 'Broken__c', label: 'Broken', custom: true, queryable: true, fields: fields(['Id', 'id']) },
      records: makeRecords('a02', 2),
      queryError: { status: 400, errorCode: 'INVALID_FIELD', message: 'No such column' },
    });
    const r = await runExport(cfg({ objects: ['Ghost__c'] }), deps(o));
    expect(r.status).toBe('partial');
    const broken = r.manifest.objects.find((x) => x.name === 'Broken__c');
    expect(broken).toMatchObject({ status: 'failed' });
    expect(broken?.error).toMatch(/No such column/);
    expect(r.manifest.notExported).toContainEqual({ name: 'Ghost__c', reason: 'Not found in the org, or not visible to this user' });
    expect(readSqliteTable(path.join(dir, 'out', 'export.sqlite'), 'Account').rows).toHaveLength(5);
  });

  it('counts objects missing from recordCount to choose Bulk for large ones', async () => {
    const o = org();
    o.add({
      describe: { name: 'AccountHistory', label: 'Account History', custom: false, queryable: true, fields: fields(['Id', 'id'], ['Field', 'string']) },
      records: makeRecords('017', 4),
      approxCount: undefined,
      // recordCount does not report history objects; make the exact COUNT() look large.
      count: 2_000_000,
    });
    const orig = o.transport.request.bind(o.transport);
    o.transport.request = async (req) => {
      if (req.path.includes('recordCount')) {
        const res = await orig(req);
        const body = (await res.json()) as { sObjects: Array<{ name: string }> };
        return new Response(JSON.stringify({ sObjects: body.sObjects.filter((x) => x.name !== 'AccountHistory') }), { status: 200 });
      }
      return orig(req);
    };
    const r = await runExport(cfg(), deps(o));
    expect(r.manifest.objects.find((x) => x.name === 'AccountHistory')).toMatchObject({ api: 'bulk', exported: 4 });
    // Planning counted it in a composite batch, not with a call of its own.
    expect(o.transport.requests.some((q) => q.method === 'POST' && q.path.endsWith('/composite/batch') && (q.body ?? '').includes('COUNT()'))).toBe(true);
  });

  it('exports objects that cannot be sorted by Id with an unordered query', async () => {
    const o = org();
    o.add({
      describe: { name: 'LoginLog__c', label: 'Login log', custom: true, queryable: true, fields: fields(['Id', 'id'], ['User__c', 'string']) },
      records: makeRecords('a05', 4, (i) => ({ User__c: `u${i}` })),
      unsortable: true,
    });
    const r = await runExport(cfg(), deps(o));
    expect(r.status).toBe('complete');
    expect(r.manifest.objects.find((x) => x.name === 'LoginLog__c')).toMatchObject({ api: 'rest', exported: 4, status: 'done' });
    expect(readSqliteTable(path.join(dir, 'out', 'export.sqlite'), 'LoginLog__c').rows).toHaveLength(4);
  });

  it('keeps every row of setup objects whose Id is a shared placeholder', async () => {
    const o = org();
    o.add({
      describe: { name: 'PageInfo__c', label: 'Page info', custom: true, queryable: true, fields: fields(['Id', 'id'], ['DurableId', 'string'], ['Name', 'string']) },
      records: [1, 2, 3].map((i) => ({ Id: '000000000000000AAA', DurableId: `066${i}`, Name: `Page ${i}` })),
    });
    const r = await runExport(cfg(), deps(o));
    expect(r.manifest.objects.find((x) => x.name === 'PageInfo__c')).toMatchObject({ expected: 3, exported: 3, status: 'done' });
    const q = o.transport.requests.map((x) => decodeURIComponent(x.path)).filter((p) => p.includes('FROM PageInfo__c') && !p.includes('COUNT()'));
    expect(q.every((p) => !p.includes('ORDER BY'))).toBe(true);
  });

  it("explains count gaps for objects whose COUNT() is known to over-count", async () => {
    const o = org();
    o.add({ describe: { name: 'RecordType', label: 'Record Type', custom: false, queryable: true, fields: fields(['Id', 'id']) }, records: makeRecords('012', 2) });
    const orig = o.transport.request.bind(o.transport);
    o.transport.request = async (req) =>
      req.path.includes(encodeURIComponent('SELECT COUNT() FROM RecordType'))
        ? new Response(JSON.stringify({ totalSize: 5, done: true, records: [] }), { status: 200 })
        : orig(req);
    const r = await runExport(cfg({ objects: ['RecordType'] }), deps(o));
    expect(r.manifest.objects.find((x) => x.name === 'RecordType')).toMatchObject({ expected: 5, exported: 2, countNote: expect.stringContaining('COUNT()') });
    expect(r.manifest.objects.find((x) => x.name === 'Account')?.countNote).toBeUndefined();
  });

  it('falls back to REST when Bulk does not support an object', async () => {
    const o = org();
    const contact = o.objects.get('Contact');
    if (contact) contact.bulkUnsupported = true;
    const r = await runExport(cfg(), deps(o));
    expect(r.status).toBe('complete');
    expect(r.manifest.objects.find((x) => x.name === 'Contact')).toMatchObject({ api: 'rest', exported: 7 });
  });

  it('warns when the user lacks View All Data', async () => {
    const o = org();
    o.perms.PermissionsViewAllData = false;
    const r = await runExport(cfg(), deps(o));
    expect(r.manifest.warnings.join(' ')).toMatch(/View All Data/);
    expect(r.manifest.permissions).toEqual({ viewAllData: false, apiEnabled: true });
  });

  it('encrypts outputs and does not write a plaintext manifest', async () => {
    const r = await runExport(cfg({ encrypt: true }), deps(org(), { password: 'hunter22-but-longer' }));
    expect(r.outputs).toEqual([path.join(dir, 'out', 'export.sqlite')]);
    expect(await readdir(path.join(dir, 'out'))).not.toContain('export.manifest.json');
    expect(readSqliteTable(r.outputs[0] as string, 'Account', 'hunter22-but-longer').rows).toHaveLength(5);
    await expect(runExport(cfg({ encrypt: true }), deps(org()))).rejects.toThrow(/password/);
    // A short password is refused before anything is written, whichever front end sent it.
    await expect(runExport(cfg({ encrypt: true, outDir: path.join(dir, 'short') }), deps(org(), { password: 'eleven-char' }))).rejects.toThrow(/12 characters/);
    await expect(readdir(path.join(dir, 'short'))).rejects.toThrow();
  });

  it('never sends a request outside the read-only allowlist', async () => {
    const o = org();
    await runExport(cfg({ writer: 'csv-zip' }), deps(o));
    const methods = new Set(o.transport.requests.map((q) => `${q.method} ${q.path.replace(/\?.*$/, '').replace(/\/v62\.0\/.*?(jobs\/query|composite\/batch|query|sobjects|limits).*/, '/$1')}`));
    for (const m of methods) expect(m).toMatch(/^(GET|POST \/services\/data\/jobs\/query|POST \/services\/data\/composite\/batch|DELETE \/services\/data\/jobs\/query)/);
  });
});

/** Make the first N matching REST queries fail with a non-retryable error. */
function failQueries(o: FakeOrg, match: string, times = 1) {
  let left = times;
  const orig = o.transport.request.bind(o.transport);
  o.transport.request = async (req) => {
    const q = decodeURIComponent(req.path.replace(/\+/g, ' '));
    if (left > 0 && q.includes(match)) {
      left--;
      return new Response(JSON.stringify([{ errorCode: 'MALFORMED_QUERY', message: 'page went wrong' }]), { status: 400 });
    }
    return orig(req);
  };
  return { set: (n: number) => (left = n) };
}

const DAY = 24 * 3600_000;
const workDir = () => path.join(dir, 'out', '.sf-exfil');

describe('files scope "linked"', () => {
  /** A files stage that only reports which IDs the journal holds. */
  function spyStage(seen: { ids: Record<string, boolean>; count: number }) {
    return async (ctx: FilesStageContext) => {
      seen.count = ctx.journal.exportedIdCount();
      for (const id of ['001000000000000001', '001000000000000005', '003000000000000007', '005000000000000001']) seen.ids[id] = ctx.journal.wasExported(id);
      return { count: 0, downloaded: 0, failed: 0, skipped: 0, totalBytes: 0, checksumMatches: 0, checksumMismatches: 0, failures: [] };
    };
  }

  it('records exported IDs (REST and Bulk) only for the linked scope', async () => {
    const seen = { ids: {} as Record<string, boolean>, count: 0 };
    const objects = ['Account', 'Contact'];
    await runExport(cfg({ preset: 'none', objects, files: { enabled: true, scope: 'linked' } }), deps(org(), { files: spyStage(seen) }));
    expect(seen.count).toBe(12);
    expect(seen.ids).toEqual({ '001000000000000001': true, '001000000000000005': true, '003000000000000007': true, '005000000000000001': false });

    const all = { ids: {} as Record<string, boolean>, count: 0 };
    await runExport(cfg({ preset: 'none', objects, files: { enabled: true }, outDir: path.join(dir, 'all') }), deps(org(), { files: spyStage(all) }));
    expect(all.count).toBe(0);
  });

  it('keeps the recorded IDs across a pause and resume', async () => {
    const o = org();
    const ac = new AbortController();
    const c = cfg({ preset: 'none', objects: ['Account'], files: { enabled: true, scope: 'linked' } });
    const first = await runExport(c, {
      ...deps(o, { files: spyStage({ ids: {}, count: 0 }) }),
      signal: ac.signal,
      onEvent: (e) => {
        if (e.type === 'progress' && e.object === 'Account' && e.rows >= 2) ac.abort();
      },
    });
    expect(first.status).toBe('paused');
    const seen = { ids: {} as Record<string, boolean>, count: 0 };
    const second = await runExport(c, deps(o, { files: spyStage(seen) }));
    expect(second.manifest.run.resumed).toBe(true);
    expect(seen.count).toBe(5);
    expect(seen.ids['001000000000000001']).toBe(true);
  });
});

describe('ContentDocumentLink', () => {
  const docId = (i: number) => `069${String(i).padStart(15, '0')}`;
  function withLinks(docs = 5) {
    const o = org();
    o.add({ describe: { name: 'ContentDocument', label: 'Document', custom: false, queryable: true, fields: fields(['Id', 'id'], ['Title', 'string']) }, records: Array.from({ length: docs }, (_, i) => ({ Id: docId(i + 1), Title: `Doc ${i + 1}` })) });
    o.add({
      describe: { name: 'ContentDocumentLink', label: 'Link', custom: false, queryable: true, fields: fields(['Id', 'id'], ['ContentDocumentId', 'reference'], ['LinkedEntityId', 'reference'], ['ShareType', 'picklist']) },
      records: Array.from({ length: docs }, (_, i) => [1, 2].map((k) => ({ Id: `06A${String(i * 10 + k).padStart(15, '0')}`, ContentDocumentId: docId(i + 1), LinkedEntityId: k === 1 ? '001000000000000001' : '005000000000000001', ShareType: 'V' }))).flat(),
      requireFilterOn: 'ContentDocumentId',
      bulkUnsupported: true,
    });
    return o;
  }

  it('is exported as an object, in batches of documents, by every writer', async () => {
    for (const writer of ['sqlite', 'duckdb', 'csv-zip'] as const) {
      const o = withLinks();
      const r = await runExport(cfg({ preset: 'none', objects: ['ContentDocumentLink'], writer, outDir: path.join(dir, writer) }), deps(o));
      expect(r.status).toBe('complete');
      const m = r.manifest.objects.find((x) => x.name === 'ContentDocumentLink');
      expect(m).toMatchObject({ api: 'driven', exported: 10, expected: null, status: 'done' });
      expect(m?.countNote).toMatch(/can't be counted/);
      expect(o.jobCreates()).toBe(0);
      const out = r.outputs[0] as string;
      const rows =
        writer === 'sqlite' ? readSqliteTable(out, 'ContentDocumentLink').rows : writer === 'duckdb' ? (await readDuckTable(out, 'ContentDocumentLink')).rows : (await readCsvZipTable(out, 'ContentDocumentLink')).rows;
      expect(rows).toHaveLength(10);
    }
  });

  it('pauses between batches and resumes after the last finished document', async () => {
    const o = withLinks(5);
    const ac = new AbortController();
    // Batches of 2 documents: pause after the first batch has been written.
    const small = { ...deps(o), tuning: { restPageSize: 2, bulkMaxRecords: 3, sleep: async () => {} } };
    const REG = (await import('../discovery/classify.js')).REGISTRY;
    const orig = REG.drivenBy['ContentDocumentLink'];
    REG.drivenBy['ContentDocumentLink'] = { keyObject: 'ContentDocument', field: 'ContentDocumentId', batch: 2 };
    try {
      const first = await runExport(cfg({ preset: 'none', objects: ['ContentDocumentLink'] }), {
        ...small,
        signal: ac.signal,
        onEvent: (e) => {
          if (e.type === 'progress' && e.object === 'ContentDocumentLink' && e.rows >= 4) ac.abort();
        },
      });
      expect(first.status).toBe('paused');
      const linkQueries = () => o.transport.requests.filter((q) => decodeURIComponent(q.path).includes('FROM ContentDocumentLink')).length;
      const before = linkQueries();
      const second = await runExport(cfg({ preset: 'none', objects: ['ContentDocumentLink'] }), deps(o));
      expect(second.status).toBe('complete');
      expect(second.manifest.run.resumed).toBe(true);
      // Documents 1–2 were done; the rest take two more batches.
      expect(linkQueries() - before).toBe(2);
      const rows = readSqliteTable(path.join(dir, 'out', 'export.sqlite'), 'ContentDocumentLink').rows;
      expect(rows).toHaveLength(10);
      expect(new Set(rows.map((x) => x['Id'])).size).toBe(10);
    } finally {
      if (orig) REG.drivenBy['ContentDocumentLink'] = orig;
    }
  });
});

describe('resume and re-run', () => {
  it('retries a failed object once in the same run, continuing after its last good page', async () => {
    const o = org();
    failQueries(o, 'FROM Account WHERE Id >');
    const r = await runExport(cfg({ concurrency: { objects: 1 } }), deps(o));
    expect(r.status).toBe('complete');
    expect(readSqliteTable(path.join(dir, 'out', 'export.sqlite'), 'Account').rows).toHaveLength(5);
    // Page 1 (no "Id >") was read once only: the retry continued after it.
    const firstPage = o.transport.requests.filter((q) => {
      const d = decodeURIComponent(q.path.replace(/\+/g, ' '));
      return d.includes('FROM Account ORDER BY Id');
    });
    expect(firstPage).toHaveLength(1);
  });

  it('keeps a partial run resumable: a re-run retries only what failed', async () => {
    const o = org();
    const fail = failQueries(o, 'FROM Invoice__c', 100);
    const first = await runExport(cfg(), deps(o));
    expect(first.status).toBe('partial');
    expect(first.manifest.run.retryUntil).toBeDefined();
    expect(first.manifest.objects.find((x) => x.name === 'Invoice__c')).toMatchObject({ status: 'failed' });
    expect(inspectResume(path.join(dir, 'out'))).toMatchObject({ status: 'partial', objects: { done: 2, failed: 1 } });

    fail.set(0);
    const mark = o.transport.requests.length;
    const second = await runExport(cfg(), deps(o));
    expect(second.status).toBe('complete');
    expect(second.manifest.run.resumed).toBe(true);
    const later = o.transport.requests.slice(mark).map((q) => decodeURIComponent(q.path.replace(/\+/g, ' ')));
    expect(later.some((q) => q.includes('FROM Invoice__c ORDER BY Id'))).toBe(true);
    expect(later.some((q) => /FROM (Account|Contact) /.test(q) && !q.includes('COUNT()'))).toBe(false);
    expect(o.jobCreates()).toBe(1);
    for (const t of ['Account', 'Contact', 'Invoice__c']) expect(readSqliteTable(path.join(dir, 'out', 'export.sqlite'), t).rows.length).toBeGreaterThan(0);
    await expect(stat(workDir())).rejects.toThrow();
  });

  it('pulls everything again when a partial run is re-run more than 7 days after it started', async () => {
    const o = org();
    const fail = failQueries(o, 'FROM Invoice__c', 100);
    expect((await runExport(cfg(), deps(o))).status).toBe('partial');
    fail.set(0);
    const later = new Date(Date.now() + 8 * DAY);
    const r = await runExport(cfg(), deps(o, { now: () => later }));
    expect(r.status).toBe('complete');
    expect(r.manifest.run.resumed).toBe(false);
    expect(r.manifest.run.resumeNote).toMatch(/more than 7 days ago/);
    expect(o.jobCreates()).toBe(2);
  });

  it('does not keep the journal when a partial run has nothing to retry', async () => {
    const r = await runExport(cfg({ objects: ['Ghost__c'] }), deps(org()));
    expect(r.status).toBe('partial');
    expect(r.manifest.run.retryUntil).toBeUndefined();
    await expect(stat(workDir())).rejects.toThrow();
  });

  it('resumes with the object list it started with, even when the org has new objects', async () => {
    const o = org();
    const ac = new AbortController();
    await runExport(cfg({ concurrency: { objects: 1 } }), deps(o, { signal: ac.signal, onEvent: (e) => e.type === 'progress' && e.object === 'Contact' && ac.abort() }));
    o.add({ describe: { name: 'Newbie__c', label: 'New', custom: true, queryable: true, fields: fields(['Id', 'id']) }, records: makeRecords('a09', 2) });
    const r = await runExport(cfg({ concurrency: { objects: 1 } }), deps(o));
    expect(r.manifest.run.resumed).toBe(true);
    expect(r.status).toBe('complete');
    expect(r.manifest.objects.map((x) => x.name)).not.toContain('Newbie__c');
    expect(r.manifest.warnings.join(' ')).toMatch(/1 object\(s\) selected by these settings were not part of the export being resumed \(Newbie__c\)/);
  });

  it('says why it starts over when the settings changed', async () => {
    const o = org();
    const ac = new AbortController();
    await runExport(cfg({ concurrency: { objects: 1 } }), deps(o, { signal: ac.signal, onEvent: (e) => e.type === 'progress' && ac.abort() }));
    expect(checkResume(cfg({ columnMode: 'text' }), ORG.orgId)).toMatchObject({ found: true, resumable: false, reason: expect.stringContaining('(columnMode)') });
    expect(checkResume(cfg({ concurrency: { objects: 3 } }), ORG.orgId)).toMatchObject({ found: true, resumable: true });
    expect(checkResume(cfg(), '00D000000000000BBB')).toMatchObject({ resumable: false, reason: expect.stringMatching(/different org/) });
    const events: RunEvent[] = [];
    const r = await runExport(cfg({ columnMode: 'text' }), deps(o, { onEvent: (e) => events.push(e) }));
    expect(r.manifest.run.resumed).toBe(false);
    expect(r.manifest.run.resumeNote).toMatch(/settings changed \(columnMode\)/);
    expect(r.manifest.warnings.join(' ')).toMatch(/Not resuming the earlier export/);
    expect(events.find((e) => e.type === 'plan')).toMatchObject({ resumed: false, resumeNote: expect.stringContaining('columnMode') });
  });

  it('cold-resumes from the settings stored in the journal', async () => {
    const o = org();
    const ac = new AbortController();
    const original = cfg({ concurrency: { objects: 1 }, exclude: ['Invoice__c'] });
    await runExport(original, deps(o, { signal: ac.signal, onEvent: (e) => e.type === 'progress' && e.object === 'Contact' && ac.abort() }));
    const found = inspectResume(path.join(dir, 'out'));
    expect(found).toMatchObject({ status: 'paused', config: original, objects: { total: 2 } });
    const r = await runExport(found?.config as RunConfig, deps(o));
    expect(r.status).toBe('complete');
    expect(r.manifest.run.resumed).toBe(true);
    expect(JSON.stringify(found)).not.toMatch(/password|token/i);
  });

  it('refuses to share an output folder with another running export, and takes over a stale lock', async () => {
    const o = org();
    await mkdir(workDir(), { recursive: true });
    // A live process (this one) holds it.
    await writeFile(path.join(workDir(), 'lock'), JSON.stringify({ pid: process.pid, host: (await import('node:os')).hostname(), startedAt: 'x' }));
    await expect(runExport(cfg(), deps(o))).rejects.toThrow(/Another export is using this output folder/);
    // A process that no longer runs: taken over.
    await writeFile(path.join(workDir(), 'lock'), JSON.stringify({ pid: 2 ** 22 + 12345, host: (await import('node:os')).hostname(), startedAt: 'x' }));
    expect((await runExport(cfg(), deps(o))).status).toBe('complete');
  });

  it('restarts an object whose staged pages disappeared instead of skipping them', async () => {
    const o = org();
    const ac = new AbortController();
    await runExport(cfg({ concurrency: { objects: 1 } }), deps(o, { signal: ac.signal, onEvent: (e) => e.type === 'progress' && e.object === 'Contact' && e.rows >= 3 && ac.abort() }));
    const db = new Database(path.join(dir, 'out', 'export.sqlite'));
    db.exec('DROP TABLE "_stage_Contact"');
    db.close();
    const r = await runExport(cfg({ concurrency: { objects: 1 } }), deps(o));
    expect(r.status).toBe('complete');
    expect(readSqliteTable(path.join(dir, 'out', 'export.sqlite'), 'Contact').rows).toHaveLength(7);
  });

  it('re-exports finished objects of an encrypted CSV export, which keeps no plaintext between runs', async () => {
    const o = org();
    const fail = failQueries(o, 'FROM Invoice__c', 100);
    const pw = { password: 'correct horse battery' };
    expect((await runExport(cfg({ writer: 'csv-zip', encrypt: true }), deps(o, pw))).status).toBe('partial');
    expect(await readdir(workDir())).not.toContain('csv');
    fail.set(0);
    const r = await runExport(cfg({ writer: 'csv-zip', encrypt: true }), deps(o, pw));
    expect(r.status).toBe('complete');
    expect(r.manifest.warnings.join(' ')).toMatch(/2 object\(s\) finished earlier .* exported again/);
    expect(r.manifest.objects.every((x) => x.status === 'done' && x.exported > 0)).toBe(true);
  });

  it('records each object in _objects and keeps a failed object\'s previous table', async () => {
    const o = org();
    const out = path.join(dir, 'out', 'export.sqlite');
    const first = await runExport(cfg(), deps(o));
    const fail = failQueries(o, 'FROM Invoice__c', 100);
    const second = await runExport(cfg(), deps(o));
    expect(second.status).toBe('partial');
    const rows = Object.fromEntries(readSqliteTable(out, '_objects').rows.map((r) => [r['object'], r]));
    expect(rows['Account']).toMatchObject({ status_last_run: 'done', last_success_run_id: second.manifest.run.runId, rows: 5 });
    expect(rows['Invoice__c']).toMatchObject({ status_last_run: 'failed', last_success_run_id: first.manifest.run.runId, rows: 3 });
    expect(String(rows['Invoice__c']?.['error'])).toMatch(/page went wrong/);
    expect(readSqliteTable(out, 'Invoice__c').rows).toHaveLength(3);
    // Staging of the failed object is kept for the retry; nothing else is left behind.
    const db = new Database(out, { readonly: true });
    const stages = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%stage%'`).all() as Array<{ name: string }>).map((x) => x.name);
    db.close();
    expect(stages).toEqual(['_stage_Invoice__c']);
    fail.set(0);
  });

  it('keeps tables of objects no longer selected, or prunes them when asked', async () => {
    for (const writer of ['sqlite', 'duckdb'] as const) {
      const o = org();
      const outDir = path.join(dir, writer);
      const file = path.join(outDir, `export.${writer === 'sqlite' ? 'sqlite' : 'duckdb'}`);
      const read = async (t: string) => (writer === 'sqlite' ? readSqliteTable(file, t) : readDuckTable(file, t));
      await runExport(cfg({ writer, outDir }), deps(o));
      const kept = await runExport(cfg({ writer, outDir, exclude: ['Invoice__c'] }), deps(o));
      expect(kept.manifest.pruned).toBeUndefined();
      expect((await read('Invoice__c')).rows).toHaveLength(3);
      const status = (await read('_objects')).rows.find((r) => r['object'] === 'Invoice__c');
      expect(status).toMatchObject({ status_last_run: 'not_selected' });

      const pruned = await runExport(cfg({ writer, outDir, exclude: ['Invoice__c'], prune: true }), deps(o));
      expect(pruned.manifest.pruned).toEqual(['Invoice__c']);
      await expect(read('Invoice__c')).rejects.toThrow();
      expect((await read('_objects')).rows.map((r) => r['object']).sort()).toEqual(['Account', 'Contact']);
    }
  });
});

describe('run log', () => {
  const logs = (e: RunEvent[]) => e.filter((x): x is Extract<RunEvent, { type: 'log' }> => x.type === 'log');
  let n = 0;
  const logName = () => `test-${process.pid}-${++n}`;

  it('writes a private per-run log of phases, objects and requests', async () => {
    const o = org();
    const events: RunEvent[] = [];
    const r = await runExport(cfg({ logging: { level: 'debug' } }), deps(o, { logName: logName(), onEvent: (e) => events.push(e) }));
    expect(r.status).toBe('complete');
    expect(r.logFile).toBeDefined();
    const file = r.logFile as string;
    expect(path.basename(path.dirname(path.dirname(file)))).toBe('logs');
    const text = await readFile(file, 'utf8');
    expect(text).toMatch(/INFO {2}Phase: export/);
    expect(text).toMatch(/INFO {2}\[Contact\] Started \(bulk\)\./);
    expect(text).toMatch(/INFO {2}\[Contact\] Bulk job 750\w+ created\./);
    expect(text).toMatch(/INFO {2}\[Account\] Done: 5 rows\./);
    expect(text).toMatch(/DEBUG \[Account\] GET query → 200 in \d+ ms/);
    expect(text).toMatch(/INFO {2}API usage today: /);
    expect(text).toMatch(/INFO {2}Run complete\./);
    expect(text).not.toMatch(/Bearer|access_token/i);
    expect(events.find((e) => e.type === 'plan')).toMatchObject({ logFile: file });
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it('sends log lines to live consoles from info up by default, marking ones that restate events', async () => {
    const o = org();
    const events: RunEvent[] = [];
    await runExport(cfg(), deps(o, { logName: logName(), onEvent: (e) => events.push(e) }));
    const lines = logs(events);
    expect(lines.some((l) => l.level === 'debug')).toBe(false);
    expect(lines.find((l) => l.msg === 'Done: 5 rows.')).toMatchObject({ object: 'Account', restates: true, level: 'info' });
    expect(events.find((e) => e.type === 'api')).toMatchObject({ max: 10_000_000, floorPct: 20 });

    const debug: RunEvent[] = [];
    await runExport(cfg({ outDir: path.join(dir, 'out2') }), deps(org(), { logName: logName(), logEvents: 'debug', onEvent: (e) => debug.push(e) }));
    expect(logs(debug).some((l) => l.level === 'debug')).toBe(true);
  });

  it('logs retries with the object they belong to', async () => {
    const o = org();
    let left = 1;
    const orig = o.transport.request.bind(o.transport);
    o.transport.request = async (req) => {
      if (left > 0 && decodeURIComponent(req.path.replace(/\+/g, ' ')).includes('FROM Account ORDER BY Id')) {
        left--;
        return new Response(JSON.stringify([{ errorCode: 'SERVER_UNAVAILABLE', message: 'busy' }]), { status: 503 });
      }
      return orig(req);
    };
    const events: RunEvent[] = [];
    const r = await runExport(cfg(), deps(o, { logName: logName(), onEvent: (e) => events.push(e) }));
    expect(r.status).toBe('complete');
    const retry = logs(events).find((l) => l.level === 'warn' && l.msg.includes('HTTP 503 SERVER_UNAVAILABLE on GET query; retry 1 of 6'));
    expect(retry?.object).toBe('Account');
  });

  it('writes no file when logging is off, and a changed log level still resumes', async () => {
    const o = org();
    const ac = new AbortController();
    const first = await runExport(
      cfg({ concurrency: { objects: 1 }, logging: { level: 'off' } }),
      deps(o, {
        logName: logName(),
        signal: ac.signal,
        onEvent: (e) => {
          if (e.type === 'progress' && e.object === 'Contact' && e.rows >= 3) ac.abort();
        },
      }),
    );
    expect(first.status).toBe('paused');
    expect(first.logFile).toBeUndefined();
    const second = await runExport(cfg({ concurrency: { objects: 1 }, logging: { level: 'debug', retain: 3 } }), deps(o, { logName: logName() }));
    expect(second.manifest.run.resumed).toBe(true);
    expect(second.status).toBe('complete');
  });
});

describe('modified since', () => {
  function dated() {
    const o = org();
    o.add({
      describe: { name: 'Deal__c', label: 'Deal', custom: true, queryable: true, fields: fields(['Id', 'id'], ['Name', 'string'], ['LastModifiedDate', 'datetime']) },
      // a0X…1–3 are old, 4–8 are from 2026.
      records: makeRecords('a0X', 8, (i) => ({ Name: `Deal ${i}`, LastModifiedDate: i < 3 ? '2025-01-01T00:00:00.000Z' : `2026-03-0${i}T00:00:00.000Z` })),
    });
    o.add({ describe: { name: 'Plain__c', label: 'Plain', custom: true, queryable: true, fields: fields(['Id', 'id'], ['Name', 'string']) }, records: makeRecords('a0Y', 3) });
    return o;
  }

  it('exports only records modified since a date, with filtered expected counts', async () => {
    const r = await runExport(cfg({ preset: 'none', objects: ['Deal__c', 'Plain__c'], modifiedSince: '2026-01-01' }), deps(dated()));
    expect(r.status).toBe('complete');
    expect(r.manifest.cutoff).toEqual({ value: '2026-01-01', at: '2026-01-01T00:00:00.000Z', source: 'fixed' });
    const deal = r.manifest.objects.find((x) => x.name === 'Deal__c');
    expect(deal).toMatchObject({ exported: 5, expected: 5, cutoffField: 'LastModifiedDate' });
    expect(deal?.soql).toContain('WHERE LastModifiedDate >= 2026-01-01T00:00:00Z');
    expect(r.manifest.objects.find((x) => x.name === 'Plain__c')).toMatchObject({ exported: 3, cutoffNote: expect.stringMatching(/in full/) });
    expect(readSqliteTable(path.join(dir, 'out', 'export.sqlite'), 'Deal__c').rows).toHaveLength(5);
  });

  it('keeps the window of a relative cut-off when a run is resumed later', async () => {
    const o = dated();
    const c = cfg({ preset: 'none', objects: ['Deal__c'], modifiedSince: '30d' });
    const ac = new AbortController();
    const start = new Date('2026-03-31T00:00:00.000Z');
    const first = await runExport(c, {
      ...deps(o, { now: () => start }),
      signal: ac.signal,
      onEvent: (e) => {
        if (e.type === 'progress' && e.object === 'Deal__c' && e.rows >= 2) ac.abort();
      },
    });
    expect(first.status).toBe('paused');
    // Five days later, "30d" would start on 6 March; the resumed run keeps 1 March.
    const second = await runExport(c, deps(o, { now: () => new Date('2026-04-05T00:00:00.000Z') }));
    expect(second.manifest.run.resumed).toBe(true);
    expect(second.manifest.cutoff?.at).toBe('2026-03-01T00:00:00.000Z');
    expect(second.manifest.objects[0]).toMatchObject({ exported: 5, expected: 5 });
  });

  it('refuses a cut-off in the future', async () => {
    await expect(runExport(cfg({ preset: 'none', objects: ['Deal__c'], modifiedSince: '2999-01-01' }), deps(dated()))).rejects.toThrow(/future/);
  });
});
