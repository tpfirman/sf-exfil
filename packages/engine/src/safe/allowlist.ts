import { WriteBlockedError } from '../errors.js';
import type { HttpRequest } from './types.js';

/**
 * The read-only allowlist. Every request is checked here BEFORE it reaches the transport.
 *
 * Allowed:
 *  - GET/HEAD (no body) on an explicit list of read resources under /services/data/vXX.X:
 *    the version roots, sobjects (describe, records, blobs), query, queryAll, limits, jobs/query.
 *    Anything else (tooling — whose GET executeAnonymous runs Apex —, connect, actions, apexrest, …)
 *    is blocked until it is deliberately added here with tests.
 *  - POST /services/data/vXX.X/jobs/query           — create a Bulk 2.0 *query* job (SELECT only)
 *  - POST /services/data/vXX.X/composite/batch      — only if every sub-request is an allowed GET
 *  - PATCH /services/data/vXX.X/jobs/query/{id}     — only {"state":"Aborted"} on a job this run created
 *  - DELETE /services/data/vXX.X/jobs/query/{id}    — only on a job this run created
 *
 * SOQL in `q=` parameters and query-job bodies may not use clauses that write metadata (UPDATE
 * VIEWSTAT / TRACKING, FOR VIEW / REFERENCE / UPDATE).
 *
 * Everything else throws WriteBlockedError. Method-override tricks (`_HttpMethod` query parameter,
 * `X-HTTP-Method-Override` style headers), absolute URLs, path traversal and encoded separators are
 * rejected outright. Paths outside /services/data (e.g. /services/apexrest, whose GET handlers can
 * run arbitrary Apex) are rejected.
 */

const VERSION = String.raw`v\d{2,3}\.\d`;
const DATA_ROOT = new RegExp(String.raw`^/services/data(?:/${VERSION}(?:/.*)?)?/?$`);
const GET_RESOURCES = new RegExp(
  String.raw`^/services/data(?:/|/${VERSION}/?|/${VERSION}/(?:sobjects|query|queryAll|limits|jobs/query)(?:/.*)?)?$`,
);
const QUERY_JOBS = new RegExp(String.raw`^/services/data/${VERSION}/jobs/query/?$`);
const QUERY_JOB = new RegExp(String.raw`^/services/data/${VERSION}/jobs/query/([A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?)/?$`);
const COMPOSITE_BATCH = new RegExp(String.raw`^/services/data/${VERSION}/composite/batch/?$`);

const OVERRIDE_HEADERS = new Set(['x-http-method-override', 'x-http-method', 'x-method-override']);
const QUERY_JOB_KEYS = new Set(['operation', 'query', 'contentType', 'columnDelimiter', 'lineEnding']);
const MAX_BATCH = 25;
/**
 * SOQL can't change records, but these clauses write metadata: view statistics, Knowledge tracking,
 * "last viewed"/"last referenced" dates, and record locks. The engine never generates them.
 */
const METADATA_CLAUSE = /\b(?:UPDATE\s+(?:VIEWSTAT|TRACKING)|FOR\s+(?:VIEW|REFERENCE|UPDATE))\b/i;
const ORIGIN = 'https://allowlist.invalid';

export type ParsedPath = { pathname: string; params: URLSearchParams };

function block(req: Pick<HttpRequest, 'method' | 'path'>, reason: string): never {
  throw new WriteBlockedError(req.method, req.path.split('?')[0] ?? req.path, reason);
}

