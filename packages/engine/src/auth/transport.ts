import { AuthError } from '../errors.js';
import type { HttpRequest, Transport } from '../safe/types.js';

export type AuthState = { accessToken: string; instanceUrl: string };

export interface AuthSource {
  current(): AuthState;
  /** Obtain a fresh access token (the sf CLI's refresh token flow). */
  refresh(): Promise<void>;
}

export type FetchTransportOptions = {
  fetch?: typeof globalThis.fetch;
  /** Abort if response headers have not arrived in this many ms (body streaming is not limited). */
  headersTimeoutMs?: number;
};

/**
 * Streaming HTTP transport using the access token from the sf CLI. On a 401 it refreshes once
 * (single-flight across concurrent requests) and replays the request.
 *
 * The token is only ever placed in the Authorization header; it is never logged or put in errors.
 */
export class FetchTransport implements Transport {
  readonly #auth: AuthSource;
  readonly #fetch: typeof globalThis.fetch;
  readonly #headersTimeoutMs: number;
  #refreshing: Promise<void> | undefined;

  public constructor(auth: AuthSource, opts: FetchTransportOptions = {}) {
    this.#auth = auth;
    this.#fetch = opts.fetch ?? globalThis.fetch;
    this.#headersTimeoutMs = opts.headersTimeoutMs ?? 5 * 60_000;
  }

  async #send(req: HttpRequest, token: string, instanceUrl: string): Promise<Response> {
    const timeout = AbortSignal.timeout(this.#headersTimeoutMs);
    const signal = req.signal ? AbortSignal.any([req.signal, timeout]) : timeout;
    return this.#fetch(new URL(req.path, instanceUrl), {
      method: req.method,
      headers: {
        ...req.headers,
        Authorization: `Bearer ${token}`,
        'Sforce-Call-Options': 'client=sf-exfil',
      },
      body: req.body,
      signal,
      // Never follow redirects: a redirect could carry the bearer token to another host.
      redirect: 'error',
    });
  }

  async #refresh(): Promise<void> {
    this.#refreshing ??= this.#auth.refresh().finally(() => {
      this.#refreshing = undefined;
    });
    try {
      await this.#refreshing;
    } catch (e) {
      throw new AuthError(`The sf CLI session expired and could not be refreshed (${(e as Error).name}).`);
    }
  }

  public async request(req: HttpRequest): Promise<Response> {
    const before = this.#auth.current();
    const res = await this.#send(req, before.accessToken, before.instanceUrl);
    if (res.status !== 401) return res;
    await res.body?.cancel();

    // Another request may already have refreshed the token; only refresh if it is unchanged.
    if (this.#auth.current().accessToken === before.accessToken) await this.#refresh();
    const after = this.#auth.current();
    const retry = await this.#send(req, after.accessToken, after.instanceUrl);
    if (retry.status === 401) {
      await retry.body?.cancel();
      throw new AuthError('Salesforce rejected the sf CLI session (HTTP 401).');
    }
    return retry;
  }
}
