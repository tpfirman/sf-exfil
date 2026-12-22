import { rm } from 'node:fs/promises';
import path from 'node:path';
import type { OrgInfo } from '../auth/org.js';
import { DescribeCache } from '../discovery/cache.js';
import { REGISTRY } from '../discovery/classify.js';
import { describeObjects, exactCounts } from '../discovery/describe.js';
import { applyHistoryRule, discover, type DiscoveredObject, isExportable, selectPreset } from '../discovery/discover.js';
import { checkPermissions, type PermissionCheck } from '../discovery/preflight.js';
import type { SObjectDescribe } from '../discovery/types.js';
import { ApiError, ApiLimitError, AuthError, CancelledError, SfExfilError, WriteBlockedError } from '../errors.js';
import { isRetryable } from '../http/retry.js';
import { type OrgLimits, readLimits, SafetyFloor } from '../limits/limits.js';
import { stateDir } from '../diag/diag.js';
import { passwordProblem } from '../util/password.js';
import { acquireFolderLock } from '../util/lock.js';
import { withPrivateUmask, writePrivateFile } from '../util/private-fs.js';
import { pruneFiles } from '../files/prune.js';
import { CSV_FORMULA_NOTE, LIVE_ORG_NOTE, type Manifest, type ObjectManifest } from '../manifest/manifest.js';
import { BUDGET_OVERHEAD, type BudgetEstimate, estimateBudget, isPlanProblem, type ObjectPlan, type PlanOptions, planObject } from '../planner/plan.js';
import { BulkJobExpiredError, BulkJobFailedError, readBulk } from '../query/bulk2.js';
import { readRestKeyset } from '../query/rest-keyset.js';
import { readDriven } from '../query/driven.js';
import { canQueryAllFiles } from '../files/pipeline.js';
import { buildSoql } from '../query/soql.js';
import type { SourceItem } from '../query/source.js';
import type { SafeConnection } from '../safe/safe-connection.js';
import { getWriter } from '../writers/registry.js';
import type { ObjectStatusEntry, Writer } from '../writers/types.js';
import { CONFIG_DEFAULTS, type RunConfig } from './config.js';
import { Journal, PARTIAL_RESUME_WINDOW_MS, type ObjectRow, type RunStatus } from './journal.js';
import { resumeKey, workDirOf } from './resume.js';
import { type Cutoff, resolveCutoff } from '../util/cutoff.js';
import { runPool } from './pool.js';
import { Activity, duration, startHeartbeat } from './activity.js';
import { createLogger, currentLogObject, type LogLevel, type LogRecord, type Logger, type LogSink, NOOP_LOGGER, withLogObject } from '../log/logger.js';
import { openRunLog } from '../log/file-sink.js';
import { errorSummary } from '../safe/safe-connection.js';

export type RunPhase = 'preflight' | 'discovery' | 'planning' | 'export' | 'files' | 'finalise';

export type RunEvent =
  | { type: 'phase'; phase: RunPhase }
  | { type: 'warning'; message: string }
  | {
      type: 'plan';
      objects: number;
      estimatedRecords: number;
      budget: BudgetEstimate;
      resumed: boolean;
      /** Why an earlier export in the output folder was not continued. */
      resumeNote?: string;
      /** This run's log file, if one is written. */
      logFile?: string;
    }
  | { type: 'object'; object: string; status: 'started' | 'done' | 'failed' | 'paused' | 'skipped'; api?: string; rows?: number; error?: string }
  | { type: 'progress'; object: string; rows: number; expected?: number | null }
  | { type: 'files'; done: number; total: number; failed: number }
  | { type: 'paused'; reason: string }
  /** A log line (at or above `RunDeps.logEvents`), for live consoles. */
  | ({ type: 'log' } & LogRecord)
  /** The org's daily API usage, sent when it moves by a percentage point or more. */
  | { type: 'api'; used: number; max: number; floorPct: number };

export type RunDeps = {
  conn: SafeConnection;
  org: OrgInfo;
  toolVersion: string;
  password?: string;
  signal?: AbortSignal;
  onEvent?: (e: RunEvent) => void;
  /** Describe cache folder (default `~/.sf-exfil/cache`). */
  cacheDir?: string;
  now?: () => Date;
  /** Ignore any resumable journal and start over. */
  forceFresh?: boolean;
  /** Test hooks. */
  tuning?: {
    restPageSize?: number;
    bulkMaxRecords?: number;
    sleep?: (ms: number, s?: AbortSignal) => Promise<void>;
    heartbeat?: { quietMs?: number; checkMs?: number };
  };
  /** Files pipeline (wired in by the files module). */
  files?: FilesStage;
  /** Folder name for the run log under `~/.sf-exfil/logs/`: the org alias. Default the org ID. */
  logName?: string;
  /** Lowest level of log lines sent as `log` events (default `info`). Independent of the file's level. */
  logEvents?: LogLevel;
  /** Extra log sinks (tests). The run's file and event sinks are added by `runExport`. */
  logSinks?: LogSink[];
};

export type FilesStageContext = {
  conn: SafeConnection;
  cfg: RunConfig;
  journal: Journal;
  writer: Writer;
  filesDir: string;
  exportedObjects: string[];
  signal?: AbortSignal;
  emit: (e: RunEvent) => void;
  shouldPause: () => boolean;
  /** API calls left before the safety floor (measured), or undefined if the allowance is unknown. */
  apiHeadroom: () => number | undefined;
  /** The "modified since" cut-off, when one is in force: files are filtered by LastModifiedDate too. */
  cutoffAt?: Date;
  log?: Logger;
};
export type FilesStage = (ctx: FilesStageContext) => Promise<Manifest['files']>;

export type RunResult = {
  status: RunStatus;
  manifest: Manifest;
  outputs: string[];
  /** Set when the run stopped early (pause, cancel, fatal error). */
  stopReason?: string;
  /** This run's log file, if one was written. */
  logFile?: string;
};

const BULK_RESULT_MAX_AGE_MS = 6.5 * 24 * 3600_000;

class SafetyPause extends SfExfilError {}

function isFatal(e: unknown): boolean {
  return e instanceof AuthError || e instanceof ApiLimitError || e instanceof WriteBlockedError || isRetryable(e);
}

const marginPct = Math.round((BUDGET_OVERHEAD - 1) * 100);

/**
 * Gate the run on the org's measured allowance: the estimate plus a safety margin must fit in what
 * is left above the safety floor. Fails closed when the allowance can't be read; the org's edition
 * or licence is never used to guess it.
 */
