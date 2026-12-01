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
});
