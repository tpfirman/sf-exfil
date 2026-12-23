import { describe, expect, it } from 'vitest';
import { cutoffProblem, resolveCutoff, soqlDateTime } from './cutoff.js';

const NOW = new Date('2026-03-31T10:20:30.456Z');

describe('resolveCutoff', () => {
  it('reads fixed dates as UTC midnight, and full timestamps as given', () => {
    expect(resolveCutoff('2024-01-01', NOW)).toEqual({ at: new Date('2024-01-01T00:00:00Z'), source: 'fixed' });
    expect(resolveCutoff('2024-01-01T08:30:00Z', NOW).at.toISOString()).toBe('2024-01-01T08:30:00.000Z');
  });

  it('counts periods back from now in UTC calendar units', () => {
    expect(resolveCutoff('1d', NOW)).toEqual({ at: new Date('2026-03-30T10:20:30.456Z'), source: 'relative' });
    expect(resolveCutoff('365d', NOW).at.toISOString()).toBe('2025-03-31T10:20:30.456Z');
    // 31 March minus one month is the end of February.
    expect(resolveCutoff('1m', NOW).at.toISOString()).toBe('2026-02-28T10:20:30.456Z');
    expect(resolveCutoff('25m', NOW).at.toISOString()).toBe('2024-02-29T10:20:30.456Z');
    expect(resolveCutoff('2y', NOW).at.toISOString()).toBe('2024-03-31T10:20:30.456Z');
  });

  it('refuses bad, impossible and future values', () => {
    for (const bad of ['', 'yesterday', '2024-1-1', '2024-02-31', '0d', '10w', "2024-01-01' OR Id != null", '2024-01-01T00:00:00']) {
      expect(cutoffProblem(bad, NOW), bad).toBeDefined();
    }
    expect(cutoffProblem('2026-04-01', NOW)).toMatch(/future/);
  });

  it('formats a SOQL datetime literal', () => {
    expect(soqlDateTime(new Date('2024-01-01T00:00:00.000Z'))).toBe('2024-01-01T00:00:00Z');
  });
});