export function checkBudget(est: BudgetEstimate, floor: SafetyFloor, limits: OrgLimits): string | undefined {
  const headroom = floor.headroom;
  if (headroom === undefined) {
    return "Could not read the org's daily API allowance, so the export was not started.";
  }
  if (est.withOverhead > headroom) {
    return (
      `This export needs about ${est.withOverhead} API calls (estimate ${est.apiCalls} plus a ${marginPct}% margin), ` +
      `but only ${headroom} can be used before the ${floor.floorPct}% safety floor. ` +
      'Export fewer objects, wait for the daily allowance to recover, or lower safetyFloorPct.'
    );
  }
  if (est.bulkJobs > 0) {
    const jobs = limits.DailyBulkV2QueryJobs?.Remaining;
    const needed = Math.ceil(est.bulkJobs * BUDGET_OVERHEAD);
    if (jobs === undefined) return "Could not read the org's daily Bulk API job allowance, so the export was not started.";
    if (needed > jobs) {
      return `This export needs about ${needed} Bulk API jobs (${est.bulkJobs} plus a ${marginPct}% margin), but only ${jobs} are left today.`;
    }
  }
  return undefined;
}

function isBulkUnsupported(e: unknown): boolean {
  return e instanceof ApiError && e.status === 400 && /not supported|INVALIDENTITY|FeatureNotEnabled/i.test(`${e.errorCode} ${e.message}`);
}

async function exactCount(
  conn: SafeConnection,
  plan: Pick<ObjectPlan, 'object' | 'where' | 'includeDeleted'>,
  signal?: AbortSignal,
): Promise<number | null> {
  try {
    const soql = `SELECT COUNT() FROM ${plan.object}${plan.where ? ` WHERE ${plan.where}` : ''}`;
    const ep = plan.includeDeleted ? 'queryAll' : 'query';
    // A count is advisory: one retry at most, and any API error (including the 5xx some objects
    // return for COUNT(), e.g. RecordActionHistory) just leaves the count unknown. Auth and
    // daily-limit errors are not ApiErrors and still stop the run.
    const res = await conn.request(
      { method: 'GET', path: conn.dataPath(`${ep}?q=${encodeURIComponent(soql)}`), headers: { Accept: 'application/json' }, signal },
      { retries: 1 },
    );
    return ((await res.json()) as { totalSize: number }).totalSize;
  } catch (e) {
    if (e instanceof ApiError) return null;
    if (isFatal(e)) throw e;
    return null;
  }
}

export type PlanDeps = Pick<RunDeps, 'conn' | 'org' | 'signal' | 'onEvent' | 'cacheDir' | 'tuning' | 'now'> & { log?: Logger };

/** What an export will do, computed without writing anything: the Review screen and `runExport` share it. */
export type ExportPlan = {
  plans: ObjectPlan[];
  notExported: Manifest['notExported'];
  budget: BudgetEstimate;
  perms?: PermissionCheck;
  limits: OrgLimits;
  warnings: string[];
  /**
   * Why a fresh run would refuse to start (the same `checkBudget` verdict the run applies), or
   * undefined when it fits the org's measured allowance.
   */
  budgetProblem?: string;
  planOpts: PlanOptions;
  /** The "modified since" cut-off in force, resolved to a timestamp. */
  cutoff?: Manifest['cutoff'];
  /**
   * Planning an export that resumes: objects the settings select now that the resumed run did not
   * include. They are exported by the next run that starts from scratch.
   */
  newSinceStart?: string[];
};

export type PlanSelection = {
  /**
   * Plan exactly these objects instead of resolving the settings' selection (a resumed run keeps
   * the list it started with). Objects that are gone are reported as not exported.
   */
  objects?: string[];
  /**
   * Resolve a relative cut-off (`365d`) from this time instead of now: a resumed run uses the
   * time it first started, so its window doesn't slide.
   */
  cutoffBase?: Date;
};

/**
 * Pre-flight, discovery, selection, describes and planning: everything before the journal and
 * writer. Read-only, costs a handful of API calls (more when describes aren't cached).
 */
