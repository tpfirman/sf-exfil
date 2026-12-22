import registryJson from './registry.json' with { type: 'json' };
import type { ClassifiedObject, GlobalSObject, ObjectCategory } from './types.js';

export type Registry = {
  requiredFilters: Record<string, string>;
  requiredFilterSuffixes: Record<string, string>;
  filesPipeline: Record<string, string>;
  unsupported: Record<string, string>;
  /** Objects whose COUNT() doesn't match SELECT; the value explains the gap in the manifest. */
  countUnreliable: Record<string, string>;
  /** Objects that refuse a date filter; the value explains why. */
  cutoffUnsupported: Record<string, string>;
  bulkUnsupported: string[];
  bulkUnsupportedSuffixes: string[];
  systemSuffixes: string[];
  historyNotBusiness: string[];
  /** Objects that can only be queried filtered on another object's IDs. */
  drivenBy: Record<string, { keyObject: string; field: string; batch: number }>;
  /** History objects whose parent the name patterns get wrong. */
  historyParents: Record<string, string[]>;
  systemObjects: string[];
};

function stripComments<T extends Record<string, unknown>>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([k]) => k !== '$comment')) as T;
}

export const REGISTRY: Registry = {
  requiredFilters: stripComments(registryJson.requiredFilters),
  requiredFilterSuffixes: registryJson.requiredFilterSuffixes,
  filesPipeline: stripComments(registryJson.filesPipeline),
  unsupported: stripComments(registryJson.unsupported),
  countUnreliable: stripComments(registryJson.countUnreliable),
  cutoffUnsupported: stripComments(registryJson.cutoffUnsupported),
  bulkUnsupported: registryJson.bulkUnsupported,
  bulkUnsupportedSuffixes: registryJson.bulkUnsupportedSuffixes,
  systemSuffixes: registryJson.systemSuffixes,
  historyNotBusiness: registryJson.historyNotBusiness,
  drivenBy: stripComments(registryJson.drivenBy as unknown as Record<string, { keyObject: string; field: string; batch: number }>),
  historyParents: stripComments(registryJson.historyParents as unknown as Record<string, string[]>),
  systemObjects: registryJson.systemObjects,
};

/** `ns__Obj__c` → `ns`; `Obj__c` / `Account` → undefined. */
export function namespaceOf(name: string): string | undefined {
  const parts = name.split('__');
  return parts.length >= 3 ? parts[0] : undefined;
}

function endsWithAny(name: string, suffixes: string[]): string | undefined {
  return suffixes.find((s) => name.endsWith(s) && name.length > s.length);
}

function isHistory(name: string): boolean {
  return name.endsWith('History') && name.length > 'History'.length;
}

/** Classify one describeGlobal entry using smart defaults and the special-case registry. */
export function classifyObject(g: GlobalSObject, reg: Registry = REGISTRY): ClassifiedObject {
  const { name } = g;
  const namespace = namespaceOf(name);
  const suffixFilter = endsWithAny(name, Object.keys(reg.requiredFilterSuffixes));
  const requiredFilter =
    reg.requiredFilters[name] ?? (suffixFilter ? reg.requiredFilterSuffixes[suffixFilter] : undefined);
  const bulkUnsupported =
    reg.bulkUnsupported.includes(name) || endsWithAny(name, reg.bulkUnsupportedSuffixes) !== undefined;
  const filesNote = reg.filesPipeline[name];
  const drivenBy = reg.drivenBy[name];
  const cutoffUnsupported = reg.cutoffUnsupported[name];

  const base = {
    name,
    label: g.label,
    ...(namespace ? { namespace } : {}),
    bulkUnsupported,
    ...(requiredFilter ? { requiredFilter } : {}),
    ...(filesNote ? { filesPipeline: true } : {}),
    ...(drivenBy ? { drivenBy } : {}),
    ...(cutoffUnsupported ? { cutoffUnsupported } : {}),
  };
  const out = (category: ObjectCategory, businessDefault: boolean, note?: string): ClassifiedObject => ({
    ...base,
    category,
    businessDefault,
    ...(note ? { note } : {}),
  });

  if (!g.queryable) return out('unsupported', false, 'Not queryable');
  if (g.deprecatedAndHidden) return out('unsupported', false, 'Deprecated and hidden');
  if (name.endsWith('__b')) return out('bigObject', false, 'Big Object: excluded by default');
  if (name.endsWith('__x')) return out('external', false, 'External Object: data lives outside Salesforce');
  if (reg.unsupported[name]) return out('unsupported', false, reg.unsupported[name]);
  // Needs a filter on another object's IDs: read in batches of them (never with Bulk).
  if (drivenBy) return out('standard', true, `Read in batches of ${drivenBy.batch} ${drivenBy.keyObject} IDs`);

  if (reg.systemObjects.includes(name) || endsWithAny(name, reg.systemSuffixes) || g.customSetting) {
    return out('system', false, g.customSetting ? 'Custom setting' : undefined);
  }
  if (isHistory(name)) {
    if (reg.historyNotBusiness.includes(name)) return out('system', false);
    return out('history', true);
  }
  if (g.custom) return out(namespace ? 'managed' : 'custom', true);
  return out('standard', true, filesNote);
}

/**
 * The object(s) a field history object records changes of, worked out from its name and accepted
 * only when that object exists in the org: `XFieldHistory` and `XHistory` → `X`, `X__History` →
 * `X__c` (namespaced too). The registry covers the exceptions (ActivityFieldHistory → Task, Event).
 */
export function historyParent(name: string, exists: (n: string) => boolean, reg: Registry = REGISTRY): string[] | undefined {
  const listed = reg.historyParents[name];
  if (listed) {
    const found = listed.filter(exists);
    return found.length > 0 ? found : undefined;
  }
  const candidates: string[] = [];
  if (name.endsWith('__History')) candidates.push(`${name.slice(0, -'__History'.length)}__c`);
  else {
    if (name.endsWith('FieldHistory')) candidates.push(name.slice(0, -'FieldHistory'.length));
    if (name.endsWith('History')) candidates.push(name.slice(0, -'History'.length));
  }
  const parent = candidates.find((c) => c.length > 0 && exists(c));
  return parent ? [parent] : undefined;
}

export function classifyAll(objects: GlobalSObject[], reg: Registry = REGISTRY): ClassifiedObject[] {
  const all = objects.map((o) => classifyObject(o, reg));
  const names = new Set(all.map((o) => o.name));
  for (const o of all) {
    if (o.category !== 'history') continue;
    const parents = historyParent(o.name, (n) => names.has(n), reg);
    if (parents) o.historyOf = parents;
  }
  return all.sort((a, b) => a.name.localeCompare(b.name));
}
