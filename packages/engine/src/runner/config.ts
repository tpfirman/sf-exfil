import type { SelectionPreset } from '../discovery/discover.js';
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
};

/** Everything that defines an export. Saved as a profile; hashed to decide whether a re-run resumes. */
export type RunConfig = {
  /** Explicit object API names, a preset, or both (union). */
  objects?: string[];
  preset?: SelectionPreset;
  /** Objects to drop from the selection. */
  exclude?: string[];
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
   * When the run finishes, drop tables this tool created in earlier runs for objects that are no
   * longer selected, and delete downloaded files that are no longer part of the export. Database
   * outputs only (a CSV zip is always a fresh snapshot). Default false.
   */
  prune?: boolean;
};

export const CONFIG_DEFAULTS = {
  objectConcurrency: 4,
  fileConcurrency: 6,
  safetyFloorPct: 20,
} as const;
