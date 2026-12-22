import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SafeConnection } from '../safe/safe-connection.js';
import { FakeTransport, NO_WAIT, json } from '../test/fake-transport.js';
import { ACCOUNT, GLOBAL } from '../test/fixtures/global.js';
import { DescribeCache } from './cache.js';
import { approximateCounts, describeObjects, exactCounts } from './describe.js';
import { discover } from './discover.js';
import { checkPermissions } from './preflight.js';

const V = '/services/data/v62.0';

function conn(t: FakeTransport) {
  return new SafeConnection(t, { apiVersion: '62.0', retry: NO_WAIT });
}

describe('describeObjects', () => {
  it('batches 25 per composite call and collects errors', async () => {
    const t = new FakeTransport();
    t.on('POST', `${V}/composite/batch`, (req) => {
      const { batchRequests } = JSON.parse(req.body ?? '{}') as { batchRequests: Array<{ url: string }> };
      return json({
        hasErrors: true,
        results: batchRequests.map((b) => {
          const name = /sobjects\/([^/]+)\/describe/.exec(b.url)?.[1] ?? '';
          return name === 'Bad'
            ? { statusCode: 404, result: [{ errorCode: 'NOT_FOUND', message: 'nope' }] }
            : { statusCode: 200, result: { ...ACCOUNT, name, extraneous: 'dropped' } };
        }),
      });
    });
    const names = [...Array.from({ length: 29 }, (_, i) => `Obj${i}__c`), 'Bad'];
    const progress: number[] = [];
    const r = await describeObjects(conn(t), names, { onProgress: (d) => progress.push(d) });
    expect(t.requests).toHaveLength(2);
    expect(r.describes.size).toBe(29);
    expect(r.errors.get('Bad')).toBe('nope');
    expect(r.describes.get('Obj0__c')).not.toHaveProperty('extraneous');
    expect(progress).toEqual([25, 30]);
  });
});

describe('approximateCounts', () => {
  it('chunks object names to keep URLs short', async () => {
    const t = new FakeTransport();
    t.on('GET', /\/limits\/recordCount\?sObjects=(.*)$/, (_req, m) =>
      json({ sObjects: decodeURIComponent(m[1] ?? '').split(',').map((name) => ({ name, count: name.length })) }),
    );
    const names = Array.from({ length: 400 }, (_, i) => `Some_Long_Object_Name_${i}__c`);
    const counts = await approximateCounts(conn(t), names);
    expect(counts.size).toBe(400);
    expect(t.requests.length).toBeGreaterThan(1);
    for (const r of t.requests) expect(r.path.length).toBeLessThan(4200);
  });
});

describe('discover', () => {
  it('classifies and attaches counts only for exportable objects', async () => {
    const t = new FakeTransport();
    t.onJson('GET', `${V}/sobjects`, { sobjects: GLOBAL });
    t.on('GET', /\/limits\/recordCount/, (req) => {
      expect(req.path).not.toContain('UserRecordAccess');
      return json({ sObjects: [{ name: 'Account', count: 1234 }] });
    });
    const objs = await discover(conn(t));
    expect(objs.find((o) => o.name === 'Account')?.approxCount).toBe(1234);
    expect(objs.find((o) => o.name === 'Contact')?.approxCount).toBeUndefined();
  });
});

describe('checkPermissions', () => {
  it('warns when View All Data is missing', async () => {
    const t = new FakeTransport();
    t.onJson('GET', /\/query\?q=SELECT/, {
      totalSize: 1,
      done: true,
      records: [{ attributes: {}, PermissionsViewAllData: false, PermissionsApiEnabled: true }],
    });
    const p = await checkPermissions(conn(t));
    expect(p).toMatchObject({ viewAllData: false, apiEnabled: true });
    expect(p.warnings[0]).toMatch(/View All Data/);
  });
});

describe('DescribeCache', () => {
  it('round-trips and expires entries', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'sfx-cache-'));
    try {
      let now = Date.parse('2026-01-01T00:00:00Z');
      const c = new DescribeCache(dir, '00D000000000000AAA', '62.0', 1000, () => now);
      c.set('Account', ACCOUNT);
      await c.save();
      const c2 = new DescribeCache(dir, '00D000000000000AAA', '62.0', 1000, () => now);
      await c2.load();
      expect(c2.get('Account')?.name).toBe('Account');
      now += 2000;
      expect(c2.get('Account')).toBeUndefined();
      expect(await readFile(c.file, 'utf8')).not.toMatch(/token/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects path-like org ids', () => {
    expect(() => new DescribeCache('/tmp', '../../etc', '62.0')).toThrow();
  });
});

describe('exactCounts', () => {
  it('counts 25 objects per composite call, with filters and queryAll, and maps failures to null', async () => {
    const t = new FakeTransport();
    const seen: string[][] = [];
    t.on('POST', `${V}/composite/batch`, (req) => {
      const { batchRequests } = JSON.parse(req.body ?? '{}') as { batchRequests: Array<{ url: string }> };
      seen.push(batchRequests.map((b) => b.url));
      return json({
        hasErrors: true,
        results: batchRequests.map((b) =>
          b.url.includes('Broken') ? { statusCode: 500, result: [{ errorCode: 'UNKNOWN_EXCEPTION', message: 'x' }] } : { statusCode: 200, result: { totalSize: 7, done: true, records: [] } },
        ),
      });
    });
    const objects = Array.from({ length: 27 }, (_, i) => ({ name: i === 3 ? 'Broken' : `Obj${i}__c` }));
    objects[5] = { name: 'Filtered', where: "Status = 'Open'", includeDeleted: true } as (typeof objects)[number];
    const progress: number[] = [];
    const counts = await exactCounts(conn(t), objects, { onProgress: (d) => progress.push(d) });
    expect(seen.map((s) => s.length)).toEqual([25, 2]);
    expect(counts.get('Broken')).toBeNull();
    expect(counts.get('Obj0__c')).toBe(7);
    expect(counts.size).toBe(27);
    const filtered = decodeURIComponent(seen[0]?.[5] ?? '');
    expect(filtered).toBe(`${V}/queryAll?q=SELECT COUNT() FROM Filtered WHERE Status = 'Open'`);
    expect(progress).toEqual([25, 27]);
  });
});
