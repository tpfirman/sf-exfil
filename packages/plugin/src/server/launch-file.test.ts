import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeLaunchFile, writeLaunchFile } from './launch-file.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'sfx-launch-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('launch file', () => {
  it('writes a private redirect page with the link escaped, and removes it', async () => {
    const run = path.join(dir, 'run');
    const file = await writeLaunchFile(run, 4317, 'http://127.0.0.1:4317/#t=abc&org="x"<y>');
    const html = await readFile(file, 'utf8');
    expect(html).toContain('content="0;url=http://127.0.0.1:4317/#t=abc&amp;org=&quot;x&quot;&lt;y&gt;"');
    expect(html).not.toContain('"x"');
    if (process.platform !== 'win32') {
      expect((await stat(run)).mode & 0o777).toBe(0o700);
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    }
    await removeLaunchFile(file);
    await expect(stat(file)).rejects.toThrow();
  });

  it.skipIf(process.platform === 'win32')('replaces a planted symlink instead of writing through it', async () => {
    const run = path.join(dir, 'run');
    const target = path.join(dir, 'victim.txt');
    await writeFile(target, 'keep me');
    await writeLaunchFile(run, 1, 'http://127.0.0.1:1/');
    const file = path.join(run, 'ui-1-open.html');
    await rm(file);
    await symlink(target, file);
    await writeLaunchFile(run, 1, 'http://127.0.0.1:1/#t=secret');
    expect(await readFile(target, 'utf8')).toBe('keep me');
    expect(await readFile(file, 'utf8')).toContain('t=secret');
  });
});
