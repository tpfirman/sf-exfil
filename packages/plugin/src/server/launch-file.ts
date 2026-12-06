import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

/**
 * Write a private HTML file that sends the browser to `url`, and return its path.
 *
 * The browser is opened with this file's path instead of the URL, so the launch token never appears
 * in a process command line (which other local users can read). The folder is 0700 and the file
 * 0600; an old file is removed first and the new one is created exclusively, so a planted symlink
 * is never followed. Like Jupyter's redirect file.
 */
export async function writeLaunchFile(dir: string, port: number, url: string): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const file = path.join(dir, `ui-${port}-open.html`);
  await rm(file, { force: true });
  const u = escapeHtml(url);
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<meta http-equiv="refresh" content="0;url=${u}">
<title>sf-exfil</title>
</head>
<body>
<p>Opening sf-exfil… If nothing happens, <a href="${u}">open it here</a>.</p>
</body>
</html>
`;
  await writeFile(file, html, { mode: 0o600, flag: 'wx' });
  return file;
}

export async function removeLaunchFile(file: string): Promise<void> {
  await rm(file, { force: true });
}
