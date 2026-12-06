import { rm } from 'node:fs/promises';
import path from 'node:path';
import type { OrgInfo } from '../auth/org.js';
import { DescribeCache } from '../discovery/cache.js';
import { REGISTRY } from '../discovery/classify.js';
import { describeObjects } from '../discovery/describe.js';
import { discover, type DiscoveredObject, isExportable, selectPreset } from '../discovery/discover.js';
import { checkPermissions, type PermissionCheck } from '../discovery/preflight.js';
import type { SObjectDescribe } from '../discovery/types.js';
import { ApiError, ApiLimitError, AuthError, CancelledError, SfExfilError, WriteBlockedError } from '../errors.js';
import { isRetryable } from '../http/retry.js';
import { type OrgLimits, readLimits, SafetyFloor } from '../limits/limits.js';
import { stateDir } from '../diag/diag.js';
import { passwordProblem } from '../util/password.js';
import { withPrivateUmask, writePrivateFile } from '../util/private-fs.js';
import { CSV_FORMULA_NOTE, LIVE_ORG_NOTE, type Manifest, type ObjectManifest } from '../manifest/manifest.js';
import { BUDGET_OVERHEAD, type BudgetEstimate, estimateBudget, isPlanProblem, type ObjectPlan, type PlanOptions, planObject } from '../planner/plan.js';
import { BulkJobExpiredError, readBulk } from '../query/bulk2.js';
import { readRestKeyset } from '../query/rest-keyset.js';
import { buildSoql } from '../query/soql.js';
import type { SourceItem } from '../query/source.js';
import type { SafeConnection } from '../safe/safe-connection.js';
import { getWriter } from '../writers/registry.js';
import type { Writer } from '../writers/types.js';
import { CONFIG_DEFAULTS, type RunConfig } from './config.js';
import { Journal, type ObjectRow, type RunStatus } from './journal.js';
import { runPool } from './pool.js';

export type RunPhase = 'preflight' | 'discovery' | 'planning' | 'export' | 'files' | 'finalise';

export type RunEvent =
  | { type: 'phase'; phase: RunPhase }
  | { type: 'warning'; message: string }
  | { type: 'plan'; objects: number; estimatedRecords: number; budget: BudgetEstimate; resumed: boolean }
  | { type: 'object'; object: string; status: 'started' | 'done' | 'failed' | 'paused' | 'skipped'; api?: string; rows?: number; error?: string }
  | { type: 'progress'; object: string; rows: number; expected?: number | null }
  | { type: 'files'; done: number; total: number; failed: number }
  | { type: 'paused'; reason: string };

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
  tuning?: { restPageSize?: number; bulkMaxRecords?: number; sleep?: (ms: number, s?: AbortSignal) => Promise<void> };
  /** Files pipeline (wired in by the files module). */
  files?: FilesStage;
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
};
export type FilesStage = (ctx: FilesStageContext) => Promise<Manifest['files']>;

export type RunResult = {
  status: RunStatus;
  manifest: Manifest;
  outputs: string[];
  /** Set when the run stopped early (pause, cancel, fatal error). */
  stopReason?: string;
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

/** The subset of the config that decides whether a re-run resumes. */
function resumeKey(cfg: RunConfig, objects: string[]) {
  const { concurrency: _c, ...rest } = cfg;
  return { ...rest, objects };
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

export type PlanDeps = Pick<RunDeps, 'conn' | 'org' | 'signal' | 'onEvent' | 'cacheDir' | 'tuning'>;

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
};

/**
 * Pre-flight, discovery, selection, describes and planning: everything before the journal and
 * writer. Read-only, costs a handful of API calls (more when describes aren't cached).
 */
export async function planExport(cfg: RunConfig, deps: PlanDeps): Promise<ExportPlan> {
  const { conn, org, signal } = deps;
  const emit = deps.onEvent ?? (() => {});
  const warnings: string[] = [];
  const warn = (message: string) => {
    warnings.push(message);
    emit({ type: 'warning', message });
  };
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
    const selected = [...wanted].sort();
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
    if (missing.length > 0) {
      const r = await describeObjects(conn, missing, { signal });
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
    };
    // /limits/recordCount omits some objects (e.g. field history, which can be huge). Count those
    // exactly so the REST-vs-Bulk choice is informed; one API call each.
    const counted = new Map<string, number>();
    const uncounted = selected.filter((n) => describes.has(n) && byName.get(n)?.approxCount === undefined && !byName.get(n)?.bulkUnsupported);
    await runPool(uncounted, 4, async (n) => {
      const o = byName.get(n) as DiscoveredObject;
      const c = await exactCount(conn, { object: n, ...(o.requiredFilter ? { where: o.requiredFilter } : {}), includeDeleted: cfg.includeDeleted ?? false }, signal);
      if (c !== null) counted.set(n, c);
    });
    const plans: ObjectPlan[] = [];
    for (const n of selected) {
      const d = describes.get(n);
      if (!d) continue;
      const o = byName.get(n) as DiscoveredObject;
      const p = planObject(o, d, o.approxCount ?? counted.get(n), planOpts);
      if (isPlanProblem(p)) notExported.push({ name: n, reason: p.problem });
      else plans.push(p);
    }
    const budget = estimateBudget(plans, { describeObjects: missing.length, remainingApiCalls: limits.DailyApiRequests?.Remaining }, planOpts);
    floor.updateFromLimits(limits);
    const budgetProblem = checkBudget(estimateBudget(plans, { describeObjects: 0 }, planOpts), floor, limits);
    return { plans, notExported, budget, ...(perms ? { perms } : {}), limits, warnings, ...(budgetProblem ? { budgetProblem } : {}), planOpts };
  } finally {
    unsubscribe();
  }
}

