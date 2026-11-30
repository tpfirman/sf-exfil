import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../errors.js';
import { loadLastError, sanitizeError, saveLastError } from './diag.js';

describe('sanitizeError', () => {
  it('keeps type and code, drops message and paths', () => {
    const e = new ApiError(400, 'INVALID_FIELD', "No such column 'Secret_Revenue__c' on Customer_PII__c", '/services/data/v62.0/query');
    e.stack = [
      `ApiError: ${e.message}`,
      '    at toApiError (/home/alice/projects/acme/node_modules/@sf-exfil/engine/dist/safe/safe-connection.js:41:12)',
      '    at async run (file:///Users/bob/sf-exfil/dist/runner/run.js:10:5)',
      '    at C:\\Users\\carol\\AppData\\sf\\dist\\x.js:1:1',
      '    at fetch (https://example.my.salesforce.com/services/data)',
    ].join('\n');
    const d = sanitizeError(Object.assign(e, { code: 'ECONNRESET' }));
    const text = JSON.stringify(d);
    expect(d.name).toBe('ApiError');
    expect(d.code).toBe('ECONNRESET');
    expect(d.stack[0]).toBe('at toApiError (<path>/safe-connection.js:41:12)');
    for (const leak of ['alice', 'bob', 'carol', 'acme', 'Secret_Revenue__c', 'Customer_PII__c', 'example.my.salesforce.com']) {
      expect(text).not.toContain(leak);
    }
  });

  it('round-trips the last error file', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'sfx-diag-'));
    try {
      await saveLastError(new TypeError('boom /secret/path'), dir);
      const d = await loadLastError(dir);
      expect(d?.name).toBe('TypeError');
      expect(JSON.stringify(d)).not.toContain('/secret/path');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
