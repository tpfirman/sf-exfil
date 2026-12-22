import { profileSelection } from './selection.js';
import type { HistoryRule, LogSetting, OrgObject, Profile } from './types.js';

export type Step = 'org' | 'data' | 'options' | 'destination' | 'review' | 'progress' | 'report';

export const STEPS: Array<{ id: Step; label: string }> = [
  { id: 'org', label: 'Org' },
  { id: 'data', label: 'Data' },
  { id: 'options', label: 'Options' },
  { id: 'destination', label: 'Destination' },
  { id: 'review', label: 'Review' },
  { id: 'progress', label: 'Progress' },
  { id: 'report', label: 'Report' },
];

export type Writer = 'duckdb' | 'sqlite' | 'csv-zip';

export type Options = {
  includeDeleted: boolean;
  includeFormula: boolean;
  columnMode: 'typed' | 'text';
  safetyFloorPct: number;
  /** Which field history objects are exported (chosen on the Choose data step). */
  history: HistoryRule;
  /** The run log's level (`~/.sf-exfil/logs/<alias>/`); debug also shows request lines in the live console. */
  logLevel: LogSetting;
  /** Only records modified since a date or within a recent period. */
  modified: ModifiedSince;
  files: {
    enabled: boolean;
    /** Every file in the org, or only files attached to records this export includes. */
    scope: 'all' | 'linked';
    latestOnly: boolean;
    attachments: boolean;
    /** Max file size in MB as typed; empty = no limit. */
    maxSizeMb: string;
    /** Comma/space separated file types (e.g. "PDF, PNG"); empty = all. */
    includeTypes: string;
    excludeTypes: string;
  };
};

export type ModifiedSince = { mode: 'off' | 'date' | 'relative'; date: string; amount: string; unit: 'd' | 'm' | 'y' };

export const MODIFIED_OFF: ModifiedSince = { mode: 'off', date: '', amount: '12', unit: 'm' };

/** The profile's `modifiedSince` value, '' when off, or undefined when the input is incomplete. */
export function modifiedSinceValue(m: ModifiedSince): string | undefined {
  if (m.mode === 'off') return '';
  if (m.mode === 'date') return /^\d{4}-\d{2}-\d{2}$/.test(m.date) ? m.date : undefined;
  return /^[1-9]\d{0,4}$/.test(m.amount.trim()) ? `${m.amount.trim()}${m.unit}` : undefined;
}

export function modifiedFromValue(v: string | undefined): ModifiedSince {
  if (!v) return MODIFIED_OFF;
  const rel = /^(\d+)([dmy])$/.exec(v);
  if (rel) return { ...MODIFIED_OFF, mode: 'relative', amount: rel[1] ?? '', unit: (rel[2] ?? 'm') as ModifiedSince['unit'] };
  return { ...MODIFIED_OFF, mode: 'date', date: v.slice(0, 10) };
}

export type Destination = {
  writer: Writer;
  /** Empty = the default folder (~/sf-exfil/<alias>). */
  outDir: string;
  /** Empty = the default name for the writer. */
  baseName: string;
  encrypt: boolean;
  /** Drop tables and files of objects no longer selected (database outputs). */
  prune: boolean;
};

export const DEFAULT_OPTIONS: Options = {
  includeDeleted: false,
  includeFormula: true,
  columnMode: 'typed',
  safetyFloorPct: 20,
  history: 'preset',
  logLevel: 'info',
  modified: MODIFIED_OFF,
  files: { enabled: true, scope: 'all', latestOnly: true, attachments: true, maxSizeMb: '', includeTypes: '', excludeTypes: '' },
};

export const DEFAULT_DESTINATION: Destination = { writer: 'duckdb', outDir: '', baseName: '', encrypt: false, prune: false };

export function parseTypes(s: string): string[] {
  return [...new Set(s.split(/[\s,;]+/).map((t) => t.trim().replace(/^\./, '').toUpperCase()).filter(Boolean))];
}

