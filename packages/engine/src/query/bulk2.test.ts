import { describe, expect, it } from 'vitest';
import { SafeConnection } from '../safe/safe-connection.js';
import { FakeTransport, NO_WAIT, json } from '../test/fake-transport.js';
import { BulkJobExpiredError, BulkJobFailedError, readBulk } from './bulk2.js';
import type { SourceItem } from './source.js';

const V = '/services/data/v62.0';
const JOB = '750000000000001AAA';
const noSleep = async () => {};

function setup(pages: Array<{ csv: string; next: string | null }>, states = ['InProgress', 'JobComplete']) {
  const t = new FakeTransport();
  t.onJson('POST', `${V}/jobs/query`, { id: JOB, operation: 'query', state: 'UploadComplete' });
  let poll = 0;
  t.on('GET', `${V}/jobs/query/${JOB}`, () => json({ id: JOB, operation: 'query', state: states[Math.min(poll++, states.length - 1)], errorMessage: 'boom' }));
  t.on('GET', new RegExp(`^${V}/jobs/query/${JOB}/results\\?(.*)$`), (_req, m) => {
    const params = new URLSearchParams(m[1]);
    const idx = params.get('locator') ? Number(params.get('locator')?.slice(1)) : 0;
    const p = pages[idx];
    if (!p) return json([{ message: 'bad locator' }], 400);
    return new Response(p.csv, { status: 200, headers: { 'Content-Type': 'text/csv', 'Sforce-Locator': p.next ?? 'null' } });
  });
  t.on('DELETE', `${V}/jobs/query/${JOB}`, () => new Response(null, { status: 204 }));
  return { t, conn: new SafeConnection(t, { apiVersion: '62.0', retry: NO_WAIT }) };
}

async function collect(gen: AsyncGenerator<SourceItem>) {
  const items: SourceItem[] = [];
  for await (const i of gen) items.push(i);
  return items;
}

describe('readBulk', () => {
  it('creates a job, polls, streams pages by locator and deletes the job', async () => {
    const { t, conn } = setup([
      { csv: '"Id","Name","Note"\n"001A","Acme","line1\nline2"\n"001B","",""\n', next: 'L1' },
      { csv: '"Id","Name","Note"\n"001C","O""Brien","x"\n', next: null },
    ]);
    const jobs: string[] = [];
    const items = await collect(readBulk(conn, { soql: 'SELECT Id, Name, Note FROM Account', sleep: noSleep, onJob: (j) => void jobs.push(j.id) }));
    expect(jobs).toEqual([JOB]);
    expect(items).toHaveLength(2);
    expect(items[0]?.batch).toEqual({ columns: ['Id', 'Name', 'Note'], rows: [['001A', 'Acme', 'line1\nline2'], ['001B', null, null]] });
    expect(items[0]?.checkpoint).toEqual({ kind: 'bulk', jobId: JOB, nextLocator: 'L1' });
    expect(items[1]?.batch.rows).toEqual([['001C', 'O"Brien', 'x']]);
    expect(items.map((i) => i.done)).toEqual([false, true]);
    expect(t.requests.at(-1)?.method).toBe('DELETE');
    expect(t.requests.some((r) => r.path.includes('maxRecords=25000'))).toBe(true);
  });

  it('resumes an existing job at a locator without creating a new one', async () => {
    const { t, conn } = setup([
      { csv: 'Id\n001A\n', next: 'L1' },
      { csv: 'Id\n001B\n', next: null },
    ]);
    const items = await collect(readBulk(conn, { soql: 'x', sleep: noSleep, resume: { jobId: JOB, locator: 'L1' } }));
    expect(items.flatMap((i) => i.batch.rows)).toEqual([['001B']]);
    expect(t.requests.some((r) => r.method === 'POST')).toBe(false);
    expect(t.requests.at(-1)?.method).toBe('DELETE');
  });

  it('reports failed jobs', async () => {
    const { conn } = setup([], ['InProgress', 'Failed']);
    await expect(collect(readBulk(conn, { soql: 'SELECT Id FROM Account', sleep: noSleep }))).rejects.toBeInstanceOf(BulkJobFailedError);
  });

  it('reports expired jobs on resume', async () => {
    const t = new FakeTransport();
    t.onJson('GET', `${V}/jobs/query/${JOB}`, [{ errorCode: 'NOT_FOUND', message: 'gone' }], 404);
    const conn = new SafeConnection(t, { apiVersion: '62.0', retry: NO_WAIT });
    await expect(collect(readBulk(conn, { soql: 'x', sleep: noSleep, resume: { jobId: JOB, locator: null } }))).rejects.toBeInstanceOf(BulkJobExpiredError);
  });

  it('retries a page whose body stream breaks mid-way, without duplicating rows', async () => {
    const { t, conn } = setup([{ csv: 'Id\n001A\n001B\n', next: null }]);
    let calls = 0;
    const broken = new FakeTransport();
    broken.on('GET', /\/results\?/, (req) => {
      calls++;
      if (calls === 1) {
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new TextEncoder().encode('Id\n001A\n'));
            c.error(Object.assign(new Error('terminated'), { code: 'UND_ERR_SOCKET' }));
          },
        });
        return new Response(stream, { status: 200, headers: { 'Sforce-Locator': 'null' } });
      }
      return t.request(req);
    });
    broken.on('*', /.*/, (req) => t.request(req));
    const c2 = new SafeConnection(broken, { apiVersion: '62.0', retry: NO_WAIT });
    const items = await collect(readBulk(c2, { soql: 'SELECT Id FROM Account', sleep: noSleep }));
    expect(items.flatMap((i) => i.batch.rows)).toEqual([['001A'], ['001B']]);
    expect(calls).toBe(2);
    void conn;
  });

  it('reports each poll of a job that is still running, with the time waited', async () => {
    const { conn } = setup([{ csv: 'Id\n001A\n', next: null }], ['UploadComplete', 'InProgress', 'InProgress', 'JobComplete']);
    const polls: Array<[string, number]> = [];
    await collect(
      readBulk(conn, { soql: 'SELECT Id FROM Account', sleep: noSleep, poll: { initialMs: 1000, factor: 2, maxMs: 3000 }, onPoll: (j, ms) => polls.push([j.state, ms]) }),
    );
    expect(polls).toEqual([
      ['UploadComplete', 0],
      ['InProgress', 1000],
      ['InProgress', 3000],
    ]);
  });
});
