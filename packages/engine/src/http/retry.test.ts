import { describe, expect, it, vi } from 'vitest';
import { ApiError, ApiLimitError, AuthError, CancelledError, WriteBlockedError } from '../errors.js';
import { isRetryable, withRetry } from './retry.js';

describe('isRetryable', () => {
  it.each([
    [new ApiError(503, undefined, 'x', '/'), true],
    [new ApiError(500, undefined, 'x', '/'), true],
    [new ApiError(429, undefined, 'x', '/'), true],
    [new ApiError(403, 'REQUEST_LIMIT_EXCEEDED', 'ConcurrentPerOrgLongTxn Limit exceeded', '/'), true],
    [new ApiError(400, 'MALFORMED_QUERY', 'x', '/'), false],
    [new ApiError(404, 'NOT_FOUND', 'x', '/'), false],
    [new ApiLimitError('daily'), false],
    [new AuthError('x'), false],
    [new WriteBlockedError('POST', '/x', 'no'), false],
    [new CancelledError(), false],
    [Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }), true],
    [Object.assign(new Error('socket'), { code: 'UND_ERR_SOCKET' }), true],
    [new DOMException('t', 'TimeoutError'), true],
    [new DOMException('a', 'AbortError'), false],
    [new Error('boom'), false],
  ])('%s -> %s', (err, expected) => expect(isRetryable(err)).toBe(expected));
});

describe('withRetry', () => {
  it('uses exponential backoff with full jitter capped at maxDelay', async () => {
    const delays: number[] = [];
    const fn = vi.fn(async () => {
      throw new ApiError(503, undefined, 'x', '/');
    });
    await expect(
      withRetry(fn, {
        retries: 5,
        baseDelayMs: 100,
        maxDelayMs: 1000,
        random: () => 1,
        sleep: async (ms) => void delays.push(ms),
      }),
    ).rejects.toBeInstanceOf(ApiError);
    expect(fn).toHaveBeenCalledTimes(6);
    expect(delays).toEqual([100, 200, 400, 800, 1000]);
  });

  it('does not retry fatal errors', async () => {
    const fn = vi.fn(async () => {
      throw new AuthError('x');
    });
    await expect(withRetry(fn, { retries: 5, baseDelayMs: 1, maxDelayMs: 1 })).rejects.toBeInstanceOf(AuthError);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('stops when the signal is aborted during backoff', async () => {
    const ac = new AbortController();
    const p = withRetry(
      async () => {
        throw new ApiError(503, undefined, 'x', '/');
      },
      { retries: 5, baseDelayMs: 10_000, maxDelayMs: 10_000, random: () => 1, signal: ac.signal },
    );
    setTimeout(() => ac.abort(), 10);
    await expect(p).rejects.toBeInstanceOf(CancelledError);
  });
});
