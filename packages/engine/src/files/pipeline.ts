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
import { REGISTRY } from '../discovery/classify.js';
import { readDriven } from '../query/driven.js';
import { describeGlobal } from '../discovery/describe.js';
import { FILE_TABLES, FILES_LAYOUT } from '../writers/file-views.js';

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

/** Pages of ContentVersion rows: all of them, or (linked scope) those of the given documents, 200 at a time. */
async function* contentVersionPages(
  conn: SafeConnection,
  cfg: FilesConfig,
  docIds: string[] | undefined,
  cutoffAt: Date | undefined,
  signal?: AbortSignal,
): AsyncGenerator<Cell[][]> {
  const filter = contentVersionFilter(cfg, cutoffAt);
  if (!docIds) {
    for await (const item of readRestKeyset(conn, { object: 'ContentVersion', fields: CV_FIELDS, ...(filter ? { where: filter } : {}), signal })) yield item.batch.rows;
    return;
  }
  const ids = [...new Set(docIds)].sort();
  for (let i = 0; i < ids.length; i += LINK_BATCH) {
    const where = [`ContentDocumentId IN (${ids.slice(i, i + LINK_BATCH).map(soqlString).join(', ')})`, filter ? `(${filter})` : undefined].filter(Boolean).join(' AND ');
    for await (const item of readRestKeyset(conn, { object: 'ContentVersion', fields: CV_FIELDS, where, signal })) yield item.batch.rows;
  }
}

