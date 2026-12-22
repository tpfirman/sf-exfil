import { describe, expect, it } from 'vitest';
import { createApi, parseBlock } from './api.js';
import { applyHistoryRule as engineHistoryRule, MIN_PASSWORD_LENGTH as ENGINE_MIN } from '@sf-exfil/engine';
import { MIN_PASSWORD_LENGTH, passwordProblem } from './components/DestinationStep.js';
import { EMPTY_PROGRESS, MAX_LOG_LINES, reduceEvent, reduceEventAt, sinceActivity, summarise } from './progress.js';
import { applyHistoryRule, presetNames, profileSelection, selectionFromProfile } from './selection.js';
import { bootSession, SESSION_KEY } from './session.js';
import type { OrgObject, StreamEvent } from './types.js';
import { DEFAULT_DESTINATION, DEFAULT_OPTIONS, fromProfile, modifiedSinceValue, parseTypes, toProfile } from './wizard.js';

const obj = (name: string, over: Partial<OrgObject> = {}): OrgObject => ({
  name,
  label: name,
  category: 'standard',
  businessDefault: true,
  bulkUnsupported: false,
  exportable: true,
  ...over,
});

const OBJECTS: OrgObject[] = [
  obj('Account', { approxCount: 10 }),
  obj('Contact'),
  obj('Invoice__c', { category: 'custom' }),
  obj('AccountShare', { category: 'system', businessDefault: false }),
  obj('UserRecordAccess', { category: 'unsupported', businessDefault: false, exportable: false }),
];

const WITH_HISTORY: OrgObject[] = [
  ...OBJECTS,
  obj('AccountHistory', { category: 'history', historyOf: ['Account'] }),
  obj('Invoice__History', { category: 'history', historyOf: ['Invoice__c'] }),
  obj('OrphanHistory', { category: 'history' }),
];

describe('field history rule', () => {
  it.each([
    ['preset', ['Account', 'Invoice__History']],
    ['selected', ['Account', 'Invoice__History', 'OrphanHistory']],
    ['selected', ['Contact']],
    ['none', ['Account', 'AccountHistory']],
  ] as const)('matches the engine for %s on %j', (rule, sel) => {
    expect([...applyHistoryRule(WITH_HISTORY, sel, rule)].sort()).toEqual([...engineHistoryRule(WITH_HISTORY, sel, rule)].sort());
  });

  it('applies the rule when reading a profile, and leaves history objects out of the saved one', () => {
    const sel = selectionFromProfile(WITH_HISTORY, { preset: 'business', history: 'selected', exclude: ['Invoice__c'] });
    expect([...sel].sort()).toEqual(['Account', 'AccountHistory', 'Contact']);
    expect(profileSelection(WITH_HISTORY, sel, 'selected')).toEqual({ preset: 'business', exclude: ['Invoice__c'], history: 'selected' });
  });
});

describe('selection', () => {
  it('applies presets the way the engine does', () => {
    expect([...presetNames(OBJECTS, 'business')].sort()).toEqual(['Account', 'Contact', 'Invoice__c']);
    expect([...presetNames(OBJECTS, 'everything')].sort()).toEqual(['Account', 'AccountShare', 'Contact', 'Invoice__c']);
    expect(presetNames(OBJECTS, 'none').size).toBe(0);
  });

  it('resolves a profile: preset + objects − exclude, ignoring unknown and unexportable names', () => {
    const s = selectionFromProfile(OBJECTS, { preset: 'business', objects: ['accountshare', 'UserRecordAccess', 'Ghost__c'], exclude: ['Contact'] });
    expect([...s].sort()).toEqual(['Account', 'AccountShare', 'Invoice__c']);
    expect([...selectionFromProfile(OBJECTS, { objects: ['Account'] })]).toEqual(['Account']);
  });

  it('writes the most compact profile and round-trips it', () => {
    const almostBusiness = new Set(['Account', 'Invoice__c']);
    expect(profileSelection(OBJECTS, almostBusiness)).toEqual({ preset: 'business', exclude: ['Contact'] });
    expect(profileSelection(OBJECTS, new Set(['Account']))).toEqual({ preset: 'none', objects: ['Account'] });
    expect(profileSelection(OBJECTS, presetNames(OBJECTS, 'everything'))).toEqual({ preset: 'everything' });
    for (const s of [almostBusiness, new Set(['Account']), new Set(['AccountShare', 'Contact'])]) {
      expect(selectionFromProfile(OBJECTS, profileSelection(OBJECTS, s))).toEqual(s);
    }
  });
});

