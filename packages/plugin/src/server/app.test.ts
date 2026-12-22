import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type OrgInfo, type RunConfig, type RunDeps, type RunResult, runExport, SafeConnection } from '@sf-exfil/engine';
import { FakeOrg, fields, makeRecords, NO_WAIT } from '@sf-exfil/engine/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type ServerDeps } from './app.js';
import { SessionTokens } from './sessions.js';

const TOKEN = 'test-token-0123456789';
/** Launch tokens: the printed (reusable) link and the browser opener's (single-use) link. */
const LAUNCH = 'launch-token-0123456789';
const OPENER = 'opener-token-0123456789';
const PORT = 4317;
const HOST = `127.0.0.1:${PORT}`;
const ORG: OrgInfo = { orgId: '00D000000000000AAA', username: 'user@example.com', instanceUrl: 'https://example.my.salesforce.com', apiVersion: '62.0', isSandbox: false };

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'sfx-ui-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function fakeOrg(): FakeOrg {
  const o = new FakeOrg();
  o.api = { used: 0, max: 1_000_000 };
  o.add({ describe: { name: 'Account', label: 'Account', custom: false, queryable: true, fields: fields(['Id', 'id'], ['Name', 'string']) }, records: makeRecords('001', 3, (i) => ({ Name: `Acme ${i}` })) });
  o.add({ describe: { name: 'Contact', label: 'Contact', custom: false, queryable: true, fields: fields(['Id', 'id'], ['LastName', 'string']) }, records: makeRecords('003', 2, (i) => ({ LastName: `Smith ${i}` })) });
  return o;
}

