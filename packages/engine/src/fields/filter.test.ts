import { describe, expect, it } from 'vitest';
import { ACCOUNT } from '../test/fixtures/global.js';
import { BULK_SOQL_MAX, selectFields, soqlLength, splitFieldGroups } from './filter.js';

describe('selectFields', () => {
  it('skips compound, binary and deprecated fields, keeps components, Id first', () => {
    const { fields, skipped } = selectFields(ACCOUNT);
    const names = fields.map((f) => f.name);
    expect(names[0]).toBe('Id');
    expect(names).toContain('BillingStreet');
    expect(names).toContain('Location__Latitude__s');
    expect(names).toContain('Score__c');
    expect(names).not.toContain('BillingAddress');
    expect(names).not.toContain('Location__c');
    expect(names).not.toContain('Logo__c');
    expect(names).not.toContain('OldField');
    expect(Object.fromEntries(skipped.map((s) => [s.name, s.reason]))).toEqual({
      BillingAddress: 'compound',
      Location__c: 'compound',
      Logo__c: 'binary',
      OldField: 'deprecated',
    });
  });

  it('can exclude formula fields', () => {
    const { fields, skipped } = selectFields(ACCOUNT, { includeFormula: false });
    expect(fields.map((f) => f.name)).not.toContain('Score__c');
    expect(skipped.find((s) => s.name === 'Score__c')?.reason).toBe('formula');
  });
});

describe('splitFieldGroups', () => {
  it('keeps one group when it fits', () => {
    expect(splitFieldGroups('Account', ['Id', 'Name', 'Phone'], BULK_SOQL_MAX)).toEqual([['Id', 'Name', 'Phone']]);
  });

  it('splits wide objects into groups that each start with Id and fit the limit', () => {
    const names = ['Id', ...Array.from({ length: 800 }, (_, i) => `Very_Long_Custom_Field_Name_${i}__c`)];
    const groups = splitFieldGroups('Wide__c', names, 5000);
    expect(groups.length).toBeGreaterThan(1);
    for (const g of groups) {
      expect(g[0]).toBe('Id');
      expect(soqlLength('Wide__c', g)).toBeLessThanOrEqual(5000);
    }
    expect(new Set(groups.flatMap((g) => g.slice(1))).size).toBe(800);
  });
});
