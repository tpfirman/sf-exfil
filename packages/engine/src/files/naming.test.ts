import { describe, expect, it } from 'vitest';
import { safeFileName, withExtension } from './naming.js';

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
