import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * Point sf-exfil's state folder (profiles, cache, last-error.json, launch files) at a throwaway
 * folder for the whole test run, so no test can overwrite the real ~/.sf-exfil. Set before the test
 * workers start, which inherit it. `stateDir.test.ts` fails if this ever stops working.
 */
export default function setup(): () => void {
  const dir = mkdtempSync(path.join(tmpdir(), 'sfx-test-state-'));
  process.env['SF_EXFIL_STATE_DIR'] = dir;
  return () => rmSync(dir, { recursive: true, force: true });
}
