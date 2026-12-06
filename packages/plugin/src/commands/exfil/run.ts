import { readFile } from 'node:fs/promises';
import { Org } from '@salesforce/core';
import { Flags, SfCommand } from '@salesforce/sf-plugins-core';
import {
  connectWithOrg,
  createFilesStage,
  type Manifest,
  parseProfile,
  type Profile,
  resolveProfile,
  runExport,
  type RunStatus,
  saveLastError,
} from '@sf-exfil/engine';
import { orgLabel } from '../../shared/org.js';
import { obtainPassword, PASSWORD_ENV } from '../../shared/password.js';
import { createProgressRenderer } from '../../shared/progress.js';
import { pluginVersion } from '../../shared/version.js';

export type RunJson = { status: RunStatus; outputs: string[]; stopReason?: string; manifest: Manifest };

/** Exit codes: 0 complete, 2 partial (some objects/files failed), 3 paused (resumable). */
const EXIT: Record<RunStatus, number> = { complete: 0, partial: 2, paused: 3, running: 3, failed: 1 };

export default class Run extends SfCommand<RunJson> {
  public static override readonly summary = 'Export Salesforce data (read-only) to DuckDB, SQLite or a CSV zip.';
  public static override readonly description = `Uses your existing sf CLI login. Nothing is ever written to the org.

Start from a profile (see "sf exfil profile init") or use flags; flags override the profile. Re-running the same export resumes an interrupted run. Exit codes: 0 complete, 2 partial, 3 paused (re-run to resume).

For encrypted output the password is read from ${PASSWORD_ENV} or prompted for (twice). It is never stored.`;

  public static override readonly examples = [
    '<%= config.bin %> <%= command.id %> --target-org prod',
    '<%= config.bin %> <%= command.id %> --profile prod.json',
    '<%= config.bin %> <%= command.id %> -o prod --objects Account,Contact --writer csv-zip --output-dir ./export',
    `${PASSWORD_ENV}=... <%= config.bin %> <%= command.id %> --profile prod.json --encrypt`,
  ];

  public static override readonly flags = {
    'target-org': Flags.optionalOrg({ char: 'o', summary: 'Org alias or username (overrides the profile).' }),
    profile: Flags.file({ char: 'p', exists: true, summary: 'Profile JSON file describing the export.' }),
    preset: Flags.string({ options: ['business', 'everything', 'none'], summary: 'Quick-select objects ("business" = all business data, "none" = only --objects).' }),
    objects: Flags.string({ multiple: true, delimiter: ',', summary: 'Object API names to export.' }),
    exclude: Flags.string({ multiple: true, delimiter: ',', summary: 'Object API names to leave out.' }),
    writer: Flags.string({ char: 'w', options: ['duckdb', 'sqlite', 'csv-zip'], summary: 'Output format (default duckdb).' }),
    'output-dir': Flags.directory({ char: 'd', summary: 'Output folder (default ~/sf-exfil/<alias>).' }),
    'base-name': Flags.string({ summary: 'Output file name without extension.' }),
    encrypt: Flags.boolean({ summary: 'Encrypt the output.' }),
    'include-deleted': Flags.boolean({ summary: 'Include deleted/archived records.' }),
    'text-columns': Flags.boolean({ summary: 'Store every column as text instead of typed columns.' }),
    files: Flags.boolean({ allowNo: true, summary: 'Download Files, Notes and Attachments (default on).' }),
    fresh: Flags.boolean({ summary: 'Ignore an interrupted run in the output folder and start over.' }),
    verbose: Flags.boolean({ summary: 'Log every object start and page.' }),
  };

  public async run(): Promise<RunJson> {
    const { flags } = await this.parse(Run);
    try {
      return await this.#run(flags);
    } catch (e) {
      await saveLastError(e);
      throw e;
    }
  }

  async #run(flags: Record<string, unknown>): Promise<RunJson> {
    let profile: Profile = {};
    if (flags.profile) {
      let raw: unknown;
      try {
        raw = JSON.parse(await readFile(flags.profile as string, 'utf8'));
      } catch (e) {
        throw new Error(`Could not read profile ${String(flags.profile)}: ${(e as Error).message}`, { cause: e });
      }
      profile = parseProfile(raw);
    }
    const f = flags as {
      preset?: 'business' | 'everything' | 'none';
      objects?: string[];
      exclude?: string[];
      writer?: 'duckdb' | 'sqlite' | 'csv-zip';
      'output-dir'?: string;
      'base-name'?: string;
      encrypt?: boolean;
      'include-deleted'?: boolean;
      'text-columns'?: boolean;
      files?: boolean;
      fresh?: boolean;
      verbose?: boolean;
      'target-org'?: Org;
    };
    if (f.preset) profile.preset = f.preset;
    if (f.objects?.length) profile.objects = f.objects;
    if (f.exclude?.length) profile.exclude = f.exclude;
    if (f.writer) profile.writer = f.writer;
    if (f['output-dir']) profile.outDir = f['output-dir'];
    if (f['base-name']) profile.baseName = f['base-name'];
    if (f.encrypt) profile.encrypt = true;
    if (f['include-deleted']) profile.includeDeleted = true;
    if (f['text-columns']) profile.columnMode = 'text';
    if (f.files !== undefined) profile.files = { ...(profile.files ?? { enabled: true }), enabled: f.files };
    profile.files ??= { enabled: true };
    parseProfile(profile);

