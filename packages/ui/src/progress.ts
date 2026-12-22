import type { RunPhase } from '@sf-exfil/engine';
import type { LogRecord, RunState, StreamEvent } from './types.js';

export type ObjectStatus = 'started' | 'done' | 'failed' | 'paused' | 'skipped';

export type ObjectProgress = {
  name: string;
  status: ObjectStatus;
  api?: string;
  rows: number;
  expected?: number | null;
  error?: string;
};

export type ProgressModel = {
  state: RunState | null;
  phase: RunPhase | null;
  plan: { objects: number; estimatedRecords: number; apiCalls: number; resumed: boolean } | null;
  objects: ObjectProgress[];
  files: { done: number; total: number; failed: number } | null;
  warnings: string[];
  pausedReason: string | null;
  /** The newest log lines, oldest first (at most MAX_LOG_LINES). */
  logs: LogRecord[];
  /** Today's org-wide API usage, as Salesforce last reported it. */
  api: { used: number; max: number; floorPct: number } | null;
  /** Time (ISO) of the last event from the run, so a quiet run can be told from a stuck one. */
  lastActivityAt: string | null;
  logFile: string | null;
};

export const MAX_LOG_LINES = 1000;

export const EMPTY_PROGRESS: ProgressModel = {
  state: null,
  phase: null,
  plan: null,
  objects: [],
  files: null,
  warnings: [],
  pausedReason: null,
  logs: [],
  api: null,
  lastActivityAt: null,
  logFile: null,
};

/** Fold one server event into the progress view, noting `at` as the run's last sign of life. */
export function reduceEventAt(m: ProgressModel, e: StreamEvent, at: string): ProgressModel {
  const next = reduce(m, e);
  return e.type === 'state' ? next : { ...next, lastActivityAt: e.type === 'log' ? e.ts : at };
}

export function reduceEvent(m: ProgressModel, e: StreamEvent): ProgressModel {
  return reduceEventAt(m, e, new Date().toISOString());
}

/** "12 s ago", or null before any activity. `stale` once the run has been quiet for a minute. */
export function sinceActivity(m: ProgressModel, now: number): { text: string; stale: boolean } | null {
  if (!m.lastActivityAt) return null;
  const s = Math.max(0, Math.round((now - Date.parse(m.lastActivityAt)) / 1000));
  const text = s < 60 ? `${s} s ago` : s < 3600 ? `${Math.floor(s / 60)} min ${s % 60} s ago` : `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min ago`;
  return { text, stale: s >= 60 };
}

/** Pure, so a replayed stream rebuilds the same view. */
function reduce(m: ProgressModel, e: StreamEvent): ProgressModel {
  switch (e.type) {
    case 'state':
      // A resume starts a new pass over the same objects: keep the rows, clear the pause.
      return { ...m, state: e.state, ...(e.state === 'running' ? { pausedReason: null } : {}) };
    case 'phase':
      return { ...m, phase: e.phase };
    case 'plan':
      return {
        ...m,
        plan: { objects: e.objects, estimatedRecords: e.estimatedRecords, apiCalls: e.budget.apiCalls, resumed: e.resumed },
        ...(e.logFile ? { logFile: e.logFile } : {}),
      };
    case 'log': {
      const { type: _t, ...r } = e;
      const logs = m.logs.length >= MAX_LOG_LINES ? [...m.logs.slice(m.logs.length - MAX_LOG_LINES + 1), r] : [...m.logs, r];
      return { ...m, logs };
    }
    case 'api':
      return { ...m, api: { used: e.used, max: e.max, floorPct: e.floorPct } };
    case 'warning':
      return m.warnings.includes(e.message) ? m : { ...m, warnings: [...m.warnings, e.message] };
    case 'paused':
      return { ...m, pausedReason: e.reason };
    case 'files':
      return { ...m, files: { done: e.done, total: e.total, failed: e.failed } };
    case 'object':
      return upsert(m, e.object, (r) => ({
        ...r,
        status: e.status,
        ...(e.api ? { api: e.api } : {}),
        ...(e.rows !== undefined ? { rows: e.rows } : {}),
        ...(e.error ? { error: e.error } : {}),
      }));
    case 'progress':
      return upsert(m, e.object, (r) => ({ ...r, rows: e.rows, ...(e.expected !== undefined ? { expected: e.expected } : {}) }));
  }
}

function upsert(m: ProgressModel, name: string, fn: (r: ObjectProgress) => ObjectProgress): ProgressModel {
  const i = m.objects.findIndex((o) => o.name === name);
  const objects = [...m.objects];
  if (i >= 0) objects[i] = fn(objects[i] as ObjectProgress);
  else objects.push(fn({ name, status: 'started', rows: 0 }));
  return { ...m, objects };
}

export function summarise(m: ProgressModel): { done: number; failed: number; running: number; rows: number } {
  let done = 0;
  let failed = 0;
  let running = 0;
  let rows = 0;
  for (const o of m.objects) {
    if (o.status === 'done') done++;
    else if (o.status === 'failed') failed++;
    else if (o.status === 'started') running++;
    rows += o.rows;
  }
  return { done, failed, running, rows };
}