async function* listContentVersions(
  conn: SafeConnection,
  cfg: FilesConfig,
  rejected: Rejected,
  docIds: string[] | undefined,
  cutoffAt: Date | undefined,
  signal?: AbortSignal,
): AsyncGenerator<FileItem> {
  for await (const rows of contentVersionPages(conn, cfg, docIds, cutoffAt, signal)) {
    for (const r of rows) {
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

async function* listAttachments(
  conn: SafeConnection,
  cfg: FilesConfig,
  rejected: Rejected,
  keep: (parentId: string) => boolean,
  cutoffAt: Date | undefined,
  signal?: AbortSignal,
): AsyncGenerator<FileItem> {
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
      if (!attachmentAllowed(name ?? '', cfg) || !keep(parentId)) continue;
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

const LINK_FIELDS = [f('Id', 'id'), f('ContentDocumentId', 'reference'), f('LinkedEntityId', 'reference'), f('ShareType', 'picklist'), f('Visibility', 'picklist')];
const LINK_BATCH = 200;

function linkDrivenBy() {
  return REGISTRY.drivenBy['ContentDocumentLink'] ?? { keyObject: 'ContentDocument', field: 'ContentDocumentId', batch: LINK_BATCH };
}

/** ContentDocumentLink rows for the given documents, read in batches of their IDs (the same reader as the object export). */
export async function fetchLinks(conn: SafeConnection, docIds: string[], signal?: AbortSignal): Promise<Cell[][]> {
  const rows: Cell[][] = [];
  for await (const item of readDriven(conn, { object: 'ContentDocumentLink', fields: LINK_FIELDS, drivenBy: linkDrivenBy(), keyIds: docIds, ...(signal ? { signal } : {}) })) {
    rows.push(...item.batch.rows);
  }
  return rows;
}

/** Objects whose links don't make a file relevant on their own: every file has an owner and most sit in a library. */
export const DEFAULT_LINKED_IGNORE = ['User', 'Group', 'ContentWorkspace', 'CollaborationGroup'];
/** Their standard key prefixes, used when describeGlobal doesn't report one. */
const KNOWN_PREFIXES: Record<string, string> = { User: '005', Group: '00G', ContentWorkspace: '058', CollaborationGroup: '0F9' };

export type LinkedSelection = {
  /** Documents with a link to an exported record that isn't of an ignored object. */
  docIds: string[];
  /** The links of those documents, for `_file_links`. */
  links: Cell[][];
  /** Documents seen (with at least one link visible to the user). */
  candidates: number;
  /** Documents whose only links to exported records are to ignored objects (owners, libraries). */
  ignoredOwnerOnly: number;
};

/**
 * Linked scope: read every ContentDocumentLink once, in batches of ContentDocument IDs, and keep
 * the documents linked to a record this run exported. Rows are kept only for those documents.
 */
export async function selectLinkedDocuments(
  conn: SafeConnection,
  wasExported: (id: string) => boolean,
  ignore: string[],
  signal?: AbortSignal,
): Promise<LinkedSelection> {
  const prefixes = new Set<string>();
  const wanted = new Set(ignore);
  for (const g of await describeGlobal(conn, signal)) if (wanted.has(g.name) && g.keyPrefix) prefixes.add(g.keyPrefix);
  for (const name of ignore) if (KNOWN_PREFIXES[name]) prefixes.add(KNOWN_PREFIXES[name]);

  const out: LinkedSelection = { docIds: [], links: [], candidates: 0, ignoredOwnerOnly: 0 };
  for await (const item of readDriven(conn, { object: 'ContentDocumentLink', fields: LINK_FIELDS, drivenBy: linkDrivenBy(), ...(signal ? { signal } : {}) })) {
    const byDoc = new Map<string, Cell[][]>();
    for (const r of item.batch.rows) {
      const doc = r[1];
      if (!doc) continue;
      const list = byDoc.get(doc) ?? [];
      list.push(r);
      byDoc.set(doc, list);
    }
    for (const [doc, rows] of byDoc) {
      out.candidates++;
      let relevant = false;
      let ignoredHit = false;
      for (const r of rows) {
        const target = r[2];
        if (!target || !wasExported(target)) continue;
        if (prefixes.has(target.slice(0, 3))) ignoredHit = true;
        else relevant = true;
      }
      if (relevant) {
        out.docIds.push(doc);
        out.links.push(...rows);
      } else if (ignoredHit) out.ignoredOwnerOnly++;
    }
  }
  return out;
}

export async function canQueryAllFiles(conn: SafeConnection, signal?: AbortSignal): Promise<boolean | undefined> {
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
    const linked = fcfg.scope === 'linked';
    // Linked files follow the (already date-filtered) records, so only the "all" scope filters files by date.
    const fileCutoff = linked ? undefined : ctx.cutoffAt;
    let selection: LinkedSelection | undefined;
    let attachmentsSeen = 0;
    if (linked) {
      if (journal.exportedIdCount() === 0) {
        emit({ type: 'warning', message: 'No record IDs were recorded for this run, so the "linked" files scope finds no files.' });
      }
      selection = await selectLinkedDocuments(conn, (id) => journal.wasExported(id), fcfg.linkedIgnore ?? DEFAULT_LINKED_IGNORE, signal);
      log.info(
        `Linked scope: ${selection.docIds.length} of ${selection.candidates} document(s) are attached to exported records` +
          (selection.ignoredOwnerOnly ? ` (${selection.ignoredOwnerOnly} linked only to users, groups or libraries).` : '.'),
      );
    }
    if (!selection || selection.docIds.length > 0) {
      for await (const it of listContentVersions(conn, fcfg, rejected, selection?.docIds, fileCutoff, signal)) items.push(it);
    }
    if (fcfg.attachments !== false) {
      const keep = (parentId: string) => {
        attachmentsSeen++;
        return !linked || journal.wasExported(parentId);
      };
      for await (const it of listAttachments(conn, fcfg, rejected, keep, fileCutoff, signal)) items.push(it);
    }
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
      layout: FILES_LAYOUT,
      tables: FILE_TABLES,
      scope: linked ? 'linked' : 'all',
      ...(selection
        ? {
            candidates: selection.candidates + attachmentsSeen,
            relevant: selection.docIds.length + items.filter((i) => i.object === 'Attachment').length,
            ignoredOwnerOnly: selection.ignoredOwnerOnly,
          }
        : {}),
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
      FILE_TABLES._files,
      fileRows,
    );
    const docIds = items.filter((i) => i.object === 'ContentVersion').map((i) => i.groupId);
    const listed = new Set(docIds);
    if (!paused && docIds.length > 0) {
      await writer.writeMetaTable(
        '_file_links',
        FILE_TABLES._file_links,
        selection ? selection.links.filter((r) => r[1] && listed.has(r[1])) : await fetchLinks(conn, docIds, signal),
      );
    }
    if (manifest.checksumMismatches > 0) {
      emit({ type: 'warning', message: `${manifest.checksumMismatches} file(s) did not match Salesforce's checksum.` });
    }
    if (paused && !ctx.shouldPause()) throw new SfExfilError('File downloads stopped unexpectedly.');
    return manifest;
  };
}