export async function planExport(cfg: RunConfig, deps: PlanDeps, sel: PlanSelection = {}): Promise<ExportPlan> {
  const { conn, org, signal } = deps;
  const log = deps.log ?? NOOP_LOGGER;
  const emit = deps.onEvent ?? (() => {});
  const warnings: string[] = [];
  const warn = (message: string) => {
    warnings.push(message);
    emit({ type: 'warning', message });
  };
  let cutoff: Cutoff | undefined;
  if (cfg.modifiedSince) {
    try {
      cutoff = resolveCutoff(cfg.modifiedSince, sel.cutoffBase ?? (deps.now ?? (() => new Date()))());
    } catch (e) {
      throw new SfExfilError(`Modified since: ${(e as Error).message}`);
    }
  }
  const floor = new SafetyFloor(cfg.safetyFloorPct ?? CONFIG_DEFAULTS.safetyFloorPct);
  const unsubscribe = conn.onApiUsage((u) => floor.update(u));
  try {
    // ── Pre-flight ────────────────────────────────────────────────────────────
    emit({ type: 'phase', phase: 'preflight' });
    let perms: PermissionCheck | undefined;
    try {
      perms = await checkPermissions(conn, signal);
      for (const w of perms.warnings) warn(w);
    } catch (e) {
      if (isFatal(e)) throw e;
      warn(`Could not check user permissions (${(e as Error).name}).`);
    }
    const limits = await readLimits(conn, signal);

    // ── Discovery & selection ─────────────────────────────────────────────────
    emit({ type: 'phase', phase: 'discovery' });
    const discovered = await discover(conn, { signal });
    log.info(`Found ${discovered.length} objects in the org.`);
    const byName = new Map(discovered.map((o) => [o.name, o]));
    const lower = new Map(discovered.map((o) => [o.name.toLowerCase(), o]));
    const wanted = new Set<string>(cfg.preset ? selectPreset(discovered, cfg.preset) : []);
    const notExported: Manifest['notExported'] = [];
    for (const n of cfg.objects ?? []) {
      const o = lower.get(n.toLowerCase());
      if (!o) notExported.push({ name: n, reason: 'Not found in the org, or not visible to this user' });
      else if (!isExportable(o)) notExported.push({ name: o.name, reason: o.note ?? `Not exportable (${o.category})` });
      else wanted.add(o.name);
    }
    for (const n of cfg.exclude ?? []) {
      const o = lower.get(n.toLowerCase());
      if (o) wanted.delete(o.name);
    }
    const rule = cfg.history ?? 'preset';
    if (rule !== 'preset') {
      const listed = (cfg.objects ?? []).map((n) => lower.get(n.toLowerCase())).filter((o) => o?.category === 'history');
      if (listed.length > 0) {
        warn(
          `Field history is set to "${rule}", so the history objects listed in objects were left to that rule: ${listed
            .map((o) => o?.name)
            .slice(0, 5)
            .join(', ')}${listed.length > 5 ? ', …' : ''}.`,
        );
      }
    }
    let selected = [...applyHistoryRule(discovered.filter(isExportable), wanted, rule)].sort();
    let newSinceStart: string[] | undefined;
    if (sel.objects) {
      const keep = new Set<string>();
      for (const n of sel.objects) {
        const o = byName.get(n);
        if (!o) notExported.push({ name: n, reason: 'No longer in the org, or no longer visible to this user' });
        else if (!isExportable(o)) notExported.push({ name: n, reason: o.note ?? `Not exportable (${o.category})` });
        else keep.add(n);
      }
      newSinceStart = selected.filter((n) => !keep.has(n));
      selected = [...keep].sort();
    }
    if (selected.length === 0) throw new SfExfilError('No objects selected for export.');

    const cache = new DescribeCache(deps.cacheDir ?? path.join(stateDir(), 'cache'), org.orgId, org.apiVersion);
    await cache.load();
    const describes = new Map<string, SObjectDescribe>();
    const missing: string[] = [];
    for (const n of selected) {
      const d = cache.get(n);
      if (d) describes.set(n, d);
      else missing.push(n);
    }
    log.info(`Selected ${selected.length} objects. Describing ${missing.length} (${selected.length - missing.length} cached).`);
    if (missing.length > 0) {
      const r = await describeObjects(conn, missing, {
        signal,
        onProgress: (done, total) => (done < total ? log.debug(`Described ${done} / ${total} objects.`) : log.info(`Described ${total} objects.`)),
      });
      for (const [n, err] of r.errors) log.warn(`Describe failed: ${err}`, { object: n });
      for (const [n, d] of r.describes) {
        describes.set(n, d);
        cache.set(n, d);
      }
      for (const [n, err] of r.errors) notExported.push({ name: n, reason: `Describe failed: ${err}` });
      await cache.save().catch(() => warn('Could not save the describe cache.'));
    }

    // ── Planning ──────────────────────────────────────────────────────────────
    emit({ type: 'phase', phase: 'planning' });
    const planOpts = {
      bulkThreshold: cfg.bulkThreshold,
      includeDeleted: cfg.includeDeleted,
      includeFormula: cfg.includeFormula,
      restPageSize: deps.tuning?.restPageSize,
      bulkMaxRecords: deps.tuning?.bulkMaxRecords,
      ...(cutoff ? { cutoffAt: cutoff.at } : {}),
      drivenKeys: Object.fromEntries(
        selected
          .map((n) => byName.get(n)?.drivenBy?.keyObject)
          .filter((k): k is string => k !== undefined)
          .map((k) => [k, byName.get(k)?.approxCount ?? 0]),
      ),
    };
    if (cutoff) log.info(`Only records modified since ${cutoff.at.toISOString()}${cutoff.source === 'relative' ? ` (${cfg.modifiedSince})` : ''}.`);
    // /limits/recordCount omits some objects (e.g. field history, which can be huge). Count those
    // exactly so the REST-vs-Bulk choice is informed; one API call each.
    const counted = new Map<string, number>();
    // A driven object can't be counted without its filter; its estimate comes from its key object.
    const uncounted = selected.filter(
      (n) => describes.has(n) && byName.get(n)?.approxCount === undefined && !byName.get(n)?.bulkUnsupported && !byName.get(n)?.drivenBy,
    );
    if (uncounted.length > 0) log.info(`Counting ${uncounted.length} objects Salesforce has no approximate count for.`);
    if (uncounted.length > 0) {
      try {
        const exact = await exactCounts(
          conn,
          uncounted.map((n) => {
            const o = byName.get(n) as DiscoveredObject;
            return { name: n, ...(o.requiredFilter ? { where: o.requiredFilter } : {}), includeDeleted: cfg.includeDeleted ?? false };
          }),
          { signal },
        );
        for (const [n, c] of exact) if (c !== null) counted.set(n, c);
      } catch (e) {
        // Advisory, as for a single count: only auth, limit and network failures stop the run.
        if (isFatal(e)) throw e;
        log.warn(`Could not count objects without an approximate count (${errorSummary(e)}); planning without them.`);
      }
    }
    const plans: ObjectPlan[] = [];
    for (const n of selected) {
      const d = describes.get(n);
      if (!d) continue;
      const o = byName.get(n) as DiscoveredObject;
      const p = planObject(o, d, o.approxCount ?? counted.get(n), planOpts);
      if (isPlanProblem(p)) notExported.push({ name: n, reason: p.problem });
      else plans.push(p);
    }
    if (plans.some((p) => p.api === 'driven') && (await canQueryAllFiles(conn, signal)) === false) {
      warn('Your user lacks "Query All Files"; ContentDocumentLink will only hold links to files shared with you.');
    }
    const budget = estimateBudget(plans, { describeObjects: missing.length, remainingApiCalls: limits.DailyApiRequests?.Remaining }, planOpts);
    floor.updateFromLimits(limits);
    const budgetProblem = checkBudget(estimateBudget(plans, { describeObjects: 0 }, planOpts), floor, limits);
    log.info(
      `Plan: ${plans.length} objects, ~${budget.apiCalls} API calls, ${budget.bulkJobs} Bulk jobs. ` +
        `${floor.headroom !== undefined ? `${floor.headroom} calls left above the ${floor.floorPct}% safety floor.` : 'API allowance unknown.'}` +
        `${budgetProblem ? ` Budget check: ${budgetProblem}` : ''}`,
    );
    return {
      plans,
      notExported,
      budget,
      ...(perms ? { perms } : {}),
      limits,
      warnings,
      ...(budgetProblem ? { budgetProblem } : {}),
      planOpts,
      ...(cutoff && cfg.modifiedSince ? { cutoff: { value: cfg.modifiedSince, at: cutoff.at.toISOString(), source: cutoff.source } } : {}),
      ...(newSinceStart?.length ? { newSinceStart } : {}),
    };
  } finally {
    unsubscribe();
  }
}

/**
 * Run an export. Everything it creates (output folder, databases and their WAL files, CSV parts,
 * downloaded files, manifest) is private to the user: other local users can't read it.
 */
