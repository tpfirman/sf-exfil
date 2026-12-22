import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import fastifyStatic from '@fastify/static';
import {
  ApiLimitError,
  AuthError,
  checkAccess,
  checkPermissions,
  checkResume,
  inspectResume,
  type ResumeVerdict,
  createFilesStage,
  discover,
  exactCounts,
  isExportable,
  type FilesStage,
  type OrgInfo,
  type OrgSummary,
  parseProfile,
  passwordProblem,
  planExport,
  type Profile,
  readLimits,
  resolveProfile,
  type RunConfig,
  type RunDeps,
  runExport,
  type SafeConnection,
  SfExfilError,
} from '@sf-exfil/engine';
import Fastify, { type FastifyInstance } from 'fastify';
import { collectDiag, formatDiag } from '../shared/diag.js';
import {
  BadRequestError,
  deleteProfile,
  listDirs,
  listProfiles,
  makeDir,
  NotFoundError,
  readProfile,
  writeProfile,
} from './local-fs.js';
import { RunConflictError, RunManager, type RunManagerDeps, RunStateError } from './run-manager.js';
import { bearer, decodedPath, registerSecurity, requireToken, type TokenCheck } from './security.js';
import type { SessionTokens } from './sessions.js';

export type Connected = { conn: SafeConnection; info: OrgInfo };

export type ServerDeps = {
  /** Launch tokens (in links) and the session tokens they are exchanged for. */
  tokens: SessionTokens;
  /** The listening port (Host/Origin checks). */
  port: () => number;
  toolVersion: string;
  sfCli: string;
  home: string;
  profilesDir: string;
  /** Built UI to serve; omitted in API-only tests. */
  uiDir?: string;
  cacheDir?: string;
  listOrgs: () => Promise<OrgSummary[]>;
  connect: (org: string) => Promise<Connected>;
  /** Run `sf org login web` and resolve once the user has logged in. */
  login: (alias: string, instanceUrl?: string) => Promise<void>;
  openFolder: (dir: string) => Promise<void>;
  runExport?: RunManagerDeps['runExport'];
  files?: () => FilesStage;
  tuning?: RunDeps['tuning'];
  now?: () => Date;
  /** Told about every launch-token claim, so the terminal can show sessions and raise the alarm. */
  onSessionEvent?: (e: SessionEvent) => void;
};

export type SessionEvent = { type: 'claimed'; via: 'opener' | 'printed' } | { type: 'link-stolen' };

const ALIAS = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;

const MAX_COUNT_OBJECTS = 2000;

function requireString(v: unknown, what: string): string {
  if (typeof v !== 'string' || v.trim() === '') throw new BadRequestError(`${what} is required.`);
  return v;
}

