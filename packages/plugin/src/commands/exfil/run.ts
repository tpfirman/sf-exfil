import { readFile } from 'node:fs/promises';
import { Org } from '@salesforce/core';
import { Flags, SfCommand } from '@salesforce/sf-plugins-core';
import {
  checkResume,
  connectWithOrg,
  createFilesStage,
  inspectResume,
  listOrgs,
  type LogSetting,
  type Manifest,
  parseProfile,
  type Profile,
  resolveProfile,
  type RunConfig,
  runExport,
  type RunStatus,
  saveLastError,
} from '@sf-exfil/engine';
import { orgLabel } from '../../shared/org.js';
import { obtainPassword, PASSWORD_ENV } from '../../shared/password.js';
import { createProgressRenderer } from '../../shared/progress.js';
import { pluginVersion } from '../../shared/version.js';

export type RunJson = { status: RunStatus; outputs: string[]; stopReason?: string; manifest: Manifest };

/** Each run writes a log to ~/.sf-exfil/logs/<alias>/run-<start>.log (requests, retries, Bulk job polls, API usage; never record data or tokens). --log-level sets how much, --verbose shows more of it on the console.

Exit codes: 0 complete, 2 partial (some objects/files failed), 3 paused (resumable). */
const EXIT: Record<RunStatus, number> = { complete: 0, partial: 2, paused: 3, running: 3, failed: 1 };

export default class Run extends SfCommand<RunJson> {
  public static override readonly summary = 'Export Salesforce data (read-only) to DuckDB, SQLite or a CSV zip.';
  public static override readonly description = `Uses your existing sf CLI login. Nothing is ever written to the org.

Start from a profile (see "sf exfil profile init") or use flags; flags override the profile. Every run pulls all the data again; there is no incremental export.

Re-running the same export (same settings, same output folder) continues an interrupted one: finished objects are skipped and the others continue after their last saved page. A run that ended partial (some objects or files failed) is continued the same way for 7 days after it started, retrying only what failed. --fresh starts over instead. --resume <folder> continues the export in that folder with the settings it started with, without a profile. "sf exfil status" shows what a folder holds.

Exit codes: 0 complete, 2 partial (re-run to retry what failed), 3 paused (re-run to resume).

For encrypted output the password is read from ${PASSWORD_ENV} or prompted for (twice). It is never stored.`;

  public static override readonly examples = [
    '<%= config.bin %> <%= command.id %> --target-org prod',
    '<%= config.bin %> <%= command.id %> --profile prod.json',
    '<%= config.bin %> <%= command.id %> -o prod --objects Account,Contact --writer csv-zip --output-dir ./export',
    `${PASSWORD_ENV}=... <%= config.bin %> <%= command.id %> --profile prod.json --encrypt`,
    '<%= config.bin %> <%= command.id %> --resume ~/sf-exfil/prod',
  ];

