import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthError } from '../errors.js';
import { FetchTransport } from './transport.js';

type Handler = (req: IncomingMessage, body: string) => { status: number; body?: string; headers?: Record<string, string> };

let server: Server | undefined;
afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

async function serve(handler: Handler): Promise<string> {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      const out = handler(req, body);
      res.writeHead(out.status, out.headers ?? {});
      res.end(out.body ?? '');
    });
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

function auth(instanceUrl: string, tokens: string[]) {
  let i = 0;
  let refreshes = 0;
  return {
    source: {
      current: () => ({ accessToken: tokens[i] as string, instanceUrl }),
      refresh: async () => {
        refreshes++;
        await new Promise((r) => setTimeout(r, 5));
        if (i + 1 >= tokens.length) throw new Error('no refresh token');
        i++;
      },
    },
    refreshes: () => refreshes,
  };
}

describe('FetchTransport', () => {
  it('sends bearer token and client header, streams body', async () => {
    const seen: Array<string | undefined> = [];
    const url = await serve((req) => {
      seen.push(req.headers.authorization, req.headers['sforce-call-options'] as string);
      return { status: 200, body: 'a,b\n1,2\n' };
    });
    const t = new FetchTransport(auth(url, ['tok1']).source);
    const res = await t.request({ method: 'GET', path: '/services/data/v62.0/limits' });
    expect(await res.text()).toBe('a,b\n1,2\n');
    expect(seen).toEqual(['Bearer tok1', 'client=sf-exfil']);
  });

  it('refreshes once on 401 and replays the request with its body', async () => {
    const bodies: string[] = [];
    const url = await serve((req, body) => {
      bodies.push(body);
      return req.headers.authorization === 'Bearer new' ? { status: 200, body: 'ok' } : { status: 401 };
    });
    const a = auth(url, ['old', 'new']);
    const t = new FetchTransport(a.source);
    const res = await t.request({ method: 'POST', path: '/x', body: '{"q":1}' });
    expect(await res.text()).toBe('ok');
    expect(bodies).toEqual(['{"q":1}', '{"q":1}']);
    expect(a.refreshes()).toBe(1);
  });

  it('single-flights concurrent refreshes', async () => {
    const url = await serve((req) => (req.headers.authorization === 'Bearer new' ? { status: 200, body: 'ok' } : { status: 401 }));
    const a = auth(url, ['old', 'new']);
    const t = new FetchTransport(a.source);
    const results = await Promise.all(Array.from({ length: 5 }, () => t.request({ method: 'GET', path: '/x' })));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(a.refreshes()).toBe(1);
  });

  it('throws AuthError when refresh fails, without leaking the token', async () => {
    const url = await serve(() => ({ status: 401 }));
    const t = new FetchTransport(auth(url, ['secret-token-123']).source);
    const err = (await t.request({ method: 'GET', path: '/x' }).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(AuthError);
    expect(err.message).toContain('sf org login web');
    expect(err.message).not.toContain('secret-token-123');
  });

  it('throws AuthError when the refreshed token is still rejected', async () => {
    const url = await serve(() => ({ status: 401 }));
    const t = new FetchTransport(auth(url, ['a', 'b']).source);
    await expect(t.request({ method: 'GET', path: '/x' })).rejects.toBeInstanceOf(AuthError);
  });

  it('refuses to follow redirects', async () => {
    const url = await serve(() => ({ status: 302, headers: { Location: 'http://127.0.0.1:1/steal' } }));
    const t = new FetchTransport(auth(url, ['tok']).source);
    await expect(t.request({ method: 'GET', path: '/x' })).rejects.toThrow();
  });
});