/** Parse and normalise an instance-relative path, rejecting anything ambiguous. */
export function parsePath(req: Pick<HttpRequest, 'method' | 'path'>): ParsedPath {
  const raw = req.path;
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.startsWith('//')) {
    block(req, 'path must be instance-relative');
  }
  const rawPath = raw.split(/[?#]/, 1)[0] ?? '';
  if (/[\\\s]/.test(rawPath) || /\/\//.test(rawPath) || /(^|\/)\.\.?(\/|$)/.test(rawPath)) {
    block(req, 'path contains traversal or ambiguous separators');
  }
  if (/%(2e|2f|5c|00)/i.test(rawPath)) block(req, 'path contains encoded separators');
  if (raw.includes('#')) block(req, 'fragments are not allowed');

  let url: URL;
  try {
    url = new URL(raw, ORIGIN);
  } catch {
    block(req, 'unparseable path');
  }
  if (url.origin !== ORIGIN) block(req, 'absolute URLs are not allowed');
  if (url.pathname !== rawPath) block(req, 'path is not in normal form');

  for (const key of url.searchParams.keys()) {
    if (key.toLowerCase() === '_httpmethod') block(req, 'method override parameter');
  }
  return { pathname: url.pathname, params: url.searchParams };
}

function parseJsonObject(req: HttpRequest): Record<string, unknown> {
  if (typeof req.body !== 'string') block(req, 'missing JSON body');
  let parsed: unknown;
  try {
    parsed = JSON.parse(req.body);
  } catch {
    block(req, 'body is not valid JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) block(req, 'body must be a JSON object');
  return parsed as Record<string, unknown>;
}

/** Blocks SOQL clauses that write metadata. String literals are ignored, so `Name = 'for view'` passes. */
function checkSoql(req: Pick<HttpRequest, 'method' | 'path'>, soql: string): void {
  const outsideLiterals = soql.replace(/'(?:[^'\\]|\\.)*'/g, "''");
  if (METADATA_CLAUSE.test(outsideLiterals)) block(req, 'SOQL clause that writes metadata');
}

function checkGetPath(req: HttpRequest): void {
  const { pathname, params } = parsePath(req);
  if (!GET_RESOURCES.test(pathname)) block(req, 'resource is not on the read allowlist');
  for (const q of params.getAll('q')) checkSoql(req, q);
}

function checkQueryJobCreate(req: HttpRequest): void {
  const body = parseJsonObject(req);
  for (const k of Object.keys(body)) if (!QUERY_JOB_KEYS.has(k)) block(req, `unexpected field "${k}" in query job`);
  if (body['operation'] !== 'query' && body['operation'] !== 'queryAll') block(req, 'only query/queryAll jobs');
  const q = body['query'];
  if (typeof q !== 'string' || !/^\s*select\s/i.test(q)) block(req, 'query job must be a SELECT');
  checkSoql(req, q);
}

function checkCompositeBatch(req: HttpRequest): void {
  const body = parseJsonObject(req);
  for (const k of Object.keys(body)) {
    if (k !== 'batchRequests' && k !== 'haltOnError') block(req, `unexpected field "${k}" in composite batch`);
  }
  const subs = body['batchRequests'];
  if (!Array.isArray(subs) || subs.length === 0 || subs.length > MAX_BATCH) {
    block(req, `batchRequests must have 1-${MAX_BATCH} entries`);
  }
  for (const sub of subs as unknown[]) {
    if (sub === null || typeof sub !== 'object' || Array.isArray(sub)) block(req, 'invalid sub-request');
    const s = sub as Record<string, unknown>;
    for (const k of Object.keys(s)) if (k !== 'method' && k !== 'url') block(req, `sub-request field "${k}" not allowed`);
    if (s['method'] !== 'GET') block(req, 'composite sub-requests must be GET');
    if (typeof s['url'] !== 'string') block(req, 'sub-request url missing');
    const url = s['url'].startsWith('/') ? s['url'] : `/services/data/${s['url']}`;
    checkGetPath({ method: 'GET', path: url });
  }
}

function checkOwnedJob(req: HttpRequest, pathname: string, owned: ReadonlySet<string>): void {
  const m = QUERY_JOB.exec(pathname);
  if (!m) block(req, 'only query jobs may be modified');
  const id = m[1] as string;
  if (!owned.has(id)) block(req, 'job was not created by this run');
}

/** Throws WriteBlockedError unless the request is on the read-only allowlist. */
export function checkRequest(req: HttpRequest, ownedJobIds: ReadonlySet<string>): void {
  const method = String(req.method);
  if (method !== method.toUpperCase()) block(req, 'method must be upper case');

  for (const h of Object.keys(req.headers ?? {})) {
    if (OVERRIDE_HEADERS.has(h.toLowerCase())) block(req, 'method override header');
  }

  const { pathname } = parsePath(req);
  if (!DATA_ROOT.test(pathname)) block(req, 'only /services/data paths are allowed');

  switch (req.method) {
    case 'GET':
    case 'HEAD':
      if (req.body !== undefined && req.body !== '') block(req, 'GET must not have a body');
      return checkGetPath(req);
    case 'POST':
      if (QUERY_JOBS.test(pathname)) return checkQueryJobCreate(req);
      if (COMPOSITE_BATCH.test(pathname)) return checkCompositeBatch(req);
      return block(req, 'POST is only allowed to create query jobs or GET-only composite batches');
    case 'PATCH': {
      checkOwnedJob(req, pathname, ownedJobIds);
      const body = parseJsonObject(req);
      if (Object.keys(body).length !== 1 || body['state'] !== 'Aborted') block(req, 'only {"state":"Aborted"}');
      return;
    }
    case 'DELETE':
      checkOwnedJob(req, pathname, ownedJobIds);
      if (req.body !== undefined && req.body !== '') block(req, 'DELETE must not have a body');
      return;
    default:
      return block(req, 'method not allowed');
  }
}
