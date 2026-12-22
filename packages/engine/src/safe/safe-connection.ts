import { ApiError, ApiLimitError, type SalesforceErrorBody } from '../errors.js';
import { DEFAULT_RETRY, type RetryOptions, withRetry } from '../http/retry.js';
import { type ApiUsage, parseLimitInfo } from '../limits/limits.js';
import { checkRequest } from './allowlist.js';
import type { HttpRequest, Transport } from './types.js';
import { isSalesforceId } from '../util/sf-id.js';

export type QueryJobOperation = 'query' | 'queryAll';

export type QueryJobInfo = {
  id: string;
  operation: QueryJobOperation;
  object?: string;
  state: 'UploadComplete' | 'InProgress' | 'Aborted' | 'JobComplete' | 'Failed';
  numberRecordsProcessed?: number;
  errorMessage?: string;
  createdDate?: string;
  [k: string]: unknown;
};

/**
 * One HTTP attempt, reported to `onRequest` listeners for logging. Carries no headers, bodies or
 * query strings: `resource` is the path relative to the API version root, without `?…`.
 */
export type RequestEvent =
  | { kind: 'response'; method: string; resource: string; status?: number; error?: string; ms: number; attempt: number }
  | { kind: 'retry'; method: string; resource: string; error: string; attempt: number; retries: number; delayMs: number };

/** A short, secret-free description of a request failure: status and error code, or the network code. */
export function errorSummary(e: unknown): string {
  if (e instanceof ApiError) return `HTTP ${e.status}${e.errorCode ? ` ${e.errorCode}` : ''}`;
  const any = e as { code?: unknown; cause?: { code?: unknown }; name?: unknown } | undefined;
  const code = any?.code ?? any?.cause?.code;
  if (typeof code === 'string') return code;
  return typeof any?.name === 'string' ? any.name : 'Error';
}

export function resourceOf(path: string): string {
  const bare = path.split('?')[0] ?? path;
  return bare.replace(/^\/services\/data\/v\d+\.\d+\/?/, '') || bare;
}

export type CompositeBatchResult = { statusCode: number; result: unknown };

export type SafeConnectionOptions = {
  /** e.g. "62.0" */
  apiVersion: string;
  retry?: Partial<RetryOptions>;
};

/** Convert a non-2xx response into an ApiError (or ApiLimitError for exhausted daily limits). */
export async function toApiError(res: Response, path: string): Promise<Error> {
  let text = '';
  try {
    text = await res.text();
  } catch {
    // ignore unreadable bodies
  }
  let code: string | undefined;
  let message = text.slice(0, 500) || res.statusText;
  try {
    const parsed = JSON.parse(text) as SalesforceErrorBody | SalesforceErrorBody[];
    const first = Array.isArray(parsed) ? parsed[0] : parsed;
    if (first && typeof first === 'object') {
      code = first.errorCode;
      if (first.message) message = first.message;
    }
  } catch {
    // not JSON
  }
  const cleanPath = path.split('?')[0] ?? path;
  if (code === 'REQUEST_LIMIT_EXCEEDED' && /TotalRequests/i.test(message)) {
    return new ApiLimitError(`The org's daily API request limit is exhausted (${message}).`);
  }
  return new ApiError(res.status, code, message, cleanPath);
}

/**
 * The ONLY way the engine talks to Salesforce. Every request is checked against the read-only
 * allowlist before it is handed to the transport. The transport is held privately and never exposed.
 */
export class SafeConnection {
  readonly #transport: Transport;
  readonly #ownedJobs = new Set<string>();
  readonly #retry: RetryOptions;
  public readonly apiVersion: string;
  #requestCount = 0;
  #apiUsage: ApiUsage | undefined;
  readonly #usageListeners = new Set<(u: ApiUsage) => void>();
  readonly #requestListeners = new Set<(e: RequestEvent) => void>();

  public constructor(transport: Transport, opts: SafeConnectionOptions) {
    if (!/^\d{2,3}\.\d$/.test(opts.apiVersion)) throw new Error(`Invalid API version "${opts.apiVersion}"`);
    this.#transport = transport;
    this.apiVersion = opts.apiVersion;
    this.#retry = { ...DEFAULT_RETRY, ...opts.retry };
  }

  /** Number of HTTP requests actually sent (including retries). Used for API budget accounting. */
  public get requestCount(): number {
    return this.#requestCount;
  }

  /** Latest org-wide daily API usage reported by Salesforce in the `Sforce-Limit-Info` header. */
  public get apiUsage(): ApiUsage | undefined {
    return this.#apiUsage;
  }

  /** Subscribe to API-usage updates (used by the safety floor). Returns an unsubscribe function. */
  public onApiUsage(fn: (u: ApiUsage) => void): () => void {
    this.#usageListeners.add(fn);
    return () => this.#usageListeners.delete(fn);
  }