describe('wizard ⇄ profile', () => {
  it('maps every option and never includes a password', () => {
    const p = toProfile(
      'dev',
      OBJECTS,
      new Set(['Account']),
      { ...DEFAULT_OPTIONS, includeDeleted: true, columnMode: 'text', safetyFloorPct: 30, files: { ...DEFAULT_OPTIONS.files, maxSizeMb: '1.5', includeTypes: 'pdf, .png pdf', excludeTypes: '' } },
      { writer: 'csv-zip', outDir: ' ~/Backups ', baseName: '', encrypt: true, prune: true },
    );
    expect(p).toEqual({
      targetOrg: 'dev',
      preset: 'none',
      objects: ['Account'],
      includeDeleted: true,
      includeFormula: true,
      columnMode: 'text',
      writer: 'csv-zip',
      outDir: '~/Backups',
      encrypt: true,
      safetyFloorPct: 30,
      files: { enabled: true, latestOnly: true, attachments: true, maxSizeBytes: 1572864, includeTypes: ['PDF', 'PNG'] },
    });
    expect(JSON.stringify(p)).not.toMatch(/password/i);
    const back = fromProfile(p);
    expect(back.options.files.maxSizeMb).toBe('1.5');
    expect(back.destination).toEqual({ writer: 'csv-zip', outDir: '~/Backups', baseName: '', encrypt: true, prune: false });
    expect(toProfile('dev', OBJECTS, new Set(['Account']), back.options, back.destination)).toEqual(p);
  });

  it('saves a log level other than the default, and reads it back', () => {
    const sel = new Set(['Account']);
    expect(toProfile('dev', OBJECTS, sel, DEFAULT_OPTIONS, DEFAULT_DESTINATION).logging).toBeUndefined();
    const p = toProfile('dev', OBJECTS, sel, { ...DEFAULT_OPTIONS, logLevel: 'debug' }, DEFAULT_DESTINATION);
    expect(p.logging).toEqual({ level: 'debug' });
    expect(fromProfile(p).options.logLevel).toBe('debug');
    expect(fromProfile({}).options.logLevel).toBe('info');
  });

  it('saves "modified since" as a date or a period, and only when complete', () => {
    const sel = new Set(['Account']);
    const with_ = (modified: typeof DEFAULT_OPTIONS.modified) => toProfile('dev', OBJECTS, sel, { ...DEFAULT_OPTIONS, modified }, DEFAULT_DESTINATION);
    expect(with_(DEFAULT_OPTIONS.modified).modifiedSince).toBeUndefined();
    expect(with_({ ...DEFAULT_OPTIONS.modified, mode: 'date', date: '2024-01-01' }).modifiedSince).toBe('2024-01-01');
    expect(with_({ ...DEFAULT_OPTIONS.modified, mode: 'relative', amount: '18', unit: 'm' }).modifiedSince).toBe('18m');
    expect(modifiedSinceValue({ ...DEFAULT_OPTIONS.modified, mode: 'relative', amount: '0' })).toBeUndefined();
    expect(modifiedSinceValue({ ...DEFAULT_OPTIONS.modified, mode: 'date', date: '' })).toBeUndefined();
    expect(fromProfile({ modifiedSince: '2y' }).options.modified).toMatchObject({ mode: 'relative', amount: '2', unit: 'y' });
    expect(fromProfile({ modifiedSince: '2024-01-01' }).options.modified).toMatchObject({ mode: 'date', date: '2024-01-01' });
    expect(fromProfile({}).options.modified.mode).toBe('off');
  });

  it('saves the "linked" files scope only when chosen, and reads it back', () => {
    const sel = new Set(['Account']);
    expect(toProfile('dev', OBJECTS, sel, DEFAULT_OPTIONS, DEFAULT_DESTINATION).files?.scope).toBeUndefined();
    const p = toProfile('dev', OBJECTS, sel, { ...DEFAULT_OPTIONS, files: { ...DEFAULT_OPTIONS.files, scope: 'linked' } }, DEFAULT_DESTINATION);
    expect(p.files?.scope).toBe('linked');
    expect(fromProfile(p).options.files.scope).toBe('linked');
    expect(fromProfile({}).options.files.scope).toBe('all');
  });

  it('turns files off cleanly and parses type lists', () => {
    expect(toProfile('dev', OBJECTS, new Set(['Account']), { ...DEFAULT_OPTIONS, files: { ...DEFAULT_OPTIONS.files, enabled: false } }, DEFAULT_DESTINATION).files).toEqual({ enabled: false });
    expect(parseTypes(' .pdf;PNG,  zip pdf ')).toEqual(['PDF', 'PNG', 'ZIP']);
  });

  it('checks the encryption password', () => {
    expect(passwordProblem(false, '', '')).toBeNull();
    expect(MIN_PASSWORD_LENGTH).toBe(ENGINE_MIN);
    expect(passwordProblem(true, 'eleven-char', 'eleven-char')).toMatch(/12 characters/);
    expect(passwordProblem(true, 'long enough!', 'long enougH!')).toMatch(/do not match/);
    expect(passwordProblem(true, 'long enough!', 'long enough!')).toBeNull();
  });
});

