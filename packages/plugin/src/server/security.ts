import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest, onRequestHookHandler } from 'fastify';

/** A fresh random token: 32 bytes, URL-safe. */
export function newToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Constant-time comparison (for equal lengths; the length itself is not secret). */
export function sameToken(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export type TokenCheck = (token: string, req: FastifyRequest) => boolean;

export type SecurityOptions = {
  /** True if this bearer token may make this request. */
  isValid: TokenCheck;
  /** The port the server listens on (Host and Origin must name it). */
  port: () => number;
};

const UNAUTHORISED = 'Missing or invalid session token. Open the link printed by `sf exfil ui`.';

export function bearer(req: FastifyRequest): string {
  const auth = req.headers.authorization ?? '';
  return auth.startsWith('Bearer ') ? auth.slice(7) : '';
}

/**
 * The request path as the router sees it (percent-decoded once), or null if it can't be decoded.
 * Checks must use this, never the raw `req.url`: `/%61pi/orgs` is routed to `/api/orgs`.
 */
export function decodedPath(url: string): string | null {
  const raw = url.split('?')[0] ?? '';
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

/** Only GET/HEAD for the static UI may go without a token; everything else needs one. */
export function isPublic(method: string, url: string): boolean {
  const p = decodedPath(url);
  if (p === null || (method !== 'GET' && method !== 'HEAD')) return false;
  const lower = p.toLowerCase();
  return lower !== '/api' && !lower.startsWith('/api/');
}

/**
 * Token check for the `/api` plugin. Registered inside that plugin, so it runs for every route the
 * router matched there, however the URL was spelled.
 */
export function requireToken(isValid: TokenCheck): onRequestHookHandler {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const given = bearer(req);
    if (!given || !isValid(given, req)) return reply.code(401).send({ error: UNAUTHORISED });
    return undefined;
  };
}

/**
 * Locks the local server to this browser session:
 * - Host must be 127.0.0.1:<port> or localhost:<port> (blocks DNS rebinding).
 * - A cross-site Origin is rejected (blocks other websites driving the API).
 * - Deny by default: every request needs `Authorization: Bearer <token>` except GET/HEAD for the
 *   static UI. The `/api` plugin checks the token again, scoped to its matched routes.
 * - Strict headers: no framing, no sniffing, no referrer, CSP limited to this origin.
 */
export function registerSecurity(app: FastifyInstance, opts: SecurityOptions): void {
  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    const port = opts.port();
    const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
    const host = req.headers.host ?? '';
    if (!allowedHosts.includes(host)) {
      return reply.code(403).send({ error: 'Forbidden host.' });
    }
    const origin = req.headers.origin;
    if (origin !== undefined && !allowedHosts.some((h) => origin === `http://${h}`)) {
      return reply.code(403).send({ error: 'Forbidden origin.' });
    }
    if (decodedPath(req.url) === null) return reply.code(400).send({ error: 'Bad request path.' });
    if (!isPublic(req.method, req.url)) {
      const given = bearer(req);
      if (!given || !opts.isValid(given, req)) return reply.code(401).send({ error: UNAUTHORISED });
    }
    return undefined;
  });

  app.addHook('onSend', async (req, reply, payload) => {
    reply.header('X-Frame-Options', 'DENY');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Cross-Origin-Opener-Policy', 'same-origin');
    reply.header('Cross-Origin-Resource-Policy', 'same-origin');
    reply.header(
      'Content-Security-Policy',
      "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    if (!isPublic(req.method, req.url)) reply.header('Cache-Control', 'no-store');
    return payload;
  });
}
