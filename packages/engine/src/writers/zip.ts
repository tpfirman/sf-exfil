import { createRequire } from 'node:module';
import { createWriteStream } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import type ArchiverFn from 'archiver';
import type { Archiver } from 'archiver';

const require = createRequire(import.meta.url);
type ArchiverModule = typeof ArchiverFn & { isRegisteredFormat?: (f: string) => boolean };
const archiver = require('archiver') as ArchiverModule;
let registered = false;

function ensureEncryptedFormat(): void {
  if (registered) return;
  if (!archiver.isRegisteredFormat?.('zip-encrypted')) {
    archiver.registerFormat('zip-encrypted', require('archiver-zip-encrypted') as never);
  }
  registered = true;
}

export type ZipEntry =
  | { name: string; file: string }
  | { name: string; dir: string }
  | { name: string; content: string | Buffer };

/**
 * Write a zip (zip64 for large archives) atomically: build `<out>.tmp`, then rename.
 * With a password, entries are AES-256 encrypted (WinZip AE-2; opens in 7-Zip, WinZip, macOS Archive Utility ≥ 13).
 */
export async function writeZip(out: string, entries: ZipEntry[], password?: string): Promise<void> {
  let archive: Archiver;
  if (password) {
    ensureEncryptedFormat();
    archive = archiver.create('zip-encrypted', { zlib: { level: 6 }, encryptionMethod: 'aes256', password } as never);
  } else {
    archive = archiver('zip', { zlib: { level: 6 } });
  }
  const tmp = `${out}.tmp`;
  const stream = createWriteStream(tmp, { mode: 0o600 });
  const done = new Promise<void>((resolve, reject) => {
    stream.on('close', () => resolve());
    stream.on('error', reject);
    archive.on('error', reject);
    archive.on('warning', (e: Error & { code?: string }) => (e.code === 'ENOENT' ? undefined : reject(e)));
  });
  archive.pipe(stream);
  for (const e of entries) {
    if ('file' in e) archive.file(e.file, { name: e.name });
    else if ('dir' in e) archive.directory(e.dir, e.name);
    else archive.append(e.content, { name: e.name });
  }
  await archive.finalize();
  try {
    await done;
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
  await rename(tmp, out);
}