/**
 * Run an export. Everything it creates (output folder, databases and their WAL files, CSV parts,
 * downloaded files, manifest) is private to the user: other local users can't read it.
 */
export function runExport(cfg: RunConfig, deps: RunDeps): Promise<RunResult> {
  return withPrivateUmask(() => runExportPrivate(cfg, deps));
}

async function runExportPrivate(cfg: RunConfig, deps: RunDeps): Promise<RunResult> {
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

  try {
    const planned = await planExport(cfg, { ...deps, onEvent: emit });
    warnings.push(...planned.warnings);
    const { plans, notExported, budget, perms, limits, planOpts } = planned;
    floor.updateFromLimits(limits);

    // ── Journal & writer ──────────────────────────────────────────────────────
    const outDir = path.resolve(cfg.outDir);
    const workDir = path.join(outDir, '.sf-exfil');
    const filesDir = path.join(outDir, 'files');
    const journal = Journal.open(workDir);
    const { run, resumed } = journal.begin(resumeKey(cfg, plans.map((p) => p.object)), org.orgId, startedAt, deps.forceFresh);
    emit({
      type: 'plan',
      objects: plans.length,
      estimatedRecords: plans.reduce((s, p) => s + (p.estimatedRecords ?? 0), 0),
      budget,
      resumed,
    });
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
    await writer.open();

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

      // ── Export objects ──────────────────────────────────────────────────────
      if (floor.breached) {
        stopReason = `Remaining daily API calls (${Math.round(floor.remainingPct ?? 0)}%) are below the safety floor (${floor.floorPct}%).`;
      }
      // Gate on the work still to do (a resumed run has finished some objects already).
      const pending = plans.filter((p) => journal.object(p.object)?.status !== 'done');
      stopReason ??= checkBudget(estimateBudget(pending, { describeObjects: 0 }, planOpts), floor, limits);
      emit({ type: 'phase', phase: 'export' });
      const exportOne = makeObjectExporter({ cfg, deps, journal, writer, floor, emit, now });
      await runPool(
        stopReason ? [] : plans,
        cfg.concurrency?.objects ?? CONFIG_DEFAULTS.objectConcurrency,
        async (plan) => {
          try {
            await exportOne(plan);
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
      if (signal?.aborted) stopReason ??= 'Cancelled';

      // ── Files ───────────────────────────────────────────────────────────────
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
      const failedObjects = objectRows.filter((o) => o.status === 'failed').length;
      const status: RunStatus = stopReason ? 'paused' : failedObjects > 0 || notExported.length > 0 ? 'partial' : 'complete';
      const manifest = buildManifest({
        cfg,
        deps,
        run: { runId: run.runId, startedAt: run.startedAt, finishedAt: now().toISOString(), status, resumed },
        perms,
        warnings,
        budget,
        plans,
        objectRows,
        notExported,
        filesManifest,
        outputs: [writer.outputPath],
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

      // ── Finalise ────────────────────────────────────────────────────────────
      emit({ type: 'phase', phase: 'finalise' });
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
      });
      manifest.outputs = outputs;
      if (!cfg.encrypt) {
        const mf = path.join(outDir, `${cfg.baseName}.manifest.json`);
        await writePrivateFile(mf, JSON.stringify(manifest, null, 2));
        manifest.outputs.push(mf);
      }
      journal.setRunStatus(status);
      journal.close();
      finished = true;
      // Completed: the journal and any staging are no longer needed.
      await rm(workDir, { recursive: true, force: true });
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
};

function makeObjectExporter(x: ExporterCtx) {
  const { deps, journal, writer, floor, emit, now } = x;
  const { conn, signal } = deps;

  return async function exportObject(plan: ObjectPlan): Promise<void> {
    const name = plan.object;
    const prev = journal.object(name);
    if (prev?.status === 'done') {
      emit({ type: 'object', object: name, status: 'skipped', rows: prev.rows });
      return;
    }
    journal.startObject(name, prev?.api ?? plan.api);
    emit({ type: 'object', object: name, status: 'started', api: prev?.api ?? plan.api });

    let expected = prev?.expected ?? null;
    if (expected === null) {
      expected = await exactCount(conn, plan, signal);
      journal.setExpected(name, expected);
    }

    let api = (prev?.api as 'rest' | 'bulk' | null) ?? plan.api;
    let resume: ObjectRow | undefined = canResume(prev, api, now()) ? prev : undefined;
    if (prev && !resume && (prev.checkpoint || prev.jobId)) journal.resetObject(name, api);

    for (let attempt = 0; ; attempt++) {
      const sink = await writer.beginObject(
        { object: name, fields: plan.fields, key: plan.idIsKey ? 'Id' : null },
        resume ? { afterPage: resume.lastPage, rowsSoFar: resume.rows } : {},
      );
      let rows = resume?.rows ?? 0;
      try {
        const bulkFinished = resume?.checkpoint?.kind === 'bulk' && resume.checkpoint.nextLocator === null;
        if (!bulkFinished) {
          const source = openSource(api, plan, resume);
          for await (const item of source) {
            const page = await sink.writePage(item.batch);
            rows += item.batch.rows.length;
            journal.checkpoint(name, item.checkpoint, page, rows);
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
        emit({ type: 'object', object: name, status: 'done', api, rows: r.rows });
        return;
      } catch (e) {
        if (e instanceof SafetyPause || e instanceof CancelledError || signal?.aborted || isFatal(e)) {
          // Leave staged pages in place: the journal knows where to resume.
          journal.finishObject(name, 'paused');
          emit({ type: 'object', object: name, status: 'paused', api, rows });
          throw e;
        }
        await sink.abort().catch(() => {});
        if (attempt === 0 && e instanceof BulkJobExpiredError) {
          journal.resetObject(name, api);
          resume = undefined;
          continue;
        }
        if (attempt === 0 && api === 'bulk' && !resume && isBulkUnsupported(e)) {
          api = 'rest';
          journal.resetObject(name, api);
          continue;
        }
        const message = (e as Error).message;
        journal.finishObject(name, 'failed', undefined, message);
        emit({ type: 'object', object: name, status: 'failed', api, error: message });
        return;
      }
    }
  };

  function canResume(prev: ObjectRow | undefined, api: string, at: Date): boolean {
    if (!prev || prev.api !== api) return false;
    if (api === 'rest') return prev.checkpoint?.kind === 'rest' && !prev.checkpoint.unordered;
    if (!prev.jobId) return false;
    const created = prev.jobCreatedAt ? Date.parse(prev.jobCreatedAt) : NaN;
    return Number.isFinite(created) && at.getTime() - created < BULK_RESULT_MAX_AGE_MS;
  }

  function openSource(api: 'rest' | 'bulk', plan: ObjectPlan, resume: ObjectRow | undefined): AsyncGenerator<SourceItem> {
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
    return readBulk(conn, {
      soql: plan.soql || buildSoql(plan.object, plan.fields.map((f) => f.name)),
      includeDeleted: plan.includeDeleted,
      ...(resume?.jobId ? { resume: { jobId: resume.jobId, locator: cp?.kind === 'bulk' ? cp.nextLocator : null } } : {}),
      ...(deps.tuning?.bulkMaxRecords ? { maxRecords: deps.tuning.bulkMaxRecords } : {}),
      ...(deps.tuning?.sleep ? { sleep: deps.tuning.sleep, poll: { initialMs: 0 } } : {}),
      signal,
      onJob: (job) => journal.setJob(plan.object, job.id, now().toISOString()),
    });
  }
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
      api: (r?.api as 'rest' | 'bulk' | null) ?? p.api,
      apiReason: p.reason,
      soql: p.soql,
      expected,
      exported,
      ...(expected !== null ? { delta: exported - expected } : {}),
      ...(expected !== null && exported !== expected && REGISTRY.countUnreliable[p.object] ? { countNote: REGISTRY.countUnreliable[p.object] } : {}),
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
    ...(i.filesManifest ? { files: i.filesManifest } : {}),
    notes: [LIVE_ORG_NOTE, ...(i.cfg.writer === 'csv-zip' ? [CSV_FORMULA_NOTE] : [])],
  };
}
