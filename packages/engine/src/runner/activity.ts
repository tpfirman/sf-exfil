import type { Logger } from '../log/logger.js';

/** What each in-flight object is doing right now, for the heartbeat line. */
export class Activity {
  readonly #state = new Map<string, { what: string; since: number }>();

  public constructor(private readonly now: () => number = Date.now) {}

  public set(object: string, what: string): void {
    const prev = this.#state.get(object);
    if (prev?.what === what) return;
    this.#state.set(object, { what, since: this.now() });
  }

  public clear(object: string): void {
    this.#state.delete(object);
  }

  public get size(): number {
    return this.#state.size;
  }

  /** `Account (Bulk job InProgress, 2m 10s), Contact (reading)` */
  public describe(): string {
    const at = this.now();
    return [...this.#state]
      .map(([o, s]) => `${o} (${s.what}${at - s.since >= 60_000 ? `, ${duration(at - s.since)}` : ''})`)
      .join(', ');
  }
}

export function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export type HeartbeatOptions = {
  log: Logger;
  activity: Activity;
  /** Write a line when nothing was logged at info or above for this long. Default 30 s. */
  quietMs?: number;
  /** How often to check. Default 5 s. */
  checkMs?: number;
  now?: () => number;
  /** Workers in the object pool, to report idle ones. */
  workers?: number;
  /** Extra state (the current phase), e.g. "files: 120 / 900". */
  extra?: () => string | undefined;
};

/** One heartbeat check; returns true if it wrote a line. Exposed for tests. */
export function heartbeatTick(o: HeartbeatOptions): boolean {
  const now = (o.now ?? Date.now)();
  if (now - o.log.lastInfoAt < (o.quietMs ?? 30_000)) return false;
  const parts: string[] = [];
  const busy = o.activity.describe();
  if (busy) parts.push(busy);
  const extra = o.extra?.();
  if (extra) parts.push(extra);
  if (o.workers !== undefined && o.activity.size < o.workers && o.activity.size > 0) {
    parts.push(`${o.workers - o.activity.size} idle worker(s)`);
  }
  o.log.info(`Still working: ${parts.length > 0 ? parts.join('; ') : 'waiting for Salesforce'}.`);
  return true;
}

/** Check every few seconds until stopped. The timer never keeps the process alive. */
export function startHeartbeat(o: HeartbeatOptions): () => void {
  const t = setInterval(() => heartbeatTick(o), o.checkMs ?? 5000);
  t.unref?.();
  return () => clearInterval(t);
}
