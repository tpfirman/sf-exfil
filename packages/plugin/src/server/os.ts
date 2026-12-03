import { spawn } from 'node:child_process';
import { SfExfilError } from '@sf-exfil/engine';

/** Open a folder or URL with the desktop's default handler. Arguments are passed without a shell. */
export function openWithDesktop(target: string, platform = process.platform): Promise<void> {
  const [cmd, args] =
    platform === 'darwin' ? ['open', [target]] : platform === 'win32' ? ['explorer.exe', [target]] : ['xdg-open', [target]];
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.once('error', (e) => reject(new SfExfilError(`Could not open ${target} (${e.name}).`)));
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

/**
 * Run `sf org login web` with the same sf CLI that is running us (no shell; arguments validated by
 * the caller). Resolves when the browser login has completed.
 */
export function sfLoginWeb(alias: string, instanceUrl?: string): Promise<void> {
  const sfEntry = process.argv[1];
  if (!sfEntry) return Promise.reject(new SfExfilError('Cannot locate the sf CLI to start a login.'));
  const args = [sfEntry, 'org', 'login', 'web', '--alias', alias, ...(instanceUrl ? ['--instance-url', instanceUrl] : []), '--json'];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: 'ignore', windowsHide: true });
    child.once('error', (e) => reject(new SfExfilError(`Could not start "sf org login web" (${e.name}).`)));
    child.once('exit', (code) =>
      code === 0 ? resolve() : reject(new SfExfilError('The login did not complete. Try again, or run "sf org login web" in a terminal.')),
    );
  });
}
