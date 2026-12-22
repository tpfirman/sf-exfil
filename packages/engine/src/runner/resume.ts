import path from 'node:path';
import type { RunConfig } from './config.js';
import { Journal, type JournalSummary, PARTIAL_RESUME_WINDOW_MS, type RunStatus } from './journal.js';

/** The export's working folder (journal, staging, lock) inside its output folder. */
export function workDirOf(outDir: string): string {
  return path.join(path.resolve(outDir), '.sf-exfil');
}

/**
 * The settings that decide whether a re-run continues an earlier run: the whole config except
 * those that only change how fast it runs or how it finishes. Discovery results are not part of
 * it; a resumed run reuses the object list the journal recorded.
 */
export function resumeKey(cfg: RunConfig): Omit<RunConfig, 'concurrency' | 'prune' | 'logging'> {
  const { concurrency: _c, prune: _p, logging: _l, ...rest } = cfg;
  return rest;
}

/** An earlier export found in an output folder, as the CLI's `status` and the UI show it. */
export type ResumeSummary = {
  runId: string;
  orgId: string;
  status: RunStatus;
  startedAt: string;
  finishedAt: string | null;
  /** The settings that run used (no secrets: the password is never stored). */
  config: RunConfig;
  objects: JournalSummary['objects'];
  files: JournalSummary['files'];
  /** For a partial run: the last moment a re-run retries only what failed. */
  retryUntil?: string;
};

function toSummary(s: JournalSummary): ResumeSummary {
  return {
    runId: s.run.runId,
    orgId: s.run.orgId,
    status: s.run.status,
    startedAt: s.run.startedAt,
    finishedAt: s.run.finishedAt,
    config: s.config as RunConfig,
    objects: s.objects,
    files: s.files,
    ...(s.run.status === 'partial' ? { retryUntil: new Date(Date.parse(s.run.startedAt) + PARTIAL_RESUME_WINDOW_MS).toISOString() } : {}),
  };
}

/** The earlier export in an output folder, if any. Reads the journal without changing it. */
export function inspectResume(outDir: string): ResumeSummary | undefined {
  const s = Journal.inspect(workDirOf(outDir));
  return s ? toSummary(s) : undefined;
}

export type ResumeVerdict = {
  /** The folder holds an earlier, unfinished or partial, export. */
  found: boolean;
  /** Running `cfg` against this org would continue it. */
  resumable: boolean;
  /** Why it would not continue (settings changed, another org, too old…). */
  reason?: string;
  summary?: ResumeSummary;
};

/** Would running `cfg` for this org continue the export in its output folder? Changes nothing. */
export function checkResume(cfg: RunConfig, orgId: string, opts: { now?: Date; forceFresh?: boolean } = {}): ResumeVerdict {
  const j = Journal.openReadOnly(workDirOf(cfg.outDir));
  if (!j) return { found: false, resumable: false };
  try {
    const s = j.summary();
    if (!s) return { found: false, resumable: false };
    const c = j.assess(resumeKey(cfg), orgId, opts.now ?? new Date(), {
      ...(opts.forceFresh ? { forceFresh: true } : {}),
      keyOf: (x) => resumeKey(x as RunConfig),
    });
    return {
      found: true,
      resumable: c.resumable,
      ...(!c.resumable && c.reason ? { reason: c.reason } : {}),
      summary: toSummary(s),
    };
  } finally {
    j.close();
  }
}
