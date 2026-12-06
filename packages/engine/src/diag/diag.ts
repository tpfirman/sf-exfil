import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * Sanitised error for `sf exfil diag`. Contains the error type, an optional upper-case code, and stack
 * frames with every path reduced to its file name. Never the message (it can name objects or
 * records), never tokens, never paths.
 */
export type DiagError = { name: string; code?: string; stack: string[]; at: string };

const FRAME_PATH = /(?:file:\/\/)?(?:[A-Za-z]:)?[\\/][^\s()]*[\\/]([^\\/\s():]+\.(?:[cm]?js|ts))/g;

export function sanitizeError(e: unknown, now: Date = new Date()): DiagError {
  const err = e instanceof Error ? e : new Error('non-error thrown');
  const code = (err as { code?: unknown }).code;
  const stack = (err.stack ?? '')
    .split('\n')
    .filter((l) => /^\s+at\s/.test(l))
    .slice(0, 15)
    .map((l) => l.trim().replace(FRAME_PATH, '<path>/$1'))
    // Drop anything that still looks like a path, URL or email.
    .map((l) => l.replace(/https?:\/\/\S+/g, '<url>').replace(/\S+@\S+/g, '<redacted>'));
  return {
    name: /^[A-Za-z][A-Za-z0-9_]*$/.test(err.name) ? err.name : 'Error',
    ...(typeof code === 'string' && /^[A-Z0-9_]{2,40}$/.test(code) ? { code } : {}),
    stack,
    at: now.toISOString(),
  };
}

/** Environment variable that moves sf-exfil's state folder (profiles, cache, last error). */
export const STATE_DIR_ENV = 'SF_EXFIL_STATE_DIR';

/**
 * sf-exfil's own state: profiles, the describe cache, the last error, the UI's launch file.
 * `~/.sf-exfil` unless SF_EXFIL_STATE_DIR names another folder (the test suite points it at a
 * temporary folder so tests never touch a real one).
 */
export function stateDir(): string {
  const override = process.env[STATE_DIR_ENV];
  return override ? path.resolve(override) : path.join(os.homedir(), '.sf-exfil');
}

/** Keep the most recent failure (sanitised) so `sf exfil diag` can include it. Best effort. */
export async function saveLastError(e: unknown, dir = stateDir()): Promise<void> {
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(path.join(dir, 'last-error.json'), JSON.stringify(sanitizeError(e), null, 2), { mode: 0o600 });
  } catch {
    // diagnostics must never break the tool
  }
}

export async function loadLastError(dir = stateDir()): Promise<DiagError | undefined> {
  try {
    return JSON.parse(await readFile(path.join(dir, 'last-error.json'), 'utf8')) as DiagError;
  } catch {
    return undefined;
  }
}
