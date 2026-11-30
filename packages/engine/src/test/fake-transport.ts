import type { HttpMethod, HttpRequest, Transport } from '../safe/types.js';

export type FakeHandler = (req: HttpRequest, match: RegExpExecArray) => Response | Promise<Response>;

type Route = { method: HttpMethod | '*'; pattern: RegExp; handler: FakeHandler; times?: number };

/** Test double for the HTTP layer. Routes match on method + path regex (first match wins). */
export class FakeTransport implements Transport {
  public readonly requests: HttpRequest[] = [];
  readonly #routes: Route[] = [];

  public on(method: HttpMethod | '*', pattern: RegExp | string, handler: FakeHandler, times?: number): this {
    const re = typeof pattern === 'string' ? new RegExp(`^${escape(pattern)}$`) : pattern;
    this.#routes.push({ method, pattern: re, handler, times });
    return this;
  }

  public onJson(method: HttpMethod | '*', pattern: RegExp | string, body: unknown, status = 200): this {
    return this.on(method, pattern, () => json(body, status));
  }

  public async request(req: HttpRequest): Promise<Response> {
    this.requests.push(req);
    for (const r of this.#routes) {
      if (r.method !== '*' && r.method !== req.method) continue;
      const m = r.pattern.exec(req.path);
      if (!m) continue;
      if (r.times !== undefined) {
        if (r.times <= 0) continue;
        r.times--;
      }
      return r.handler(req, m);
    }
    return json([{ errorCode: 'NOT_FOUND', message: `FakeTransport: no route for ${req.method} ${req.path}` }], 404);
  }
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

export function text(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers });
}

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Retry options for tests: no real sleeping. */
export const NO_WAIT = { sleep: async () => {}, random: () => 0 };
