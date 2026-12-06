import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { STATE_DIR_ENV, stateDir } from './diag.js';

describe('stateDir', () => {
  it('is redirected away from the real ~/.sf-exfil for the whole test run', () => {
    // Set by vitest.global-setup.ts. If this fails, tests are writing to the user's real state.
    expect(process.env[STATE_DIR_ENV]).toBeTruthy();
    expect(stateDir()).not.toBe(path.join(os.homedir(), '.sf-exfil'));
    expect(stateDir().startsWith(path.resolve(os.tmpdir()))).toBe(true);
  });

  it('defaults to ~/.sf-exfil and follows SF_EXFIL_STATE_DIR', () => {
    const saved = process.env[STATE_DIR_ENV];
    try {
      delete process.env[STATE_DIR_ENV];
      expect(stateDir()).toBe(path.join(os.homedir(), '.sf-exfil'));
      process.env[STATE_DIR_ENV] = 'relative/state';
      expect(stateDir()).toBe(path.resolve('relative/state'));
    } finally {
      process.env[STATE_DIR_ENV] = saved;
    }
  });
});
