import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { exampleProfile, expandTemplate, parseProfile, resolveProfile } from './profile.js';

const vars = { alias: 'prod org', date: '2026-11-30' };

describe('profiles', () => {
  it('accepts the example profile', () => {
    expect(() => parseProfile(exampleProfile('prod'))).not.toThrow();
  });

  it('reports every problem readably', () => {
    let msg = '';
    try {
      parseProfile({ writer: 'excel', preset: 'all', bogus: 1, files: { latestOnly: 'yes' } });
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain('/writer must be equal to one of the allowed values: csv-zip, duckdb, sqlite');
    expect(msg).toContain('/preset must be equal to one of the allowed values');
    expect(msg).toContain('must NOT have additional properties "bogus"');
    expect(msg).toContain("/files must have required property 'enabled'");
    expect(msg).toContain('/files/latestOnly must be boolean');
  });

  it('rejects base names with path separators', () => {
    expect(() => parseProfile({ baseName: '../evil' })).toThrow(/baseName/);
  });

  it('expands placeholders and ~', () => {
    expect(expandTemplate('~/sf-exfil/{alias}/{date}', vars)).toBe(path.join(os.homedir(), 'sf-exfil', 'prod_org', '2026-11-30'));
  });

  it('applies defaults: DuckDB in place, CSV zips dated, business preset', () => {
    const db = resolveProfile({}, vars);
    expect(db).toMatchObject({ writer: 'duckdb', baseName: 'prod_org', preset: 'business' });
    expect(db.outDir).toBe(path.join(os.homedir(), 'sf-exfil', 'prod_org'));
    expect(resolveProfile({ writer: 'csv-zip' }, vars).baseName).toBe('prod_org-2026-11-30');
    const explicit = resolveProfile({ objects: ['Account'], targetOrg: 'x', $schema: 's' }, vars);
    expect(explicit.preset).toBeUndefined();
    expect(explicit).not.toHaveProperty('targetOrg');
  });
});