    let org = f['target-org'];
    if (!org && profile.targetOrg) {
      try {
        org = await Org.create({ aliasOrUsername: profile.targetOrg });
      } catch (e) {
        throw new Error(
          `No sf CLI login found for "${profile.targetOrg}". Log in first: sf org login web --alias ${profile.targetOrg}`,
          { cause: e },
        );
      }
    }
    if (!org) throw new Error('No org given. Use --target-org, set targetOrg in the profile, or set a default with "sf config set target-org".');

    const alias = await orgLabel(org);
    const cfg = resolveProfile(profile, { alias, date: new Date().toISOString().slice(0, 10) });
    const password = cfg.encrypt ? await obtainPassword((message) => this.secretPrompt({ message })) : undefined;

    const { conn, info } = await connectWithOrg(org);
    this.log(`Org ${alias} (${info.orgId}) — read-only export to ${cfg.writer} in ${cfg.outDir}`);
    if (cfg.encrypt) {
      this.warn(
        `Until the export finishes, ${cfg.writer === 'csv-zip' ? 'CSV parts and downloaded files' : 'downloaded files'} sit unencrypted in the output folder (private to you, deleted at the end, but recoverable from the disk). For sensitive data, use a folder on an encrypted disk.`,
      );
      if (cfg.writer === 'csv-zip') {
        this.warn(
          "An encrypted zip protects file contents, but the names inside it (object names and file names) can be read without the password, and its key derivation is weak against guessing. For sensitive data, use the SQLite writer (SQLCipher) with a long passphrase.",
        );
      }
    }

    const ac = new AbortController();
    let interrupts = 0;
    const onSigint = () => {
      interrupts++;
      if (interrupts === 1) {
        this.warn('Pausing after the current pages finish… (press Ctrl+C again to quit immediately)');
        ac.abort();
      } else {
        process.exit(130);
      }
    };
    process.on('SIGINT', onSigint);
    let result;
    try {
      result = await runExport(cfg, {
        conn,
        org: info,
        toolVersion: pluginVersion(),
        ...(password ? { password } : {}),
        signal: ac.signal,
        onEvent: createProgressRenderer({ log: (s) => this.log(s), warn: (s) => this.warn(s) }, { verbose: f.verbose }),
        files: createFilesStage(),
        forceFresh: f.fresh ?? false,
      });
    } finally {
      process.off('SIGINT', onSigint);
    }

    this.#summary(result.manifest, result.outputs);
    process.exitCode = EXIT[result.status];
    return { status: result.status, outputs: result.outputs, ...(result.stopReason ? { stopReason: result.stopReason } : {}), manifest: result.manifest };
  }

  #summary(m: Manifest, outputs: string[]): void {
    this.table({
      data: m.objects.map((o) => ({
        object: o.name,
        status: o.status,
        api: o.api ?? '',
        expected: o.expected ?? '',
        exported: o.exported,
        delta: o.delta ?? '',
        notes: o.error ?? o.countNote ?? '',
      })),
      columns: ['object', 'status', 'api', 'expected', 'exported', 'delta', 'notes'],
    });
    if (m.notExported.length > 0) {
      this.log('\nNot exported:');
      for (const n of m.notExported) this.log(`  ${n.name}: ${n.reason}`);
    }
    if (m.files) {
      this.log(
        `\nFiles: ${m.files.downloaded}/${m.files.count} downloaded (${(m.files.totalBytes / 1_048_576).toFixed(1)} MB), ` +
          `${m.files.failed} failed, checksum matches ${m.files.checksumMatches}, mismatches ${m.files.checksumMismatches}.`,
      );
    }
    this.log(`\nRun ${m.run.status}. API calls used: ${m.apiCallsUsed}.`);
    for (const o of outputs) this.log(`  → ${o}`);
    for (const n of m.notes) this.log(`\nNote: ${n}`);
  }
}
