import type { RunDeps, RunEvent, RunResult } from '@sf-exfil/engine';
import { describe, expect, it } from 'vitest';
import { RunManager, type StartInput } from './run-manager.js';

const ts = '2026-12-22T00:00:00.000Z';

function manager(emitAll: (emit: (e: RunEvent) => void) => void) {
  const seen: RunDeps[] = [];
  const m = new RunManager({
    toolVersion: '0.0.0-test',
    files: () => async () => undefined,
    runExport: async (_cfg, deps) => {
      seen.push(deps);
      emitAll(deps.onEvent ?? (() => {}));
      return { status: 'complete', manifest: { run: {} } as RunResult['manifest'], outputs: [] };
    },
  });
  const input = {
    org: 'my-alias',
    conn: {} as StartInput['conn'],
    info: {} as StartInput['info'],
    config: { writer: 'sqlite', outDir: '/tmp/x', baseName: 'x', logging: { level: 'debug' } },
  } as StartInput;
  return { m, input, seen };
}

describe('RunManager', () => {
  it('keeps log lines in their own buffer, so a flood of them cannot evict progress events', async () => {
    const { m, input, seen } = manager((emit) => {
      emit({ type: 'object', object: 'Account', status: 'started' });
      for (let i = 0; i < 3000; i++) emit({ type: 'log', ts, level: 'debug', msg: `line ${i}` });
      emit({ type: 'object', object: 'Account', status: 'done', rows: 5 });
    });
    m.start(input);
    await m.settled();
    const all = m.eventsAfter(0);
    const objects = all.filter((e) => e.event.type === 'object');
    expect(objects).toHaveLength(2);
    const logs = all.filter((e) => e.event.type === 'log');
    expect(logs).toHaveLength(2000);
    expect(logs[0]?.event).toMatchObject({ msg: 'line 1000' });
    // Replay is in sequence order across both buffers.
    const seqs = all.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(all.at(-2)?.event).toMatchObject({ type: 'object', status: 'done' });
    expect(seen[0]).toMatchObject({ logName: 'my-alias', logEvents: 'debug' });
  });
});