function setup(over: Partial<ServerDeps> = {}) {
  const o = fakeOrg();
  const login = vi.fn(async () => {});
  const openFolder = vi.fn(async () => {});
  const deps: ServerDeps = {
    tokens: new SessionTokens({ printed: LAUNCH, opener: OPENER }),
    port: () => PORT,
    toolVersion: '0.0.0-test',
    sfCli: '@salesforce/cli@0.0.0',
    home: dir,
    profilesDir: path.join(dir, '.sf-exfil', 'profiles'),
    cacheDir: path.join(dir, 'cache'),
    listOrgs: async () => [{ label: 'dev', aliases: ['dev'], username: 'user@example.com', orgId: ORG.orgId, kind: 'org', isDefault: true, expired: false }],
    connect: async () => ({ conn: new SafeConnection(o.transport, { apiVersion: '62.0', retry: NO_WAIT }), info: ORG }),
    login,
    openFolder,
    files: () => async () => ({ count: 0, downloaded: 0, failed: 0, skipped: 0, totalBytes: 0, checksumMatches: 0, checksumMismatches: 0, failures: [] }),
    tuning: { sleep: async () => {} },
    ...over,
  };
  const { app, runs } = createApp(deps);
  const claim = (launch: string) => app.inject({ method: 'POST', url: '/api/session/claim', headers: { host: HOST, authorization: `Bearer ${launch}` } });
  // Like the browser: exchange the printed link's launch token for a session token on first use.
  let session: Promise<string> | undefined;
  const sessionToken = () => (session ??= claim(LAUNCH).then((r) => r.json<{ token: string }>().token));
  const call = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown, headers: Record<string, string> = {}) =>
    app.inject({
      method,
      url,
      headers: { host: HOST, authorization: `Bearer ${await sessionToken()}`, ...headers },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
  return { app, runs, call, claim, o, login, openFolder };
}

const profile = (over: Record<string, unknown> = {}) => ({ objects: ['Account', 'Contact'], preset: 'none', writer: 'sqlite', outDir: path.join(dir, 'out'), ...over });

describe('local server security', () => {
  it('requires the session token on /api', async () => {
    const { app } = setup();
    expect((await app.inject({ url: '/api/session', headers: { host: HOST } })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/session', headers: { host: HOST, authorization: 'Bearer wrong' } })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/session', headers: { host: HOST, authorization: `Bearer ${TOKEN}x` } })).statusCode).toBe(401);
  });

  it('exchanges launch tokens for session tokens; the opener link works once', async () => {
    const { app, claim, call } = setup();
    const get = (token: string) => app.inject({ url: '/api/session', headers: { host: HOST, authorization: `Bearer ${token}` } });
    // A launch token can only be exchanged, never used directly.
    expect((await get(LAUNCH)).statusCode).toBe(401);
    expect((await get(OPENER)).statusCode).toBe(401);
    expect((await call('GET', '/api/session')).statusCode).toBe(200);

    const first = await claim(OPENER);
    expect(first.statusCode).toBe(200);
    const opened = first.json<{ token: string }>().token;
    expect(opened).not.toBe(OPENER);
    expect((await get(opened)).statusCode).toBe(200);

    // The printed link can be reused, and each claim gets its own session token.
    const a = (await claim(LAUNCH)).json<{ token: string }>().token;
    const b = (await claim(LAUNCH)).json<{ token: string }>().token;
    expect(a).not.toBe(b);
    expect((await get(a)).statusCode).toBe(200);
    expect((await get(b)).statusCode).toBe(200);

    // A session token is not a launch token, and nothing else is either.
    expect((await claim(a)).statusCode).toBe(401);
    expect((await claim('nope')).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/session/claim', headers: { host: HOST } })).statusCode).toBe(401);
  });

  it('treats a reused opener link as an attack: every session is closed and the run paused', async () => {
    const onSessionEvent = vi.fn();
    const { app, claim, call, runs } = setup({ onSessionEvent });
    const get = (token: string) => app.inject({ url: '/api/session', headers: { host: HOST, authorization: `Bearer ${token}` } });
    const intruder = (await claim(OPENER)).json<{ token: string }>().token;
    expect(onSessionEvent).toHaveBeenLastCalledWith({ type: 'claimed', via: 'opener' });
    expect((await call('GET', '/api/session')).statusCode).toBe(200);
    expect(onSessionEvent).toHaveBeenLastCalledWith({ type: 'claimed', via: 'printed' });
    expect((await call('POST', '/api/runs', { org: 'dev', profile: profile() })).statusCode).toBe(202);
    expect(runs.snapshot()?.state).toBe('running');

    // The real browser arrives second with the same single-use token.
    const second = await claim(OPENER);
    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({ kind: 'link-stolen' });
    expect(onSessionEvent).toHaveBeenLastCalledWith({ type: 'link-stolen' });
    expect((await get(intruder)).statusCode).toBe(401);
    expect((await call('GET', '/api/session')).statusCode).toBe(401);
    expect(['pausing', 'paused']).toContain(runs.snapshot()?.state);
    await runs.settled();

    // The printed link still works, so the user can start over.
    expect((await claim(LAUNCH)).statusCode).toBe(200);
  });

  it('requires the token however the /api path is spelled (percent-encoding)', async () => {
    const { app, openFolder } = setup();
    await mkdir(path.join(dir, 'Backups'));
    const prefixes = ['/%61pi', '/%61%70%69', '/ap%69', '/%41PI', '/%2561pi', '/a%70i'];
    const routes: Array<['GET' | 'POST' | 'PUT' | 'DELETE', string, unknown?]> = [
      ['GET', '/orgs'],
      ['GET', `/fs/list?path=${encodeURIComponent(dir)}`],
      ['PUT', '/profiles/evil', { profile: {} }],
      ['DELETE', '/profiles/evil'],
      ['POST', '/runs', { org: 'dev', profile: profile() }],
      ['POST', '/runs/current/open-folder'],
    ];
    for (const prefix of prefixes) {
      for (const [method, route, payload] of routes) {
        const r = await app.inject({ method, url: `${prefix}${route}`, headers: { host: HOST }, ...(payload !== undefined ? { payload: payload as object } : {}) });
        expect([400, 401, 404], `${method} ${prefix}${route} -> ${r.statusCode}`).toContain(r.statusCode);
      }
    }
    expect((await app.inject({ url: '/%zzpi/orgs', headers: { host: HOST } })).statusCode).toBe(400);
    expect(openFolder).not.toHaveBeenCalled();
    await expect(readFile(path.join(dir, '.sf-exfil', 'profiles', 'evil.json'))).rejects.toThrow();
  });

  it('checks the token in each layer on its own (global deny-by-default, and the /api plugin)', async () => {
    const Fastify = (await import('fastify')).default;
    const { registerSecurity, requireToken } = await import('./security.js');
    const ok = (t: string) => t === TOKEN;

    // The /api plugin's hook alone: it runs for the matched route, however the path was spelled.
    const scoped = Fastify();
    void scoped.register(
      async (api) => {
        api.addHook('onRequest', requireToken(ok));
        api.get('/orgs', async () => ({ ok: true }));
      },
      { prefix: '/api' },
    );
    expect((await scoped.inject({ url: '/%61pi/orgs' })).statusCode).toBe(401);
    expect((await scoped.inject({ url: '/%61pi/orgs', headers: { authorization: `Bearer ${TOKEN}` } })).statusCode).toBe(200);

    // The global hook alone: anything but GET/HEAD of a non-/api path needs the token.
    const global = Fastify();
    registerSecurity(global, { isValid: ok, port: () => PORT });
    global.get('/api/orgs', async () => ({ ok: true }));
    global.post('/static-ish', async () => ({ ok: true }));
    expect((await global.inject({ url: '/%61pi/orgs', headers: { host: HOST } })).statusCode).toBe(401);
    expect((await global.inject({ method: 'POST', url: '/static-ish', headers: { host: HOST } })).statusCode).toBe(401);
    expect((await global.inject({ url: '/%61pi/orgs', headers: { host: HOST, authorization: `Bearer ${TOKEN}` } })).statusCode).toBe(200);
  });

  it('rejects other Host headers (DNS rebinding) even with the token', async () => {
    const { call } = setup();
    for (const host of ['evil.example.com', `127.0.0.1:${PORT + 1}`, 'localhost', `0.0.0.0:${PORT}`]) {
      expect((await call('GET', '/api/session', undefined, { host })).statusCode).toBe(403);
    }
    expect((await call('GET', '/api/session', undefined, { host: `localhost:${PORT}` })).statusCode).toBe(200);
  });

  it('rejects cross-site requests by Origin', async () => {
    const { call } = setup();
    expect((await call('POST', '/api/runs/current/pause', {}, { origin: 'https://evil.example.com' })).statusCode).toBe(403);
    expect((await call('GET', '/api/session', undefined, { origin: `http://${HOST}` })).statusCode).toBe(200);
  });

  it('sends strict security headers', async () => {
    const r = await setup().call('GET', '/api/session');
    expect(r.headers['content-security-policy']).toContain("default-src 'self'");
    expect(r.headers['x-frame-options']).toBe('DENY');
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('static UI', () => {
  it('serves the app, falls back for client routes and 404s missing files', async () => {
    const ui = path.join(dir, 'ui');
    await mkdir(path.join(ui, 'assets'), { recursive: true });
    await writeFile(path.join(ui, 'index.html'), '<!doctype html><title>app</title>');
    await writeFile(path.join(ui, 'assets', 'app.js'), 'console.log(1)');
    const { app } = setup({ uiDir: ui });
    const get = (url: string) => app.inject({ url, headers: { host: HOST } });
    expect((await get('/')).body).toContain('<title>app</title>');
    expect((await get('/report')).body).toContain('<title>app</title>');
    expect((await get('/assets/app.js')).headers['content-type']).toContain('javascript');
    expect((await get('/assets/missing.js')).statusCode).toBe(404);
    expect((await app.inject({ url: '/', headers: { host: 'evil.example.com' } })).statusCode).toBe(403);
  });
});

describe('orgs, objects and plan', () => {
  it('lists orgs and validates login requests before spawning anything', async () => {
    const { call, login } = setup();
    expect((await call('GET', '/api/orgs')).json().orgs[0]).toMatchObject({ label: 'dev', isDefault: true });
    expect((await call('POST', '/api/orgs/login', { alias: 'bad alias; rm -rf' })).statusCode).toBe(400);
    expect((await call('POST', '/api/orgs/login', { alias: 'ok', instanceUrl: 'http://example.my.salesforce.com' })).statusCode).toBe(400);
    expect(login).not.toHaveBeenCalled();
    const r = await call('POST', '/api/orgs/login', { alias: 'new-org', instanceUrl: 'https://example.my.salesforce.com/some/path' });
    expect(r.statusCode).toBe(200);
    expect(login).toHaveBeenCalledWith('new-org', 'https://example.my.salesforce.com');
  });

  it('shows the org overview with measured API limits', async () => {
    const r = (await setup().call('GET', '/api/orgs/dev/overview')).json();
    expect(r.org.orgId).toBe(ORG.orgId);
    expect(r.limits.apiRequests).toMatchObject({ Max: 1_000_000 });
    expect(r.permissions).toBeDefined();
  });

  it('lists discovered objects', async () => {
    const r = (await setup().call('GET', '/api/orgs/dev/objects')).json();
    expect(r.objects.map((o: { name: string }) => o.name)).toEqual(expect.arrayContaining(['Account', 'Contact']));
    expect(r.objects.find((o: { name: string }) => o.name === 'Account')).toMatchObject({ exportable: true, businessDefault: true });
  });

  it('counts objects exactly on request, only ones the org has, and only for a session', async () => {
    const { app, call } = setup();
    const r = await call('POST', '/api/orgs/dev/counts', { objects: ['Account', 'Contact'] });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ counts: { Account: 3, Contact: 2 }, apiCalls: expect.any(Number) });
    const bad = await call('POST', '/api/orgs/dev/counts', { objects: ['Account', 'Nope__c'] });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/Nope__c/);
    expect((await call('POST', '/api/orgs/dev/counts', { objects: [] })).statusCode).toBe(400);
    const anon = await app.inject({ method: 'POST', url: '/api/orgs/dev/counts', headers: { host: HOST }, payload: { objects: ['Account'] } });
    expect(anon.statusCode).toBe(401);
  });

  it('plans an export without writing anything', async () => {
    const r = await setup().call('POST', '/api/plan', { org: 'dev', profile: profile() });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body.objects.map((o: { name: string }) => o.name).sort()).toEqual(['Account', 'Contact']);
    expect(body.budgetProblem).toBeNull();
    expect(body.config.outDir).toBe(path.join(dir, 'out'));
    await expect(readFile(path.join(dir, 'out', 'dev.sqlite'))).rejects.toThrow();
  });

  it('checks read access to every planned object', async () => {
    const t = setup();
    const ok = (await t.call('POST', '/api/orgs/dev/access', { profile: profile() })).json();
    expect(ok).toMatchObject({ checked: 2, failures: [], apiCalls: 1, ok: true });
    const contact = t.o.objects.get('Contact');
    if (contact) contact.queryError = { status: 403, errorCode: 'INSUFFICIENT_ACCESS', message: 'insufficient access rights on object id' };
    const bad = (await t.call('POST', '/api/orgs/dev/access', { profile: profile() })).json();
    expect(bad.ok).toBe(false);
    expect(bad.failures).toEqual([{ object: 'Contact', errorCode: 'INSUFFICIENT_ACCESS', message: 'insufficient access rights on object id' }]);
    // Like every API route, it needs a session token.
    expect((await t.app.inject({ method: 'POST', url: '/api/orgs/dev/access', headers: { host: HOST }, payload: { profile: profile() } })).statusCode).toBe(401);
  });

  it('blocks the access check when the user lacks API access', async () => {
    const t = setup();
    (t.o.perms as Record<string, boolean>)['PermissionsApiEnabled'] = false;
    const r = (await t.call('POST', '/api/orgs/dev/access', { profile: profile() })).json();
    expect(r).toMatchObject({ apiEnabled: false, ok: false });
  });

  it('rejects an invalid profile', async () => {
    const r = await setup().call('POST', '/api/plan', { org: 'dev', profile: { writer: 'excel' } });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toMatch(/Invalid profile/);
  });

  it('gives default output locations per writer', async () => {
    const r = (await setup().call('GET', '/api/defaults?org=dev&writer=csv-zip')).json();
    expect(r.writer).toBe('csv-zip');
    expect(r.outDir.endsWith(path.join('sf-exfil', 'dev'))).toBe(true);
    expect(r.baseName).toMatch(/^dev-\d{4}-\d{2}-\d{2}$/);
  });
});

