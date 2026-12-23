import { CUTOFF_PATTERN } from '../util/cutoff.js';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { ValidateFunction } from 'ajv';
import { SfExfilError } from '../errors.js';
import type { RunConfig } from '../runner/config.js';

const require = createRequire(import.meta.url);

/** A saved export definition (`sf exfil run --profile x.json`). Never contains passwords or tokens. */
export type Profile = Partial<Omit<RunConfig, 'writer' | 'outDir' | 'baseName'>> & {
  $schema?: string;
  /** sf CLI alias or username. The `--target-org` flag overrides it. */
  targetOrg?: string;
  writer?: RunConfig['writer'];
  /** Output folder. `~` and `{alias}` / `{date}` placeholders are expanded. */
  outDir?: string;
  /** File name stem. Placeholders as for outDir. */
  baseName?: string;
};

const stringList = { type: 'array', items: { type: 'string', minLength: 1 }, uniqueItems: true } as const;

export const PROFILE_SCHEMA = {
  $id: 'https://github.com/tpfirman/sf-exfil/profile.schema.json',
  title: 'sf-exfil profile',
  type: 'object',
  additionalProperties: false,
  properties: {
    $schema: { type: 'string' },
    targetOrg: { type: 'string', minLength: 1, description: 'sf CLI alias or username' },
    preset: { enum: ['business', 'everything', 'none'], description: 'Quick-select: "business" = all business data' },
    objects: { ...stringList, description: 'Object API names to export (added to the preset)' },
    exclude: { ...stringList, description: 'Object API names to leave out' },
    history: {
      enum: ['preset', 'selected', 'none'],
      description: 'Field history: "preset" selects it like other objects, "selected" only for the selected objects, "none" none',
    },
    includeDeleted: { type: 'boolean', description: 'Include deleted/archived records (queryAll)' },
    includeFormula: { type: 'boolean', description: 'Include formula and roll-up fields' },
    columnMode: { enum: ['typed', 'text'], description: 'Typed columns, or everything as text (lossless)' },
    writer: { enum: ['csv-zip', 'duckdb', 'sqlite'] },
    outDir: { type: 'string', minLength: 1 },
    baseName: { type: 'string', minLength: 1, pattern: '^[^/\\\\]+$' },
    encrypt: { type: 'boolean', description: 'Encrypt outputs; the password is prompted for or read from SF_EXFIL_PASSWORD' },
    concurrency: {
      type: 'object',
      additionalProperties: false,
      properties: {
        objects: { type: 'integer', minimum: 1, maximum: 16 },
        files: { type: 'integer', minimum: 1, maximum: 32 },
      },
    },
    bulkThreshold: { type: 'integer', minimum: 0 },
    modifiedSince: { type: 'string', pattern: CUTOFF_PATTERN },
    safetyFloorPct: { type: 'number', minimum: 0, maximum: 100 },
    prune: {
      type: 'boolean',
      description: 'Drop tables (and downloaded files) left from earlier runs for objects no longer selected. Database outputs only.',
    },
    logging: {
      type: 'object',
      additionalProperties: false,
      description: 'The run log under ~/.sf-exfil/logs/<alias>/. Changing it never stops an export from resuming.',
      properties: {
        level: { enum: ['debug', 'info', 'warn', 'error', 'off'], description: 'Lowest level written (default info)' },
        retain: { type: 'integer', minimum: 1, maximum: 1000, description: 'Run logs kept per org (default 10)' },
        maxFileMB: { type: 'integer', minimum: 1, maximum: 4096, description: 'Start a new part file after this many MB (default 50)' },
      },
    },
    files: {
      type: 'object',
      additionalProperties: false,
      required: ['enabled'],
      properties: {
        enabled: { type: 'boolean' },
        latestOnly: { type: 'boolean' },
        maxSizeBytes: { type: 'integer', minimum: 0 },
        includeTypes: stringList,
        excludeTypes: stringList,
        attachments: { type: 'boolean' },
        scope: { enum: ['all', 'linked'], description: '"linked": only files attached to exported records' },
        linkedIgnore: { ...stringList, description: 'With scope "linked": objects whose links never count (default User, Group, ContentWorkspace, CollaborationGroup)' },
      },
    },
  },
} as const;

let validator: ValidateFunction | undefined;
function validate(data: unknown): ValidateFunction {
  if (!validator) {
    const AjvMod = require('ajv') as { default: new (o: object) => { compile(s: object): ValidateFunction } };
    validator = new AjvMod.default({ allErrors: true, strict: true }).compile(PROFILE_SCHEMA);
  }
  validator(data);
  return validator;
}

/** Validate a parsed profile; throws a readable error listing every problem. */
export function parseProfile(data: unknown): Profile {
  const v = validate(data);
  if (v.errors && v.errors.length > 0) {
    const lines = v.errors.map((e) => {
      const at = e.instancePath || '(root)';
      const extra = e.params && 'additionalProperty' in e.params ? ` "${String(e.params['additionalProperty'])}"` : '';
      const allowed = e.params && 'allowedValues' in e.params ? `: ${(e.params['allowedValues'] as unknown[]).join(', ')}` : '';
      return `  ${at} ${e.message ?? 'is invalid'}${extra}${allowed}`;
    });
    throw new SfExfilError(`Invalid profile:\n${lines.join('\n')}`);
  }
  return data as Profile;
}

export function expandTemplate(s: string, vars: { alias: string; date: string }): string {
  const safeAlias = vars.alias.replace(/[^A-Za-z0-9._-]/g, '_');
  let out = s.replace(/\{alias\}/g, safeAlias).replace(/\{date\}/g, vars.date);
  if (out === '~' || out.startsWith('~/') || out.startsWith('~\\')) out = path.join(os.homedir(), out.slice(1));
  return out;
}

/** Turn a profile into a concrete RunConfig with defaults applied. */
export function resolveProfile(p: Profile, vars: { alias: string; date: string }): RunConfig {
  const writer = p.writer ?? 'duckdb';
  const outDir = path.resolve(expandTemplate(p.outDir ?? '~/sf-exfil/{alias}', vars));
  // Databases are updated in place across runs; CSV zips are dated snapshots.
  const baseName = expandTemplate(p.baseName ?? (writer === 'csv-zip' ? '{alias}-{date}' : '{alias}'), vars);
  const preset = p.preset ?? (p.objects?.length ? undefined : 'business');
  const { $schema: _s, targetOrg: _t, ...rest } = p;
  return {
    ...rest,
    ...(preset ? { preset } : {}),
    writer,
    outDir,
    baseName,
  };
}

/** A commented starting point for `sf exfil profile init`. */
export function exampleProfile(targetOrg?: string): Profile {
  return {
    $schema: PROFILE_SCHEMA.$id,
    ...(targetOrg ? { targetOrg } : {}),
    preset: 'business',
    exclude: [],
    includeDeleted: false,
    includeFormula: true,
    columnMode: 'typed',
    writer: 'duckdb',
    outDir: '~/sf-exfil/{alias}',
    encrypt: false,
    safetyFloorPct: 20,
    files: { enabled: true, latestOnly: true, attachments: true },
  };
}
