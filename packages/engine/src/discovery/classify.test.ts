import { describe, expect, it } from 'vitest';
import { GLOBAL, g } from '../test/fixtures/global.js';
import { classifyAll, classifyObject, historyParent, namespaceOf } from './classify.js';
import { applyHistoryRule, selectPreset } from './discover.js';

const byName = Object.fromEntries(classifyAll(GLOBAL).map((o) => [o.name, o]));

describe('namespaceOf', () => {
  it.each([
    ['acme__Widget__c', 'acme'],
    ['acme__Widget__History', 'acme'],
    ['Invoice__c', undefined],
    ['Account', undefined],
  ])('%s -> %s', (n, ns) => expect(namespaceOf(n)).toBe(ns));
});

describe('classifyObject', () => {
  it.each([
    ['Account', 'standard', true],
    ['Contact', 'standard', true],
    ['AccountHistory', 'history', true],
    ['OpportunityFieldHistory', 'history', true],
    ['Invoice__History', 'history', true],
    ['acme__Widget__History', 'history', true],
    ['AccountShare', 'system', false],
    ['AccountFeed', 'system', false],
    ['AccountChangeEvent', 'system', false],
    ['Invoice__Share', 'system', false],
    ['ApexClass', 'system', false],
    ['LoginHistory', 'system', false],
    ['Settings__c', 'system', false],
    ['Config__mdt', 'system', false],
    ['Order_Event__e', 'system', false],
    ['Invoice__c', 'custom', true],
    ['acme__Widget__c', 'managed', true],
    ['Archive__b', 'bigObject', false],
    ['Remote__x', 'external', false],
    ['UserRecordAccess', 'unsupported', false],
    ['NotQueryable', 'unsupported', false],
    ['OldThing', 'unsupported', false],
    ['ContentDocumentLink', 'standard', true],
    ['ContentVersion', 'standard', true],
    ['Attachment', 'standard', true],
  ])('%s is %s (business default %s)', (name, category, business) => {
    expect(byName[name]).toMatchObject({ category, businessDefault: business });
  });

  it('records namespace for managed objects', () => {
    expect(byName['acme__Widget__c']?.namespace).toBe('acme');
  });

  it('applies required filters from the registry', () => {
    expect(byName['KnowledgeArticleVersion']?.requiredFilter).toBe("PublishStatus = 'Online'");
    expect(byName['Knowledge__kav']?.requiredFilter).toBe("PublishStatus = 'Online'");
    expect(byName['Account']?.requiredFilter).toBeUndefined();
  });

  it('flags objects Bulk API cannot query', () => {
    expect(byName['CaseStatus']?.bulkUnsupported).toBe(true);
    expect(byName['KnowledgeArticleVersion']?.bulkUnsupported).toBe(true);
    expect(byName['AccountFeed']?.bulkUnsupported).toBe(true);
    expect(byName['Account']?.bulkUnsupported).toBe(false);
  });

  it('marks files pipeline objects', () => {
    expect(byName['ContentVersion']?.filesPipeline).toBe(true);
    expect(byName['Attachment']?.filesPipeline).toBe(true);
  });
});

describe('selectPreset', () => {
  const all = classifyAll(GLOBAL);
  it('business data excludes system, unsupported, big and external objects', () => {
    const sel = selectPreset(all, 'business');
    expect(sel).toContain('Account');
    expect(sel).toContain('AccountHistory');
    expect(sel).toContain('acme__Widget__c');
    for (const n of ['AccountShare', 'ApexClass', 'Archive__b', 'Remote__x', 'UserRecordAccess']) {
      expect(sel).not.toContain(n);
    }
    // Exported in batches of ContentDocument IDs, so it is business data like any other link.
    expect(sel).toContain('ContentDocumentLink');
    expect(byName['ContentDocumentLink']?.drivenBy).toEqual({ keyObject: 'ContentDocument', field: 'ContentDocumentId', batch: 200 });
  });
  // Found by a full export of a real Developer Edition org.
  it.each([
    ['LoginEvent', 'system'],
    ['FileEventStore', 'system'],
    ['FormulaFunction', 'system'],
    ['FlowTestView', 'unsupported'],
    ['DatacloudCompany', 'unsupported'],
    ['IdeaComment', 'unsupported'],
  ])('real-org finding: %s is %s and not business data', (name, category) => {
    expect(classifyObject(g(name))).toMatchObject({ category, businessDefault: false });
  });

  it('everything adds system objects but still not unsupported ones', () => {
    const sel = selectPreset(all, 'everything');
    expect(sel).toContain('AccountShare');
    expect(sel).not.toContain('UserRecordAccess');
    expect(sel).not.toContain('Archive__b');
  });
});

describe('historyParent', () => {
  const names = new Set(['Account', 'Opportunity', 'Invoice__c', 'acme__Widget__c', 'Task', 'Event']);
  const has = (n: string) => names.has(n);
  it.each([
    ['AccountHistory', ['Account']],
    ['OpportunityFieldHistory', ['Opportunity']],
    ['OpportunityHistory', ['Opportunity']],
    ['Invoice__History', ['Invoice__c']],
    ['acme__Widget__History', ['acme__Widget__c']],
    ['ActivityFieldHistory', ['Task', 'Event']],
    ['FooHistory', undefined],
  ])('%s -> %j', (n, parents) => expect(historyParent(n, has)).toEqual(parents));

  it('is set by classifyAll on history objects whose parent is in the org', () => {
    expect(byName['AccountHistory']?.historyOf).toEqual(['Account']);
    expect(byName['Account']?.historyOf).toBeUndefined();
  });
});

describe('applyHistoryRule', () => {
  const objects = [
    { name: 'Account', category: 'standard' as const },
    { name: 'Contact', category: 'standard' as const },
    { name: 'AccountHistory', category: 'history' as const, historyOf: ['Account'] },
    { name: 'ContactHistory', category: 'history' as const, historyOf: ['Contact'] },
    { name: 'OrphanHistory', category: 'history' as const },
  ];
  it('keeps the selection with "preset"', () => {
    expect([...applyHistoryRule(objects, ['Account', 'ContactHistory'], 'preset')].sort()).toEqual(['Account', 'ContactHistory']);
  });
  it('selects only the history of selected objects with "selected"', () => {
    expect([...applyHistoryRule(objects, ['Account', 'ContactHistory', 'OrphanHistory'], 'selected')].sort()).toEqual(['Account', 'AccountHistory']);
  });
  it('drops every history object with "none"', () => {
    expect([...applyHistoryRule(objects, ['Account', 'AccountHistory'], 'none')]).toEqual(['Account']);
  });
});
