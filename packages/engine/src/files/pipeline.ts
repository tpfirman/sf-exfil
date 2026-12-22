import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { FieldDescribe } from '../discovery/types.js';
import { ApiError, CancelledError, SfExfilError } from '../errors.js';
import { isRetryable } from '../http/retry.js';
import type { FilesManifest } from '../manifest/manifest.js';
import { readRestKeyset } from '../query/rest-keyset.js';
import { restQueryAll } from '../query/rest.js';
import { soqlString } from '../query/soql.js';
import type { Cell } from '../query/source.js';
import type { SafeConnection } from '../safe/safe-connection.js';
import type { FilesConfig } from '../runner/config.js';
import { CONFIG_DEFAULTS } from '../runner/config.js';
import { runPool } from '../runner/pool.js';
import { BUDGET_OVERHEAD } from '../planner/plan.js';
import type { FilesStage, FilesStageContext } from '../runner/run.js';
import { downloadBlob } from './download.js';
import { insideDir, safeFileName, withExtension } from './naming.js';
import { isSalesforceId } from '../util/sf-id.js';
import { soqlDateTime } from '../util/cutoff.js';
import { NOOP_LOGGER } from '../log/logger.js';

export type FileItem = {
  id: string;
  object: 'ContentVersion' | 'Attachment';
  /** ContentDocumentId (ContentVersion) or ParentId (Attachment). */
  groupId: string;
  title: string;
  fileType: string | null;
  size: number | null;
  /** Salesforce MD5 checksum (ContentVersion only). */
  md5: string | null;
  /** Path relative to the output folder, always with forward slashes. */
  relPath: string;
  blobPath: string;
};

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

const f = (name: string, type = 'string'): FieldDescribe => ({ name, label: name, type });

const CV_FIELDS = [
  f('Id', 'id'),
  f('ContentDocumentId', 'reference'),
  f('Title'),
  f('PathOnClient'),
  f('FileExtension'),
  f('FileType'),
  f('ContentSize', 'int'),
  f('Checksum'),
];
const ATT_FIELDS = [f('Id', 'id'), f('ParentId', 'reference'), f('Name'), f('ContentType'), f('BodyLength', 'int')];

function inList(field: string, values: string[]): string {
  return `${field} IN (${values.map((v) => soqlString(v.toUpperCase())).join(', ')})`;
}

export function contentVersionFilter(cfg: FilesConfig, cutoffAt?: Date): string | undefined {
  const parts: string[] = [];
  if (cutoffAt) parts.push(`LastModifiedDate >= ${soqlDateTime(cutoffAt)}`);
  if (cfg.latestOnly !== false) parts.push('IsLatest = true');
  if (cfg.maxSizeBytes !== undefined) parts.push(`ContentSize <= ${Math.trunc(cfg.maxSizeBytes)}`);
  if (cfg.includeTypes?.length) parts.push(inList('FileType', cfg.includeTypes));
  if (cfg.excludeTypes?.length) parts.push(`(NOT ${inList('FileType', cfg.excludeTypes)})`);
  return parts.length ? parts.join(' AND ') : undefined;
}

function extOf(name: string): string {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(i + 1).toUpperCase() : '';
}

function attachmentAllowed(name: string, cfg: FilesConfig): boolean {
  const ext = extOf(name);
  if (cfg.includeTypes?.length && !cfg.includeTypes.some((t) => t.toUpperCase() === ext)) return false;
  if (cfg.excludeTypes?.length && cfg.excludeTypes.some((t) => t.toUpperCase() === ext)) return false;
  return true;
}

/** Rows whose IDs don't look like Salesforce IDs; never downloaded, because IDs become folder names. */
type Rejected = { count: number };

async function* listContentVersions(conn: SafeConnection, cfg: FilesConfig, rejected: Rejected, cutoffAt: Date | undefined, signal?: AbortSignal): AsyncGenerator<FileItem> {
  const where = contentVersionFilter(cfg, cutoffAt);
  for await (const item of readRestKeyset(conn, { object: 'ContentVersion', fields: CV_FIELDS, ...(where ? { where } : {}), signal })) {
    for (const r of item.batch.rows) {
      const [id, docId, title, pathOnClient, ext, fileType, size, checksum] = r;
      if (!isSalesforceId(id) || !isSalesforceId(docId)) {
        rejected.count++;
        continue;
      }
      const isNote = fileType === 'SNOTE';
      const base = isNote ? withExtension(title ?? 'note', 'html') : withExtension(pathOnClient?.split(/[\\/]/).pop() || title || 'file', ext);
      const name = safeFileName(base);
      yield {
        id,
        object: 'ContentVersion',
        groupId: docId,
        title: title ?? '',
        fileType: fileType ?? null,
        size: size === null || size === undefined ? null : Number(size),
        md5: checksum ?? null,
        relPath: `files/${docId}/${id}_${name}`,
        blobPath: `sobjects/ContentVersion/${id}/VersionData`,
      };
    }
  }
}

