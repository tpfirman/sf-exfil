import { describe, expect, it } from 'vitest';
import { SafeConnection } from '../safe/safe-connection.js';
import { FakeTransport, NO_WAIT, json } from '../test/fake-transport.js';
import { f } from '../test/fixtures/global.js';
import { readRestKeyset } from './rest-keyset.js';
import type { SourceItem } from './source.js';
import { toCell } from './source.js';

const FIELDS = [f('Id', 'id'), f('Name'), f('Amount', 'currency'), f('Active', 'boolean'), f('When', 'datetime')];
const ids = (n: number) => Array.from({ length: n }, (_, i) => `001${String(i).padStart(15, '0')}`);

/** Fake org: serves keyset pages from a sorted list of ids, splitting into REST batches of 3. */
function fakeOrg(all: string[], opts: { unsortable?: boolean; error?: string } = {}) {
  const t = new FakeTransport();
  const queries: string[] = [];
  const pageOf = (soql: string) => {
    const after = /Id > '([^']+)'/.exec(soql)?.[1];
    const m = /LIMIT (\d+)/.exec(soql);
    const limit = m ? Number(m[1]) : Infinity;
    return all.filter((id) => !after || id > after).slice(0, limit);
  };
  const rec = (id: string) => ({ attributes: { type: 'X' }, Id: id, Name: `n${id.slice(-2)}`, Amount: 1.5, Active: true, When: '2024-01-02T03:04:05.000+0000' });
  t.on('GET', /\/(query|queryAll)\?q=(.*)$/, (_req, m) => {
    const soql = decodeURIComponent(m[2] ?? '');
    queries.push(soql);
    if (opts.error) return json([{ errorCode: 'MALFORMED_QUERY', message: opts.error }], 400);
    if (opts.unsortable && soql.includes('ORDER BY')) {
      return json([{ errorCode: 'MALFORMED_QUERY', message: 'X: column Id is not supported in ORDER BY clause' }], 400);
    }
    const page = pageOf(soql);
    const first = page.slice(0, 3);
    return json({ totalSize: page.length, done: page.length <= 3, records: first.map(rec), nextRecordsUrl: page.length > 3 ? `/services/data/v62.0/query/01g-${queries.length}-3` : undefined });
  });
  t.on('GET', /\/query\/01g-(\d+)-(\d+)$/, (_req, m) => {
    const page = pageOf(queries[Number(m[1]) - 1] ?? '');
    const from = Number(m[2]);
    const chunk = page.slice(from, from + 3);
    const more = from + 3 < page.length;
    return json({ totalSize: page.length, done: !more, records: chunk.map(rec), nextRecordsUrl: more ? `/services/data/v62.0/query/01g-${m[1]}-${from + 3}` : undefined });
  });
  return { t, queries, conn: new SafeConnection(t, { apiVersion: '62.0', retry: NO_WAIT }) };
}

async function collect(gen: AsyncGenerator<SourceItem>) {
  const items: SourceItem[] = [];
  for await (const i of gen) items.push(i);
  return items;
}

describe('readRestKeyset', () => {
  it('pages by Id, follows nextRecordsUrl, normalises values', async () => {
    const all = ids(12);
    const { conn, queries } = fakeOrg(all);
    const items = await collect(readRestKeyset(conn, { object: 'X', fields: FIELDS, pageSize: 5 }));
    const rows = items.flatMap((i) => i.batch.rows);
    expect(rows.map((r) => r[0])).toEqual(all);
    expect(rows[0]).toEqual([all[0], 'n00', '1.5', 'true', '2024-01-02T03:04:05.000Z']);
    expect(items.map((i) => i.done)).toEqual([false, false, true]);
    expect(queries[0]).toBe('SELECT Id, Name, Amount, Active, When FROM X ORDER BY Id LIMIT 5');
    expect(queries[1]).toContain(`WHERE Id > '${all[4]}'`);
  });

  it('emits a final done item when the total is an exact multiple of the page size', async () => {
    const { conn } = fakeOrg(ids(10));
    const items = await collect(readRestKeyset(conn, { object: 'X', fields: FIELDS, pageSize: 5 }));
    expect(items.map((i) => [i.batch.rows.length, i.done])).toEqual([[5, false], [5, false], [0, true]]);
  });

  it('resumes after a given Id and ANDs the required filter', async () => {
    const all = ids(8);
    const { conn, queries } = fakeOrg(all);
    const items = await collect(readRestKeyset(conn, { object: 'X', fields: FIELDS, pageSize: 100, afterId: all[5], where: "Status = 'Online'" }));
    expect(items.flatMap((i) => i.batch.rows.map((r) => r[0]))).toEqual(all.slice(6));
    expect(queries[0]).toContain(`WHERE (Status = 'Online') AND Id > '${all[5]}'`);
    expect(items.at(-1)?.checkpoint).toEqual({ kind: 'rest', lastId: all[7] });
  });

  it('handles an empty object', async () => {
    const { conn } = fakeOrg([]);
    const items = await collect(readRestKeyset(conn, { object: 'X', fields: FIELDS }));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ done: true, batch: { rows: [] } });
  });

  it('falls back to an unordered query when the object cannot be sorted by Id', async () => {
    const { conn, queries } = fakeOrg(ids(7), { unsortable: true });
    const items = await collect(readRestKeyset(conn, { object: 'X', fields: FIELDS, pageSize: 5, where: "Name != 'z'" }));
    expect(items.flatMap((i) => i.batch.rows.map((r) => r[0]))).toEqual(ids(7));
    expect(queries[1]).toBe("SELECT Id, Name, Amount, Active, When FROM X WHERE Name != 'z'");
    expect(items.at(-1)?.done).toBe(true);
    expect(items.every((i) => i.checkpoint.kind === 'rest' && i.checkpoint.unordered)).toBe(true);
  });

  it('does not hide other query errors', async () => {
    const { conn } = fakeOrg(ids(2), { error: 'No such column' });
    await expect(collect(readRestKeyset(conn, { object: 'X', fields: FIELDS }))).rejects.toThrow(/No such column/);
  });

  it('uses queryAll when including deleted records', async () => {
    const { conn, t } = fakeOrg(ids(1));
    await collect(readRestKeyset(conn, { object: 'X', fields: FIELDS, includeDeleted: true }));
    expect(t.requests[0]?.path).toContain('/queryAll?q=');
  });
});

describe('toCell', () => {
  it.each([
    [null, null],
    ['', null],
    [0, '0'],
    [12.5, '12.5'],
    [false, 'false'],
    ['x', 'x'],
    [{ a: 1 }, '{"a":1}'],
  ])('%j -> %j', (v, out) => expect(toCell(v)).toBe(out));
});