export function runExport(cfg: RunConfig, deps: RunDeps): Promise<RunResult> {
  return withPrivateUmask(() => withRunLog(cfg, deps));
}

const fmtN = (n: number) => n.toLocaleString('en-US');

/** What a run's events and requests say, written to the log; the log, sent back as events. */
async function withRunLog(cfg: RunConfig, deps: RunDeps): Promise<RunResult> {
  const { conn, org } = deps;
  const raw = deps.onEvent ?? (() => {});
  const nowDate = deps.now ?? (() => new Date());
  const startedAt = nowDate();
  const sinks: LogSink[] = [...(deps.logSinks ?? []), { level: deps.logEvents ?? 'info', write: (r) => raw({ type: 'log', ...r }) }];
  const preWarnings: string[] = [];
  let runLog: ReturnType<typeof openRunLog>;
  try {
    runLog = openRunLog({
      name: deps.logName ?? org.orgId,
      startedAt,
      ...(cfg.logging?.level ? { level: cfg.logging.level } : {}),
      ...(cfg.logging?.retain ? { retain: cfg.logging.retain } : {}),
      ...(cfg.logging?.maxFileMB ? { maxFileMB: cfg.logging.maxFileMB } : {}),
    });
  } catch (e) {
    preWarnings.push(`Could not open the run log (${(e as NodeJS.ErrnoException).code ?? (e as Error).name}); continuing without it.`);
  }
  if (runLog) sinks.unshift(runLog.sink);
  const log = createLogger(sinks, nowDate);
  const activity = new Activity(() => nowDate().getTime());
  let phase: RunPhase | undefined;
  let files: { done: number; total: number; failed: number } | undefined;
  const floorPct = cfg.safetyFloorPct ?? CONFIG_DEFAULTS.safetyFloorPct;

  const emit = (e: RunEvent): void => {
    const restates = { restates: true } as const;
    switch (e.type) {
      case 'phase':
        phase = e.phase;
        log.info(`Phase: ${e.phase}`, restates);
        break;
      case 'warning':
        log.warn(e.message, restates);
        break;
      case 'plan':
        log.info(`${e.resumed ? 'Resuming' : 'Exporting'} ${e.objects} objects (~${fmtN(e.estimatedRecords)} records).`, restates);
        if (runLog) e = { ...e, logFile: runLog.path };
        break;
      case 'object': {
        const at = { ...restates, object: e.object };
        if (e.status === 'started') log.info(`Started (${e.api ?? 'rest'}).`, at);
        else if (e.status === 'done') log.info(`Done: ${fmtN(e.rows ?? 0)} rows.`, at);
        else if (e.status === 'failed') log.error(`Failed: ${e.error ?? 'unknown error'}`, at);
        else if (e.status === 'paused') log.info(`Paused at ${fmtN(e.rows ?? 0)} rows.`, at);
        else log.debug('Already exported; skipped.', at);
        break;
      }
      case 'progress':
        log.debug(`${fmtN(e.rows)}${e.expected ? ` / ${fmtN(e.expected)}` : ''} rows`, { object: e.object });
        break;
      case 'files':
        files = { done: e.done, total: e.total, failed: e.failed };
        log.debug(`Files ${e.done} / ${e.total}${e.failed ? ` (${e.failed} failed)` : ''}`);
        break;
      case 'paused':
        log.warn(`Paused: ${e.reason}`, restates);
        break;
      default:
        break;
    }
    raw(e);
  };

  const offRequest = conn.onRequest((r) => {
    if (r.kind === 'response') {
      log.debug(`${r.method} ${r.resource} → ${r.status ?? r.error} in ${r.ms} ms${r.attempt > 0 ? ` (retry ${r.attempt})` : ''}`);
      return;
    }
    const secs = (r.delayMs / 1000).toFixed(1);
    log.warn(`${r.error} on ${r.method} ${r.resource}; retry ${r.attempt} of ${r.retries} in ${secs}s.`);
    const object = currentLogObject();
    if (object) activity.set(object, `waiting ${secs}s to retry after ${r.error}`);
  });
  let usageStep = -1;
  let usagePct = -1;
  let nearFloor = false;
  const offUsage = conn.onApiUsage((u) => {
    if (u.max <= 0) return;
    const pct = (u.used / u.max) * 100;
    if (Math.floor(pct) !== usagePct) {
      usagePct = Math.floor(pct);
      raw({ type: 'api', used: u.used, max: u.max, floorPct });
    }
    if (Math.floor(pct / 5) !== usageStep) {
      usageStep = Math.floor(pct / 5);
      log.info(`API usage today: ${fmtN(u.used)} of ${fmtN(u.max)} (${Math.round(pct)}%). The run pauses when less than ${floorPct}% is left.`);
    }
    const left = 100 - pct;
    if (!nearFloor && left - floorPct < 10) {
      nearFloor = true;
      log.warn(`API usage is close to the safety floor: ${Math.round(left)}% of today's calls left, pausing below ${floorPct}%.`);
    }
  });
  const stopHeartbeat = startHeartbeat({
    log,
    activity,
    now: () => nowDate().getTime(),
    ...(deps.tuning?.heartbeat ?? {}),
    workers: cfg.concurrency?.objects ?? CONFIG_DEFAULTS.objectConcurrency,
    extra: () => (phase === 'files' && files ? `files ${files.done} / ${files.total}` : phase && phase !== 'export' ? `phase ${phase}` : undefined),
  });

  log.info(
    `sf-exfil ${deps.toolVersion}: ${cfg.writer} export of org ${org.orgId} (API ${org.apiVersion}) to ${path.resolve(cfg.outDir)}` +
      `${cfg.encrypt ? ', encrypted' : ''}${deps.forceFresh ? ', starting fresh' : ''}.`,
  );
  for (const w of preWarnings) emit({ type: 'warning', message: w });
  try {
    const result = await runExportPrivate(cfg, { ...deps, onEvent: emit }, { log, activity });
    log.info(`Run ${result.status}${result.stopReason ? ` (${result.stopReason})` : ''}. API calls used: ${conn.requestCount}.`);
    return runLog ? { ...result, logFile: runLog.path } : result;
  } catch (e) {
    log.error(`Run stopped: ${(e as Error).name}: ${(e as Error).message}`);
    throw e;
  } finally {
    stopHeartbeat();
    offRequest();
    offUsage();
    runLog?.close();
  }
}

type Instruments = { log: Logger; activity: Activity };