/** The wizard's choices as a profile (the same JSON `sf exfil run --profile` reads). Never includes the password. */
export function toProfile(org: string, objects: OrgObject[], selected: Set<string>, o: Options, d: Destination): Profile {
  const mb = Number(o.files.maxSizeMb);
  const inc = parseTypes(o.files.includeTypes);
  const exc = parseTypes(o.files.excludeTypes);
  return {
    targetOrg: org,
    ...profileSelection(objects, selected, o.history),
    includeDeleted: o.includeDeleted,
    includeFormula: o.includeFormula,
    columnMode: o.columnMode,
    writer: d.writer,
    ...(d.outDir.trim() ? { outDir: d.outDir.trim() } : {}),
    ...(d.baseName.trim() ? { baseName: d.baseName.trim() } : {}),
    encrypt: d.encrypt,
    ...(d.prune && d.writer !== 'csv-zip' ? { prune: true } : {}),
    safetyFloorPct: o.safetyFloorPct,
    ...(modifiedSinceValue(o.modified) ? { modifiedSince: modifiedSinceValue(o.modified) } : {}),
    ...(o.logLevel !== 'info' ? { logging: { level: o.logLevel } } : {}),
    files: o.files.enabled
      ? {
          enabled: true,
          ...(o.files.scope === 'linked' ? { scope: 'linked' as const } : {}),
          latestOnly: o.files.latestOnly,
          attachments: o.files.attachments,
          ...(o.files.maxSizeMb.trim() && Number.isFinite(mb) && mb > 0 ? { maxSizeBytes: Math.round(mb * 1024 * 1024) } : {}),
          ...(inc.length ? { includeTypes: inc } : {}),
          ...(exc.length ? { excludeTypes: exc } : {}),
        }
      : { enabled: false },
  };
}

/** Wizard state from a saved profile (selection is resolved once the org's objects are loaded). */
export function fromProfile(p: Profile): { org?: string; selection: Pick<Profile, 'preset' | 'objects' | 'exclude' | 'history'>; options: Options; destination: Destination } {
  const f = p.files;
  return {
    ...(p.targetOrg ? { org: p.targetOrg } : {}),
    selection: {
      ...(p.preset ? { preset: p.preset } : {}),
      ...(p.objects ? { objects: p.objects } : {}),
      ...(p.exclude ? { exclude: p.exclude } : {}),
      ...(p.history ? { history: p.history } : {}),
    },
    options: {
      includeDeleted: p.includeDeleted ?? DEFAULT_OPTIONS.includeDeleted,
      includeFormula: p.includeFormula ?? DEFAULT_OPTIONS.includeFormula,
      columnMode: p.columnMode ?? DEFAULT_OPTIONS.columnMode,
      safetyFloorPct: p.safetyFloorPct ?? DEFAULT_OPTIONS.safetyFloorPct,
      history: p.history ?? DEFAULT_OPTIONS.history,
      logLevel: p.logging?.level ?? DEFAULT_OPTIONS.logLevel,
      modified: modifiedFromValue(p.modifiedSince),
      files: {
        enabled: f?.enabled ?? true,
        scope: f?.scope ?? 'all',
        latestOnly: f?.latestOnly ?? true,
        attachments: f?.attachments ?? true,
        maxSizeMb: f?.maxSizeBytes !== undefined ? String(Math.round((f.maxSizeBytes / 1024 / 1024) * 100) / 100) : '',
        includeTypes: (f?.includeTypes ?? []).join(', '),
        excludeTypes: (f?.excludeTypes ?? []).join(', '),
      },
    },
    destination: {
      writer: p.writer ?? DEFAULT_DESTINATION.writer,
      outDir: p.outDir ?? '',
      baseName: p.baseName ?? '',
      encrypt: p.encrypt ?? false,
      prune: p.prune ?? false,
    },
  };
}
