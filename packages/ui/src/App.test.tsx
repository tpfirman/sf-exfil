import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Api } from './api.js';
import { App } from './App.js';
import type { OrgObject, PlanSummary, Profile, RunSnapshot, StreamEvent } from './types.js';

afterEach(cleanup);

const OBJECTS: OrgObject[] = [
  { name: 'Account', label: 'Account', category: 'standard', businessDefault: true, bulkUnsupported: false, exportable: true, approxCount: 64 },
  { name: 'Contact', label: 'Contact', category: 'standard', businessDefault: true, bulkUnsupported: false, exportable: true, approxCount: 196 },
  { name: 'AccountShare', label: 'Account Share', category: 'system', businessDefault: false, bulkUnsupported: false, exportable: true },
];

function fakeApi() {
  let run: RunSnapshot | null = null;
  const events: StreamEvent[] = [
    { type: 'state', state: 'running' },
    { type: 'phase', phase: 'export' },
    { type: 'object', object: 'Account', status: 'started', api: 'rest' },
    { type: 'object', object: 'Account', status: 'done', api: 'rest', rows: 64 },
    { type: 'state', state: 'complete' },
  ];
  const started: Array<{ profile: Profile; password?: string }> = [];
  const config = { writer: 'sqlite', outDir: '/home/u/sf-exfil/dev', baseName: 'dev' } as RunSnapshot['config'];
  const plan: PlanSummary = {
    config,
    objects: [{ name: 'Account', api: 'rest', reason: 'small', estimatedRecords: 64, fields: 10, skippedFields: 0 }],
    notExported: [],
    budget: { apiCalls: 12, withOverhead: 15, bulkJobs: 0, pctOfRemaining: 0.1, breakdown: { describes: 2, rest: 10, bulk: 0, files: 0 } },
    warnings: [],
    budgetProblem: null,
    permissions: null,
    apiRequests: { Max: 15000, Remaining: 14000 },
  };
  const api = {
    session: vi.fn(async () => ({ version: '0.0.0', sfCli: 'sf', platform: 'linux' })),
    orgs: vi.fn(async () => ({ orgs: [{ label: 'dev', aliases: ['dev'], username: 'user@example.com', orgId: '00D000000000000AAA', kind: 'org' as const, isDefault: true, expired: false }] })),
    profiles: vi.fn(async () => ({ profiles: [] })),
    overview: vi.fn(async () => ({
      org: { orgId: '00D000000000000AAA', username: 'user@example.com', instanceUrl: 'https://example.my.salesforce.com', apiVersion: '62.0', isSandbox: false },
      permissions: { viewAllData: true, queryAllFiles: true, apiEnabled: true, warnings: [] },
      limits: { apiRequests: { Max: 15000, Remaining: 14000 }, bulkJobs: null },
    })),
    objects: vi.fn(async () => ({ objects: OBJECTS })),
    defaults: vi.fn(async () => ({ outDir: '/home/u/sf-exfil/dev', baseName: 'dev', writer: 'sqlite' })),
    plan: vi.fn(async () => plan),
    startRun: vi.fn(async (_org: string, profile: Profile, password?: string) => {
      started.push({ profile, ...(password ? { password } : {}) });
      run = { id: 'r1', org: 'dev', state: 'running', config, startedAt: 'now', lastSeq: 0 };
      return { run };
    }),
    currentRun: vi.fn(async () => ({ run })),
    events: vi.fn(async (_after: number, onEvent: (seq: number, e: StreamEvent) => void) => {
      events.forEach((e, i) => onEvent(i + 1, e));
      run = {
        id: 'r1',
        org: 'dev',
        state: 'complete',
        config,
        startedAt: 'now',
        lastSeq: events.length,
        result: {
          status: 'complete',
          outputs: ['/home/u/sf-exfil/dev/dev.sqlite'],
          manifest: {
            objects: [{ name: 'Account', status: 'done', api: 'rest', expected: 64, exported: 64, delta: 0 }],
            notExported: [],
            warnings: [],
            apiCallsUsed: 11,
          } as unknown as NonNullable<RunSnapshot['result']>['manifest'],
        },
      };
    }),
    openFolder: vi.fn(async () => ({ ok: true as const })),
    saveProfile: vi.fn(async (_n: string, p: Profile) => ({ profile: p })),
  };
  return { api: api as unknown as Api, raw: api, started };
}

