import { describe, expect, it } from 'vitest';
import { SafeConnection } from '../safe/safe-connection.js';
import { FakeTransport, NO_WAIT, json } from '../test/fake-transport.js';
import { readDriven } from './driven.js';
import type { SourceItem } from './source.js';

const V = '/services/data/v62.0';
const docId = (i: number) => `069${String(i).padStart(15, '0')}`;
const linkId = (i: number, k: number) => `06A${String(i * 10 + k).padStart(15, '0')}`;
const FIELDS = [
  { name: 'Id', label: 'Id', type: 'id' },
  { name: 'ContentDocumentId', label: 'Doc', type: 'reference' },
  { name: 'LinkedEntityId', label: 'Entity', type: 'reference' },
];
const DRIVEN = { keyObject: 'ContentDocument', field: 'ContentDocumentId', batch: 200 };

/** 450 documents, two links each; link queries return 150 records per page with nextRecordsUrl. */
function org(docs = 450) {
  const t = new FakeTransport();
  const ids = Array.from({ length: docs }, (_, i) => docId(i + 1));
  const linkQueries: string[] = [];
  t.on('GET', new RegExp(`^${V}/(query|queryAll)\\?q=(.*)$`), (_req, m) => {
    const soql = decodeURIComponent(m[2] ?? '');
    if (soql.includes('FROM ContentDocument ') || soql.endsWith('FROM ContentDocument ORDER BY Id LIMIT 2000') || /FROM ContentDocument( |$)/.test(soql)) {
      const after = /Id > '(\w+)'/.exec(soql)?.[1] ?? '';
      const page = ids.filter((id) => id > after).slice(0, 2000);
      return json({ totalSize: page.length, done: true, records: page.map((Id) => ({ attributes: {}, Id })) });
    }
    linkQueries.push(`${m[1]}:${soql}`);
    const wanted = [...soql.matchAll(/'(069\w+)'/g)].map((x) => x[1] as string);
    const recs = wanted.flatMap((d) => [1, 2].map((k) => ({ attributes: {}, Id: linkId(Number(d.slice(3)), k), ContentDocumentId: d, LinkedEntityId: `001${d.slice(3)}` })));
    pages.set(`next-${linkQueries.length}`, recs.slice(150));
    return json({ totalSize: recs.length, done: recs.length <= 150, records: recs.slice(0, 150), ...(recs.length > 150 ? { nextRecordsUrl: `${V}/query/next-${linkQueries.length}` } : {}) });
  });
  const pages = new Map<string, unknown[]>();
  t.on('GET', new RegExp(`^${V}/query/(next-\\d+)$`), (_req, m) => json({ totalSize: 0, done: true, records: pages.get(m[1] ?? '') ?? [] }));
  return { conn: new SafeConnection(t, { apiVersion: '62.0', retry: NO_WAIT }), linkQueries };
}

async function collect(gen: AsyncGenerator<SourceItem>) {
  const items: SourceItem[] = [];
  for await (const i of gen) items.push(i);
  return items;
}

describe('readDriven', () => {
  it('reads links in batches of 200 documents, following nextRecordsUrl, and ends with done', async () => {
    const { conn, linkQueries } = org();
    const items = await collect(readDriven(conn, { object: 'ContentDocumentLink', fields: FIELDS, drivenBy: DRIVEN }));
    expect(linkQueries).toHaveLength(3);
    expect(linkQueries[0]).toMatch(/^query:SELECT Id, ContentDocumentId, LinkedEntityId FROM ContentDocumentLink WHERE ContentDocumentId IN \('069/);
    expect(items.map((i) => i.batch.rows.length)).toEqual([400, 400, 100, 0]);
    expect(items.map((i) => i.done)).toEqual([false, false, false, true]);
    expect(items[0]?.checkpoint).toEqual({ kind: 'driven', lastKeyId: docId(200) });
    const all = items.flatMap((i) => i.batch.rows.map((r) => r[0]));
    expect(new Set(all).size).toBe(900);
  });

  it('resumes after the last finished document without reading earlier ones again', async () => {
    const { conn, linkQueries } = org();
    const items = await collect(readDriven(conn, { object: 'ContentDocumentLink', fields: FIELDS, drivenBy: DRIVEN, afterKeyId: docId(400) }));
    expect(linkQueries).toHaveLength(1);
    expect(items.flatMap((i) => i.batch.rows).map((r) => r[1])).not.toContain(docId(400));
    expect(items.flatMap((i) => i.batch.rows)).toHaveLength(100);
  });

  it('reads only given key IDs, and uses queryAll for deleted records', async () => {
    const { conn, linkQueries } = org();
    const items = await collect(
      readDriven(conn, { object: 'ContentDocumentLink', fields: FIELDS, drivenBy: DRIVEN, keyIds: [docId(3), docId(1), docId(3), 'not-an-id'], includeDeleted: true }),
    );
    expect(linkQueries).toEqual([expect.stringMatching(/^queryAll:.*IN \('069000000000000001', '069000000000000003'\)$/)]);
    expect(items.flatMap((i) => i.batch.rows)).toHaveLength(4);
  });

  it('yields one done item for an org without documents', async () => {
    const { conn, linkQueries } = org(0);
    const items = await collect(readDriven(conn, { object: 'ContentDocumentLink', fields: FIELDS, drivenBy: DRIVEN }));
    expect(linkQueries).toHaveLength(0);
    expect(items).toEqual([{ batch: { columns: ['Id', 'ContentDocumentId', 'LinkedEntityId'], rows: [] }, checkpoint: { kind: 'driven', lastKeyId: '' }, done: true }]);
  });
});
