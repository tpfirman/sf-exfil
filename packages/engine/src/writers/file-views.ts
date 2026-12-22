/**
 * `_file_records`: one row per (record, file) pair, so "the files of record X" is one join. It
 * unions ContentDocument links (`_file_links`) and classic Attachment parents (`_files.parent_id`).
 * Created by the database writers at close whenever `_files` exists.
 */
export const FILE_RECORDS_VIEW = '_file_records';

const COLS = 'f.record_id AS file_id, f.object, f.title, f.file_type, f.size, f.local_path, f.sha256, f.checksum_ok, f.status';

export function fileRecordsViewSql(hasLinks: boolean): string {
  const attachments = `SELECT f.parent_id AS record_id, ${COLS} FROM "_files" f WHERE f.object = 'Attachment'`;
  const linked = `SELECT l.linked_entity_id AS record_id, ${COLS} FROM "_file_links" l JOIN "_files" f ON f.content_document_id = l.content_document_id`;
  return `CREATE VIEW "${FILE_RECORDS_VIEW}" AS ${hasLinks ? `${linked} UNION ALL ` : ''}${attachments}`;
}

/** Shown in the CSV zip (no views there) and summarised in the manifest. */
export const FILES_README = `Files in this export
====================

Binaries are stored as files, never inside the tables:
  files/<ContentDocumentId>/<ContentVersionId>_<name>   Salesforce Files and Notes (Notes as .html)
  files/Attachment/<ParentId>/<AttachmentId>_<name>     classic Attachments
For encrypted output the same tree is inside <name>-files.zip.

_files.csv        one row per downloaded file (record_id = ContentVersion or Attachment Id,
                  content_document_id, parent_id, local_path relative to the export folder,
                  sha256, sf_md5, checksum_ok, status, error)
_file_links.csv   ContentDocumentLink rows: content_document_id -> linked_entity_id

To list the files of a record, join _file_links.content_document_id to
_files.content_document_id and filter on linked_entity_id, then add the
Attachment rows of _files whose parent_id is the record. SQLite and DuckDB
exports have this join as the view _file_records (record_id, file_id, ...).
`;

/** Manifest description of the file tables (`files.tables`). */
export const FILE_TABLES = {
  _files: ['record_id', 'object', 'content_document_id', 'parent_id', 'title', 'file_type', 'size', 'local_path', 'sha256', 'sf_md5', 'checksum_ok', 'status', 'error'],
  _file_links: ['id', 'content_document_id', 'linked_entity_id', 'share_type', 'visibility'],
  _file_records: ['record_id', 'file_id', 'object', 'title', 'file_type', 'size', 'local_path', 'sha256', 'checksum_ok', 'status'],
};

export const FILES_LAYOUT = 'files/<ContentDocumentId>/<ContentVersionId>_<name>; files/Attachment/<ParentId>/<AttachmentId>_<name>';
