/** Subset of a describeGlobal entry that sf-exfil uses. */
export type GlobalSObject = {
  name: string;
  label: string;
  custom: boolean;
  queryable: boolean;
  retrieveable?: boolean;
  deprecatedAndHidden: boolean;
  customSetting?: boolean;
  layoutable?: boolean;
  keyPrefix?: string | null;
};

export type PicklistValue = { value: string; active: boolean };

/** Subset of a describeSObject field. */
export type FieldDescribe = {
  name: string;
  label: string;
  type: string;
  soapType?: string;
  length?: number;
  precision?: number;
  scale?: number;
  digits?: number;
  nillable?: boolean;
  calculated?: boolean;
  compoundFieldName?: string | null;
  referenceTo?: string[];
  relationshipName?: string | null;
  deprecatedAndHidden?: boolean;
  externalId?: boolean;
  unique?: boolean;
  idLookup?: boolean;
  /** False when the field can't be used in a WHERE clause. */
  filterable?: boolean;
};

export type ChildRelationship = { childSObject: string; field: string; relationshipName?: string | null };

/** Subset of describeSObject. */
export type SObjectDescribe = {
  name: string;
  label: string;
  custom: boolean;
  queryable: boolean;
  fields: FieldDescribe[];
  childRelationships?: ChildRelationship[];
};

export type ObjectCategory =
  | 'standard'
  | 'custom'
  | 'managed'
  | 'history'
  | 'system'
  | 'bigObject'
  | 'external'
  | 'unsupported';

export type ClassifiedObject = {
  name: string;
  label: string;
  category: ObjectCategory;
  /** Managed-package namespace, if any. */
  namespace?: string;
  /** Selected by the "All business data" quick-select. */
  businessDefault: boolean;
  /** SOQL WHERE clause required to query this object at all (from the special-case registry). */
  requiredFilter?: string;
  /** Bulk API 2.0 cannot query this object; use REST. */
  bulkUnsupported: boolean;
  /** Handled by the files pipeline rather than as a plain object (still exported as metadata rows). */
  filesPipeline?: boolean;
  /** Why the object is excluded/hidden, for display. */
  note?: string;
  /** Read in batches filtered on another object's IDs (registry `drivenBy`), never with Bulk. */
  drivenBy?: { keyObject: string; field: string; batch: number };
  /** For a field history object: the object(s) whose changes it records, when they could be told. */
  historyOf?: string[];
  /** Why a "modified since" cut-off can't be applied (registry `cutoffUnsupported`). */
  cutoffUnsupported?: string;
};