describe('progress model', () => {
  it('folds the event stream into per-object rows', () => {
    const events: StreamEvent[] = [
      { type: 'state', state: 'running' },
      { type: 'phase', phase: 'export' },
      { type: 'plan', objects: 2, estimatedRecords: 30, budget: { apiCalls: 9, withOverhead: 12, bulkJobs: 0, breakdown: { describes: 1, rest: 2, bulk: 0, files: 0 } }, resumed: false },
      { type: 'object', object: 'Account', status: 'started', api: 'rest' },
      { type: 'progress', object: 'Account', rows: 10, expected: 20 },
      { type: 'object', object: 'Account', status: 'done', api: 'rest', rows: 20 },
      { type: 'object', object: 'Broken__c', status: 'failed', error: 'boom' },
      { type: 'warning', message: 'careful' },
      { type: 'warning', message: 'careful' },
      { type: 'files', done: 1, total: 4, failed: 0 },
      { type: 'paused', reason: 'Cancelled' },
      { type: 'state', state: 'paused' },
    ];
    const m = events.reduce(reduceEvent, EMPTY_PROGRESS);
    expect(m.objects).toEqual([
      { name: 'Account', status: 'done', api: 'rest', rows: 20, expected: 20 },
      { name: 'Broken__c', status: 'failed', rows: 0, error: 'boom' },
    ]);
    expect(m).toMatchObject({ state: 'paused', phase: 'export', warnings: ['careful'], pausedReason: 'Cancelled', files: { done: 1, total: 4 } });
    expect(summarise(m)).toEqual({ done: 1, failed: 1, running: 0, rows: 20 });
    expect(reduceEvent(m, { type: 'state', state: 'running' }).pausedReason).toBeNull();
  });
});

describe('progress model: activity', () => {
  it('keeps the newest log lines, API usage, the log file and the last activity time', () => {
    let m = reduceEventAt(EMPTY_PROGRESS, { type: 'state', state: 'running' }, 'T0');
    expect(m.lastActivityAt).toBeNull();
    m = reduceEventAt(m, { type: 'plan', objects: 1, estimatedRecords: 1, resumed: false, logFile: '/l/run.log', budget: { apiCalls: 1, withOverhead: 2, bulkJobs: 0, breakdown: { describes: 0, rest: 1, bulk: 0, files: 0 } } }, 'T1');
    expect(m).toMatchObject({ logFile: '/l/run.log', lastActivityAt: 'T1' });
    for (let i = 0; i < MAX_LOG_LINES + 5; i++) m = reduceEventAt(m, { type: 'log', ts: `L${i}`, level: 'debug', msg: `m${i}` }, 'ignored');
    expect(m.logs).toHaveLength(MAX_LOG_LINES);
    expect(m.logs[0]).toEqual({ ts: 'L5', level: 'debug', msg: 'm5' });
    expect(m.lastActivityAt).toBe(`L${MAX_LOG_LINES + 4}`);
    m = reduceEventAt(m, { type: 'api', used: 5, max: 10, floorPct: 20 }, 'T2');
    expect(m.api).toEqual({ used: 5, max: 10, floorPct: 20 });
  });

  it('says how long the run has been quiet', () => {
    const m = { ...EMPTY_PROGRESS, lastActivityAt: '2026-12-22T00:00:00.000Z' };
    expect(sinceActivity(EMPTY_PROGRESS, 0)).toBeNull();
    expect(sinceActivity(m, Date.parse('2026-12-22T00:00:12.000Z'))).toEqual({ text: '12 s ago', stale: false });
    expect(sinceActivity(m, Date.parse('2026-12-22T00:01:05.000Z'))).toEqual({ text: '1 min 5 s ago', stale: true });
  });
});

