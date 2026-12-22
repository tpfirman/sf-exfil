import { describe, expect, it } from 'vitest';
import { SafeConnection } from '../safe/safe-connection.js';
import { FakeOrg, fields, makeRecords } from '../test/fake-org.js';
import { NO_WAIT } from '../test/fake-transport.js';
import { checkAccess, probeSoql } from './access.js';

const plan = (object: string, names: string[], extra: { where?: string; includeDeleted?: boolean } = {}) => ({
  object,
  fields: names.map((name) => ({ name, label: name, type: 'string' })),
  includeDeleted: extra.includeDeleted ?? false,
  ...(extra.where ? { where: extra.where } : {}),
});

describe('checkAccess', () => {
  it('reports the objects whose export query fails, 25 objects per call', async () => {
    const o = new FakeOrg();
    for (let i = 0; i < 30; i++) o.add({ describe: { name: `Obj${i}__c`, label: 'x', custom: true, queryable: true, fields: fields(['Id', 'id']) }, records: makeRecords('a00', 2) });
    o.add({
      describe: { name: 'Secret__c', label: 'x', custom: true, queryable: true, fields: fields(['Id', 'id']) },
      records: [],
      queryError: { status: 403, errorCode: 'INSUFFICIENT_ACCESS', message: 'insufficient access rights on object id' },
    });
    o.add({ describe: { name: 'Fls__c', label: 'x', custom: true, queryable: true, fields: fields(['Id', 'id'], ['Salary__c', 'currency']) }, records: [], deniedFields: ['Salary__c'] });
    const conn = new SafeConnection(o.transport, { apiVersion: '62.0', retry: NO_WAIT });
    const plans = [...Array.from({ length: 30 }, (_, i) => plan(`Obj${i}__c`, ['Id'])), plan('Secret__c', ['Id']), plan('Fls__c', ['Id', 'Salary__c'], { includeDeleted: true })];
    const progress: number[] = [];
    const r = await checkAccess(conn, plans, { onProgress: (d) => progress.push(d) });
    expect(r.checked).toBe(32);
    expect(r.apiCalls).toBe(2);
    expect(progress).toEqual([25, 32]);
    expect(r.failures).toEqual([
      { object: 'Secret__c', errorCode: 'INSUFFICIENT_ACCESS', message: 'insufficient access rights on object id' },
      { object: 'Fls__c', errorCode: 'INVALID_FIELD', message: "No such column 'Salary__c' on entity 'Fls__c'." },
    ]);
    // Only composite batches were sent, and the deleted-records object was probed with queryAll.
    expect(o.transport.requests.every((q) => q.method === 'POST' && q.path.endsWith('/composite/batch'))).toBe(true);
    expect(o.transport.requests[1]?.body).toContain('/queryAll?q=');
  });

  it('probes the same filter, and falls back to COUNT() for a query too long for a URL', () => {
    expect(probeSoql(plan('Knowledge__kav', ['Id', 'Title'], { where: "PublishStatus = 'Online'" }))).toBe("SELECT Id, Title FROM Knowledge__kav WHERE PublishStatus = 'Online' LIMIT 1");
    const wide = plan('Wide__c', Array.from({ length: 900 }, (_, i) => `A_Long_Field_Name_${i}__c`), { where: "X = 'y'" });
    expect(probeSoql(wide)).toBe("SELECT COUNT() FROM Wide__c WHERE X = 'y'");
  });

  it('probes a driven object with a placeholder key filter, which Salesforce requires', async () => {
    const drivenBy = { keyObject: 'ContentDocument', field: 'ContentDocumentId', batch: 200 };
    const cdl = { ...plan('ContentDocumentLink', ['Id', 'LinkedEntityId']), drivenBy };
    expect(probeSoql(cdl)).toBe("SELECT Id, LinkedEntityId FROM ContentDocumentLink WHERE ContentDocumentId = '000000000000000AAA' LIMIT 1");
    const o = new FakeOrg();
    o.add({ describe: { name: 'ContentDocumentLink', label: 'x', custom: false, queryable: true, fields: fields(['Id', 'id'], ['LinkedEntityId', 'reference']) }, records: [], requireFilterOn: 'ContentDocumentId' });
    const conn = new SafeConnection(o.transport, { apiVersion: '62.0', retry: NO_WAIT });
    expect((await checkAccess(conn, [cdl])).failures).toEqual([]);
    expect((await checkAccess(conn, [plan('ContentDocumentLink', ['Id', 'LinkedEntityId'])])).failures[0]?.errorCode).toBe('MALFORMED_QUERY');
  });

  it('checks nothing for an empty plan', async () => {
    const o = new FakeOrg();
    const r = await checkAccess(new SafeConnection(o.transport, { apiVersion: '62.0', retry: NO_WAIT }), []);
    expect(r).toEqual({ checked: 0, failures: [], apiCalls: 0 });
  });
});