  public static override readonly flags = {
    'target-org': Flags.optionalOrg({ char: 'o', summary: 'Org alias or username (overrides the profile).' }),
    profile: Flags.file({ char: 'p', exists: true, summary: 'Profile JSON file describing the export.' }),
    preset: Flags.string({ options: ['business', 'everything', 'none'], summary: 'Quick-select objects ("business" = all business data, "none" = only --objects).' }),
    objects: Flags.string({ multiple: true, delimiter: ',', summary: 'Object API names to export.' }),
    exclude: Flags.string({ multiple: true, delimiter: ',', summary: 'Object API names to leave out.' }),
    history: Flags.string({
      options: ['preset', 'selected', 'none'],
      summary: 'Field history objects: "preset" selects them like any other object (default), "selected" only for the selected objects, "none" none.',
    }),
    writer: Flags.string({ char: 'w', options: ['duckdb', 'sqlite', 'csv-zip'], summary: 'Output format (default duckdb).' }),
    'output-dir': Flags.directory({ char: 'd', summary: 'Output folder (default ~/sf-exfil/<alias>).' }),
    'base-name': Flags.string({ summary: 'Output file name without extension.' }),
    encrypt: Flags.boolean({ summary: 'Encrypt the output.' }),
    'include-deleted': Flags.boolean({ summary: 'Include deleted/archived records.' }),
    'text-columns': Flags.boolean({ summary: 'Store every column as text instead of typed columns.' }),
    files: Flags.boolean({ allowNo: true, summary: 'Download Files, Notes and Attachments (default on).' }),
    'modified-since': Flags.string({
      summary: 'Only export records modified on or after this: a date (2024-01-01, UTC) or a period back from now (365d, 24m, 2y).',
    }),
    'files-scope': Flags.string({
      options: ['all', 'linked'],
      summary: 'Which files to download: every file in the org (default), or only those attached to records this export includes.',
    }),
    fresh: Flags.boolean({ summary: 'Ignore an interrupted or partial run in the output folder and start over.' }),
    resume: Flags.directory({
      exists: true,
      summary: 'Continue the export in this output folder, with the settings it started with.',
      exclusive: ['profile', 'preset', 'objects', 'exclude', 'history', 'writer', 'output-dir', 'base-name', 'encrypt', 'include-deleted', 'text-columns', 'files', 'files-scope', 'modified-since', 'prune'],
    }),
    prune: Flags.boolean({ summary: 'Drop tables and downloaded files left from earlier runs for objects no longer selected (database outputs).' }),
    verbose: Flags.boolean({ summary: 'Show every object start and page, and the run log from info up (default: warnings and errors).' }),
    'log-level': Flags.string({
      options: ['debug', 'info', 'warn', 'error', 'off'],
      summary: 'Lowest level written to the run log in ~/.sf-exfil/logs/<alias>/ (default info). Changing it never stops a resume.',
    }),
    'log-retain': Flags.integer({ min: 1, max: 1000, summary: 'Run logs kept per org (default 10).' }),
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
    if (flags.resume) return this.#resume(flags);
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
      history?: 'preset' | 'selected' | 'none';
      writer?: 'duckdb' | 'sqlite' | 'csv-zip';
      'output-dir'?: string;
      'base-name'?: string;
      encrypt?: boolean;
      'include-deleted'?: boolean;
      'text-columns'?: boolean;
      files?: boolean;
      'modified-since'?: string;
      'files-scope'?: 'all' | 'linked';
      fresh?: boolean;
      verbose?: boolean;
      prune?: boolean;
      'target-org'?: Org;
    };
    if (f.preset) profile.preset = f.preset;
    if (f.objects?.length) profile.objects = f.objects;
    if (f.exclude?.length) profile.exclude = f.exclude;
    if (f.history) profile.history = f.history;
    if (f.writer) profile.writer = f.writer;
    if (f['output-dir']) profile.outDir = f['output-dir'];
    if (f['base-name']) profile.baseName = f['base-name'];
    if (f.encrypt) profile.encrypt = true;
    if (f['include-deleted']) profile.includeDeleted = true;
    if (f['text-columns']) profile.columnMode = 'text';
    if (f.prune) profile.prune = true;
    if (f['modified-since']) profile.modifiedSince = f['modified-since'];
    if (f.files !== undefined) profile.files = { ...(profile.files ?? { enabled: true }), enabled: f.files };
    profile.files ??= { enabled: true };
    if (f['files-scope'] !== undefined) profile.files = { ...profile.files, scope: f['files-scope'] };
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
    return this.#export(org, alias, cfg, f);
  }

  /** `--resume <folder>`: the settings come from the folder's journal, the org from its org ID. */
  async #resume(flags: Record<string, unknown>): Promise<RunJson> {
    const f = flags as { resume: string; fresh?: boolean; verbose?: boolean; 'target-org'?: Org };
    const found = inspectResume(f.resume);
    if (!found) throw new Error(`There is no interrupted or partial export in ${f.resume}.`);
    let org = f['target-org'];
    if (!org) {
      const match = (await listOrgs()).find((o) => o.orgId === found.orgId && o.expired !== true);
      if (!match) {
        throw new Error(`No sf CLI login found for the org this export is from (${found.orgId}). Log in with "sf org login web", or pass --target-org.`);
      }
      org = await Org.create({ aliasOrUsername: match.username });
    }
    if (org.getOrgId() !== found.orgId) throw new Error(`--target-org is a different org from the one this export is from (${found.orgId}).`);
    const verdict = checkResume(found.config, found.orgId);
    if (!verdict.resumable && !f.fresh) {
      throw new Error(`This export can't be continued: ${verdict.reason ?? 'unknown reason'} Add --fresh to run it again from scratch with the same settings.`);
    }
    const s = found.objects;
    this.log(`Resuming the export started ${found.startedAt}: ${s.done} of ${s.total} objects done${s.failed ? `, ${s.failed} failed` : ''}.`);
    return this.#export(org, await orgLabel(org), found.config, f);
  }

  async #export(
    org: Org,
    alias: string,
    cfgIn: RunConfig,
    f: { fresh?: boolean; verbose?: boolean; 'log-level'?: string; 'log-retain'?: number },
  ): Promise<RunJson> {
    const logging = {
      ...cfgIn.logging,
      ...(f['log-level'] ? { level: f['log-level'] as LogSetting } : {}),
      ...(f['log-retain'] ? { retain: f['log-retain'] } : {}),
    };
    const cfg: RunConfig = Object.keys(logging).length > 0 ? { ...cfgIn, logging } : cfgIn;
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
      if (cfg.logging?.level !== 'off') {
        this.warn('The run log in ~/.sf-exfil/logs is not encrypted. It names objects and records errors, but holds no record data. Add --log-level off to write none.');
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
    // SfCommand installs its own SIGINT handler that exits at once, which would
    // skip the pause. Hold it back while the export runs, then put it back.
    const inherited = process.listeners('SIGINT');
    process.removeAllListeners('SIGINT');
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
        logName: alias,
        logEvents: f.verbose ? 'info' : 'warn',
      });
    } finally {
      process.off('SIGINT', onSigint);
      for (const l of inherited) process.on('SIGINT', l as NodeJS.SignalsListener);
    }

    this.#summary(result.manifest, result.outputs);
    if (result.logFile) this.log(`\nLog: ${result.logFile}`);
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
    if (m.cutoff) {
      const full = m.objects.filter((o) => o.cutoffNote).map((o) => o.name);
      this.log(`\nOnly records modified since ${m.cutoff.at}${m.cutoff.source === 'relative' ? ` (${m.cutoff.value})` : ''}.` + (full.length ? ` Exported in full (no date filter possible; see the manifest's cutoffNote): ${full.join(', ')}.` : ''));
    }
    if (m.notExported.length > 0) {
      this.log('\nNot exported:');
      for (const n of m.notExported) this.log(`  ${n.name}: ${n.reason}`);
    }
    if (m.files) {
      this.log(
        `\nFiles: ${m.files.downloaded}/${m.files.count} downloaded (${(m.files.totalBytes / 1_048_576).toFixed(1)} MB), ` +
          `${m.files.failed} failed, checksum matches ${m.files.checksumMatches}, mismatches ${m.files.checksumMismatches}.` +
          (m.files.scope === 'linked'
            ? `\nLinked scope: ${m.files.relevant ?? 0} of ${m.files.candidates ?? 0} file(s) are attached to exported records.` +
              (m.files.ignoredOwnerOnly ? ` ${m.files.ignoredOwnerOnly} linked only to exported users, groups or libraries were skipped.` : '')
            : ''),
      );
    }
    if (m.pruned?.length || m.prunedFiles) {
      this.log(`\nPruned: ${m.pruned?.length ?? 0} table(s) of objects no longer selected${m.pruned?.length ? ` (${m.pruned.join(', ')})` : ''}, ${m.prunedFiles ?? 0} old file(s).`);
    }
    this.log(`\nRun ${m.run.status}. API calls used: ${m.apiCallsUsed}.`);
    if (m.run.retryUntil) {
      this.log(`Some objects or files failed. Run the same command again before ${m.run.retryUntil} to retry only those (or add --fresh to pull everything again).`);
    }
    for (const o of outputs) this.log(`  → ${o}`);
    for (const n of m.notes) this.log(`\nNote: ${n}`);
  }
}
