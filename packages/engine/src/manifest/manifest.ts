import type { PermissionCheck } from '../discovery/preflight.js';
import type { SkippedField } from '../fields/filter.js';
import type { BudgetEstimate } from '../planner/plan.js';
import type { RunConfig } from '../runner/config.js';

export type ObjectManifest = {
  name: string;
  status: 'done' | 'failed' | 'paused' | 'pending';
  api?: 'rest' | 'bulk' | 'driven';
  apiReason?: string;
  soql?: string;
  /** Exact COUNT() at the start of the object's export (null if it could not be counted). */
  expected?: number | null;
  exported: number;
  /** exported − expected */
  delta?: number;
  /** Why expected and exported may differ for this object, when Salesforce's COUNT() is known to over-count. */
  countNote?: string;
  /** The date field the "modified since" cut-off filtered on. */
  cutoffField?: string;
  /** Why the cut-off didn't apply (no date field: exported in full). */
  cutoffNote?: string;
  fieldsExported?: number;
  fieldsSkipped?: SkippedField[];
  error?: string;
};

export type FilesManifest = {
  count: number;
  downloaded: number;
  failed: number;
  skipped: number;
  totalBytes: number;
  checksumMatches: number;
  checksumMismatches: number;
  failures: Array<{ id: string; error: string }>;
  /** Where the binaries are, relative to the output folder (inside `<base>-files.zip` when encrypted). */
  layout?: string;
  /** The file metadata tables and views, with their columns. */
  tables?: Record<string, string[]>;
  /** Which files were listed: every file in the org, or only those attached to exported records. */
  scope?: 'all' | 'linked';
  /** Linked scope: documents and attachments looked at, and those attached to exported records. */
  candidates?: number;
  relevant?: number;
  /** Linked scope: documents whose only links to exported records are to users, groups or libraries. */
  ignoredOwnerOnly?: number;
};

export type Manifest = {
  tool: { name: string; version: string };
  org: { orgId: string; instanceUrl: string; username: string; apiVersion: string; isSandbox: boolean };
  run: {
    runId: string;
    startedAt: string;
    finishedAt: string;
    status: string;
    resumed: boolean;
    /** Why an earlier export in the folder was not continued (settings changed, another org, …). */
    resumeNote?: string;
    /** Partial runs: re-run the same export before this time to retry only what failed. */
    retryUntil?: string;
  };
  options: Omit<RunConfig, 'outDir'>;
  writer: string;
  /** CSV output only: cells that would run as spreadsheet formulas were prefixed with `'`. */
  csvFormulasEscaped?: true;
  outputs: string[];
  permissions?: Omit<PermissionCheck, 'warnings'>;
  warnings: string[];
  budget?: BudgetEstimate;
  apiCallsUsed: number;
  objects: ObjectManifest[];
  notExported: Array<{ name: string; reason: string }>;
  /** Only records modified on or after `at` were exported; `value` is the setting as given (`2024-01-01`, `365d`). Expected counts are filtered too. */
  cutoff?: { value: string; at: string; source: 'fixed' | 'relative' };
  files?: FilesManifest;
  /** Tables dropped because their objects are no longer selected (`prune`). */
  pruned?: string[];
  /** Downloaded files deleted because they are no longer part of the export (`prune`). */
  prunedFiles?: number;
  notes: string[];
};

export const CSV_FORMULA_NOTE =
  "CSV cells that start with =, +, -, @, a tab or a carriage return (other than plain numbers) have a leading ' so spreadsheets don't run them as formulas. Use the SQLite or DuckDB writer for exact values.";

export const LIVE_ORG_NOTE =
  'The org was live during the export, so small differences between expected and exported counts are normal (records created or deleted while the export ran).';