export function createApp(deps: ServerDeps): { app: FastifyInstance; runs: RunManager } {
  const app = Fastify({ logger: false, bodyLimit: 1024 * 1024 });
  // Session tokens may use the whole API; a launch token may only be exchanged for one. The claim
  // route is identified by the route the router matched, not by the URL string.
  const CLAIM = '/api/session/claim';
  const isValid: TokenCheck = (t, req) => deps.tokens.isSession(t) || (req.routeOptions.url === CLAIM && deps.tokens.isLaunch(t));
  registerSecurity(app, { isValid, port: deps.port });

  const runs = new RunManager({
    runExport: deps.runExport ?? runExport,
    files: deps.files ?? (() => createFilesStage()),
    toolVersion: deps.toolVersion,
    ...(deps.cacheDir ? { cacheDir: deps.cacheDir } : {}),
    ...(deps.tuning ? { tuning: deps.tuning } : {}),
  });

  // Open event streams, so revoking every session also cuts them off.
  const streams = new Set<() => void>();

  // One connection per org for the session; dropped when its login turns out to be broken.
  const connections = new Map<string, Promise<Connected>>();
  const connect = async (org: string): Promise<Connected> => {
    let c = connections.get(org);
    if (!c) {
      c = deps.connect(org);
      connections.set(org, c);
    }
    try {
      return await c;
    } catch (e) {
      connections.delete(org);
      throw e;
    }
  };
  const withConn = async <T>(org: string, fn: (c: Connected) => Promise<T>): Promise<T> => {
    const c = await connect(org);
    try {
      return await fn(c);
    } catch (e) {
      if (e instanceof AuthError) connections.delete(org);
      throw e;
    }
  };

  const today = () => (deps.now?.() ?? new Date()).toISOString().slice(0, 10);
  /** What the Review screen shows about an earlier export in the chosen folder (no settings, no paths). */
  const resumeInfo = (v: ResumeVerdict, orgId: string) =>
    v.found && v.summary
      ? {
          found: true,
          resumable: v.resumable,
          ...(v.reason ? { reason: v.reason } : {}),
          status: v.summary.status,
          startedAt: v.summary.startedAt,
          objects: v.summary.objects,
          files: v.summary.files,
          sameOrg: v.summary.orgId === orgId,
          encrypted: v.summary.config.encrypt === true,
          writer: v.summary.config.writer,
          ...(v.summary.retryUntil ? { retryUntil: v.summary.retryUntil } : {}),
          // Would it continue if started with its own settings (the "Resume this export" button)?
          resumableAsIs: v.summary.orgId === orgId && checkResume(v.summary.config, orgId).resumable,
        }
      : { found: false };

  const toConfig = (org: string, profile: unknown): RunConfig => {
    const p: Profile = parseProfile(profile ?? {});
    return resolveProfile({ ...p, files: p.files ?? { enabled: true } }, { alias: org, date: today() });
  };

  app.setErrorHandler((err: unknown, _req, reply) => {
    const e = err as Error & { statusCode?: number; validation?: unknown };
    if (e instanceof RunConflictError || e instanceof RunStateError) return reply.code(409).send({ error: e.message, kind: 'conflict' });
    if (e instanceof NotFoundError) return reply.code(404).send({ error: e.message, kind: 'not-found' });
    if (e instanceof AuthError) return reply.code(400).send({ error: e.message, kind: 'auth' });
    if (e instanceof ApiLimitError) return reply.code(400).send({ error: e.message, kind: 'limit' });
    if (e instanceof BadRequestError || e instanceof SfExfilError) return reply.code(400).send({ error: e.message, kind: 'bad-request' });
    if (e.statusCode && e.statusCode >= 400 && e.statusCode < 500) return reply.code(e.statusCode).send({ error: e.message, kind: 'bad-request' });
    return reply.code(500).send({ error: `Unexpected error (${e.name}). Run "sf exfil diag" for details.`, kind: 'internal' });
  });

  // Every API route lives in this plugin. Its token hook runs for each route the router matched here,
  // so it can't be skipped by spelling the path differently (e.g. /%61pi/orgs).
  void app.register(
    async (api) => {
      api.addHook('onRequest', requireToken(isValid));

    // ── Session & orgs ──────────────────────────────────────────────────────────
    api.post('/session/claim', async (req, reply) => {
      const r = deps.tokens.claim(bearer(req));
      if (r.ok) {
        deps.onSessionEvent?.({ type: 'claimed', via: r.via });
        return { token: r.token };
      }
      if (r.reason === 'stolen') {
        // The single-use link was presented twice, so someone else on this computer had it. Shut out
        // every session (theirs and ours), stop any export, and make the user start over.
        deps.tokens.revokeAll();
        for (const end of streams) end();
        if (runs.snapshot()?.state === 'running') runs.pause();
        deps.onSessionEvent?.({ type: 'link-stolen' });
        return reply.code(409).send({
          error: 'Someone else on this computer used the link that opened your browser. All sessions were closed. Stop `sf exfil ui` and start it again.',
          kind: 'link-stolen',
        });
      }
      return reply.code(401).send({ error: 'This link is not valid. Use the link printed by `sf exfil ui`.' });
    });

    api.get('/session', async () => ({ version: deps.toolVersion, sfCli: deps.sfCli, platform: process.platform }));

    api.get('/orgs', async () => ({ orgs: await deps.listOrgs() }));

    api.post('/orgs/login', async (req) => {
      const body = (req.body ?? {}) as { alias?: unknown; instanceUrl?: unknown };
      const alias = requireString(body.alias, 'An alias');
      if (!ALIAS.test(alias)) throw new BadRequestError('Use an alias of letters, numbers, dots, dashes and underscores.');
      let instanceUrl: string | undefined;
      if (body.instanceUrl !== undefined && body.instanceUrl !== '') {
        const u = new URL(requireString(body.instanceUrl, 'The login URL'));
        if (u.protocol !== 'https:') throw new BadRequestError('The login URL must start with https://');
        instanceUrl = u.origin;
      }
      await deps.login(alias, instanceUrl);
      connections.delete(alias);
      return { orgs: await deps.listOrgs() };
    });

    api.get('/orgs/:org/overview', async (req) => {
      const { org } = req.params as { org: string };
      return withConn(org, async ({ conn, info }) => {
        const [permissions, limits] = await Promise.all([checkPermissions(conn), readLimits(conn)]);
        return {
          org: info,
          permissions,
          limits: {
            apiRequests: limits.DailyApiRequests ?? null,
            bulkJobs: limits.DailyBulkV2QueryJobs ?? null,
          },
        };
      });
    });

    api.get('/orgs/:org/objects', async (req) => {
      const { org } = req.params as { org: string };
      // `exportable` carries the engine's rule to the browser, which can't import engine code.
      return withConn(org, async ({ conn }) => ({ objects: (await discover(conn)).map((o) => ({ ...o, exportable: isExportable(o) })) }));
    });

    /**
     * Exact record counts for objects whose count is unknown or only approximate (25 per API call).
     * Names are checked against the org's own object list, never used as given.
     */
    api.post('/orgs/:org/counts', async (req) => {
      const { org } = req.params as { org: string };
      const body = (req.body ?? {}) as { objects?: unknown; includeDeleted?: unknown };
      if (!Array.isArray(body.objects) || body.objects.length === 0 || body.objects.some((n) => typeof n !== 'string')) {
        throw new BadRequestError('objects must be a non-empty list of object names.');
      }
      if (body.objects.length > MAX_COUNT_OBJECTS) throw new BadRequestError(`At most ${MAX_COUNT_OBJECTS} objects can be counted at once.`);
      const names = [...new Set(body.objects as string[])];
      return withConn(org, async ({ conn }) => {
        const known = new Map((await discover(conn, { counts: false })).filter(isExportable).map((o) => [o.name, o]));
        const unknown = names.filter((n) => !known.has(n));
        if (unknown.length > 0) throw new BadRequestError(`Not exportable objects of this org: ${unknown.slice(0, 5).join(', ')}${unknown.length > 5 ? ', …' : ''}`);
        const before = conn.requestCount;
        const counts = await exactCounts(
          conn,
          names.map((n) => {
            const o = known.get(n);
            return { name: n, ...(o?.requiredFilter ? { where: o.requiredFilter } : {}), includeDeleted: body.includeDeleted === true };
          }),
        );
        return { counts: Object.fromEntries(counts), apiCalls: conn.requestCount - before + 1 };
      });
    });

    /** Default output folder and file name for an org and writer (what resolveProfile would pick). */
    api.get('/defaults', async (req) => {
      const q = req.query as { org?: string; writer?: string };
      const cfg = toConfig(requireString(q.org, 'org'), q.writer ? { writer: q.writer } : {});
      return { outDir: cfg.outDir, baseName: cfg.baseName, writer: cfg.writer };
    });

    // ── Plan & run ──────────────────────────────────────────────────────────────
    api.post('/plan', async (req) => {
      const body = (req.body ?? {}) as { org?: unknown; profile?: unknown };
      const org = requireString(body.org, 'org');
      const cfg = toConfig(org, body.profile);
      return withConn(org, async ({ conn, info }) => {
        const p = await planExport(cfg, { conn, org: info, ...(deps.cacheDir ? { cacheDir: deps.cacheDir } : {}), ...(deps.tuning ? { tuning: deps.tuning } : {}) });
        return {
          config: cfg,
          objects: p.plans.map((x) => ({
            name: x.object,
            api: x.api,
            reason: x.reason,
            estimatedRecords: x.estimatedRecords ?? null,
            fields: x.fields.length,
            skippedFields: x.skipped.length,
            ...(x.cutoffNote ? { cutoffNote: x.cutoffNote } : {}),
          })),
          cutoff: p.cutoff ?? null,
          notExported: p.notExported,
          budget: p.budget,
          warnings: p.warnings,
          budgetProblem: p.budgetProblem ?? null,
          permissions: p.perms ?? null,
          apiRequests: p.limits.DailyApiRequests ?? null,
          resume: resumeInfo(checkResume(cfg, info.orgId), info.orgId),
        };
      });
    });

    // Read access to everything the plan selects: the export's own queries, LIMIT 1, 25 per call.
    api.post('/orgs/:org/access', async (req) => {
      const org = requireString((req.params as { org?: unknown }).org, 'org');
      const cfg = toConfig(org, ((req.body ?? {}) as { profile?: unknown }).profile);
      return withConn(org, async ({ conn, info }) => {
        const p = await planExport(cfg, { conn, org: info, ...(deps.cacheDir ? { cacheDir: deps.cacheDir } : {}), ...(deps.tuning ? { tuning: deps.tuning } : {}) });
        const r = await checkAccess(conn, p.plans);
        const apiEnabled = p.perms?.apiEnabled ?? null;
        return {
          checked: r.checked,
          failures: r.failures,
          apiCalls: r.apiCalls,
          apiEnabled,
          viewAllData: p.perms?.viewAllData ?? null,
          ok: r.failures.length === 0 && apiEnabled !== false,
        };
      });
    });

    api.post('/runs', async (req, reply) => {
      const body = (req.body ?? {}) as { org?: unknown; profile?: unknown; password?: unknown; fresh?: unknown };
      const org = requireString(body.org, 'org');
      const cfg = toConfig(org, body.profile);
      let password: string | undefined;
      if (cfg.encrypt) {
        password = typeof body.password === 'string' ? body.password : '';
        const problem = passwordProblem(password);
        if (problem) throw new BadRequestError(problem);
      }
      if (runs.active) throw new RunConflictError();
      const { conn, info } = await connect(org);
      const snap = runs.start({ org, conn, info, config: cfg, ...(password ? { password } : {}), fresh: body.fresh === true });
      return reply.code(202).send({ run: snap });
    });

    /**
     * Continue the export in an output folder with the settings it started with (a cold resume after
     * the UI was closed, or a retry of a partial run), whatever the wizard currently has selected.
     */
    api.post('/runs/resume-folder', async (req, reply) => {
      const body = (req.body ?? {}) as { org?: unknown; outDir?: unknown; password?: unknown };
      const org = requireString(body.org, 'org');
      const outDir = requireString(body.outDir, 'The output folder');
      if (!path.isAbsolute(outDir)) throw new BadRequestError('The output folder must be an absolute path.');
      const found = inspectResume(outDir);
      if (!found) throw new BadRequestError('There is no interrupted or partial export in that folder.');
      let password: string | undefined;
      if (found.config.encrypt) {
        password = typeof body.password === 'string' ? body.password : '';
        if (!password) throw new BadRequestError('This export is encrypted: enter its password.');
      }
      if (runs.active) throw new RunConflictError();
      const { conn, info } = await connect(org);
      if (info.orgId !== found.orgId) throw new BadRequestError('That export is from a different org.');
      const verdict = checkResume(found.config, info.orgId);
      if (!verdict.resumable) throw new BadRequestError(`That export can't be continued: ${verdict.reason ?? 'unknown reason'}`);
      const snap = runs.start({ org, conn, info, config: found.config, ...(password ? { password } : {}), fresh: false });
      return reply.code(202).send({ run: snap });
    });

    api.get('/runs/current', async () => ({ run: runs.snapshot() ?? null }));
    api.post('/runs/current/pause', async () => ({ run: runs.pause() }));
    api.post('/runs/current/resume', async () => ({ run: runs.resume() }));

    /** Server-sent events: replays events after `after` (or Last-Event-ID), then streams until the run stops. */
    api.get('/runs/current/events', (req, reply) => {
      const q = req.query as { after?: string };
      const after = Number(q.after ?? req.headers['last-event-id'] ?? 0) || 0;
      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Content-Type-Options': 'nosniff',
      });
      const send = (e: { seq: number; event: unknown }) => res.write(`id: ${e.seq}\ndata: ${JSON.stringify(e.event)}\n\n`);
      for (const e of runs.eventsAfter(after)) send(e);
      if (!runs.active) {
        res.end();
        return;
      }
      const heartbeat = setInterval(() => res.write(': ping\n\n'), 15_000);
      const stop = () => {
        clearInterval(heartbeat);
        unsubscribe();
        streams.delete(end);
      };
      const end = () => {
        stop();
        res.end();
      };
      streams.add(end);
      const unsubscribe = runs.subscribe((e) => {
        send(e);
        if (e.event.type === 'state' && e.event.state !== 'running' && e.event.state !== 'pausing') {
          stop();
          res.end();
        }
      });
      req.raw.on('close', stop);
    });

    // ── Profiles ────────────────────────────────────────────────────────────────
    api.get('/profiles', async () => ({ profiles: await listProfiles(deps.profilesDir) }));
    api.get('/profiles/:name', async (req) => ({ profile: await readProfile(deps.profilesDir, (req.params as { name: string }).name) }));
    api.put('/profiles/:name', async (req) => ({
      profile: await writeProfile(deps.profilesDir, (req.params as { name: string }).name, (req.body as { profile?: unknown } | undefined)?.profile),
    }));
    api.delete('/profiles/:name', async (req) => {
      await deleteProfile(deps.profilesDir, (req.params as { name: string }).name);
      return { ok: true };
    });

    // ── Local folders ───────────────────────────────────────────────────────────
    api.get('/fs/list', async (req) => listDirs((req.query as { path?: string }).path, deps.home));
    api.post('/fs/mkdir', async (req) => {
      const body = (req.body ?? {}) as { parent?: unknown; name?: unknown };
      return { path: await makeDir(requireString(body.parent, 'parent'), requireString(body.name, 'name'), deps.home) };
    });
    // Opens only the current run's output folder: never a caller-chosen path, which on macOS could
    // be an .app bundle that `open` would launch.
    api.post('/runs/current/open-folder', async () => {
      const run = runs.snapshot();
      if (!run) throw new RunStateError('There is no export in this session yet.');
      const dir = path.resolve(run.config.outDir);
      const s = await stat(dir).catch(() => undefined);
      if (!s?.isDirectory()) throw new NotFoundError('The output folder does not exist yet.');
      await deps.openFolder(dir);
      return { ok: true };
    });

    api.get('/diag', async () => {
      const result = await collectDiag(deps.sfCli);
      return { result, text: formatDiag(result).join('\n') };
    });
    },
    { prefix: '/api' },
  );

  // ── Static UI ───────────────────────────────────────────────────────────────
  if (deps.uiDir && existsSync(path.join(deps.uiDir, 'index.html'))) {
    void app.register(fastifyStatic, { root: deps.uiDir, index: ['index.html'], wildcard: false });
    app.setNotFoundHandler((req, reply) => {
      // Client-side routes get the app; a missing file (e.g. /assets/x.js) is a real 404, never the HTML page.
      const p = decodedPath(req.url) ?? '';
      const isRoute = req.method === 'GET' && !p.toLowerCase().startsWith('/api/') && !path.extname(p);
      if (isRoute) return reply.sendFile('index.html');
      return reply.code(404).send({ error: 'Not found.', kind: 'not-found' });
    });
  }

  return { app, runs };
}
