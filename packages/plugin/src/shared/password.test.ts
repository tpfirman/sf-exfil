import { describe, expect, it } from 'vitest';
import { obtainPassword } from './password.js';

describe('obtainPassword', () => {
  it('prefers the environment variable', async () => {
    await expect(obtainPassword(async () => 'x', { SF_EXFIL_PASSWORD: 'from-env-123' })).resolves.toBe('from-env-123');
  });
  it('prompts twice and requires a match', async () => {
    const answers = ['long-password', 'long-password'];
    await expect(obtainPassword(async () => answers.shift() ?? '', {}, true)).resolves.toBe('long-password');
    const bad = ['long-password', 'other-password'];
    await expect(obtainPassword(async () => bad.shift() ?? '', {}, true)).rejects.toThrow(/did not match/);
  });
  it('refuses short passwords and non-interactive prompts', async () => {
    await expect(obtainPassword(async () => 'x', { SF_EXFIL_PASSWORD: 'short' })).rejects.toThrow(/12 characters/);
    await expect(obtainPassword(async () => 'x', {}, false)).rejects.toThrow(/SF_EXFIL_PASSWORD/);
  });
});
