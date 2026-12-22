import { mkdirSync } from 'node:fs';
import { open, readFile, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SfExfilError } from '../errors.js';

export const LOCK_FILE = 'lock';

type LockInfo = { pid: number; host: string; startedAt: string };

/** Thrown when another export is using the same output folder. */
export class FolderLockedError extends SfExfilError {}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process exists but belongs to someone else.
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function readLock(file: string): Promise<LockInfo | undefined> {
  try {
    const v = JSON.parse(await readFile(file, 'utf8')) as Partial<LockInfo>;
    return typeof v.pid === 'number' && typeof v.host === 'string' ? { pid: v.pid, host: v.host, startedAt: String(v.startedAt ?? '') } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Take an exclusive lock on an export's working folder, so two exports (a CLI run and a UI run, or
 * two terminals) can't write the same journal and staging at once. A lock left by a process that
 * is no longer running on this computer is taken over. Returns the release function.
 */
export async function acquireFolderLock(workDir: string, now: () => Date = () => new Date()): Promise<() => Promise<void>> {
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const file = path.join(workDir, LOCK_FILE);
  const me: LockInfo = { pid: process.pid, host: os.hostname(), startedAt: now().toISOString() };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const h = await open(file, 'wx', 0o600);
      try {
        await h.writeFile(JSON.stringify(me));
      } finally {
        await h.close();
      }
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        await unlink(file).catch(() => {});
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const held = await readLock(file);
      const stale = !held || (held.host === me.host && !alive(held.pid));
      if (stale && attempt === 0) {
        await unlink(file).catch(() => {});
        continue;
      }
      const who = held ? ` (process ${held.pid} on ${held.host}, started ${held.startedAt})` : '';
      throw new FolderLockedError(
        `Another export is using this output folder${who}. Wait for it to finish, or if it is no longer running, delete ${file}.`,
      );
    }
  }
  throw new FolderLockedError(`Could not lock the output folder: ${file}`);
}
