import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { insideDir, safeFileName, withExtension } from './naming.js';

describe('safeFileName', () => {
  it.each([
    ['report.pdf', 'report.pdf'],
    ['../../etc/passwd', '_.._etc_passwd'],
    ['a/b\\c:d*e?f"g<h>i|j.txt', 'a_b_c_d_e_f_g_h_i_j.txt'],
    ['CON.txt', '_CON.txt'],
    ['  .hidden ', 'hidden'],
    ['', 'file'],
    [null, 'file'],
    ['tab\there.doc', 'tab_here.doc'],
  ])('%j -> %j', (input, out) => expect(safeFileName(input)).toBe(out));

  it('caps length but keeps the extension', () => {
    const n = safeFileName(`${'x'.repeat(500)}.xlsx`);
    expect(n.length).toBeLessThanOrEqual(120);
    expect(n.endsWith('.xlsx')).toBe(true);
  });

  it('adds missing extensions', () => {
    expect(withExtension('notes', 'html')).toBe('notes.html');
    expect(withExtension('a.PDF', 'pdf')).toBe('a.PDF');
    expect(withExtension('a', null)).toBe('a');
  });
});

describe('insideDir', () => {
  const root = path.resolve('/out/acme');
  it('resolves paths inside the root', () => {
    expect(insideDir(root, 'files/069000000000000001/068000000000000001_a.pdf')).toBe(path.join(root, 'files', '069000000000000001', '068000000000000001_a.pdf'));
  });
  it.each(['../x', 'files/../../x', 'files/../../../home/u/.config/autostart/x.desktop', '..', '', '.', 'files/..'])('rejects %j', (rel) => {
    expect(insideDir(root, rel)).toBeNull();
  });
  it('keeps a leading slash inside the root', () => {
    expect(insideDir(root, '/etc/passwd')).toBe(path.join(root, 'etc', 'passwd'));
  });
});