async function runExportPrivate(cfg: RunConfig, deps: RunDeps, ins: Instruments): Promise<RunResult> {
  const { conn, org, signal } = deps;
  const emit = deps.onEvent ?? (() => {});
  const now = deps.now ?? (() => new Date());
  const startedAt = now();
  const floor = new SafetyFloor(cfg.safetyFloorPct ?? CONFIG_DEFAULTS.safetyFloorPct);
  const unsubscribe = conn.onApiUsage((u) => floor.update(u));
  const warnings: string[] = [];
  const warn = (message: string) => {
    warnings.push(message);
    emit({ type: 'warning', message });
  };
  if (cfg.encrypt && !deps.password) throw new SfExfilError('Encryption was requested but no password was provided.');
  const pwProblem = cfg.encrypt && deps.password ? passwordProblem(deps.password) : null;
  if (pwProblem) throw new SfExfilError(pwProblem);

  const outDir = path.resolve(cfg.outDir);
  const workDir = workDirOf(outDir);
  const filesDir = path.join(outDir, 'files');
  const key = resumeKey(cfg);
  const keyOf = (c: unknown) => resumeKey(c as RunConfig);
  // A read-only look first: a resumed run plans the object list it started with.
  const peek = (() => {
    const j = Journal.openReadOnly(workDir);
    if (!j) return undefined;
    try {
      return j.assess(key, org.orgId, startedAt, { ...(deps.forceFresh ? { forceFresh: true } : {}), keyOf });
    } finally {
      j.close();
    }
  })();

  try {
    const planned = await planExport(cfg, { ...deps, onEvent: emit, log: ins.log }, peek?.resumable ? { objects: peek.objects, cutoffBase: new Date(peek.run.startedAt) } : {});
    warnings.push(...planned.warnings);
    const { plans, notExported, budget, perms, limits, planOpts } = planned;
    floor.updateFromLimits(limits);

    // ── Lock, journal & writer ────────────────────────────────────────────────
    const releaseLock = await acquireFolderLock(workDir, now);
    try {
      return await exportWithJournal();
    } finally {
      await releaseLock();
    }

    async function exportWithJournal(): Promise<RunResult> {
      const journal = Journal.open(workDir);
      const check = journal.assess(key, org.orgId, startedAt, { ...(deps.forceFresh ? { forceFresh: true } : {}), keyOf });
      if (check.resumable !== (peek?.resumable ?? false)) {
        journal.close();
        throw new SfExfilError('Another export changed this output folder while this one was planning. Run it again.');
      }
      const { run, resumed } = journal.begin({
        config: cfg,
        resumeKey: key,
        orgId: org.orgId,
        now: startedAt,
        objects: check.resumable ? check.objects : plans.map((p) => p.object),
        resume: check.resumable,
      });
      const resumeNote = !check.resumable && check.reason && !deps.forceFresh ? check.reason : undefined;
      if (resumeNote) warn(`Not resuming the earlier export in this folder: ${resumeNote}`);
      if (planned.newSinceStart?.length) {
        warn(
          `${planned.newSinceStart.length} object(s) selected by these settings were not part of the export being resumed (${planned.newSinceStart.slice(0, 5).join(', ')}${planned.newSinceStart.length > 5 ? ', …' : ''}). They will be exported by the next run that starts from scratch.`,
        );
      }
      emit({
        type: 'plan',
        objects: plans.length,
        estimatedRecords: plans.reduce((s, p) => s + (p.estimatedRecords ?? 0), 0),
        budget,
        resumed,
        ...(resumeNote ? { resumeNote } : {}),
      });
      if (cfg.files?.enabled && cfg.files.scope === 'linked') {
        const records = plans.reduce((s, p) => s + (p.estimatedRecords ?? 0), 0);
        if (records * 40 > 1e9) {
          warn(
            `Downloading only linked files keeps the ID of every exported record in .sf-exfil/run.db while the export runs: about ${(records * 40 / 1e9).toFixed(1)} GB for ~${fmtN(records)} records. It is deleted when the export finishes.`,
          );
        }
      }
      if (budget.pctOfRemaining !== undefined && budget.pctOfRemaining > 50) {
        warn(`This export is estimated to use about ${Math.round(budget.pctOfRemaining)}% of today's remaining API calls.`);
      }

      const writer = getWriter(cfg.writer).create({
        outDir,
        baseName: cfg.baseName,
        workDir,
        columnMode: cfg.columnMode ?? 'typed',
        ...(cfg.encrypt ? { password: deps.password } : {}),
      });
      try {
        // Fails here, before any export work, when the password doesn't open an existing output.
        await writer.open();
      } catch (e) {
        journal.setRunStatus('paused');
        journal.close();
        throw e;
      }

      let stopReason: string | undefined;
      let fatal: unknown;
      let finished = false;
      try {
        await writer.writeMetaTable(
          '_relationships',
          ['child_object', 'field', 'parent_object', 'relationship_name'],
          plans.flatMap((p) =>
            p.fields.flatMap((f) => (f.referenceTo ?? []).map((parent) => [p.object, f.name, parent, f.relationshipName ?? null])),
          ),
        );
        await writer.writeMetaTable(
          '_fields',
          ['object', 'field', 'label', 'type', 'exported', 'skip_reason'],
          plans.flatMap((p) => [
            ...p.fields.map((f) => [p.object, f.name, f.label, f.type, 'true', null]),
            ...p.skipped.map((s) => [p.object, s.name, null, null, 'false', s.reason]),
          ]),
        );

        // ── Export objects ────────────────────────────────────────────────────
        if (floor.breached) {
          stopReason = `Remaining daily API calls (${Math.round(floor.remainingPct ?? 0)}%) are below the safety floor (${floor.floorPct}%).`;
        }
        // Gate on the work still to do (a resumed run has finished some objects already).
        const pending = plans.filter((p) => journal.object(p.object)?.status !== 'done');
        stopReason ??= checkBudget(estimateBudget(pending, { describeObjects: 0 }, planOpts), floor, limits);
        emit({ type: 'phase', phase: 'export' });
        const reexported: string[] = [];
        const exportOne = makeObjectExporter({ cfg, deps, journal, writer, floor, emit, now, reexported, ...ins });
        const exportAll = (list: ObjectPlan[]) =>
          runPool(
            stopReason ? [] : list,
            cfg.concurrency?.objects ?? CONFIG_DEFAULTS.objectConcurrency,
            async (plan) => {
              try {
                await withLogObject(plan.object, () => exportOne(plan));
              } catch (e) {
                if (e instanceof SafetyPause) {
                  stopReason ??= e.message;
                  return;
                }
                if (e instanceof CancelledError || signal?.aborted) {
                  stopReason ??= 'Cancelled';
                  return;
                }
                throw e;
              }
            },
            () => stopReason !== undefined || signal?.aborted === true,
          ).catch((e: unknown) => {
            fatal = e;
            stopReason ??= (e as Error).message;
          });
        await exportAll(plans);
        if (signal?.aborted) stopReason ??= 'Cancelled';
        // One more attempt for objects that failed: it continues after their last good page.
        if (!stopReason) {
          const failed = plans.filter((p) => journal.object(p.object)?.status === 'failed');
          if (failed.length > 0) await exportAll(failed);
          if (signal?.aborted) stopReason ??= 'Cancelled';
        }
        if (reexported.length > 0) {
          warn(
            `${reexported.length} object(s) finished earlier in this export were exported again because the output no longer held them` +
              `${cfg.writer === 'csv-zip' && cfg.encrypt ? ' (an encrypted CSV export keeps no plaintext copies between runs)' : ''}.`,
          );
        }

        // ── Files ─────────────────────────────────────────────────────────────
        let filesManifest: Manifest['files'];
        const exportedObjects = journal.objects().filter((o) => o.status === 'done').map((o) => o.object);
        if (!stopReason && cfg.files?.enabled && deps.files) {
          emit({ type: 'phase', phase: 'files' });
          try {
            filesManifest = await deps.files({
              conn,
              cfg,
              journal,
              writer,
              filesDir,
              exportedObjects,
              signal,
              // Route warnings through `warn` so they are recorded in the manifest.
              emit: (e) => (e.type === 'warning' ? warn(e.message) : emit(e)),
              shouldPause: () => floor.breached || signal?.aborted === true,
              apiHeadroom: () => floor.headroom,
              ...(planned.cutoff ? { cutoffAt: new Date(planned.cutoff.at) } : {}),
              log: ins.log,
            });
            if (floor.breached) stopReason = 'API safety floor reached during file downloads.';
            if (signal?.aborted) stopReason ??= 'Cancelled';
          } catch (e) {
            if (e instanceof CancelledError) stopReason ??= 'Cancelled';
            else {
              fatal = e;
              stopReason = (e as Error).message;
            }
          }
        }

        const objectRows = journal.objects();
        const failedObjects = objectRows.filter((o) => o.status === 'failed').map((o) => o.object);
        const failedFiles = filesManifest?.failed ?? 0;
        const status: RunStatus = stopReason
          ? 'paused'
          : failedObjects.length > 0 || failedFiles > 0 || notExported.length > 0
            ? 'partial'
            : 'complete';
        // A partial run with something to retry keeps its journal: re-running the same export soon
        // retries only what failed.
        const retryable = status === 'partial' && (failedObjects.length > 0 || failedFiles > 0);
        const retryUntil = retryable ? new Date(Date.parse(run.startedAt) + PARTIAL_RESUME_WINDOW_MS).toISOString() : undefined;
        const finishedAt = now();
        const manifest = buildManifest({
          cfg,
          deps,
          run: {
            runId: run.runId,
            startedAt: run.startedAt,
            finishedAt: finishedAt.toISOString(),
            status,
            resumed,
            ...(resumeNote ? { resumeNote } : {}),
            ...(retryUntil ? { retryUntil } : {}),
          },
          perms,
          warnings,
          budget,
          plans,
          objectRows,
          notExported,
          filesManifest,
          outputs: [writer.outputPath],
          cutoff: planned.cutoff,
        });

        if (stopReason) {
          journal.setRunStatus('paused');
          emit({ type: 'paused', reason: stopReason });
          await writer.dispose();
          journal.close();
          finished = true;
          if (fatal && !(fatal instanceof SfExfilError) && !isRetryable(fatal)) throw fatal;
          return { status: 'paused', manifest, outputs: [], stopReason };
        }

        // ── Finalise ──────────────────────────────────────────────────────────
        emit({ type: 'phase', phase: 'finalise' });
        const rowsByObject = new Map(objectRows.map((r) => [r.object, r]));
        const entries: ObjectStatusEntry[] = plans.map((p) => {
          const r = rowsByObject.get(p.object);
          const st = r?.status === 'done' ? 'done' : r?.status === 'failed' ? 'failed' : 'not_exported';
          return { object: p.object, status: st, rows: st === 'done' ? (r?.rows ?? 0) : null, error: r?.error ?? null };
        });
        for (const n of notExported) {
          if (await writer.hasTable(n.name)) entries.push({ object: n.name, status: 'not_exported', rows: null, error: n.reason });
        }
        const pruned = await writer.writeObjectStatus({ runId: run.runId, finishedAt: manifest.run.finishedAt, entries, prune: cfg.prune === true });
        if (pruned.length > 0) manifest.pruned = pruned;
        if (cfg.prune && filesManifest) {
          const keep = new Set(journal.files().filter((x) => x.status === 'done' && x.path).map((x) => x.path as string));
          const n = await pruneFiles(filesDir, keep);
          if (n > 0) manifest.prunedFiles = n;
        }
        const totalRows = manifest.objects.reduce((s, o) => s + o.exported, 0);
        const outputs = await writer.close({
          manifest,
          run: {
            runId: run.runId,
            startedAt: run.startedAt,
            finishedAt: manifest.run.finishedAt,
            status: status === 'complete' ? 'complete' : 'partial',
            orgId: org.orgId,
            username: org.username,
            toolVersion: deps.toolVersion,
            objects: manifest.objects.filter((o) => o.status === 'done').length,
            rows: totalRows,
          },
          ...(filesManifest && filesManifest.downloaded > 0 ? { filesDir } : {}),
          ...(retryable ? { resumable: true, keepStages: failedObjects } : {}),
        });
        manifest.outputs = outputs;
        if (!cfg.encrypt) {
          const mf = path.join(outDir, `${cfg.baseName}.manifest.json`);
          await writePrivateFile(mf, JSON.stringify(manifest, null, 2));
          manifest.outputs.push(mf);
        }
        journal.setRunStatus(status, finishedAt);
        journal.close();
        finished = true;
        // Nothing left to retry: the journal and any staging are no longer needed.
        if (!retryable) await rm(workDir, { recursive: true, force: true });
        return { status, manifest, outputs: manifest.outputs };
      } finally {
        if (!finished) {
          await writer.dispose().catch(() => {});
          try {
            journal.setRunStatus('paused');
            journal.close();
          } catch {
            // already closed
          }
        }
      }
    }
  } finally {
    unsubscribe();
  }
}

