import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { PRIVATE_DIR } from '../util/private-fs.js';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { isRetryable } from '../http/retry.js';
import type { SafeConnection } from '../safe/safe-connection.js';

export type DownloadResult = { size: number; sha256: string; md5: string };

/**
 * Stream a blob endpoint (e.g. `sobjects/ContentVersion/{id}/VersionData`) to `dest`, hashing as it
 * goes. Writes `<dest>.part` and renames on success, so a partial file is never mistaken for done.
 */
export async function downloadBlob(
  conn: SafeConnection,
  rel: string,
  dest: string,
  opts: { signal?: AbortSignal; retries?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<DownloadResult> {
  const retries = opts.retries ?? 3;
  await mkdir(path.dirname(dest), { recursive: true, mode: PRIVATE_DIR });
  const part = `${dest}.part`;
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await conn.request({ method: 'GET', path: conn.dataPath(rel), signal: opts.signal });
      const sha = createHash('sha256');
      const md5 = createHash('md5');
      let size = 0;
      const hasher = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          sha.update(chunk);
          md5.update(chunk);
          size += chunk.length;
          cb(null, chunk);
        },
      });
      const body = res.body ? Readable.fromWeb(res.body as unknown as WebReadableStream<Uint8Array>) : Readable.from([]);
      await pipeline(body, hasher, createWriteStream(part, { mode: 0o600 }));
      await rename(part, dest);
      return { size, sha256: sha.digest('hex'), md5: md5.digest('hex') };
    } catch (e) {
      await rm(part, { force: true });
      const streamErr = e instanceof Error && /terminated|premature|ECONNRESET|socket/i.test(`${e.message} ${(e as { code?: string }).code ?? ''}`);
      if (attempt >= retries || !(isRetryable(e) || streamErr) || opts.signal?.aborted) throw e;
      await (opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(500 * 2 ** attempt);
    }
  }
}
