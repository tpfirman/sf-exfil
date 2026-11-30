import type { FieldDescribe, GlobalSObject, SObjectDescribe } from '../../discovery/types.js';

/** Synthetic describeGlobal entries covering each classification branch. */
export function g(name: string, over: Partial<GlobalSObject> = {}): GlobalSObject {
  return {
    name,
    label: name,
    custom: name.includes('__'),
    queryable: true,
    retrieveable: true,
    deprecatedAndHidden: false,
    customSetting: false,
    layoutable: true,
    keyPrefix: null,
    ...over,
  };
}

export const GLOBAL: GlobalSObject[] = [
  g('Account'),
  g('Contact'),
  g('AccountHistory'),
  g('OpportunityFieldHistory'),
  g('AccountShare'),
  g('AccountFeed'),
  g('AccountChangeEvent'),
  g('ApexClass'),
  g('LoginHistory'),
  g('ContentVersion'),
  g('ContentDocumentLink'),
  g('Attachment'),
  g('KnowledgeArticleVersion'),
  g('Knowledge__kav'),
  g('UserRecordAccess'),
  g('Invoice__c'),
  g('Invoice__History'),
  g('Invoice__Share'),
  g('acme__Widget__c'),
  g('acme__Widget__History'),
  g('Settings__c', { customSetting: true }),
  g('Config__mdt'),
  g('Order_Event__e'),
  g('Archive__b'),
  g('Remote__x'),
  g('NotQueryable', { queryable: false }),
  g('OldThing', { deprecatedAndHidden: true }),
  g('CaseStatus'),
];

export function f(name: string, type = 'string', over: Partial<FieldDescribe> = {}): FieldDescribe {
  return { name, label: name, type, nillable: true, calculated: false, compoundFieldName: null, ...over };
}

export function describe(name: string, fields: FieldDescribe[]): SObjectDescribe {
  return { name, label: name, custom: name.endsWith('__c'), queryable: true, fields, childRelationships: [] };
}

export const ACCOUNT = describe('Account', [
  f('Name'),
  f('Id', 'id'),
  f('BillingAddress', 'address'),
  f('BillingStreet', 'textarea', { compoundFieldName: 'BillingAddress' }),
  f('BillingCity', 'string', { compoundFieldName: 'BillingAddress' }),
  f('Location__c', 'location'),
  f('Location__Latitude__s', 'double', { compoundFieldName: 'Location__c' }),
  f('AnnualRevenue', 'currency', { precision: 18, scale: 2 }),
  f('Score__c', 'double', { calculated: true }),
  f('Logo__c', 'base64'),
  f('OldField', 'string', { deprecatedAndHidden: true }),
  f('OwnerId', 'reference', { referenceTo: ['User'], relationshipName: 'Owner' }),
  f('CreatedDate', 'datetime'),
]);
