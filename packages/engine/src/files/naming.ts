import path from 'node:path';

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i;

/**
 * Make a filename safe on Windows, macOS and Linux: strip path separators and control/reserved
 * characters, avoid reserved device names, cap length while keeping the extension.
 */
export function safeFileName(name: string | null | undefined, fallback = 'file', maxLen = 120): string {
  // eslint-disable-next-line no-control-regex -- stripping control characters is the point
  let s = (name ?? '').normalize('NFC').replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_').trim();
  s = s.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
  if (!s) s = fallback;
  const dot = s.lastIndexOf('.');
  const ext = dot > 0 && s.length - dot <= 16 ? s.slice(dot) : '';
  let base = ext ? s.slice(0, dot) : s;
  if (RESERVED.test(base)) base = `_${base}`;
  const room = Math.max(1, maxLen - ext.length);
  return `${base.slice(0, room)}${ext}`;
}

/** Ensure a name ends with the given extension (case-insensitive). */
export function withExtension(name: string, ext: string | null | undefined): string {
  if (!ext) return name;
  const e = ext.startsWith('.') ? ext : `.${ext}`;
  return name.toLowerCase().endsWith(e.toLowerCase()) ? name : `${name}${e}`;
}

/**
 * Resolve `rel` (forward slashes) under `root` and return the absolute path, or null if the result
 * would land outside `root`. A second guard behind ID validation: org data never picks where we write.
 */
export function insideDir(root: string, rel: string): string | null {
  const base = path.resolve(root);
  const full = path.resolve(base, ...rel.split('/'));
  const r = path.relative(base, full);
  if (r === '' || r === '..' || r.startsWith(`..${path.sep}`) || path.isAbsolute(r)) return null;
  return full;
}
