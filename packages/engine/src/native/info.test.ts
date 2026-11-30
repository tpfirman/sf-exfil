import { describe, expect, it } from 'vitest';
import { nativeModuleInfo } from './info.js';

describe('nativeModuleInfo', () => {
  it('loads sqlite and duckdb native modules', async () => {
    const info = await nativeModuleInfo();
    expect(info.map((i) => i.name)).toEqual(['sqlite', 'duckdb']);
    for (const i of info) expect(i, JSON.stringify(i)).toMatchObject({ ok: true });
  });
});
