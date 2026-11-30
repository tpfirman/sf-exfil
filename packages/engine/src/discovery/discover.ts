import type { SafeConnection } from '../safe/safe-connection.js';
import { classifyAll, type Registry, REGISTRY } from './classify.js';
import { approximateCounts, describeGlobal } from './describe.js';
import type { ClassifiedObject } from './types.js';

export type DiscoveredObject = ClassifiedObject & {
  /** Approximate record count from /limits/recordCount; undefined when Salesforce has none. */
  approxCount?: number;
};

export type SelectionPreset = 'business' | 'everything' | 'none';

/** describeGlobal → classify → approximate counts. Costs 1 + ceil(n/≈200) API calls. */
export async function discover(
  conn: SafeConnection,
  opts: { signal?: AbortSignal; registry?: Registry; counts?: boolean } = {},
): Promise<DiscoveredObject[]> {
  const global = await describeGlobal(conn, opts.signal);
  const classified: DiscoveredObject[] = classifyAll(global, opts.registry ?? REGISTRY);
  if (opts.counts !== false) {
    const exportable = classified.filter(isExportable).map((o) => o.name);
    const counts = await approximateCounts(conn, exportable, opts.signal);
    for (const o of classified) {
      const c = counts.get(o.name);
      if (c !== undefined) o.approxCount = c;
    }
  }
  return classified;
}

/** Objects that can be exported as plain objects at all (some are not selected by default). */
export function isExportable(o: ClassifiedObject): boolean {
  return o.category !== 'unsupported' && o.category !== 'bigObject' && o.category !== 'external' && o.name !== 'ContentDocumentLink';
}

/** Names selected by a quick-select preset. */
export function selectPreset(objects: ClassifiedObject[], preset: SelectionPreset): string[] {
  switch (preset) {
    case 'none':
      return [];
    case 'business':
      return objects.filter((o) => o.businessDefault && isExportable(o)).map((o) => o.name);
    case 'everything':
      return objects.filter(isExportable).map((o) => o.name);
  }
}