describe('runs', () => {
  it('shows an interrupted export in the chosen folder and resumes it with its own settings', async () => {
    const { call, runs, o } = setup();
    // An export started earlier (say from the CLI) and paused.
    const earlier: RunConfig = { preset: 'none', objects: ['Account', 'Contact'], writer: 'sqlite', outDir: path.join(dir, 'out'), baseName: 'dev', files: { enabled: false } };
    const ac = new AbortController();
    const paused = await runExport(earlier, {
      conn: new SafeConnection(o.transport, { apiVersion: '62.0', retry: NO_WAIT }),
      org: ORG,
      toolVersion: '0.0.0-test',
      cacheDir: path.join(dir, 'cache'),
      signal: ac.signal,
      tuning: { restPageSize: 1, sleep: async () => {} },
      onEvent: (e) => e.type === 'progress' && ac.abort(),
    });
    expect(paused.status).toBe('paused');

    // The wizard's settings differ (files on, CSV), so starting them would discard it.
    const plan = (await call('POST', '/api/plan', { org: 'dev', profile: profile({ writer: 'csv-zip', baseName: 'dev' }) })).json();
    expect(plan.resume).toMatchObject({ found: true, resumable: false, sameOrg: true, resumableAsIs: true, encrypted: false, status: 'paused' });
    expect(plan.resume.reason).toMatch(/settings changed \(.*writer.*\)/);
    expect(JSON.stringify(plan.resume)).not.toContain(dir);

    expect((await call('POST', '/api/runs/resume-folder', { org: 'dev', outDir: 'relative/out' })).statusCode).toBe(400);
    expect((await call('POST', '/api/runs/resume-folder', { org: 'dev', outDir: path.join(dir, 'nothing-here') })).statusCode).toBe(400);
    const started = await call('POST', '/api/runs/resume-folder', { org: 'dev', outDir: path.join(dir, 'out') });
    expect(started.statusCode).toBe(202);
    await runs.settled();
    const cur = (await call('GET', '/api/runs/current')).json().run;
    expect(cur.state).toBe('complete');
    expect(cur.config).toMatchObject({ writer: 'sqlite', files: { enabled: false } });
    expect(cur.result.manifest.run.resumed).toBe(true);
  });

  it('retries a partial run from the report', async () => {
    let n = 0;
    const runExport = vi.fn(async (): Promise<RunResult> => {
      n++;
      const status = n === 1 ? 'partial' : 'complete';
      return { status, manifest: { run: n === 1 ? { retryUntil: '2099-01-01T00:00:00Z' } : {} } as RunResult['manifest'], outputs: [] };
    });
    const { call, runs } = setup({ runExport });
    await call('POST', '/api/runs', { org: 'dev', profile: profile() });
    await runs.settled();
    expect((await call('GET', '/api/runs/current')).json().run.state).toBe('partial');
    expect((await call('POST', '/api/runs/current/resume')).statusCode).toBe(200);
    await runs.settled();
    expect((await call('GET', '/api/runs/current')).json().run.state).toBe('complete');
    expect(runExport).toHaveBeenCalledTimes(2);
  });

  it('runs a real export end to end and streams its events', async () => {
    const { call, runs } = setup();
    const start = await call('POST', '/api/runs', { org: 'dev', profile: profile() });
    expect(start.statusCode).toBe(202);
    await runs.settled();
    const cur = (await call('GET', '/api/runs/current')).json().run;
    expect(cur.state).toBe('complete');
    expect(cur.result.manifest.objects.map((o: { exported: number }) => o.exported).sort()).toEqual([2, 3]);

    const sse = await call('GET', '/api/runs/current/events');
    expect(sse.headers['content-type']).toContain('text/event-stream');
    const events = sse.body.split('\n\n').filter(Boolean).map((b) => JSON.parse(b.split('\n').find((l) => l.startsWith('data: '))?.slice(6) ?? 'null'));
    expect(events[0]).toEqual({ type: 'state', state: 'running' });
    expect(events.some((e) => e.type === 'object' && e.status === 'done')).toBe(true);
    // The live console's feed: log lines (info and up) and API usage.
    expect(events.some((e) => e.type === 'log' && e.level === 'info' && /^Phase: export$/.test(e.msg))).toBe(true);
    expect(events.some((e) => e.type === 'log' && e.level === 'debug')).toBe(false);
    expect(events.some((e) => e.type === 'api')).toBe(true);
    expect(events.at(-1)).toEqual({ type: 'state', state: 'complete' });
    const later = await call('GET', `/api/runs/current/events?after=${cur.lastSeq - 1}`);
    expect(later.body.match(/^id: /gm)).toHaveLength(1);
  });

  it('pauses and resumes, keeps the password private, and refuses a second run', async () => {
    const calls: Array<{ cfg: RunConfig; deps: RunDeps }> = [];
    const runExport = vi.fn(async (cfg: RunConfig, deps: RunDeps): Promise<RunResult> => {
      calls.push({ cfg, deps });
      const status = calls.length === 1 ? await new Promise<'paused'>((resolve) => deps.signal?.addEventListener('abort', () => resolve('paused'))) : 'complete';
      return { status, manifest: {} as RunResult['manifest'], outputs: [], ...(status === 'paused' ? { stopReason: 'Cancelled' } : {}) };
    });
    const { call, runs } = setup({ runExport });
    const secret = 'correct horse battery';
    expect((await call('POST', '/api/runs', { org: 'dev', profile: profile({ encrypt: true }), password: 'eleven-char' })).statusCode).toBe(400);
    const start = await call('POST', '/api/runs', { org: 'dev', profile: profile({ encrypt: true }), password: secret });
    expect(start.statusCode).toBe(202);
    expect((await call('POST', '/api/runs', { org: 'dev', profile: profile() })).statusCode).toBe(409);
    expect((await call('POST', '/api/runs/current/resume')).statusCode).toBe(409);

    expect((await call('POST', '/api/runs/current/pause')).json().run.state).toBe('pausing');
    await runs.settled();
    expect((await call('GET', '/api/runs/current')).json().run.state).toBe('paused');

    expect((await call('POST', '/api/runs/current/resume')).statusCode).toBe(200);
    await runs.settled();
    const cur = await call('GET', '/api/runs/current');
    expect(cur.json().run.state).toBe('complete');
    expect(calls.map((c) => c.deps.password)).toEqual([secret, secret]);
    expect(calls[1]?.deps.forceFresh).toBe(false);

    const everything = [start.body, cur.body, (await call('GET', '/api/runs/current/events')).body].join('\n');
    expect(everything).not.toContain(secret);
  });
});

