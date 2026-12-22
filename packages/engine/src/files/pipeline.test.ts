import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { OrgInfo } from '../auth/org.js';
import type { RunConfig } from '../runner/config.js';
import { runExport } from '../runner/run.js';
import { SafeConnection } from '../safe/safe-connection.js';
import { FakeOrg, fields } from '../test/fake-org.js';
import { NO_WAIT, json } from '../test/fake-transport.js';
import { readDuckTable, readSqliteTable, readZip } from '../test/read-output.js';
import { contentVersionFilter, createFilesStage } from './pipeline.js';

const ORG: OrgInfo = { orgId: '00D000000000000AAA', username: 'user@example.com', instanceUrl: 'https://example.my.salesforce.com', apiVersion: '62.0', isSandbox: false };
const md5 = (s: string) => createHash('md5').update(s).digest('hex');
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

const BLOBS: Record<string, string> = {
  '068000000000000001': 'PDF v2 bytes',
  '068000000000000002': 'PDF v1 bytes (old version)',
  '068000000000000003': '<p>Meeting <b>notes</b></p>',
  '068000000000000004': 'corrupted?',
  '068000000000000005': 'never arrives',
  '00P000000000000001': 'legacy attachment body',
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'sfx-files-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function org() {
  const o = new FakeOrg();
  o.add({ describe: { name: 'Account', label: 'Account', custom: false, queryable: true, fields: fields(['Id', 'id'], ['Name', 'string']) }, records: [{ Id: '001000000000000001', Name: 'Acme' }] });
  o.add({
    describe: { name: 'ContentVersion', label: 'Content Version', custom: false, queryable: true, fields: fields(['Id', 'id'], ['Title', 'string'], ['VersionData', 'base64']) },
    records: [
      { Id: '068000000000000001', ContentDocumentId: '069000000000000001', Title: 'Report', PathOnClient: 'C:\\Users\\x\\Report.pdf', FileExtension: 'pdf', FileType: 'PDF', ContentSize: 12, Checksum: md5(BLOBS['068000000000000001'] ?? ''), IsLatest: true },
      { Id: '068000000000000002', ContentDocumentId: '069000000000000001', Title: 'Report', PathOnClient: 'Report.pdf', FileExtension: 'pdf', FileType: 'PDF', ContentSize: 26, Checksum: md5('x'), IsLatest: false },
      { Id: '068000000000000003', ContentDocumentId: '069000000000000002', Title: 'Call notes', PathOnClient: null, FileExtension: 'snote', FileType: 'SNOTE', ContentSize: 27, Checksum: md5(BLOBS['068000000000000003'] ?? ''), IsLatest: true },
      { Id: '068000000000000004', ContentDocumentId: '069000000000000003', Title: 'Bad', PathOnClient: 'bad.png', FileExtension: 'png', FileType: 'PNG', ContentSize: 10, Checksum: md5('different'), IsLatest: true },
      { Id: '068000000000000005', ContentDocumentId: '069000000000000004', Title: 'Gone', PathOnClient: 'gone.txt', FileExtension: 'txt', FileType: 'TEXT', ContentSize: 13, Checksum: null, IsLatest: true },
    ],
  });
  o.add({
    describe: { name: 'Attachment', label: 'Attachment', custom: false, queryable: true, fields: fields(['Id', 'id'], ['Name', 'string'], ['Body', 'base64']) },
    records: [{ Id: '00P000000000000001', ParentId: '001000000000000001', Name: 'contract.docx', ContentType: 'application/msword', BodyLength: 22 }],
  });
  o.add({
    describe: { name: 'ContentDocumentLink', label: 'Link', custom: false, queryable: true, fields: fields(['Id', 'id']) },
    records: [
      { Id: '06A000000000000001', ContentDocumentId: '069000000000000001', LinkedEntityId: '001000000000000001', ShareType: 'V', Visibility: 'AllUsers' },
      { Id: '06A000000000000002', ContentDocumentId: '069000000000000999', LinkedEntityId: '001000000000000002', ShareType: 'V', Visibility: 'AllUsers' },
    ],
  });
  (o.perms as Record<string, boolean>)['PermissionsQueryAllFiles'] = true;
  const downloads: string[] = [];
  /** Files the org answers 404 for (the download fails for that file only). */
  const missing = new Set(['068000000000000005']);
  o.transport.on('GET', /\/sobjects\/(ContentVersion|Attachment)\/(\w+)\/(VersionData|Body)$/, (_r, m) => {
    const id = m[2] ?? '';
    downloads.push(id);
    if (missing.has(id)) return json([{ errorCode: 'NOT_FOUND', message: 'The requested resource does not exist' }], 404);
    return new Response(BLOBS[id] ?? '', { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
  });
  return { o, downloads, missing };
}

function cfg(over: Partial<RunConfig> = {}): RunConfig {
  return { objects: ['Account', 'ContentVersion'], writer: 'sqlite', outDir: path.join(dir, 'out'), baseName: 'export', files: { enabled: true }, ...over };
}

function deps(o: FakeOrg, extra: Record<string, unknown> = {}) {
  return {
    conn: new SafeConnection(o.transport, { apiVersion: '62.0', retry: NO_WAIT }),
    org: ORG,
    toolVersion: '0.0.0-test',
    cacheDir: path.join(dir, 'cache'),
    files: createFilesStage({ sleep: async () => {} }),
    tuning: { sleep: async () => {} },
    ...extra,
  };
}

describe('contentVersionFilter', () => {
  it('builds filters from options', () => {
    expect(contentVersionFilter({ enabled: true })).toBe('IsLatest = true');
    expect(contentVersionFilter({ enabled: true, latestOnly: false })).toBeUndefined();
    expect(contentVersionFilter({ enabled: true, maxSizeBytes: 1000, includeTypes: ['pdf'], excludeTypes: ["x'y"] })).toBe(
      "IsLatest = true AND ContentSize <= 1000 AND FileType IN ('PDF') AND (NOT FileType IN ('X\\'Y'))",
    );
    expect(contentVersionFilter({ enabled: true }, new Date('2026-01-01T00:00:00Z'))).toBe('LastModifiedDate >= 2026-01-01T00:00:00Z AND IsLatest = true');
  });
});

describe('files pipeline', () => {
  it('downloads latest versions, notes and attachments with checksums and links', async () => {
    const { o, downloads } = org();
    const r = await runExport(cfg(), deps(o));
    // One file is missing in the org (404), so the run is partial.
    expect(r.status).toBe('partial');
    expect(downloads.sort()).toEqual(['00P000000000000001', '068000000000000001', '068000000000000003', '068000000000000004', '068000000000000005']);
    const out = path.join(dir, 'out');
    expect(await readFile(path.join(out, 'files/069000000000000001/068000000000000001_Report.pdf'), 'utf8')).toBe('PDF v2 bytes');
    expect(await readFile(path.join(out, 'files/069000000000000002/068000000000000003_Call notes.html'), 'utf8')).toContain('<b>notes</b>');
    expect(await readFile(path.join(out, 'files/Attachment/001000000000000001/00P000000000000001_contract.docx'), 'utf8')).toBe('legacy attachment body');
    if (process.platform !== 'win32') {
      // File names can be sensitive, so the folders are private as well as the files.
      const walk = async (d: string): Promise<string[]> => {
        const found = [`${path.relative(out, d) || '.'}/ ${((await stat(d)).mode & 0o777).toString(8)}`];
        for (const e of await readdir(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) found.push(...(await walk(p)));
          else found.push(`${path.relative(out, p)} ${((await stat(p)).mode & 0o777).toString(8)}`);
        }
        return found;
      };
      for (const entry of await walk(path.join(out, 'files'))) expect(entry).toMatch(entry.includes('/ ') ? / 700$/ : / 600$/);
    }

    expect(r.manifest.files).toMatchObject({ count: 5, downloaded: 4, failed: 1, checksumMatches: 2, checksumMismatches: 1 });
    expect(r.manifest.files?.failures[0]?.id).toBe('068000000000000005');
    expect(r.manifest.warnings.join(' ')).toMatch(/did not match/);

    const db = path.join(out, 'export.sqlite');
    const files = readSqliteTable(db, '_files').rows;
    const report = files.find((x) => x['record_id'] === '068000000000000001');
    expect(report).toMatchObject({ object: 'ContentVersion', checksum_ok: 'true', sha256: sha('PDF v2 bytes'), local_path: 'files/069000000000000001/068000000000000001_Report.pdf' });
    expect(files.find((x) => x['record_id'] === '00P000000000000001')).toMatchObject({ object: 'Attachment', parent_id: '001000000000000001', checksum_ok: null });
    const links = readSqliteTable(db, '_file_links').rows;
    expect(links.map((x) => x['linked_entity_id'])).toEqual(['001000000000000001']);
    // ContentVersion metadata rows are exported as a normal object, without the binary field.
    const cv = readSqliteTable(db, 'ContentVersion');
    expect(cv.columns.map((c) => c.name)).not.toContain('VersionData');
  });

  it('never writes outside the output folder when the org sends hostile IDs', async () => {
    const { o, downloads } = org();
    const cv = o.objects.get('ContentVersion');
    cv?.records.push({ Id: '068000000000000006', ContentDocumentId: '../../../evil', Title: 'x', PathOnClient: 'x.desktop', FileExtension: 'desktop', FileType: 'UNKNOWN', ContentSize: 1, Checksum: null, IsLatest: true });
    cv?.records.push({ Id: '../068000000000007', ContentDocumentId: '069000000000000005', Title: 'y', PathOnClient: 'y.txt', FileExtension: 'txt', FileType: 'TEXT', ContentSize: 1, Checksum: null, IsLatest: true });
    o.objects.get('Attachment')?.records.push({ Id: '00P000000000000002', ParentId: '../../escape', Name: 'z.txt', ContentType: 'text/plain', BodyLength: 1 });
    const r = await runExport(cfg(), deps(o));
    expect(r.status).toBe('partial');
    expect(downloads).not.toContain('068000000000000006');
    expect(downloads).not.toContain('00P000000000000002');
    expect(r.manifest.warnings.join(' ')).toMatch(/3 file record\(s\) had IDs that are not valid/);
    // Nothing appeared beside or above the output folder.
    expect((await readdir(dir)).sort()).toEqual(['cache', 'out']);
    expect(r.manifest.files?.downloaded).toBe(4);
  });

  it('applies type and size filters', async () => {
    const { o, downloads } = org();
    await runExport(cfg({ files: { enabled: true, includeTypes: ['pdf'], attachments: false } }), deps(o));
    expect(downloads).toEqual(['068000000000000001']);
  });

  it('puts files inside the csv zip', async () => {
    const { o } = org();
    await runExport(cfg({ writer: 'csv-zip' }), deps(o));
    const zip = await readZip(path.join(dir, 'out', 'export.zip'));
    expect(zip.get('files/069000000000000001/068000000000000001_Report.pdf')?.toString()).toBe('PDF v2 bytes');
    expect(zip.has('_files.csv')).toBe(true);
    expect(zip.has('_file_links.csv')).toBe(true);
  });

  it('does not start downloads the remaining API allowance cannot cover', async () => {
    const { o, downloads } = org();
    // Objects export normally; by the files phase almost nothing is left above the 20% floor.
    const onEvent = (e: { type: string; phase?: string }) => {
      if (e.type === 'phase' && e.phase === 'files') o.api.used = 79_995;
    };
    const r = await runExport(cfg(), deps(o, { onEvent }));
    expect(r.status).toBe('paused');
    expect(r.stopReason).toMatch(/Downloading \d+ file\(s\) needs about \d+ API calls/);
    expect(downloads).toEqual([]);
  });

  it('resumes downloads without fetching completed files again', async () => {
    const { o, downloads } = org();
    const ac = new AbortController();
    const first = await runExport(
      cfg({ concurrency: { files: 1 } }),
      deps(o, { signal: ac.signal, onEvent: () => downloads.length >= 2 && ac.abort() }),
    );
    expect(first.status).toBe('paused');
    const before = downloads.length;
    expect(before).toBeGreaterThanOrEqual(2);
    const second = await runExport(cfg({ concurrency: { files: 1 } }), deps(o));
    expect(second.status).toBe('partial');
    const again = downloads.slice(before);
    expect(new Set(again).size).toBe(again.length);
    expect(second.manifest.files?.downloaded).toBe(4);
    expect(downloads.filter((d) => d === '068000000000000001')).toHaveLength(1);
  });

  it('retries only the failed file when a partial run is re-run', async () => {
    const { o, downloads, missing } = org();
    const first = await runExport(cfg(), deps(o));
    expect(first.status).toBe('partial');
    expect(first.manifest.run.retryUntil).toBeDefined();
    missing.clear(); // the file is back
    const before = downloads.length;
    const second = await runExport(cfg(), deps(o));
    expect(second.status).toBe('complete');
    expect(second.manifest.run.resumed).toBe(true);
    expect(downloads.slice(before)).toEqual(['068000000000000005']);
    expect(second.manifest.files).toMatchObject({ downloaded: 5, failed: 0 });
    await expect(stat(path.join(dir, 'out', '.sf-exfil'))).rejects.toThrow();
  });

  it('downloads a finished file again when it is no longer on disk', async () => {
    const { o, downloads, missing } = org();
    missing.clear();
    const ac = new AbortController();
    await runExport(cfg({ concurrency: { files: 1 } }), deps(o, { signal: ac.signal, onEvent: () => downloads.length >= 2 && ac.abort() }));
    const done = [...downloads];
    await rm(path.join(dir, 'out', 'files'), { recursive: true, force: true });
    const second = await runExport(cfg({ concurrency: { files: 1 } }), deps(o));
    expect(second.status).toBe('complete');
    for (const id of done) expect(downloads.filter((d) => d === id).length).toBeGreaterThanOrEqual(2);
    expect(second.manifest.files?.downloaded).toBe(5);
  });
});

describe('_file_records', () => {
  function twoLinks() {
    const base = org();
    base.o.objects.get('ContentDocumentLink')?.records.push({ Id: '06A000000000000003', ContentDocumentId: '069000000000000001', LinkedEntityId: '006000000000000001', ShareType: 'V', Visibility: 'AllUsers' });
    return base;
  }
  const pairs = (rows: Array<Record<string, unknown>>) => rows.map((x) => `${String(x['record_id'])}:${String(x['file_id'])}`).sort();
  const want = ['001000000000000001:00P000000000000001', '001000000000000001:068000000000000001', '006000000000000001:068000000000000001'];

  it('joins records to files in SQLite, also after a re-run replaced the tables', async () => {
    const { o } = twoLinks();
    const r = await runExport(cfg(), deps(o));
    expect(r.manifest.files?.layout).toMatch(/files\/<ContentDocumentId>/);
    expect(r.manifest.files?.tables?.['_file_records']).toContain('local_path');
    const db = path.join(dir, 'out', 'export.sqlite');
    expect(pairs(readSqliteTable(db, '_file_records').rows)).toEqual(want);
    await runExport(cfg(), deps(o)); // the first run was partial, so this retries and rewrites the meta tables
    const rows = readSqliteTable(db, '_file_records').rows;
    expect(pairs(rows)).toEqual(want);
    expect(rows.find((x) => x['file_id'] === '068000000000000001')?.['local_path']).toBe('files/069000000000000001/068000000000000001_Report.pdf');
  });

  it('joins records to files in DuckDB', async () => {
    const { o } = twoLinks();
    await runExport(cfg({ writer: 'duckdb' }), deps(o));
    expect(pairs((await readDuckTable(path.join(dir, 'out', 'export.duckdb'), '_file_records')).rows)).toEqual(want);
  });

  it('explains the join in the CSV zip', async () => {
    const { o } = twoLinks();
    const r = await runExport(cfg({ writer: 'csv-zip' }), deps(o));
    const zip = await readZip(r.outputs[0] as string);
    expect(zip.get('README-files.txt')?.toString('utf8')).toMatch(/_file_links\.content_document_id/);
  });
});

describe('files scope "linked"', () => {
  function linkedOrg() {
    const base = org();
    const { o } = base;
    o.add({ describe: { name: 'User', label: 'User', custom: false, queryable: true, fields: fields(['Id', 'id'], ['Name', 'string']) }, records: [{ Id: '005000000000000001', Name: 'Owner' }], global: { keyPrefix: '005' } });
    o.add({
      describe: { name: 'ContentDocument', label: 'Document', custom: false, queryable: true, fields: fields(['Id', 'id']) },
      records: ['069000000000000001', '069000000000000002', '069000000000000003', '069000000000000004'].map((Id) => ({ Id })),
    });
    const cdl = o.objects.get('ContentDocumentLink');
    if (!cdl) throw new Error('no ContentDocumentLink');
    cdl.records = [
      // On an exported Account: downloaded. Its owner link comes along in _file_links.
      { Id: '06A000000000000001', ContentDocumentId: '069000000000000001', LinkedEntityId: '001000000000000001', ShareType: 'V', Visibility: 'AllUsers' },
      { Id: '06A000000000000002', ContentDocumentId: '069000000000000001', LinkedEntityId: '005000000000000001', ShareType: 'I', Visibility: 'AllUsers' },
      // Only on its (exported) owner: skipped and counted.
      { Id: '06A000000000000003', ContentDocumentId: '069000000000000002', LinkedEntityId: '005000000000000001', ShareType: 'I', Visibility: 'AllUsers' },
      // On an Account this run didn't export: skipped.
      { Id: '06A000000000000004', ContentDocumentId: '069000000000000003', LinkedEntityId: '001000000000000999', ShareType: 'V', Visibility: 'AllUsers' },
    ];
    cdl.requireFilterOn = 'ContentDocumentId';
    o.objects.get('Attachment')?.records.push({ Id: '00P000000000000002', ParentId: '001000000000000999', Name: 'other.txt', ContentType: 'text/plain', BodyLength: 5 });
    return base;
  }

  it('downloads only files attached to exported records', async () => {
    const { o, downloads } = linkedOrg();
    const r = await runExport(cfg({ objects: ['Account', 'User'], files: { enabled: true, scope: 'linked' } }), deps(o));
    expect(r.status).toBe('complete');
    expect(downloads.sort()).toEqual(['00P000000000000001', '068000000000000001']);
    expect(r.manifest.files).toMatchObject({ scope: 'linked', count: 2, downloaded: 2, candidates: 5, relevant: 2, ignoredOwnerOnly: 1 });
    const db = path.join(dir, 'out', 'export.sqlite');
    expect(readSqliteTable(db, '_files').rows.map((x) => x['record_id']).sort()).toEqual(['00P000000000000001', '068000000000000001']);
    expect(readSqliteTable(db, '_file_links').rows.map((x) => x['id']).sort()).toEqual(['06A000000000000001', '06A000000000000002']);
  });

  it('does not filter linked files by date: they follow the exported records', async () => {
    const { o, downloads } = linkedOrg();
    const r = await runExport(cfg({ objects: ['Account', 'User'], modifiedSince: '2026-01-01', files: { enabled: true, scope: 'linked' } }), deps(o));
    expect(r.status).toBe('complete');
    expect(downloads.sort()).toEqual(['00P000000000000001', '068000000000000001']);
    const queries = o.transport.requests.map((q) => decodeURIComponent(q.path)).filter((q) => /FROM (ContentVersion|Attachment)/.test(q));
    expect(queries.length).toBeGreaterThan(0);
    expect(queries.some((q) => q.includes('LastModifiedDate >='))).toBe(false);
  });

  it('honours a custom ignore list', async () => {
    const { o, downloads } = linkedOrg();
    const r = await runExport(cfg({ objects: ['Account', 'User'], files: { enabled: true, scope: 'linked', linkedIgnore: [], attachments: false } }), deps(o));
    expect(downloads.sort()).toEqual(['068000000000000001', '068000000000000003']);
    expect(r.manifest.files).toMatchObject({ ignoredOwnerOnly: 0, relevant: 2 });
  });

  it('warns and downloads nothing when no exported object recorded IDs', async () => {
    const { o, downloads } = linkedOrg();
    const r = await runExport(cfg({ objects: ['ContentVersion'], files: { enabled: true, scope: 'linked', attachments: false } }), deps(o));
    expect(downloads).toEqual([]);
    expect(r.manifest.warnings.join(' ')).toMatch(/No record IDs/);
  });

  it('reports the default scope as "all"', async () => {
    const { o } = linkedOrg();
    const r = await runExport(cfg(), deps(o));
    expect(r.manifest.files?.scope).toBe('all');
    expect(r.manifest.files?.candidates).toBeUndefined();
  });
});
