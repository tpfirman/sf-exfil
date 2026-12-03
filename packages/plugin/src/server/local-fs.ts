import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseProfile, type Profile } from '@sf-exfil/engine';

export class BadRequestError extends Error {}
export class NotFoundError extends Error {}

export type DirListing = {
  /** Absolute path being listed; empty string for the Windows drive list. */
  path: string;
  /** Parent folder, or null at a filesystem root. */
  parent: string | null;
  dirs: string[];
  /** Shortcuts: home folder, and drive letters on Windows. */
  roots: string[];
};

function windowsDrives(): string[] {
  const out: string[] = [];
  for (let c = 65; c <= 90; c++) {
    const d = `${String.fromCharCode(c)}:\\`;
    if (existsSync(d)) out.push(d);
  }
  return out;
}

/** Folder picker: lists sub-folders only (never files), so nothing but folder names leaves the disk. */
export async function listDirs(requested: string | undefined, home: string, platform = process.platform): Promise<DirListing> {
  const roots = platform === 'win32' ? [home, ...windowsDrives()] : [home, '/'];
  const target = path.resolve(requested?.trim() ? expandHome(requested, home) : home);
  let entries;
  try {
    entries = await readdir(target, { withFileTypes: true });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new NotFoundError(`Folder not found: ${target}`);
    if (code === 'EACCES' || code === 'EPERM') throw new BadRequestError(`No permission to read ${target}`);
    throw e;
  }
  const dirs: string[] = [];
  for (const e of entries) {
    if (e.isDirectory()) dirs.push(e.name);
    else if (e.isSymbolicLink()) {
      const s = await stat(path.join(target, e.name)).catch(() => undefined);
      if (s?.isDirectory()) dirs.push(e.name);
    }
  }
  dirs.sort((a, b) => Number(a.startsWith('.')) - Number(b.startsWith('.')) || a.localeCompare(b));
  const parent = path.dirname(target);
  return { path: target, parent: parent === target ? null : parent, dirs, roots };
}

export async function makeDir(parent: string, name: string, home: string): Promise<string> {
  if (!/^[^/\\:*?"<>|\0]{1,255}$/.test(name) || name === '.' || name === '..') {
    throw new BadRequestError('That is not a valid folder name.');
  }
  const dir = path.join(path.resolve(expandHome(parent, home)), name);
  await mkdir(dir, { recursive: false }).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'EEXIST') throw new BadRequestError('A folder with that name already exists.');
    if (e.code === 'ENOENT') throw new NotFoundError('The parent folder does not exist.');
    throw e;
  });
  return dir;
}

export function expandHome(p: string, home: string): string {
  return p === '~' || p.startsWith('~/') || p.startsWith('~\\') ? path.join(home, p.slice(1)) : p;
}

// ── Profiles (~/.sf-exfil/profiles/<name>.json) ───────────────────────────────

const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,63}$/;

function profilePath(dir: string, name: string): string {
  if (!PROFILE_NAME.test(name) || name.includes('..')) {
    throw new BadRequestError('Profile names may use letters, numbers, spaces, dots, dashes and underscores (max 64).');
  }
  return path.join(dir, `${name}.json`);
}

export async function listProfiles(dir: string): Promise<string[]> {
  const files = await readdir(dir).catch(() => [] as string[]);
  return files
    .filter((f) => f.endsWith('.json'))
    .map((f) => f.slice(0, -5))
    .filter((n) => PROFILE_NAME.test(n))
    .sort((a, b) => a.localeCompare(b));
}

export async function readProfile(dir: string, name: string): Promise<Profile> {
  const raw = await readFile(profilePath(dir, name), 'utf8').catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') throw new NotFoundError(`No profile named "${name}".`);
    throw e;
  });
  return parseProfile(JSON.parse(raw));
}

/** Validated by the same schema as `sf exfil run --profile`; profiles never hold passwords. */
export async function writeProfile(dir: string, name: string, profile: unknown): Promise<Profile> {
  const p = parseProfile(profile);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(profilePath(dir, name), `${JSON.stringify(p, null, 2)}\n`, { mode: 0o600 });
  return p;
}

export async function deleteProfile(dir: string, name: string): Promise<void> {
  await rm(profilePath(dir, name)).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') throw new NotFoundError(`No profile named "${name}".`);
    throw e;
  });
}
