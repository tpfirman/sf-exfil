import { chmod, writeFile } from 'node:fs/promises';

/** Folders an export creates are private to the user. */
export const PRIVATE_DIR = 0o700;
/** Files an export writes are private to the user. */
export const PRIVATE_FILE = 0o600;

let depth = 0;
let saved: number | undefined;

/**
 * Run `fn` with the process umask set to 077, so every file and folder created meanwhile is private
 * to the user, including ones created by native code (SQLite and DuckDB databases and their WAL
 * files). Nested and overlapping calls share one setting; the original umask comes back when the
 * last one finishes. A no-op where the umask can't be set (worker threads) or means nothing (Windows);
 * the explicit modes used elsewhere still apply there.
 */
export async function withPrivateUmask<T>(fn: () => Promise<T>): Promise<T> {
  if (depth === 0) {
    try {
      saved = process.umask(0o077);
    } catch {
      saved = undefined;
    }
  }
  depth++;
  try {
    return await fn();
  } finally {
    depth--;
    if (depth === 0 && saved !== undefined) {
      process.umask(saved);
      saved = undefined;
    }
  }
}

/** Make an existing file private (for outputs updated in place that an older run created). */
export async function makePrivate(file: string): Promise<void> {
  await chmod(file, PRIVATE_FILE).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e;
  });
}

/** Write a file that only the user can read, even if it already existed with a wider mode. */
export async function writePrivateFile(file: string, data: string): Promise<void> {
  await writeFile(file, data, { mode: PRIVATE_FILE });
  await makePrivate(file);
}