describe('profiles and local folders', () => {
  it('saves, lists, loads and deletes validated profiles', async () => {
    const { call } = setup();
    expect((await call('PUT', '/api/profiles/Weekly backup', { profile: { preset: 'business', writer: 'duckdb' } })).statusCode).toBe(200);
    expect((await call('GET', '/api/profiles')).json().profiles).toEqual(['Weekly backup']);
    expect((await call('GET', '/api/profiles/Weekly backup')).json().profile).toEqual({ preset: 'business', writer: 'duckdb' });
    expect((await call('PUT', '/api/profiles/bad', { profile: { writer: 'excel' } })).statusCode).toBe(400);
    expect((await call('PUT', '/api/profiles/..%2Fescape', { profile: {} })).statusCode).toBe(400);
    expect((await call('DELETE', '/api/profiles/Weekly backup')).statusCode).toBe(200);
    expect((await call('GET', '/api/profiles/Weekly backup')).statusCode).toBe(404);
  });

  it('lists folders only and creates folders', async () => {
    const { call } = setup();
    await mkdir(path.join(dir, 'Backups'));
    await writeFile(path.join(dir, 'secret.txt'), 'x');
    const list = (await call('GET', `/api/fs/list?path=${encodeURIComponent(dir)}`)).json();
    expect(list.dirs).toContain('Backups');
    expect(list.dirs).not.toContain('secret.txt');
    expect(list.parent).toBe(path.dirname(dir));
    expect((await call('GET', '/api/fs/list')).json().path).toBe(dir);

    expect((await call('POST', '/api/fs/mkdir', { parent: dir, name: 'New' })).json().path).toBe(path.join(dir, 'New'));
    expect((await call('POST', '/api/fs/mkdir', { parent: dir, name: '../up' })).statusCode).toBe(400);
  });

  it("opens only the current run's output folder, never a caller-chosen path", async () => {
    const { call, runs, openFolder } = setup();
    expect((await call('POST', '/api/runs/current/open-folder')).statusCode).toBe(409);
    expect((await call('POST', '/api/open-folder', { path: dir })).statusCode).toBe(404);
    await call('POST', '/api/runs', { org: 'dev', profile: profile() });
    await runs.settled();
    const r = await call('POST', '/api/runs/current/open-folder', { path: '/Applications/Calculator.app' });
    expect(r.statusCode).toBe(200);
    expect(openFolder).toHaveBeenCalledTimes(1);
    expect(openFolder).toHaveBeenCalledWith(path.join(dir, 'out'));
  });

  it('returns sanitised diagnostics', async () => {
    const r = (await setup().call('GET', '/api/diag')).json();
    expect(r.text).toContain('sf-exfil: ');
    expect(r.text).not.toContain(dir);
  });
});
