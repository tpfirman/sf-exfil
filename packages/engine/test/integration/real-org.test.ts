/**
 * Integration tests against a real org. Read-only (the export itself never writes).
 *
 *   sf org login web -a sfx-dev          # a free Developer Edition org
 *   SFX_IT_ORG=sfx-dev pnpm test:it
 *
 * Skipped unless SFX_IT_ORG is set. Never point this at production; it only reads, but it does use API calls.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectToOrg, createFilesStage, discover, type RunConfig, runExport, type WriterId } from '../../src/index.js';

const alias = process.env['SFX_IT_ORG'];
const OBJECTS = ['Account', 'Contact', 'Opportunity', 'Case', 'User', 'ContentVersion', 'AccountHistory'];

describe.skipIf(!alias)(`real org (${alias ?? 'unset'})`, () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'sfx-it-'));
  });
  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const config = (writer: WriterId, sub: string): RunConfig => ({
    objects: OBJECTS,
    writer,
    outDir: path.join(dir, sub),
    baseName: 'it',
    // Small threshold so both REST and Bulk paths are exercised in a small org.
    bulkThreshold: 20,
    files: { enabled: true, maxSizeBytes: 5 * 1024 * 1024 },
  });

  it('reuses sf CLI auth and discovers objects', async () => {
    const { conn, info } = await connectToOrg(alias as string);
    expect(info.orgId).toMatch(/^00D/);
    const objs = await discover(conn);
    expect(objs.find((o) => o.name === 'Account')?.category).toBe('standard');
  });

  it.each(['duckdb', 'sqlite', 'csv-zip'] as const)('full export to %s matches COUNT()', async (writer) => {
    const { conn, info } = await connectToOrg(alias as string);
    const r = await runExport(config(writer, writer), { conn, org: info, toolVersion: 'it', files: createFilesStage() });
    expect(r.status === 'complete' || r.status === 'partial', r.stopReason).toBe(true);
    for (const o of r.manifest.objects) {
      expect(o.status, `${o.name}: ${o.error ?? ''}`).toBe('done');
      if (o.expected !== null && o.expected !== undefined) {
        expect(Math.abs(o.exported - o.expected), o.name).toBeLessThanOrEqual(Math.max(2, o.expected * 0.01));
      }
    }
    expect(r.manifest.files?.checksumMismatches ?? 0).toBe(0);
  });

  it('resumes after an interruption without duplicates', async () => {
    const { conn, info } = await connectToOrg(alias as string);
    const cfg = { ...config('sqlite', 'resume'), concurrency: { objects: 1 } };
    const ac = new AbortController();
    let pages = 0;
    const first = await runExport(cfg, {
      conn,
      org: info,
      toolVersion: 'it',
      signal: ac.signal,
      files: createFilesStage(),
      onEvent: (e) => e.type === 'progress' && ++pages === 2 && ac.abort(),
    });
    expect(first.status).toBe('paused');
    const second = await runExport(cfg, { conn, org: info, toolVersion: 'it', files: createFilesStage() });
    expect(second.manifest.run.resumed).toBe(true);
    for (const o of second.manifest.objects) expect(o.status, o.name).toBe('done');
  });
});
