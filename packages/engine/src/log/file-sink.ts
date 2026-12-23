import { closeSync, mkdirSync, openSync, readdirSync, rmSync, writeSync } from 'node:fs';
import path from 'node:path';
import { stateDir } from '../diag/diag.js';
import { PRIVATE_DIR, PRIVATE_FILE } from '../util/private-fs.js';
import { formatRecord, type LogSetting, type LogSink } from './logger.js';

export const LOG_DEFAULTS = { level: 'info', retain: 10, maxFileMB: 50 } as const;

export type RunLogOptions = {
  /** Folder name under `logs/`: the org alias (made file-name safe), else the org ID. */
  name: string;
  startedAt: Date;
  level?: LogSetting;
  /** Run logs to keep for this name, the new one included. */
  retain?: number;
  /** Start a new part file after this many MB. */
  maxFileMB?: number;
  /** Default `<state dir>/logs`. */
  root?: string;
};

export type RunLog = { sink: LogSink; path: string; close: () => void };

const RUN_FILE = /^run-(.+?)(?:\.(\d+))?\.log$/;

export function logDirFor(name: string, root = path.join(stateDir(), 'logs')): string {
  const safe = name.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_') || 'org';
  return path.join(root, safe);
}

/**
 * A per-run plain-text log under the state folder, private to the user (0700 folder, 0600 file).
 * Lines are written synchronously, so the log is complete up to a crash. Old runs beyond `retain`
 * are deleted when a new one opens. Returns undefined when the level is `off`.
 */
export function openRunLog(o: RunLogOptions): RunLog | undefined {
  const level = o.level ?? LOG_DEFAULTS.level;
  if (level === 'off') return undefined;
  const dir = logDirFor(o.name, o.root);
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR });
  const stem = o.startedAt.toISOString().replace(/[:.]/g, '-');
  const maxBytes = Math.max(1, o.maxFileMB ?? LOG_DEFAULTS.maxFileMB) * 1024 * 1024;
  pruneLogs(dir, Math.max(1, o.retain ?? LOG_DEFAULTS.retain) - 1);

  const first = path.join(dir, `run-${stem}.log`);
  let part = 1;
  let bytes = 0;
  let fd: number | undefined = openSync(first, 'a', PRIVATE_FILE);
  const write = (line: string) => {
    if (fd === undefined) return;
    const buf = Buffer.from(`${line}\n`, 'utf8');
    if (bytes > 0 && bytes + buf.length > maxBytes) {
      closeSync(fd);
      part++;
      bytes = 0;
      fd = openSync(path.join(dir, `run-${stem}.${part}.log`), 'a', PRIVATE_FILE);
    }
    writeSync(fd, buf);
    bytes += buf.length;
  };
  return {
    path: first,
    sink: { level, write: (r) => write(formatRecord(r)) },
    close: () => {
      if (fd !== undefined) closeSync(fd);
      fd = undefined;
    },
  };
}

/** Keep the newest `keep` runs' logs (all their parts) in `dir`; delete the rest. */
export function pruneLogs(dir: string, keep: number): number {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  const byRun = new Map<string, string[]>();
  for (const n of names) {
    const m = RUN_FILE.exec(n);
    if (!m) continue;
    const stem = m[1] as string;
    byRun.set(stem, [...(byRun.get(stem) ?? []), n]);
  }
  const stems = [...byRun.keys()].sort().reverse();
  let removed = 0;
  for (const stem of stems.slice(Math.max(0, keep))) {
    for (const n of byRun.get(stem) ?? []) {
      rmSync(path.join(dir, n), { force: true });
      removed++;
    }
  }
  return removed;
}
