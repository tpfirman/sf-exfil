import { AsyncLocalStorage } from 'node:async_hooks';
import { redact } from './redact.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
/** A configured level: `off` writes no log file. */
export type LogSetting = LogLevel | 'off';

export const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];

const RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export function atLeast(level: LogLevel, min: LogSetting): boolean {
  return min !== 'off' && RANK[level] >= RANK[min];
}

export type LogRecord = {
  /** ISO timestamp. */
  ts: string;
  level: LogLevel;
  msg: string;
  /** The object being exported when the line was written, if any. */
  object?: string;
  /**
   * The line restates something the run also reports as its own event (a warning, an object that
   * finished or failed). Consoles that already show those events can skip it.
   */
  restates?: true;
};

export type LogSink = { level: LogSetting; write: (r: LogRecord) => void };

export type LogOptions = { restates?: boolean; object?: string };

export type Logger = {
  debug(msg: string, o?: LogOptions): void;
  info(msg: string, o?: LogOptions): void;
  warn(msg: string, o?: LogOptions): void;
  error(msg: string, o?: LogOptions): void;
  /** Time of the last line at info or above (ms since epoch), for the heartbeat. */
  readonly lastInfoAt: number;
};

const context = new AsyncLocalStorage<{ object: string }>();

/** Run `fn` with `object` attached to every line logged inside it, across awaits. */
export function withLogObject<T>(object: string, fn: () => T): T {
  return context.run({ object }, fn);
}

/** The object set by the nearest `withLogObject`, if any. */
export function currentLogObject(): string | undefined {
  return context.getStore()?.object;
}

export function createLogger(sinks: LogSink[], now: () => Date = () => new Date()): Logger {
  let lastInfoAt = now().getTime();
  const log = (level: LogLevel, msg: string, o: LogOptions = {}) => {
    const at = now();
    if (RANK[level] >= RANK.info) lastInfoAt = at.getTime();
    const object = o.object ?? context.getStore()?.object;
    const record: LogRecord = {
      ts: at.toISOString(),
      level,
      msg: redact(msg),
      ...(object ? { object } : {}),
      ...(o.restates ? { restates: true as const } : {}),
    };
    for (const s of sinks) {
      if (!atLeast(level, s.level)) continue;
      try {
        s.write(record);
      } catch {
        // A broken sink (full disk, closed stream) must never stop an export.
      }
    }
  };
  return {
    debug: (m, o) => log('debug', m, o),
    info: (m, o) => log('info', m, o),
    warn: (m, o) => log('warn', m, o),
    error: (m, o) => log('error', m, o),
    get lastInfoAt() {
      return lastInfoAt;
    },
  };
}

export const NOOP_LOGGER: Logger = createLogger([]);

/** One plain-text line: `2026-12-22T01:02:03.456Z INFO  [Account] message`. */
export function formatRecord(r: LogRecord): string {
  return `${r.ts} ${r.level.toUpperCase().padEnd(5)} ${r.object ? `[${r.object}] ` : ''}${r.msg.replace(/\r?\n/g, ' ⏎ ')}`;
}