async function* listAttachments(conn: SafeConnection, cfg: FilesConfig, rejected: Rejected, cutoffAt: Date | undefined, signal?: AbortSignal): AsyncGenerator<FileItem> {
  const parts = [
    cfg.maxSizeBytes !== undefined ? `BodyLength <= ${Math.trunc(cfg.maxSizeBytes)}` : undefined,
    cutoffAt ? `LastModifiedDate >= ${soqlDateTime(cutoffAt)}` : undefined,
  ].filter((x): x is string => !!x);
  const where = parts.length ? parts.join(' AND ') : undefined;
  for await (const item of readRestKeyset(conn, { object: 'Attachment', fields: ATT_FIELDS, ...(where ? { where } : {}), signal })) {
    for (const r of item.batch.rows) {
      const [id, parentId, name, , size] = r;
      if (!isSalesforceId(id) || !isSalesforceId(parentId)) {
        rejected.count++;
        continue;
      }
      if (!attachmentAllowed(name ?? '', cfg)) continue;
      yield {
        id,
        object: 'Attachment',
        groupId: parentId,
        title: name ?? '',
        fileType: extOf(name ?? '') || null,
        size: size === null || size === undefined ? null : Number(size),
        md5: null,
        relPath: `files/Attachment/${parentId}/${id}_${safeFileName(name)}`,
        blobPath: `sobjects/Attachment/${id}/Body`,
      };
    }
  }
}

/** Query ContentDocumentLink for the given documents, 200 ids per query (ContentDocumentLink requires a filter). */
export async function fetchLinks(conn: SafeConnection, docIds: string[], signal?: AbortSignal): Promise<Cell[][]> {
  const rows: Cell[][] = [];
  const unique = [...new Set(docIds)];
  for (let i = 0; i < unique.length; i += 200) {
    const chunk = unique.slice(i, i + 200);
    const soql = `SELECT Id, ContentDocumentId, LinkedEntityId, ShareType, Visibility FROM ContentDocumentLink WHERE ContentDocumentId IN (${chunk.map(soqlString).join(', ')})`;
    const recs = await restQueryAll<Record<string, string | null>>(conn, soql, { signal });
    for (const r of recs) rows.push([r['Id'] ?? null, r['ContentDocumentId'] ?? null, r['LinkedEntityId'] ?? null, r['ShareType'] ?? null, r['Visibility'] ?? null]);
  }
  return rows;
}

async function canQueryAllFiles(conn: SafeConnection, signal?: AbortSignal): Promise<boolean | undefined> {
  try {
    const r = await restQueryAll<{ PermissionsQueryAllFiles?: boolean }>(conn, 'SELECT PermissionsQueryAllFiles FROM UserPermissionAccess', { signal });
    return r[0]?.PermissionsQueryAllFiles === true;
  } catch (e) {
    if (e instanceof ApiError) return undefined;
    throw e;
  }
}

/**
 * Files pipeline: list ContentVersion (incl. ContentNote) and Attachment binaries, download them
 * with checksums (resumable via the journal), and record `_files` / `_file_links` metadata.
 */