describe('api client', () => {
  it('parses SSE blocks', () => {
    const got: Array<[number, StreamEvent]> = [];
    parseBlock('id: 7\ndata: {"type":"state","state":"running"}', (s, e) => got.push([s, e]));
    parseBlock(': ping', (s, e) => got.push([s, e]));
    expect(got).toEqual([[7, { type: 'state', state: 'running' }]]);
  });

  it('sends the token as a header, never in the URL, and surfaces server errors', async () => {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const fake = (async (url: string, init?: RequestInit) => {
      seen.push({ url, auth: new Headers(init?.headers).get('authorization') });
      if (url.includes('/plan')) return new Response(JSON.stringify({ error: 'Invalid profile', kind: 'bad-request' }), { status: 400 });
      if (url.includes('/events')) {
        const body = new ReadableStream({
          start(c) {
            const enc = new TextEncoder();
            c.enqueue(enc.encode('id: 1\ndata: {"type":"state","sta'));
            c.enqueue(enc.encode('te":"running"}\n\n: ping\n\nid: 2\ndata: {"type":"state","state":"complete"}\n\n'));
            c.close();
          },
        });
        return new Response(body, { status: 200 });
      }
      return new Response(JSON.stringify({ orgs: [] }), { status: 200 });
    }) as typeof fetch;
    const api = createApi('SECRET', fake);
    await api.orgs();
    await expect(api.plan('dev', {})).rejects.toMatchObject({ message: 'Invalid profile', status: 400, kind: 'bad-request' });
    const events: number[] = [];
    await api.events(0, (seq) => events.push(seq));
    expect(events).toEqual([1, 2]);
    expect(seen.every((s) => s.auth === 'Bearer SECRET' && !s.url.includes('SECRET'))).toBe(true);
  });
});

describe('session boot', () => {
  const memory = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m };
  };
  /** A fake server: LAUNCH can be claimed once, for SESSION. */
  const server = () => {
    const seen: Array<{ url: string; auth: string }> = [];
    let used = false;
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const auth = (init?.headers as Record<string, string>).Authorization ?? '';
      seen.push({ url, auth });
      if (url === '/api/session/claim' && auth === 'Bearer LAUNCH' && !used) {
        used = true;
        return new Response(JSON.stringify({ token: 'SESSION' }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'used' }), { status: 401 });
    }) as unknown as typeof fetch;
    return { fetchImpl, seen };
  };

  it('exchanges the launch token for a session token, keeps it for reloads and clears the address bar', async () => {
    const storage = memory();
    const { fetchImpl, seen } = server();
    let cleared = false;
    const boot = await bootSession({ hash: '#t=LAUNCH&org=dev', storage, fetchImpl, clearHash: () => (cleared = true) });
    expect(boot).toEqual({ token: 'SESSION', org: 'dev' });
    expect(cleared).toBe(true);
    expect(storage.m.get(SESSION_KEY)).toBe('SESSION');
    expect(seen).toEqual([{ url: '/api/session/claim', auth: 'Bearer LAUNCH' }]);

    // Reload: no fragment, the stored session token is used without a new claim.
    expect(await bootSession({ hash: '', storage, fetchImpl, clearHash: () => {} })).toEqual({ token: 'SESSION', org: null });
    expect(seen).toHaveLength(1);
  });

  it('explains a used link, unless this tab already has a session', async () => {
    const { fetchImpl } = server();
    await bootSession({ hash: '#t=LAUNCH', storage: memory(), fetchImpl, clearHash: () => {} });
    expect(await bootSession({ hash: '#t=LAUNCH', storage: memory(), fetchImpl, clearHash: () => {} })).toEqual({
      token: null,
      org: null,
      problem: 'link-used',
    });
    const tab = memory();
    tab.setItem(SESSION_KEY, 'EARLIER');
    expect((await bootSession({ hash: '#t=LAUNCH', storage: tab, fetchImpl, clearHash: () => {} })).token).toBe('EARLIER');
    expect((await bootSession({ hash: '', storage: memory(), fetchImpl, clearHash: () => {} })).problem).toBe('no-link');
  });

  it('reports a stolen link and drops the stored session', async () => {
    const tab = memory();
    tab.setItem(SESSION_KEY, 'EARLIER');
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ error: 'stolen', kind: 'link-stolen' }), { status: 409 })) as unknown as typeof fetch;
    expect(await bootSession({ hash: '#t=OPENER', storage: tab, fetchImpl, clearHash: () => {} })).toEqual({
      token: null,
      org: null,
      problem: 'link-stolen',
    });
    expect(tab.m.has(SESSION_KEY)).toBe(false);
  });

  it('works without storage and survives a network failure', async () => {
    const { fetchImpl } = server();
    expect((await bootSession({ hash: '#t=LAUNCH', storage: null, fetchImpl, clearHash: () => {} })).token).toBe('SESSION');
    const offline = (async () => {
      throw new TypeError('network');
    }) as unknown as typeof fetch;
    expect((await bootSession({ hash: '#t=X', storage: null, fetchImpl: offline, clearHash: () => {} })).problem).toBe('link-used');
  });
});
