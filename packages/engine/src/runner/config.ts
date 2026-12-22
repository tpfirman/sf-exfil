import type { HistoryRule, SelectionPreset } from '../discovery/discover.js';
import type { LogSetting } from '../log/logger.js';
import type { ColumnMode, WriterId } from '../writers/types.js';

export type FilesConfig = {
  enabled: boolean;
  /** Only the latest ContentVersion of each document (default true). */
  latestOnly?: boolean;
  /** Skip binaries larger than this many bytes. */
  maxSizeBytes?: number;
  /** Only these FileType values (e.g. PDF, PNG). Case-insensitive. */
  includeTypes?: string[];
  /** Never these FileType values. */
  excludeTypes?: string[];
  /** Include legacy Attachment bodies (default true). */
  attachments?: boolean;
  /**
   * `all` (default): every file in the org. `linked`: only files attached to a record this export
   * holds (ContentDocumentLink LinkedEntityId, or an Attachment's ParentId).
   */
  scope?: 'all' | 'linked';
  /**
   * With `linked`: objects whose links don't make a file relevant, because every file is linked to
   * its owner (default User, Group, ContentWorkspace, CollaborationGroup).
   */
  linkedIgnore?: string[];
};

/** The run's log file (`~/.sf-exfil/logs/<alias>/run-<start>.log`). Not part of the resume key. */
export type LoggingConfig = {
  /** Lowest level written to the file (default `info`); `off` writes none. */
  level?: LogSetting;
  /** Run logs kept per org alias, this one included (default 10). */
  retain?: number;
  /** Start a new part file after this many MB (default 50). */
  maxFileMB?: number;
};

/** Everything that defines an export. Saved as a profile; hashed to decide whether a re-run resumes. */
export type RunConfig = {
  /** Explicit object API names, a preset, or both (union). */
  objects?: string[];
  preset?: SelectionPreset;
  /** Objects to drop from the selection. */
  exclude?: string[];
  /**
   * Field history objects: `preset` (default) selects them like any other object, `selected` only
   * those of the other selected objects, `none` none.
   */
  history?: HistoryRule;
  includeDeleted?: boolean;
  includeFormula?: boolean;
  columnMode?: ColumnMode;
  writer: WriterId;
  outDir: string;
  baseName: string;
  encrypt?: boolean;
  concurrency?: { objects?: number; files?: number };
  bulkThreshold?: number;
  /** Pause when remaining daily API calls fall below this percentage (default 20). */
  safetyFloorPct?: number;
  files?: FilesConfig;
  /**
   * Only export records modified on or after this: a date (`2024-01-01`, UTC) or a period back
   * from the run's start (`365d`, `24m`, `2y`). Filters on LastModifiedDate, else SystemModstamp,
   * else CreatedDate; objects with none are exported in full. With files scope "all", files are
   * filtered by their LastModifiedDate too.
   */
  modifiedSince?: string;
  /**
   * When the run finishes, drop tables this tool created in earlier runs for objects that are no
   * longer selected, and delete downloaded files that are no longer part of the export. Database
   * outputs only (a CSV zip is always a fresh snapshot). Default false.
   */
  prune?: boolean;
  logging?: LoggingConfig;
};

export const CONFIG_DEFAULTS = {
  objectConcurrency: 4,
  fileConcurrency: 6,
  safetyFloorPct: 20,
} as const;