export function createFilesStage(opts: { sleep?: (ms: number) => Promise<void> } = {}): FilesStage {
  return async (ctx: FilesStageContext): Promise<FilesManifest> => {
    const { conn, cfg, journal, writer, signal, emit } = ctx;
    const log = ctx.log ?? NOOP_LOGGER;
    const fcfg: FilesConfig = cfg.files ?? { enabled: true };
    const outDir = path.dirname(ctx.filesDir);

    if ((await canQueryAllFiles(conn, signal)) === false) {
      emit({
        type: 'warning',
        message: 'Your user lacks "Query All Files"; only files shared with you will be downloaded.',
      });
    }

    const items: FileItem[] = [];
    const rejected: Rejected = { count: 0 };
    for await (const it of listContentVersions(conn, fcfg, rejected, ctx.cutoffAt, signal)) items.push(it);
    if (fcfg.attachments !== false) for await (const it of listAttachments(conn, fcfg, rejected, ctx.cutoffAt, signal)) items.push(it);
    if (rejected.count > 0) {
      emit({
        type: 'warning',
        message: `${rejected.count} file record(s) had IDs that are not valid Salesforce IDs and were not downloaded.`,
      });
    }

    // One call per download plus the link queries; refuse up front rather than stall at the floor.
    const toDownload = items.filter((it) => journal.file(it.id)?.status !== 'done').length;
    const docCount = new Set(items.filter((i) => i.object === 'ContentVersion').map((i) => i.groupId)).size;
    const needed = Math.ceil((toDownload + Math.ceil(docCount / 200)) * BUDGET_OVERHEAD);
    log.info(`Listed ${items.length} file(s); ${toDownload} to download (about ${needed} API calls with the safety margin).`);
    const headroom = ctx.apiHeadroom();
    if (headroom === undefined) throw new SfExfilError("Could not read the org's daily API allowance; file downloads were not started.");
    if (needed > headroom) {
      throw new SfExfilError(
        `Downloading ${toDownload} file(s) needs about ${needed} API calls including a safety margin, ` +
          `but only ${headroom} can be used before the safety floor. Re-run when the daily allowance has recovered.`,
      );
    }

    const manifest: FilesManifest = {
      count: items.length,
      downloaded: 0,
      failed: 0,
      skipped: 0,
      totalBytes: 0,
      checksumMatches: 0,
      checksumMismatches: 0,
      failures: [],
    };
    let done = 0;
    const report = () => emit({ type: 'files', done, total: items.length, failed: manifest.failed });

    let paused = false;
    await runPool(
      items,
      cfg.concurrency?.files ?? CONFIG_DEFAULTS.fileConcurrency,
      async (it) => {
        if (ctx.shouldPause()) {
          paused = true;
          return;
        }
        const prev = journal.file(it.id);
        const dest = insideDir(outDir, it.relPath);
        // Skip a finished file only while it is still there (an encrypted output moves files into
        // its zip, and a resumed partial run must not drop them from the new one).
        if (prev?.status === 'done' && dest && (await exists(dest))) {
          done++;
          return;
        }
        try {
          if (!dest) throw new ApiError(400, 'INVALID_PATH', 'The file path would fall outside the output folder.', it.blobPath);
          const r = await downloadBlob(conn, it.blobPath, dest, {
            signal,
            ...(opts.sleep ? { sleep: opts.sleep } : {}),
          });
          const checksumOk = it.md5 === null ? null : r.md5.toLowerCase() === it.md5.toLowerCase() ? 1 : 0;
          journal.setFile({ id: it.id, status: 'done', path: it.relPath, size: r.size, sha256: r.sha256, checksumOk, error: null });
          log.debug(`Downloaded ${it.object} ${it.id} (${r.size} bytes${checksumOk === 0 ? ', checksum mismatch' : ''}).`);
        } catch (e) {
          if (signal?.aborted) throw new CancelledError();
          if (!(e instanceof ApiError) || isRetryable(e)) throw e;
          journal.setFile({ id: it.id, status: 'failed', path: null, size: null, sha256: null, checksumOk: null, error: e.message });
          log.warn(`Download of ${it.object} ${it.id} failed: ${e.message}`);
        }
        done++;
        if (done % 25 === 0) report();
      },
      () => paused || signal?.aborted === true,
    );
    report();
    if (signal?.aborted) throw new CancelledError();

    // Summarise from the journal so resumed runs count earlier downloads too.
    const fileRows: Cell[][] = [];
    for (const it of items) {
      const j = journal.file(it.id);
      if (j?.status === 'done') {
        manifest.downloaded++;
        manifest.totalBytes += j.size ?? 0;
        if (j.checksumOk === 1) manifest.checksumMatches++;
        if (j.checksumOk === 0) manifest.checksumMismatches++;
      } else if (j?.status === 'failed') {
        manifest.failed++;
        manifest.failures.push({ id: it.id, error: j.error ?? 'unknown' });
      } else {
        manifest.skipped++;
      }
      fileRows.push([
        it.id,
        it.object,
        it.object === 'ContentVersion' ? it.groupId : null,
        it.object === 'Attachment' ? it.groupId : null,
        it.title,
        it.fileType,
        j?.size !== undefined && j?.size !== null ? String(j.size) : it.size !== null ? String(it.size) : null,
        j?.status === 'done' ? (j.path ?? it.relPath) : null,
        j?.sha256 ?? null,
        it.md5,
        j?.checksumOk === null || j?.checksumOk === undefined ? null : j.checksumOk === 1 ? 'true' : 'false',
        j?.status ?? 'pending',
        j?.error ?? null,
      ]);
    }
    await writer.writeMetaTable(
      '_files',
      ['record_id', 'object', 'content_document_id', 'parent_id', 'title', 'file_type', 'size', 'local_path', 'sha256', 'sf_md5', 'checksum_ok', 'status', 'error'],
      fileRows,
    );
    const docIds = items.filter((i) => i.object === 'ContentVersion').map((i) => i.groupId);
    if (!paused && docIds.length > 0) {
      await writer.writeMetaTable(
        '_file_links',
        ['id', 'content_document_id', 'linked_entity_id', 'share_type', 'visibility'],
        await fetchLinks(conn, docIds, signal),
      );
    }
    if (manifest.checksumMismatches > 0) {
      emit({ type: 'warning', message: `${manifest.checksumMismatches} file(s) did not match Salesforce's checksum.` });
    }
    if (paused && !ctx.shouldPause()) throw new SfExfilError('File downloads stopped unexpectedly.');
    return manifest;
  };
}
