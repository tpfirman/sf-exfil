import { parse } from 'csv-parse';
import { Readable, pipeline } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { ApiError, CancelledError, SfExfilError } from '../errors.js';
import { defaultSleep, isRetryable } from '../http/retry.js';
import type { QueryJobInfo, QueryJobOperation, SafeConnection } from '../safe/safe-connection.js';
import type { Cell, SourceItem } from './source.js';

export class BulkJobFailedError extends SfExfilError {}
/** The job (or its results) no longer exist — results are kept for 7 days. Re-run the object. */
export class BulkJobExpiredError extends SfExfilError {}

export type BulkReadOptions = {
  soql: string;
  includeDeleted?: boolean;
  /** Resume an existing job (from the journal) at this locator. */
  resume?: { jobId: string; locator: string | null };
  /** Rows per results page. Each page is buffered in memory so it can be retried atomically. */
  maxRecords?: number;
  signal?: AbortSignal;
  /** Called once the job id is known so the journal can record it before results are read. */
  onJob?: (job: QueryJobInfo) => void | Promise<void>;
  /** Poll timing (ms). */
  poll?: { initialMs?: number; maxMs?: number; factor?: number };
  /** Retries for a results page whose body stream fails mid-way. */
  pageRetries?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Called after every status poll that finds the job still running, with the time spent waiting so far. */
  onPoll?: (job: QueryJobInfo, waitedMs: number) => void;
  /** Called before a results page is fetched again after its body stream failed. */
  onPageRetry?: (info: { attempt: number; delayMs: number; error: unknown }) => void;
  /** Delete the job after the last page has been read (frees org storage). Default true. */
  deleteWhenDone?: boolean;
};

/** Poll a query job until it is JobComplete. */
export async function waitForJob(
  conn: SafeConnection,
  jobId: string,
  opts: Pick<BulkReadOptions, 'signal' | 'poll' | 'sleep' | 'onPoll'> = {},
): Promise<QueryJobInfo> {
  const sleep = opts.sleep ?? defaultSleep;
  let delay = opts.poll?.initialMs ?? 1000;
  const maxMs = opts.poll?.maxMs ?? 20_000;
  const factor = opts.poll?.factor ?? 1.5;
  let waited = 0;
  for (;;) {
    if (opts.signal?.aborted) throw new CancelledError();
    let job: QueryJobInfo;
    try {
      job = await conn.getQueryJob(jobId, opts.signal);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) throw new BulkJobExpiredError(`Bulk job ${jobId} no longer exists`);
      throw e;
    }
    if (job.state === 'JobComplete') return job;
    if (job.state === 'Failed' || job.state === 'Aborted') {
      throw new BulkJobFailedError(`Bulk query job ${job.state.toLowerCase()}: ${job.errorMessage ?? 'no message'}`);
    }
    opts.onPoll?.(job, waited);
    await sleep(delay, opts.signal);
    waited += delay;
    delay = Math.min(maxMs, Math.round(delay * factor));
  }
}

type ParsedPage = { header: string[]; rows: Cell[][]; nextLocator: string | null };

async function fetchPage(
  conn: SafeConnection,
  jobId: string,
  locator: string | null,
  maxRecords: number,
  signal?: AbortSignal,
): Promise<ParsedPage> {
  const params = new URLSearchParams({ maxRecords: String(maxRecords) });
  if (locator) params.set('locator', locator);
  let res: Response;
  try {
    res = await conn.request({
      method: 'GET',
      path: conn.dataPath(`jobs/query/${encodeURIComponent(jobId)}/results?${params.toString()}`),
      headers: { Accept: 'text/csv' },
      signal,
    });
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) throw new BulkJobExpiredError(`Bulk job ${jobId} results expired`);
    throw e;
  }
  const loc = res.headers.get('sforce-locator');
  const nextLocator = loc && loc !== 'null' ? loc : null;
  if (!res.body) return { header: [], rows: [], nextLocator };

  const parser = parse({ bom: true, relax_column_count: false });
  // pipeline (not .pipe) so a broken body stream destroys the parser and the loop below rejects.
  pipeline(Readable.fromWeb(res.body as unknown as WebReadableStream<Uint8Array>), parser, () => {});
  let header: string[] | undefined;
  const rows: Cell[][] = [];
  for await (const rec of parser as AsyncIterable<string[]>) {
    if (!header) {
      header = rec;
      continue;
    }
    rows.push(rec.map((v) => (v === '' ? null : v)));
  }
  return { header: header ?? [], rows, nextLocator };
}

/**
 * Read a SOQL query through Bulk API 2.0. Creates (or resumes) a query job, waits for it, then
 * streams result pages using `Sforce-Locator`. Each page is yielded whole with a checkpoint
 * holding the locator of the next page.
 */
export async function* readBulk(conn: SafeConnection, o: BulkReadOptions): AsyncGenerator<SourceItem> {
  const maxRecords = o.maxRecords ?? 25_000;
  const sleep = o.sleep ?? defaultSleep;
  const pageRetries = o.pageRetries ?? 3;
  const operation: QueryJobOperation = o.includeDeleted ? 'queryAll' : 'query';

  let jobId: string;
  let locator: string | null;
  if (o.resume) {
    conn.adoptQueryJob(o.resume.jobId);
    jobId = o.resume.jobId;
    locator = o.resume.locator;
  } else {
    const job = await conn.createQueryJob(operation, o.soql, o.signal);
    jobId = job.id;
    locator = null;
    await o.onJob?.(job);
  }

  await waitForJob(conn, jobId, o);

  let first = true;
  for (;;) {
    let page: ParsedPage | undefined;
    for (let attempt = 0; !page; attempt++) {
      try {
        page = await fetchPage(conn, jobId, locator, maxRecords, o.signal);
      } catch (e) {
        // conn.request already retried failures before headers; this covers body-stream failures.
        if (attempt >= pageRetries || !(isRetryable(e) || isStreamError(e))) throw e;
        const delayMs = 1000 * 2 ** attempt;
        o.onPageRetry?.({ attempt: attempt + 1, delayMs, error: e });
        await sleep(delayMs, o.signal);
      }
    }
    const done = page.nextLocator === null;
    if (page.rows.length > 0 || first || done) {
      yield {
        batch: { columns: page.header, rows: page.rows },
        checkpoint: { kind: 'bulk', jobId, nextLocator: page.nextLocator },
        done,
      };
    }
    first = false;
    if (done) break;
    locator = page.nextLocator;
  }

  if (o.deleteWhenDone !== false) {
    await conn.deleteQueryJob(jobId).catch(() => {
      // Best effort: Salesforce deletes jobs after 7 days anyway.
    });
  }
}

function isStreamError(e: unknown): boolean {
  const code = (e as { code?: string } | undefined)?.code;
  return (
    code === 'ERR_STREAM_PREMATURE_CLOSE' ||
    code === 'ECONNRESET' ||
    code === 'UND_ERR_SOCKET' ||
    (e instanceof Error && /terminated|premature|aborted/i.test(e.message) && e.name !== 'AbortError')
  );
}
