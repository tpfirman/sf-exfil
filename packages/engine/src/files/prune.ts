import { readdir, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';

/**
 * Delete downloaded files that are no longer part of the export. `keep` holds the paths of this
 * run's files relative to the output folder, with forward slashes (`files/<id>/<name>`), as the
 * journal records them. Only regular files under `filesDir` are considered; folders left empty
 * are removed. Returns the number of files deleted.
 */
export async function pruneFiles(filesDir: string, keep: Set<string>): Promise<number> {
  const base = path.dirname(filesDir);
  let removed = 0;
  const walk = async (dir: string): Promise<boolean> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    let empty = true;
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (await walk(p)) await rmdir(p).catch(() => (empty = false));
        else empty = false;
      } else if (e.isFile()) {
        const rel = path.relative(base, p).split(path.sep).join('/');
        if (keep.has(rel)) empty = false;
        else {
          await unlink(p);
          removed++;
        }
      } else {
        // Links and anything else were not written by sf-exfil: leave them alone.
        empty = false;
      }
    }
    return empty;
  };
  await walk(filesDir);
  return removed;
}
