import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { logDirFor, openRunLog, pruneLogs } from './file-sink.js';
import { createLogger } from './logger.js';

const root = () => mkdtempSync(path.join(os.tmpdir(), 'sfx-logs-'));
const posix = process.platform !== 'win32';

describe('run log file', () => {
  it('writes private lines under logs/<alias>/', () => {
    const r = root();
    const run = openRunLog({ name: 'my org/x', startedAt: new Date('2026-12-22T01:02:03.456Z'), root: r });
    expect(run).toBeDefined();
    const log = createLogger([run!.sink]);
    log.info('hello', { object: 'Account' });
    log.debug('not written at info');
    run!.close();
    expect(path.dirname(run!.path)).toBe(path.join(r, 'my_org_x'));
    expect(path.basename(run!.path)).toBe('run-2026-12-22T01-02-03-456Z.log');
    const text = readFileSync(run!.path, 'utf8');
    expect(text).toMatch(/INFO {2}\[Account\] hello\n$/);
    expect(text).not.toContain('not written');
    if (posix) {
      expect(statSync(run!.path).mode & 0o777).toBe(0o600);
      expect(statSync(path.dirname(run!.path)).mode & 0o777).toBe(0o700);
    }
  });

  it('writes nothing when off', () => {
    expect(openRunLog({ name: 'x', startedAt: new Date(), level: 'off', root: root() })).toBeUndefined();
  });

  it('rolls over to part files at the size limit', () => {
    const r = root();
    const run = openRunLog({ name: 'x', startedAt: new Date('2026-12-22T00:00:00Z'), root: r, maxFileMB: 1 })!;
    const log = createLogger([run.sink]);
    const big = 'x'.repeat(100_000);
    for (let i = 0; i < 25; i++) log.info(big);
    run.close();
    const files = readdirSync(path.dirname(run.path)).sort();
    expect(files).toEqual(['run-2026-12-22T00-00-00-000Z.2.log', 'run-2026-12-22T00-00-00-000Z.3.log', 'run-2026-12-22T00-00-00-000Z.log']);
    for (const f of files) expect(statSync(path.join(path.dirname(run.path), f)).size).toBeLessThanOrEqual(1024 * 1024);
  });

  it('keeps the newest runs, with all their parts, and leaves other files alone', () => {
    const r = root();
    const dir = logDirFor('x', r);
    for (const d of ['01', '02', '03']) {
      openRunLog({ name: 'x', startedAt: new Date(`2026-12-${d}T00:00:00Z`), root: r })!.close();
    }
    writeFileSync(path.join(dir, 'run-2026-12-01T00-00-00-000Z.2.log'), 'part');
    writeFileSync(path.join(dir, 'notes.txt'), 'mine');
    openRunLog({ name: 'x', startedAt: new Date('2026-12-04T00:00:00Z'), root: r, retain: 2 })!.close();
    expect(readdirSync(dir).sort()).toEqual(['notes.txt', 'run-2026-12-03T00-00-00-000Z.log', 'run-2026-12-04T00-00-00-000Z.log']);
    expect(pruneLogs(path.join(r, 'missing'), 1)).toBe(0);
  });
});