/** Every step has the same Back/Next bar above and below its content; alternate which one we use. */
let useTop = true;
const next = (label: RegExp) => {
  const buttons = screen.getAllByRole('button', { name: label });
  expect(buttons.length).toBeGreaterThanOrEqual(1);
  fireEvent.click((useTop ? buttons[0] : buttons.at(-1)) as HTMLElement);
  useTop = !useTop;
};

describe('UI wizard', () => {
  it('walks from org choice to a finished export report', async () => {
    const { api, raw, started } = fakeApi();
    render(<App api={api} />);

    fireEvent.click(await screen.findByRole('radio', { name: /dev/ }));
    await screen.findByText(/14,000 of 15,000/);
    expect(screen.getAllByRole('button', { name: /Next: choose data/ })).toHaveLength(2);
    next(/Next: choose data/);

    await screen.findByText(/objects selected/);
    expect(screen.getAllByRole('button', { name: /Next: options/ })).toHaveLength(2);
    expect((screen.getByLabelText('Export Account') as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByLabelText('Export AccountShare')).toBeNull();
    fireEvent.click(screen.getByLabelText('Show system objects'));
    // Expand all / Collapse all act on every group (System starts collapsed).
    fireEvent.click(screen.getByRole('button', { name: 'Collapse all' }));
    expect(screen.queryByLabelText('Export Account')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Expand all' }));
    expect((screen.getByLabelText('Export Account') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText('Export AccountShare') as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByLabelText('Export Contact'));
    next(/Next: options/);
    next(/Next: destination/);

    fireEvent.click(screen.getByRole('radio', { name: /SQLite/ }));
    fireEvent.click(screen.getByLabelText(/Encrypt the output/));
    expect(screen.getByText(/Plaintext while the export runs/)).toBeTruthy();
    expect(screen.getByText(/encrypted disk/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'correct horse' } });
    fireEvent.change(screen.getByLabelText('Repeat password'), { target: { value: 'correct horsE' } });
    for (const b of screen.getAllByRole('button', { name: /Next: review/ })) expect((b as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Repeat password'), { target: { value: 'correct horse' } });
    next(/Next: review/);

    await screen.findByText('API calls (est.)');
    const [, profile] = raw.plan.mock.calls[0] as unknown as [string, Profile];
    expect(profile).toMatchObject({ targetOrg: 'dev', preset: 'none', objects: ['Account'], writer: 'sqlite', encrypt: true });
    expect(JSON.stringify(profile)).not.toContain('correct horse');

    expect(screen.getAllByRole('button', { name: /Start export/ })).toHaveLength(2);
    await act(async () => next(/Start export/));
    await screen.findByRole('heading', { name: 'Report' });
    expect(started[0]?.password).toBe('correct horse');
    screen.getByText(/No problems/);
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Filter objects' })).getByRole('radio', { name: 'All' }));
    screen.getByRole('cell', { name: 'Account' });
    fireEvent.click(screen.getByRole('button', { name: 'Open folder' }));
    expect(raw.openFolder).toHaveBeenCalledWith();
  });

  it('rejoins a run that is already going when the page loads', async () => {
    const { api, raw } = fakeApi();
    raw.currentRun.mockResolvedValueOnce({ run: { id: 'r1', org: 'dev', state: 'running', config: { outDir: '/x' } as RunSnapshot['config'], startedAt: 'now', lastSeq: 3 } });
    render(<App api={api} />);
    await waitFor(() => expect(raw.events).toHaveBeenCalled());
    await screen.findByRole('heading', { name: 'Report' });
  });
});
