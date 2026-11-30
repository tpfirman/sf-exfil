import { ApiError, ApiLimitError, AuthError, CancelledError, WriteBlockedError } from '../errors.js';

export type RetryOptions = {
  /** Maximum number of retries after the first attempt. */
  retries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  signal?: AbortSignal;
  onRetry?: (info: { attempt: number; delayMs: number; error: unknown }) => void;
};

export const DEFAULT_RETRY: RetryOptions = { retries: 6, baseDelayMs: 500, maxDelayMs: 60_000 };

const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const RETRYABLE_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENETUNREACH',
  'ECONNABORTED',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

function errorCode(e: unknown): string | undefined {
  const any = e as { code?: unknown; cause?: { code?: unknown } } | undefined;
  const code = any?.code ?? any?.cause?.code;
  return typeof code === 'string' ? code : undefined;
}

/** Decide whether an error is transient and worth retrying. */
export function isRetryable(e: unknown): boolean {
  if (e instanceof WriteBlockedError || e instanceof AuthError || e instanceof ApiLimitError) return false;
  if (e instanceof CancelledError) return false;
  if (e instanceof ApiError) {
    if (RETRYABLE_STATUS.has(e.status)) return true;
    // Concurrency limits (e.g. ConcurrentPerOrgLongTxn) are transient. Daily limits are mapped to ApiLimitError.
    return e.errorCode === 'REQUEST_LIMIT_EXCEEDED' || e.errorCode === 'SERVER_UNAVAILABLE';
  }
  if (e instanceof Error && e.name === 'AbortError') return false;
  if (e instanceof Error && e.name === 'TimeoutError') return true;
  const code = errorCode(e);
  if (code && RETRYABLE_CODES.has(code)) return true;
  // undici reports network failures as `TypeError: fetch failed` with the real cause attached.
  return e instanceof TypeError && e.message === 'fetch failed';
}

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new CancelledError());
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new CancelledError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Run `fn`, retrying transient failures with exponential backoff and full jitter. */
export async function withRetry<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions = DEFAULT_RETRY): Promise<T> {
  const sleep = opts.sleep ?? defaultSleep;
  const random = opts.random ?? Math.random;
  for (let attempt = 0; ; attempt++) {
    if (opts.signal?.aborted) throw new CancelledError();
    try {
      return await fn(attempt);
    } catch (e) {
      if (attempt >= opts.retries || !isRetryable(e)) throw e;
      const cap = Math.min(opts.maxDelayMs, opts.baseDelayMs * 2 ** attempt);
      const delayMs = Math.round(random() * cap);
      opts.onRetry?.({ attempt: attempt + 1, delayMs, error: e });
      await sleep(delayMs, opts.signal);
    }
  }
}
