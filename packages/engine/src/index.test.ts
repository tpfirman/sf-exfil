import { describe, expect, it } from 'vitest';
import { ENGINE_NAME } from './index.js';

describe('engine smoke', () => {
  it('exports its name', () => {
    expect(ENGINE_NAME).toBe('sf-exfil-engine');
  });
});