type ExporterCtx = {
  cfg: RunConfig;
  deps: RunDeps;
  journal: Journal;
  writer: Writer;
  floor: SafetyFloor;
  emit: (e: RunEvent) => void;
  now: () => Date;
  /** Collects objects that were done but had to be exported again (their table was gone). */
  reexported: string[];
  log: Logger;
  activity: Activity;
};

function makeObjectExporter(x: ExporterCtx) {
  const { deps, journal, writer, floor, emit, now, reexported, log, activity } = x;
  const { conn, signal } = deps;

  return async function exportObject(plan: ObjectPlan): Promise<void> {
    try {
      await exportObjectInner(plan);
    } finally {
      activity.clear(plan.object);
    }
  };

  async function exportObjectInner(plan: ObjectPlan): Promise<void> {
    const name = plan.object;
    const t0 = now().getTime();
    let prev = journal.object(name);
    if (prev?.status === 'done') {
      if (await writer.hasTable(name)) {
        emit({ type: 'object', object: name, status: 'skipped', rows: prev.rows });
        return;
      }
      // Done in an earlier pass, but the output no longer holds it (an encrypted CSV export keeps
      // no plaintext tables between runs): export it again.
      reexported.push(name);
      log.warn('Finished earlier, but the output no longer holds it: exporting it again.');
      journal.resetObject(name, prev.api ?? plan.api);
      prev = journal.object(name);
    }
    journal.startObject(name, prev?.api ?? plan.api);
    emit({ type: 'object', object: name, status: 'started', api: prev?.api ?? plan.api });

    log.debug(`${plan.reason}. ${plan.fields.length} fields, SOQL ${plan.soql.length} chars: ${plan.soql}`);
    let expected = prev?.expected ?? null;
    if (expected === null && plan.api !== 'driven') {
      activity.set(name, 'counting');
      expected = await exactCount(conn, plan, signal);
      journal.setExpected(name, expected);
    }

    let api = (prev?.api as 'rest' | 'bulk' | 'driven' | null) ?? plan.api;
    let resume: ObjectRow | undefined = canResume(prev, api, now()) ? prev : undefined;
    // The journal says pages were kept, but the staging is gone: continuing would silently skip them.
    if (resume && resume.lastPage > 0 && !(await writer.hasStage(name))) {
      log.warn('The journal has staged pages, but the output no longer holds them: starting the object over.');
      resume = undefined;
    }
    if (resume) log.info(`Continuing after page ${resume.lastPage} (${fmtN(resume.rows)} rows kept).`);
    if (prev && !resume && (prev.checkpoint || prev.jobId)) journal.resetObject(name, api);

    // A files scope of `linked` needs every exported record's ID (not for links or placeholder IDs).
    const recordIds = x.cfg.files?.enabled === true && x.cfg.files.scope === 'linked' && plan.idIsKey && plan.api !== 'driven' && !FILE_OBJECTS.has(name);
    for (let attempt = 0; ; attempt++) {
      const sink = await writer.beginObject(
        { object: name, fields: plan.fields, key: plan.idIsKey ? 'Id' : null },
        resume ? { afterPage: resume.lastPage, rowsSoFar: resume.rows } : {},
      );
      let rows = resume?.rows ?? 0;
      try {
        const bulkFinished = resume?.checkpoint?.kind === 'bulk' && resume.checkpoint.nextLocator === null;
        if (!bulkFinished) {
          activity.set(name, api === 'bulk' ? 'starting Bulk job' : api === 'driven' ? `reading by ${plan.drivenBy?.keyObject ?? 'key'} IDs` : 'reading');
          const source = openSource(api, plan, resume);
          for await (const item of source) {
            activity.set(name, 'reading');
            const page = await sink.writePage(item.batch);
            rows += item.batch.rows.length;
            journal.checkpoint(name, item.checkpoint, page, rows, recordIds ? idsOf(item.batch) : undefined);
            emit({ type: 'progress', object: name, rows, expected });
            // No `break` on the final page: the source must run to completion (e.g. to delete its Bulk job).
            if (item.done) continue;
            if (signal?.aborted) throw new CancelledError();
            if (floor.breached) {
              throw new SafetyPause(
                `Remaining daily API calls (${Math.round(floor.remainingPct ?? 0)}%) fell below the safety floor (${floor.floorPct}%).`,
              );
            }
          }
        }
        const r = await sink.commit();
        journal.finishObject(name, 'done', r.rows);
        log.debug(`Committed in ${duration(now().getTime() - t0)}.`);
        emit({ type: 'object', object: name, status: 'done', api, rows: r.rows });
        return;
      } catch (e) {
        if (e instanceof SafetyPause || e instanceof CancelledError || signal?.aborted || isFatal(e)) {
          // Leave staged pages in place: the journal knows where to resume.
          await sink.release().catch(() => {});
          journal.finishObject(name, 'paused');
          emit({ type: 'object', object: name, status: 'paused', api, rows });
          throw e;
        }
        // Staged pages and the journal's checkpoint are only ever dropped together, so a retry can
        // never continue after pages that no longer exist.
        const restart = async (nextApi: 'rest' | 'bulk' | 'driven') => {
          await sink.abort().catch(() => {});
          journal.resetObject(name, nextApi);
          resume = undefined;
        };
        if (attempt === 0 && e instanceof BulkJobExpiredError) {
          log.warn('The Bulk job or its results expired: starting the object over.');
          await restart(api);
          continue;
        }
        if (attempt === 0 && api === 'bulk' && !resume && isBulkUnsupported(e)) {
          log.warn(`Bulk API refused this object (${errorSummary(e)}): reading it through REST instead.`);
          api = 'rest';
          await restart(api);
          continue;
        }
        // A failed or vanished Bulk job can't be continued; anything else keeps its pages so a retry
        // (later in this run, or a re-run) continues after the last good page.
        if (e instanceof BulkJobFailedError || e instanceof BulkJobExpiredError) await restart(api);
        else {
          await sink.release().catch(() => {});
          if (rows > 0) log.info(`Kept ${fmtN(rows)} staged rows; a retry continues after the last good page.`);
        }
        const message = (e as Error).message;
        journal.finishObject(name, 'failed', undefined, message);
        emit({ type: 'object', object: name, status: 'failed', api, error: message });
        return;
      }
    }
  }

  function canResume(prev: ObjectRow | undefined, api: string, at: Date): boolean {
    if (!prev || prev.api !== api) return false;
    if (api === 'driven') return prev.checkpoint?.kind === 'driven';
    if (api === 'rest') return prev.checkpoint?.kind === 'rest' && !prev.checkpoint.unordered;
    if (!prev.jobId) return false;
    const created = prev.jobCreatedAt ? Date.parse(prev.jobCreatedAt) : NaN;
    return Number.isFinite(created) && at.getTime() - created < BULK_RESULT_MAX_AGE_MS;
  }

  function openSource(api: 'rest' | 'bulk' | 'driven', plan: ObjectPlan, resume: ObjectRow | undefined): AsyncGenerator<SourceItem> {
    if (api === 'driven' && plan.drivenBy) {
      const cp = resume?.checkpoint;
      return readDriven(conn, {
        object: plan.object,
        fields: plan.fields,
        drivenBy: plan.drivenBy,
        includeDeleted: plan.includeDeleted,
        ...(cp?.kind === 'driven' && cp.lastKeyId ? { afterKeyId: cp.lastKeyId } : {}),
        ...(deps.tuning?.restPageSize ? { keyPageSize: deps.tuning.restPageSize } : {}),
        ...(signal ? { signal } : {}),
      });
    }
    if (api === 'rest') {
      const cp = resume?.checkpoint;
      return readRestKeyset(conn, {
        object: plan.object,
        fields: plan.fields,
        ...(plan.where ? { where: plan.where } : {}),
        includeDeleted: plan.includeDeleted,
        ...(plan.idIsKey ? {} : { unordered: true }),
        ...(cp?.kind === 'rest' && cp.lastId ? { afterId: cp.lastId } : {}),
        ...(deps.tuning?.restPageSize ? { pageSize: deps.tuning.restPageSize } : {}),
        signal,
      });
    }
    const cp = resume?.checkpoint;
    let lastPollInfo = 0;
    return readBulk(conn, {
      soql: plan.soql || buildSoql(plan.object, plan.fields.map((f) => f.name)),
      includeDeleted: plan.includeDeleted,
      ...(resume?.jobId ? { resume: { jobId: resume.jobId, locator: cp?.kind === 'bulk' ? cp.nextLocator : null } } : {}),
      ...(deps.tuning?.bulkMaxRecords ? { maxRecords: deps.tuning.bulkMaxRecords } : {}),
      ...(deps.tuning?.sleep ? { sleep: deps.tuning.sleep, poll: { initialMs: 0 } } : {}),
      signal,
      onJob: (job) => {
        log.info(`Bulk job ${job.id} created.`);
        journal.setJob(plan.object, job.id, now().toISOString());
      },
      onPoll: (job, waitedMs) => {
        activity.set(plan.object, `Bulk job ${job.state}`);
        const processed = job.numberRecordsProcessed ? `, ${fmtN(job.numberRecordsProcessed)} records processed` : '';
        const line = `Bulk job ${job.state} after ${duration(waitedMs)}${processed}.`;
        if (waitedMs - lastPollInfo >= 60_000) {
          lastPollInfo = waitedMs;
          log.info(line);
        } else log.debug(line);
      },
      onPageRetry: (r) => log.warn(`A results page failed (${errorSummary(r.error)}); fetching it again in ${duration(r.delayMs)}.`),
    });
  }
}

