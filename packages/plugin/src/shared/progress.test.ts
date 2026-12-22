import { describe, expect, it } from 'vitest';
import { createProgressRenderer } from './progress.js';

describe('progress renderer', () => {
  it('renders plan, object and pause events', () => {
    const lines: string[] = [];
    const warns: string[] = [];
    const r = createProgressRenderer({ log: (s) => lines.push(s), warn: (s) => warns.push(s) });
    r({ type: 'plan', objects: 3, estimatedRecords: 1_234_567, resumed: false, budget: { apiCalls: 120, withOverhead: 150, bulkJobs: 1, pctOfRemaining: 0.5, breakdown: { describes: 1, rest: 1, bulk: 1, files: 0 } } });
    r({ type: 'object', object: 'Account', status: 'done', api: 'bulk', rows: 1_000_000 });
    r({ type: 'progress', object: 'Contact', rows: 50 });
    r({ type: 'progress', object: 'Contact', rows: 150_000, expected: 200_000 });
    r({ type: 'paused', reason: 'Cancelled' });
    expect(lines[0]).toBe("Exporting 3 objects (~1,234,567 records). Estimated API calls: ~120 (<1% of today's remaining), Bulk jobs: 1.");
    expect(lines[1]).toBe('  done    Account [bulk] 1,000,000 rows');
    expect(lines).toContain('          Contact: 150,000 / 200,000 rows');
    expect(lines.join('\n')).not.toContain('Contact: 50 rows');
    expect(warns[0]).toMatch(/Re-run the same command to resume/);
  });

  it('prints log lines that add something, and the log path', () => {
    const lines: string[] = [];
    const warns: string[] = [];
    const r = createProgressRenderer({ log: (s) => lines.push(s), warn: (s) => warns.push(s) });
    const ts = '2026-12-22T00:00:00.000Z';
    r({ type: 'plan', objects: 1, estimatedRecords: 1, resumed: false, logFile: '/tmp/x/run.log', budget: { apiCalls: 1, withOverhead: 2, bulkJobs: 0, breakdown: { describes: 0, rest: 1, bulk: 0, files: 0 } } });
    r({ type: 'log', ts, level: 'warn', msg: 'HTTP 503 on GET query; retry 1 of 6 in 0.5s.', object: 'Account' });
    r({ type: 'log', ts, level: 'warn', msg: 'already shown as a warning', restates: true });
    r({ type: 'log', ts, level: 'info', msg: 'Bulk job InProgress after 1m 0s.', object: 'Contact' });
    r({ type: 'api', used: 10, max: 100, floorPct: 20 });
    expect(lines[0]).toBe('Log: /tmp/x/run.log');
    expect(warns).toEqual(['[Account] HTTP 503 on GET query; retry 1 of 6 in 0.5s.']);
    expect(lines).toContain('  · [Contact] Bulk job InProgress after 1m 0s.');
  });
});
