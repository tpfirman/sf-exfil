import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

/** A fresh session token: 32 random bytes, URL-safe. */
export function newToken(): string {
  return randomBytes(32).toString('base64url');
}

function sameToken(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export type SecurityOptions = {
  token: string;
  /** The port the server listens on (Host and Origin must name it). */
  port: () => number;
};

/**
 * Locks the local server to this browser session:
 * - Host must be 127.0.0.1:<port> or localhost:<port> (blocks DNS rebinding).
 * - A cross-site Origin is rejected (blocks other websites driving the API).
 * - Every /api request needs `Authorization: Bearer <token>`; the token only ever travels in the
 *   URL fragment (never sent to the server) and then in this header.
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
    if (req.url.startsWith('/api/')) {
      const auth = req.headers.authorization ?? '';
      const given = auth.startsWith('Bearer ') ? auth.slice(7) : '';
      if (!given || !sameToken(given, opts.token)) {
        return reply.code(401).send({ error: 'Missing or invalid session token. Open the link printed by `sf exfil ui`.' });
      }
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
    if (req.url.startsWith('/api/')) reply.header('Cache-Control', 'no-store');
    return payload;
  });
}