/** Objects the files pipeline downloads; their own records don't make other files relevant. */
const FILE_OBJECTS = new Set(['ContentVersion', 'ContentDocument', 'Attachment', 'ContentNote']);

function idsOf(batch: SourceItem['batch']): Array<string | null> {
  const i = batch.columns.indexOf('Id');
  return i < 0 ? [] : batch.rows.map((r) => r[i] ?? null);
}

function buildManifest(i: {
  cfg: RunConfig;
  deps: RunDeps;
  run: Manifest['run'];
  perms: PermissionCheck | undefined;
  warnings: string[];
  budget: BudgetEstimate;
  plans: ObjectPlan[];
  objectRows: ObjectRow[];
  notExported: Manifest['notExported'];
  filesManifest: Manifest['files'];
  outputs: string[];
  cutoff: Manifest['cutoff'];
}): Manifest {
  const rows = new Map(i.objectRows.map((r) => [r.object, r]));
  const { outDir: _o, ...options } = i.cfg;
  const objects: ObjectManifest[] = i.plans.map((p) => {
    const r = rows.get(p.object);
    const exported = r?.rows ?? 0;
    const expected = r?.expected ?? null;
    return {
      name: p.object,
      status: r?.status === 'done' || r?.status === 'failed' || r?.status === 'paused' ? r.status : 'pending',
      api: (r?.api as 'rest' | 'bulk' | 'driven' | null) ?? p.api,
      apiReason: p.reason,
      soql: p.soql,
      expected,
      exported,
      ...(expected !== null ? { delta: exported - expected } : {}),
      ...(expected !== null && exported !== expected && REGISTRY.countUnreliable[p.object] ? { countNote: REGISTRY.countUnreliable[p.object] } : {}),
      ...(p.cutoffField ? { cutoffField: p.cutoffField } : {}),
      ...(p.cutoffNote ? { cutoffNote: p.cutoffNote } : {}),
      ...(p.api === 'driven' ? { countNote: `${p.object} can't be counted without a filter on ${p.drivenBy?.keyObject ?? 'its key object'} IDs.` } : {}),
      fieldsExported: p.fields.length,
      fieldsSkipped: p.skipped,
      ...(r?.error ? { error: r.error } : {}),
    };
  });
  return {
    tool: { name: 'sf-exfil', version: i.deps.toolVersion },
    org: {
      orgId: i.deps.org.orgId,
      instanceUrl: i.deps.org.instanceUrl,
      username: i.deps.org.username,
      apiVersion: i.deps.org.apiVersion,
      isSandbox: i.deps.org.isSandbox,
    },
    run: i.run,
    options,
    writer: i.cfg.writer,
    ...(i.cfg.writer === 'csv-zip' ? { csvFormulasEscaped: true as const } : {}),
    outputs: i.outputs,
    ...(i.perms ? { permissions: { viewAllData: i.perms.viewAllData, apiEnabled: i.perms.apiEnabled } } : {}),
    warnings: i.warnings,
    budget: i.budget,
    apiCallsUsed: i.deps.conn.requestCount,
    objects,
    notExported: i.notExported,
    ...(i.cutoff ? { cutoff: i.cutoff } : {}),
    ...(i.filesManifest ? { files: i.filesManifest } : {}),
    notes: [LIVE_ORG_NOTE, ...(i.cfg.writer === 'csv-zip' ? [CSV_FORMULA_NOTE] : [])],
  };
}