  /** Subscribe to every HTTP attempt and scheduled retry (for logging). Returns an unsubscribe function. */
  public onRequest(fn: (e: RequestEvent) => void): () => void {
    this.#requestListeners.add(fn);
    return () => this.#requestListeners.delete(fn);
  }

  #report(e: RequestEvent): void {
    for (const fn of this.#requestListeners) {
      try {
        fn(e);
      } catch {
        // A listener must never break a request.
      }
    }
  }

  /** Build `/services/data/vXX.X/<rel>`. */
  public dataPath(rel: string): string {
    return `/services/data/v${this.apiVersion}/${rel.replace(/^\/+/, '')}`;
  }

  /** Query-job IDs created by this connection (the only jobs it may abort or delete). */
  public get ownedJobIds(): ReadonlySet<string> {
    return this.#ownedJobs;
  }

  /**
   * Send a request after allowlist validation, retrying transient failures. Resolves only for 2xx;
   * otherwise rejects with ApiError / ApiLimitError. The caller owns the response body.
   */
  public async request(req: HttpRequest, retry?: Partial<RetryOptions>): Promise<Response> {
    checkRequest(req, this.#ownedJobs);
    const base: RetryOptions = { ...this.#retry, ...retry, signal: req.signal ?? retry?.signal };
    const resource = resourceOf(req.path);
    const opts: RetryOptions = {
      ...base,
      onRetry: (info) => {
        base.onRetry?.(info);
        this.#report({
          kind: 'retry',
          method: req.method,
          resource,
          error: errorSummary(info.error),
          attempt: info.attempt,
          retries: base.retries,
          delayMs: info.delayMs,
        });
      },
    };
    return withRetry(async (attempt) => {
      this.#requestCount++;
      const t0 = performance.now();
      const took = () => Math.round(performance.now() - t0);
      let res: Response;
      try {
        res = await this.#transport.request(req);
      } catch (e) {
        this.#report({ kind: 'response', method: req.method, resource, error: errorSummary(e), ms: took(), attempt });
        throw e;
      }
      this.#report({ kind: 'response', method: req.method, resource, status: res.status, ms: took(), attempt });
      const usage = parseLimitInfo(res.headers.get('sforce-limit-info'));
      if (usage) {
        this.#apiUsage = usage;
        for (const fn of this.#usageListeners) fn(usage);
      }
      if (!res.ok) throw await toApiError(res, req.path);
      return res;
    }, opts);
  }

  public async getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
    const res = await this.request({ method: 'GET', path, headers: { Accept: 'application/json' }, signal });
    return (await res.json()) as T;
  }

  /** GET `/services/data/vXX.X/<rel>` and parse JSON. */
  public async getData<T>(rel: string, signal?: AbortSignal): Promise<T> {
    return this.getJson<T>(this.dataPath(rel), signal);
  }

  /** Run up to 25 GETs in one API call. Paths may be full or relative to `/services/data/vXX.X/`. */
  public async compositeBatchGet(paths: string[], signal?: AbortSignal): Promise<CompositeBatchResult[]> {
    const batchRequests = paths.map((p) => ({
      method: 'GET',
      url: p.startsWith('/') ? p : this.dataPath(p),
    }));
    const res = await this.request({
      method: 'POST',
      path: this.dataPath('composite/batch'),
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ batchRequests, haltOnError: false }),
      signal,
    });
    const json = (await res.json()) as { results: CompositeBatchResult[] };
    return json.results;
  }

  /** Create a Bulk 2.0 query job. Its ID is recorded so this connection may later abort/delete it. */
  public async createQueryJob(
    operation: QueryJobOperation,
    query: string,
    signal?: AbortSignal,
  ): Promise<QueryJobInfo> {
    const res = await this.request(
      {
        method: 'POST',
        path: this.dataPath('jobs/query'),
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ operation, query, contentType: 'CSV', columnDelimiter: 'COMMA', lineEnding: 'LF' }),
        signal,
      },
      // A retried POST could create an orphan job; keep retries low for job creation.
      { retries: 2 },
    );
    const job = (await res.json()) as QueryJobInfo;
    this.#ownedJobs.add(job.id);
    return job;
  }

  /** Re-adopt a job created by an earlier (interrupted) run of the same export, recorded in the journal. */
  public adoptQueryJob(id: string): void {
    if (!isSalesforceId(id)) throw new Error('Invalid job id');
    this.#ownedJobs.add(id);
  }

  public async getQueryJob(id: string, signal?: AbortSignal): Promise<QueryJobInfo> {
    return this.getData<QueryJobInfo>(`jobs/query/${encodeURIComponent(id)}`, signal);
  }

  public async abortQueryJob(id: string): Promise<void> {
    await this.request({
      method: 'PATCH',
      path: this.dataPath(`jobs/query/${id}`),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ state: 'Aborted' }),
    });
  }

  public async deleteQueryJob(id: string): Promise<void> {
    await this.request({ method: 'DELETE', path: this.dataPath(`jobs/query/${id}`) });
    this.#ownedJobs.delete(id);
  }
}
