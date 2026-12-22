import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_PROGRESS, type ProgressModel, reduceEventAt } from '../progress.js';
import type { RunSnapshot, StreamEvent } from '../types.js';
import { ProgressStep } from './ProgressStep.js';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const run: RunSnapshot = { id: 'r1', org: 'dev', state: 'running', config: { writer: 'sqlite', outDir: '/x', baseName: 'x' }, startedAt: 'now', lastSeq: 0 };
const ts = (s: number) => `2026-12-22T01:00:${String(s).padStart(2, '0')}.000Z`;

function model(events: StreamEvent[]): ProgressModel {
  return events.reduce((m, e) => reduceEventAt(m, e, ts(0)), EMPTY_PROGRESS);
}

const noop = () => {};

describe('Progress activity', () => {
  it('shows live log lines, filters them by level, and the log file', () => {
    vi.useFakeTimers({ now: Date.parse(ts(10)) });
    const m = model([
      { type: 'state', state: 'running' },
      { type: 'plan', objects: 1, estimatedRecords: 5, resumed: false, logFile: '/home/u/.sf-exfil/logs/dev/run-1.log', budget: { apiCalls: 1, withOverhead: 2, bulkJobs: 0, breakdown: { describes: 0, rest: 1, bulk: 0, files: 0 } } },
      { type: 'log', ts: ts(1), level: 'info', msg: 'Bulk job InProgress after 1m 0s.', object: 'Contact' },
      { type: 'log', ts: ts(2), level: 'warn', msg: 'HTTP 503 SERVER_UNAVAILABLE on GET query; retry 1 of 6 in 0.5s.', object: 'Account' },
      { type: 'api', used: 41_200, max: 100_000, floorPct: 20 },
    ]);
    render(<ProgressStep run={run} model={m} busy={false} error={null} onPause={noop} onResume={noop} onReport={noop} />);
    const log = screen.getByRole('list', { name: 'Run log' });
    expect(within(log).getByText(/Bulk job InProgress/)).toBeTruthy();
    expect(within(log).getByText(/retry 1 of 6/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Info/ }));
    expect(within(log).queryByText(/Bulk job InProgress/)).toBeNull();
    expect(within(log).getByText(/retry 1 of 6/)).toBeTruthy();
    expect(screen.getByText('/home/u/.sf-exfil/logs/dev/run-1.log')).toBeTruthy();
    // API usage tile and the time since the last event.
    expect(screen.getByText('41%')).toBeTruthy();
    expect(screen.getByText(/41,200 of 100,000/)).toBeTruthy();
    expect(screen.getByText('10 s ago')).toBeTruthy();
  });

  it('flags a run that has been quiet for a minute', () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-22T01:02:30.000Z') });
    const m = model([
      { type: 'state', state: 'running' },
      { type: 'log', ts: ts(0), level: 'info', msg: 'Phase: export' },
    ]);
    render(<ProgressStep run={run} model={m} busy={false} error={null} onPause={noop} onResume={noop} onReport={noop} />);
    expect(screen.getByText('2 min 30 s ago')).toBeTruthy();
    expect(screen.getByText(/quiet for a while/)).toBeTruthy();
  });
});
