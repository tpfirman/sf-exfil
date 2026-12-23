import { describe, expect, it } from 'vitest';
import { classifyObject } from '../discovery/classify.js';
import { ACCOUNT, describe as d, f, g } from '../test/fixtures/global.js';
import { estimateBudget, isPlanProblem, type ObjectPlan, planObject } from './plan.js';

const account = classifyObject(g('Account'));

describe('planObject', () => {
  it('uses REST below the threshold and Bulk above it', () => {
    const small = planObject(account, ACCOUNT, 10);
    const big = planObject(account, ACCOUNT, 2_000_000);
    expect(isPlanProblem(small) ? null : small.api).toBe('rest');
    expect(isPlanProblem(big) ? null : big.api).toBe('bulk');
  });

  it('uses REST when the count is unknown or Bulk is unsupported', () => {
    expect((planObject(account, ACCOUNT, undefined) as ObjectPlan).api).toBe('rest');
    const cs = classifyObject(g('CaseStatus'));
    expect((planObject(cs, d('CaseStatus', [f('Id', 'id')]), 10_000_000) as ObjectPlan).api).toBe('rest');
  });

  it('builds SOQL from selected fields and required filters', () => {
    const kav = classifyObject(g('Knowledge__kav'));
    const p = planObject(kav, d('Knowledge__kav', [f('Id', 'id'), f('Title')]), 5) as ObjectPlan;
    expect(p.soql).toBe("SELECT Id, Title FROM Knowledge__kav WHERE PublishStatus = 'Online'");
    expect(p.where).toBe("PublishStatus = 'Online'");
    const a = planObject(account, ACCOUNT, 5) as ObjectPlan;
    expect(a.soql.startsWith('SELECT Id, Name,')).toBe(true);
    expect(a.skipped.map((s) => s.name)).toContain('BillingAddress');
  });

  it('switches wide small objects to Bulk', () => {
    const wide = d('Wide__c', [f('Id', 'id'), ...Array.from({ length: 500 }, (_, i) => f(`Some_Field_Name_${i}__c`))]);
    const p = planObject(classifyObject(g('Wide__c')), wide, 10) as ObjectPlan;
    expect(p.api).toBe('bulk');
    expect(p.reason).toMatch(/Too many fields/);
  });

  it('reports objects too wide for any single query', () => {
    const huge = d('Huge__c', [f('Id', 'id'), ...Array.from({ length: 4000 }, (_, i) => f(`A_Really_Long_Field_Name_${i}__c`))]);
    const p = planObject(classifyObject(g('Huge__c')), huge, 10);
    expect(isPlanProblem(p)).toBe(true);
  });

  it('filters on the first date field an object has when a cut-off is set', () => {
    const at = new Date('2024-01-01T00:00:00.000Z');
    const both = d('X__c', [f('Id', 'id'), f('CreatedDate', 'datetime'), f('SystemModstamp', 'datetime'), f('LastModifiedDate', 'datetime')]);
    const p = planObject(classifyObject(g('X__c')), both, 5, { cutoffAt: at }) as ObjectPlan;
    expect(p.where).toBe('LastModifiedDate >= 2024-01-01T00:00:00Z');
    expect(p.soql).toBe('SELECT Id, CreatedDate, SystemModstamp, LastModifiedDate FROM X__c WHERE LastModifiedDate >= 2024-01-01T00:00:00Z');
    expect(p.cutoffField).toBe('LastModifiedDate');
    // History objects only have CreatedDate.
    const hist = planObject(classifyObject(g('AccountHistory')), d('AccountHistory', [f('Id', 'id'), f('CreatedDate', 'datetime')]), 5, { cutoffAt: at }) as ObjectPlan;
    expect(hist.cutoffField).toBe('CreatedDate');
    // A field with the name but another type doesn't count.
    const none = planObject(classifyObject(g('Y__c')), d('Y__c', [f('Id', 'id'), f('LastModifiedDate', 'string')]), 5, { cutoffAt: at }) as ObjectPlan;
    expect(none.where).toBeUndefined();
    expect(none.cutoffNote).toMatch(/exported in full/);
    expect((planObject(account, ACCOUNT, 5) as ObjectPlan).cutoffNote).toBeUndefined();
  });

  it("skips date fields Salesforce won't filter on, and objects that refuse a date filter", () => {
    const at = new Date('2024-01-01T00:00:00.000Z');
    // ActivityFieldHistory: its usual date fields are not filterable.
    const notFilterable = { ...f('LastModifiedDate', 'datetime'), filterable: false };
    const afh = planObject(classifyObject(g('ActivityFieldHistory')), d('ActivityFieldHistory', [f('Id', 'id'), notFilterable]), 5, { cutoffAt: at }) as ObjectPlan;
    expect(afh.where).toBeUndefined();
    expect(afh.cutoffNote).toBe('No date field to filter on; exported in full.');
    // DataEncryptionKey says LastModifiedDate is filterable but refuses the filter (registry).
    const dek = planObject(classifyObject(g('DataEncryptionKey')), d('DataEncryptionKey', [f('Id', 'id'), f('LastModifiedDate', 'datetime')]), 5, { cutoffAt: at }) as ObjectPlan;
    expect(dek.where).toBeUndefined();
    expect(dek.cutoffNote).toMatch(/doesn't allow filtering.*exported in full/);
  });

  it('exports a driven object in full under a cut-off, and says so', () => {
    const cdl = classifyObject(g('ContentDocumentLink'));
    const desc = d('ContentDocumentLink', [f('Id', 'id'), f('LinkedEntityId', 'reference'), f('SystemModstamp', 'datetime')]);
    const p = planObject(cdl, desc, undefined, { cutoffAt: new Date('2024-01-01T00:00:00.000Z') }) as ObjectPlan;
    expect(p.api).toBe('driven');
    expect(p.where).toBeUndefined();
    expect(p.cutoffNote).toMatch(/exported in full/);
    expect((planObject(cdl, desc, undefined) as ObjectPlan).cutoffNote).toBeUndefined();
  });

  it('combines a cut-off with a required filter', () => {
    const kav = classifyObject(g('Knowledge__kav'));
    const p = planObject(kav, d('Knowledge__kav', [f('Id', 'id'), f('LastModifiedDate', 'datetime')]), 5, { cutoffAt: new Date('2025-06-30T12:00:00.000Z') }) as ObjectPlan;
    expect(p.where).toBe("(PublishStatus = 'Online') AND (LastModifiedDate >= 2025-06-30T12:00:00Z)");
  });

  it('carries includeDeleted', () => {
    expect((planObject(account, ACCOUNT, 1, { includeDeleted: true }) as ObjectPlan).includeDeleted).toBe(true);
  });
});

describe('estimateBudget', () => {
  it('estimates calls and percentage of remaining', () => {
    const rest = planObject(account, ACCOUNT, 4500) as ObjectPlan;
    const bulk = planObject(account, ACCOUNT, 1_000_000) as ObjectPlan;
    const b = estimateBudget([rest, bulk], { files: 100, remainingApiCalls: 10_000 });
    expect(b.breakdown.rest).toBe(3);
    expect(b.breakdown.bulk).toBe(8 + 40);
    expect(b.bulkJobs).toBe(1);
    expect(b.breakdown.files).toBe(100);
    expect(b.pctOfRemaining).toBeCloseTo((b.apiCalls / 10_000) * 100);
    expect(b.withOverhead).toBe(Math.ceil(b.apiCalls * 1.25));
  });
});
