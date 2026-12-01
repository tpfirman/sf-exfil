import { describe, expect, it } from 'vitest';
import { SafeConnection } from '../safe/safe-connection.js';
import { FakeTransport, NO_WAIT, json } from '../test/fake-transport.js';
import { SafetyFloor, parseLimitInfo, remainingPct } from './limits.js';

describe('limits', () => {
  it('parses Sforce-Limit-Info', () => {
    expect(parseLimitInfo('api-usage=18/15000')).toEqual({ used: 18, max: 15000 });
    expect(parseLimitInfo('per-app-api-usage=1/2(appName=x), api-usage=5/10')).toEqual({ used: 5, max: 10 });
    expect(parseLimitInfo(null)).toBeUndefined();
  });

  it('computes remaining percentage', () => {
    expect(remainingPct({ Max: 200, Remaining: 50 })).toBe(25);
    expect(remainingPct(undefined)).toBeUndefined();
  });

  it('safety floor breaches below the threshold', () => {
    const s = new SafetyFloor(20);
    expect(s.breached).toBe(false);
    s.update({ used: 70, max: 100 });
    expect(s.breached).toBe(false);
    s.update({ used: 81, max: 100 });
    expect(s.breached).toBe(true);
    s.updateFromLimits({ DailyApiRequests: { Max: 100, Remaining: 50 } });
    expect(s.remainingPct).toBe(50);
  });

  it('headroom is the measured allowance left above the floor, unknown until read', () => {
    const s = new SafetyFloor(20);
    expect(s.headroom).toBeUndefined();
    s.update({ used: 1_000, max: 15_000 });
    expect(s.headroom).toBe(11_000); // 14,000 left minus a 3,000 reserve
    s.update({ used: 12_500, max: 15_000 });
    expect(s.headroom).toBe(0);
    s.update({ used: 1_000, max: 250_000 }); // same org later with an add-on pack: follow the measured max
    expect(s.headroom).toBe(199_000);
  });

  it('SafeConnection reports usage from response headers', async () => {
    const t = new FakeTransport();
    t.on('GET', /limits/, () => json({}, 200, { 'Sforce-Limit-Info': 'api-usage=42/100' }));
    const c = new SafeConnection(t, { apiVersion: '62.0', retry: NO_WAIT });
    const seen: number[] = [];
    c.onApiUsage((u) => seen.push(u.used));
    await c.getData('limits');
    expect(c.apiUsage).toEqual({ used: 42, max: 100 });
    expect(seen).toEqual([42]);
  });
});
