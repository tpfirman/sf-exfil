import { describe, expect, it } from 'vitest';
import { createLogger, formatRecord, type LogRecord, withLogObject } from './logger.js';
import { redact } from './redact.js';

function capture(level: 'debug' | 'info' | 'warn' | 'error' | 'off' = 'debug') {
  const lines: LogRecord[] = [];
  return { lines, sink: { level, write: (r: LogRecord) => lines.push(r) } };
}

describe('logger', () => {
  it('sends each sink only the levels it asks for', () => {
    const all = capture('debug');
    const warn = capture('warn');
    const off = capture('off');
    const log = createLogger([all.sink, warn.sink, off.sink]);
    log.debug('d');
    log.info('i');
    log.warn('w');
    log.error('e');
    expect(all.lines.map((l) => l.level)).toEqual(['debug', 'info', 'warn', 'error']);
    expect(warn.lines.map((l) => l.msg)).toEqual(['w', 'e']);
    expect(off.lines).toEqual([]);
  });

  it('tags lines with the object of the surrounding context, across awaits and in parallel', async () => {
    const c = capture();
    const log = createLogger([c.sink]);
    const work = (o: string) =>
      withLogObject(o, async () => {
        await new Promise((r) => setTimeout(r, 1));
        log.info(`in ${o}`);
      });
    await Promise.all([work('Account'), work('Contact')]);
    log.info('outside');
    expect(c.lines.find((l) => l.msg === 'in Account')?.object).toBe('Account');
    expect(c.lines.find((l) => l.msg === 'in Contact')?.object).toBe('Contact');
    expect(c.lines.find((l) => l.msg === 'outside')?.object).toBeUndefined();
  });

  it('scrubs credentials from every line', () => {
    const c = capture();
    const log = createLogger([c.sink]);
    log.error('Authorization: Bearer 00D000000000000AAA!AQ4AQFakeTokenValue123 failed; sid=abcdef123456 access_token=xyz987654321');
    const msg = c.lines[0]?.msg ?? '';
    expect(msg).not.toMatch(/FakeTokenValue|abcdef123456|xyz987654321/);
    expect(msg).toContain('[redacted');
  });

  it('keeps logging when a sink throws', () => {
    const c = capture();
    const log = createLogger([{ level: 'debug', write: () => { throw new Error('disk full'); } }, c.sink]);
    expect(() => log.info('still here')).not.toThrow();
    expect(c.lines).toHaveLength(1);
  });

  it('remembers when it last wrote at info or above', () => {
    let t = 1000;
    const log = createLogger([], () => new Date(t));
    t = 5000;
    log.debug('quiet');
    expect(log.lastInfoAt).toBe(1000);
    log.info('loud');
    expect(log.lastInfoAt).toBe(5000);
  });

  it('formats one line per record', () => {
    expect(formatRecord({ ts: '2026-12-22T01:02:03.456Z', level: 'warn', msg: 'a\nb', object: 'Account' })).toBe(
      '2026-12-22T01:02:03.456Z WARN  [Account] a ⏎ b',
    );
  });
});

describe('redact', () => {
  it('leaves ordinary text alone', () => {
    const s = 'GET query → 200 in 340 ms; SELECT Id FROM Account WHERE Id > \'001000000000000AAA\'';
    expect(redact(s)).toBe(s);
  });
  it('removes session ids without a Bearer prefix', () => {
    expect(redact('token 00D000000000000AAA!ARsomethingSecret.value')).toBe('token [redacted-session]');
  });
  it('removes token fields in JSON', () => {
    expect(redact('{"access_token":"secretvalue1","x":1}')).not.toContain('secretvalue1');
  });
});
