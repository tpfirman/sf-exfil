import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { LogLevel, LogRecord } from '../types.js';
import { Button } from './ui.js';

const LEVELS: LogLevel[] = ['debug', 'info', 'warn', 'error'];
const LABEL: Record<LogLevel, string> = { debug: 'Debug', info: 'Info', warn: 'Warnings', error: 'Errors' };

export function formatLogLine(r: LogRecord): string {
  return `${r.ts.slice(11, 19)} ${r.level.toUpperCase().padEnd(5)} ${r.object ? `[${r.object}] ` : ''}${r.msg}`;
}

/**
 * The run's live log: what it is doing right now, including retries, Bulk job polls and API usage.
 * Follows the newest line unless the user has scrolled up to read.
 */
export function ActivityLog({ logs, logFile }: { logs: LogRecord[]; logFile: string | null }) {
  const [shown, setShown] = useState<Set<LogLevel>>(() => new Set(LEVELS));
  const [follow, setFollow] = useState(true);
  const [copied, setCopied] = useState(false);
  const box = useRef<HTMLOListElement>(null);
  const lines = useMemo(() => logs.filter((l) => shown.has(l.level)), [logs, shown]);
  const counts = useMemo(() => {
    const c: Record<LogLevel, number> = { debug: 0, info: 0, warn: 0, error: 0 };
    for (const l of logs) c[l.level]++;
    return c;
  }, [logs]);

  useLayoutEffect(() => {
    const el = box.current;
    if (el && follow) el.scrollTop = el.scrollHeight;
  }, [lines, follow]);

  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);

  const toggle = (l: LogLevel) =>
    setShown((s) => {
      const n = new Set(s);
      if (n.has(l)) n.delete(l);
      else n.add(l);
      return n;
    });

  const onScroll = () => {
    const el = box.current;
    if (!el) return;
    setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 24);
  };

  const copy = () => {
    void navigator.clipboard?.writeText(lines.map(formatLogLine).join('\n')).then(() => setCopied(true), () => {});
  };

  return (
    <div className="card activity" aria-labelledby="activity-h">
      <div className="activity-head">
        <h2 id="activity-h">Activity</h2>
        <div className="chips" role="group" aria-label="Show log levels">
          {LEVELS.map((l) => (
            <button key={l} type="button" className={`chip chip-${l}`} aria-pressed={shown.has(l)} onClick={() => toggle(l)}>
              {LABEL[l]} <span className="chip-count">{counts[l]}</span>
            </button>
          ))}
        </div>
        <Button kind="ghost" onClick={copy}>
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      <ol className="log" ref={box} onScroll={onScroll} aria-live="polite" aria-relevant="additions" tabIndex={0} aria-label="Run log">
        {lines.length === 0 ? <li className="log-empty">Nothing logged yet.</li> : null}
        {lines.map((l, i) => (
          <li key={`${l.ts}-${i}`} className={`log-line log-${l.level}`}>
            <span className="log-ts">{l.ts.slice(11, 19)}</span> <span className="log-level">{l.level}</span>{' '}
            {l.object ? <span className="log-object">{l.object}</span> : null} <span className="log-msg">{l.msg}</span>
          </li>
        ))}
      </ol>
      <div className="activity-foot">
        {!follow ? (
          <Button kind="ghost" onClick={() => setFollow(true)}>
            Jump to latest
          </Button>
        ) : null}
        {logFile ? (
          <span className="muted">
            Full log: <span className="mono">{logFile}</span>
          </span>
        ) : null}
      </div>
    </div>
  );
}
