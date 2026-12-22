import { describe, expect, it } from 'vitest';
import { createLogger, type LogRecord } from '../log/logger.js';
import { Activity, duration, heartbeatTick } from './activity.js';

describe('heartbeat', () => {
  it('speaks up only after a quiet spell, saying what each object is doing', () => {
    let t = 0;
    const lines: LogRecord[] = [];
    const log = createLogger([{ level: 'info', write: (r) => lines.push(r) }], () => new Date(t));
    const activity = new Activity(() => t);
    activity.set('Account', 'Bulk job InProgress');
    activity.set('Contact', 'waiting 18.0s to retry after HTTP 503');
    const opts = { log, activity, now: () => t, workers: 4 };
    t = 10_000;
    expect(heartbeatTick(opts)).toBe(false);
    t = 95_000;
    expect(heartbeatTick(opts)).toBe(true);
    expect(lines.at(-1)?.msg).toBe(
      'Still working: Account (Bulk job InProgress, 1m 35s), Contact (waiting 18.0s to retry after HTTP 503, 1m 35s); 2 idle worker(s).',
    );
    // The heartbeat itself counts as activity.
    expect(heartbeatTick(opts)).toBe(false);
  });

  it('formats durations', () => {
    expect(duration(4_400)).toBe('4s');
    expect(duration(130_000)).toBe('2m 10s');
    expect(duration(3_900_000)).toBe('1h 5m');
  });
});
