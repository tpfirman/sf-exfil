import type { OrgObject, Profile } from './types.js';

export type Preset = 'business' | 'everything' | 'none';
type Selection = Pick<Profile, 'preset' | 'objects' | 'exclude'>;

export function presetNames(objects: OrgObject[], preset: Preset): Set<string> {
  if (preset === 'none') return new Set();
  return new Set(objects.filter((o) => o.exportable && (preset === 'everything' || o.businessDefault)).map((o) => o.name));
}

/** The objects a profile selects, by the same rule the engine applies: preset + objects − exclude. */
export function selectionFromProfile(objects: OrgObject[], p: Selection): Set<string> {
  const byLower = new Map(objects.map((o) => [o.name.toLowerCase(), o]));
  const out = presetNames(objects, p.preset ?? (p.objects?.length ? 'none' : 'business'));
  for (const n of p.objects ?? []) {
    const o = byLower.get(n.toLowerCase());
    if (o?.exportable) out.add(o.name);
  }
  for (const n of p.exclude ?? []) {
    const o = byLower.get(n.toLowerCase());
    if (o) out.delete(o.name);
  }
  return out;
}

/**
 * The most compact profile for a selection: a preset plus additions/exclusions when that is shorter
 * than listing every object. A preset-based profile also picks up objects added to the org later.
 */
export function profileSelection(objects: OrgObject[], selected: Set<string>): Required<Pick<Profile, 'preset'>> & Selection {
  const candidates = (['business', 'everything'] as const).map((preset) => {
    const base = presetNames(objects, preset);
    const add = [...selected].filter((n) => !base.has(n)).sort();
    const exclude = [...base].filter((n) => !selected.has(n)).sort();
    return { preset, add, exclude, size: add.length + exclude.length };
  });
  const best = candidates.sort((a, b) => a.size - b.size)[0];
  if (best && best.size < selected.size) {
    return { preset: best.preset, ...(best.add.length ? { objects: best.add } : {}), ...(best.exclude.length ? { exclude: best.exclude } : {}) };
  }
  return { preset: 'none', objects: [...selected].sort() };
}
