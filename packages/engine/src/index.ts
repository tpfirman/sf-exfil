export const ENGINE_NAME = 'sf-exfil-engine';
export { nativeModuleInfo, type NativeModuleInfo } from './native/info.js';
export * from './errors.js';
export { SafeConnection, type QueryJobInfo, type QueryJobOperation, type CompositeBatchResult } from './safe/safe-connection.js';
export type { HttpMethod, HttpRequest } from './safe/types.js';
export { connectToOrg, connectWithOrg, listOrgs, type OrgInfo, type OrgSummary, type ConnectOptions } from './auth/org.js';
export { withRetry, isRetryable, type RetryOptions } from './http/retry.js';
export * from './discovery/types.js';
export { classifyObject, classifyAll, historyParent, namespaceOf, REGISTRY, type Registry } from './discovery/classify.js';
export { describeGlobal, describeObjects, approximateCounts, exactCounts, type CountRequest, type DescribeResult } from './discovery/describe.js';
export { checkAccess, probeSoql, type AccessCheck, type AccessFailure } from './discovery/access.js';
export { applyHistoryRule, discover, selectPreset, isExportable, type DiscoveredObject, type HistoryRule, type SelectionPreset } from './discovery/discover.js';
export { DescribeCache } from './discovery/cache.js';
export { checkPermissions, type PermissionCheck } from './discovery/preflight.js';
export * from './fields/filter.js';
export * from './limits/limits.js';
export { buildSoql, soqlString, assertIdentifier } from './query/soql.js';
export { restQuery, restQueryAll } from './query/rest.js';
export * from './query/source.js';
export { readRestKeyset, type RestKeysetOptions } from './query/rest-keyset.js';
export { readBulk, waitForJob, BulkJobFailedError, BulkJobExpiredError, type BulkReadOptions } from './query/bulk2.js';
export * from './planner/plan.js';
export * from './writers/types.js';
export { WRITERS, getWriter } from './writers/registry.js';
export { logicalType, type LogicalType } from './writers/type-mapper.js';
export * from './runner/config.js';
export {
  runExport,
  planExport,
  checkBudget,
  type ExportPlan,
  type PlanDeps,
  type RunEvent,
  type RunDeps,
  type RunResult,
  type RunPhase,
  type FilesStage,
  type FilesStageContext,
  type PlanSelection,
} from './runner/run.js';
export { Journal, hashConfig, PARTIAL_RESUME_WINDOW_MS, type RunStatus, type ResumeCheck, type JournalSummary } from './runner/journal.js';
export { checkResume, inspectResume, resumeKey, workDirOf, type ResumeSummary, type ResumeVerdict } from './runner/resume.js';
export { FolderLockedError } from './util/lock.js';
export * from './manifest/manifest.js';
export * from './log/index.js';
export { createFilesStage, contentVersionFilter, fetchLinks, type FileItem } from './files/pipeline.js';
export { safeFileName } from './files/naming.js';
export { MIN_PASSWORD_LENGTH, passwordProblem } from './util/password.js';
export { parseProfile, resolveProfile, expandTemplate, exampleProfile, PROFILE_SCHEMA, type Profile } from './profile/profile.js';
export { sanitizeError, saveLastError, loadLastError, stateDir, STATE_DIR_ENV, type DiagError } from './diag/diag.js';
