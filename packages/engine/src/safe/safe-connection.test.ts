import { describe, expect, it } from 'vitest';
import { ApiError, ApiLimitError, WriteBlockedError } from '../errors.js';
import { FakeTransport, NO_WAIT, json } from '../test/fake-transport.js';
import { SafeConnection } from './safe-connection.js';

const V = '/services/data/v62.0';
const JOB = '750000000000001AAA';

function setup() {
  const t = new FakeTransport();
  const conn = new SafeConnection(t, { apiVersion: '62.0', retry: NO_WAIT });
  return { t, conn };
}

describe('SafeConnection', () => {
  it('builds data paths', () => {
    const { conn } = setup();
    expect(conn.dataPath('limits')).toBe(`${V}/limits`);
    expect(conn.dataPath('/sobjects')).toBe(`${V}/sobjects`);
  });

  it('rejects malformed api versions', () => {
    expect(() => new SafeConnection(new FakeTransport(), { apiVersion: '62' })).toThrow();
  });

  it('blocks writes before they reach the transport', async () => {
    const { t, conn } = setup();
    await expect(
      conn.request({ method: 'POST', path: `${V}/sobjects/Account`, body: '{"Name":"x"}' }),
    ).rejects.toBeInstanceOf(WriteBlockedError);
    await expect(conn.request({ method: 'DELETE', path: `${V}/jobs/query/${JOB}` })).rejects.toBeInstanceOf(
      WriteBlockedError,
    );
    expect(t.requests).toHaveLength(0);
  });

  it('only allows abort/delete of jobs it created', async () => {
    const { t, conn } = setup();
    t.onJson('POST', `${V}/jobs/query`, { id: JOB, operation: 'query', state: 'UploadComplete' });
    t.on('PATCH', `${V}/jobs/query/${JOB}`, () => json({ id: JOB, state: 'Aborted' }));
    t.on('DELETE', `${V}/jobs/query/${JOB}`, () => new Response(null, { status: 204 }));

    await expect(conn.abortQueryJob(JOB)).rejects.toBeInstanceOf(WriteBlockedError);
    const job = await conn.createQueryJob('query', 'SELECT Id FROM Account');
    expect(job.id).toBe(JOB);
    expect(JSON.parse(t.requests[0]?.body ?? '{}')).toMatchObject({ operation: 'query', contentType: 'CSV' });
    await conn.abortQueryJob(JOB);
    await conn.deleteQueryJob(JOB);
    expect(conn.ownedJobIds.has(JOB)).toBe(false);
    await expect(conn.deleteQueryJob(JOB)).rejects.toBeInstanceOf(WriteBlockedError);
  });

  it('maps Salesforce errors', async () => {
    const { t, conn } = setup();
    t.onJson('GET', `${V}/sobjects/Nope/describe`, [{ errorCode: 'NOT_FOUND', message: 'The requested resource does not exist' }], 404);
    const err = await conn.getData('sobjects/Nope/describe').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 404, errorCode: 'NOT_FOUND' });
  });

  it('treats exhausted daily limits as fatal', async () => {
    const { t, conn } = setup();
    t.onJson('GET', `${V}/limits`, [{ errorCode: 'REQUEST_LIMIT_EXCEEDED', message: 'TotalRequests Limit exceeded.' }], 403);
    await expect(conn.getData('limits')).rejects.toBeInstanceOf(ApiLimitError);
    expect(t.requests).toHaveLength(1);
  });

  it('retries transient failures and counts requests', async () => {
    const { t, conn } = setup();
    let n = 0;
    t.on('GET', `${V}/limits`, () => (++n < 3 ? json([{ message: 'busy' }], 503) : json({ DailyApiRequests: {} })));
    await expect(conn.getData('limits')).resolves.toEqual({ DailyApiRequests: {} });
    expect(conn.requestCount).toBe(3);
  });

  it('retries concurrency limit errors', async () => {
    const t = new FakeTransport();
    let n = 0;
    t.on('GET', `${V}/limits`, () =>
      ++n === 1
        ? json([{ errorCode: 'REQUEST_LIMIT_EXCEEDED', message: 'ConcurrentPerOrgLongTxn Limit exceeded.' }], 403)
        : json({}),
    );
    const c = new SafeConnection(t, { apiVersion: '62.0', retry: NO_WAIT });
    await expect(c.getData('limits')).resolves.toEqual({});
    expect(n).toBe(2);
  });

  it('gives up after the retry budget', async () => {
    const t = new FakeTransport();
    t.onJson('GET', `${V}/limits`, [{ message: 'down' }], 500);
    const c = new SafeConnection(t, { apiVersion: '62.0', retry: { ...NO_WAIT, retries: 2 } });
    await expect(c.getData('limits')).rejects.toMatchObject({ status: 500 });
    expect(t.requests).toHaveLength(3);
  });

  it('composite batch sends only GET sub-requests', async () => {
    const { t, conn } = setup();
    t.onJson('POST', `${V}/composite/batch`, { hasErrors: false, results: [{ statusCode: 200, result: { name: 'Account' } }] });
    const r = await conn.compositeBatchGet(['sobjects/Account/describe']);
    expect(r[0]?.result).toEqual({ name: 'Account' });
    const body = JSON.parse(t.requests[0]?.body ?? '{}') as { batchRequests: Array<{ method: string; url: string }> };
    expect(body.batchRequests).toEqual([{ method: 'GET', url: `${V}/sobjects/Account/describe` }]);
  });

  it('does not expose its transport', () => {
    const { conn } = setup();
    expect(Object.keys(conn)).not.toContain('transport');
    expect((conn as unknown as Record<string, unknown>)['transport']).toBeUndefined();
  });

  it('reports each attempt and scheduled retry, without query strings', async () => {
    const { t, conn } = setup();
    t.on('GET', /query/, () => json([{ errorCode: 'SERVER_UNAVAILABLE', message: 'busy' }], 503), 1);
    t.onJson('GET', /query/, { totalSize: 0, done: true, records: [] });
    const seen: unknown[] = [];
    conn.onRequest((e) => seen.push(e));
    await conn.getData(`query?q=${encodeURIComponent('SELECT Id FROM Account')}`);
    expect(seen).toEqual([
      { kind: 'response', method: 'GET', resource: 'query', status: 503, ms: expect.any(Number), attempt: 0 },
      { kind: 'retry', method: 'GET', resource: 'query', error: 'HTTP 503 SERVER_UNAVAILABLE', attempt: 1, retries: 6, delayMs: expect.any(Number) },
      { kind: 'response', method: 'GET', resource: 'query', status: 200, ms: expect.any(Number), attempt: 1 },
    ]);
    expect(JSON.stringify(seen)).not.toContain('SELECT');
  });
});
