import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/** This plugin's version (from its package.json, two levels up from dist/shared). */
export function pluginVersion(): string {
  try {
    return (require('../../package.json') as { version: string }).version;
  } catch {
    return '0.0.0';
  }
}
