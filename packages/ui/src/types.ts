import type {
  BudgetEstimate,
  DiscoveredObject,
  HistoryRule,
  LogLevel,
  LogRecord,
  LogSetting,
  Manifest,
  OrgInfo,
  OrgSummary,
  PermissionCheck,
  Profile,
  RunConfig,
  RunEvent,
} from '@sf-exfil/engine';

export type { DiscoveredObject, HistoryRule, LogLevel, LogRecord, LogSetting, Manifest, OrgInfo, OrgSummary, PermissionCheck, Profile, RunConfig, RunEvent };

export type Limit = { Max: number; Remaining: number };

/** An object as the server lists it: the engine's classification plus its exportability rule. */
export type OrgObject = DiscoveredObject & { exportable: boolean };

export type Overview = {
  org: OrgInfo;
  permissions: PermissionCheck;
  limits: { apiRequests: Limit | null; bulkJobs: Limit | null };
};

export type PlannedObject = {
  name: string;
  api: 'rest' | 'bulk' | 'driven';
  reason: string;
  estimatedRecords: number | null;
  fields: number;
  skippedFields: number;
  /** Set when a "modified since" cut-off can't apply (no date field): exported in full. */
  cutoffNote?: string;
};

/** Result of probing every planned object with its export query (LIMIT 1). */
export type AccessResult = {
  checked: number;
  failures: Array<{ object: string; errorCode: string; message: string }>;
  apiCalls: number;
  apiEnabled: boolean | null;
  viewAllData: boolean | null;
  /** No failures and API access isn't known to be missing: the export may start. */
  ok: boolean;
};

export type PlanSummary = {
  config: RunConfig;
  objects: PlannedObject[];
  notExported: Array<{ name: string; reason: string }>;
  budget: BudgetEstimate;
  warnings: string[];
  budgetProblem: string | null;
  /** The "modified since" cut-off, resolved by the engine. */
  cutoff: { value: string; at: string; source: 'fixed' | 'relative' } | null;
  permissions: PermissionCheck | null;
  apiRequests: Limit | null;
  resume: ResumeInfo;
};

/** An earlier export in the chosen output folder, as the Review screen shows it. */
export type ResumeInfo =
  | { found: false }
  | {
      found: true;
      /** Starting with the current settings continues it. */
      resumable: boolean;
      /** Why the current settings would start over instead. */
      reason?: string;
      status: string;
      startedAt: string;
      objects: { total: number; done: number; failed: number; pending: number };
      files: { done: number; failed: number };
      sameOrg: boolean;
      encrypted: boolean;
      writer: string;
      retryUntil?: string;
      /** It can be continued with its own settings ("Resume this export"). */
      resumableAsIs: boolean;
    };

export type RunState = 'running' | 'pausing' | 'paused' | 'complete' | 'partial' | 'failed';
export type StreamEvent = RunEvent | { type: 'state'; state: RunState };

export type RunSnapshot = {
  id: string;
  org: string;
  state: RunState;
  config: RunConfig;
  startedAt: string;
  result?: { status: string; manifest: Manifest; outputs: string[]; stopReason?: string };
  error?: string;
  lastSeq: number;
};

export type DirListing = { path: string; parent: string | null; dirs: string[]; roots: string[] };

export type Session = { version: string; sfCli: string; platform: string };
