import { restQueryAll } from '../query/rest.js';
import type { SafeConnection } from '../safe/safe-connection.js';

export type PermissionCheck = {
  viewAllData: boolean;
  apiEnabled: boolean;
  /** Human-readable warnings to show before a run. */
  warnings: string[];
};

/** Check the running user's key permissions (via UserPermissionAccess, which reflects the current user). */
export async function checkPermissions(conn: SafeConnection, signal?: AbortSignal): Promise<PermissionCheck> {
  const rows = await restQueryAll<{ PermissionsViewAllData?: boolean; PermissionsApiEnabled?: boolean }>(
    conn,
    'SELECT PermissionsViewAllData, PermissionsApiEnabled FROM UserPermissionAccess',
    { signal },
  );
  const row = rows[0] ?? {};
  const viewAllData = row.PermissionsViewAllData === true;
  const apiEnabled = row.PermissionsApiEnabled === true;
  const warnings: string[] = [];
  if (!viewAllData) {
    warnings.push(
      'Your user lacks "View All Data". Sharing rules and field-level security apply, so the export will silently miss records and fields you cannot see.',
    );
  }
  if (!apiEnabled) warnings.push('Your user lacks "API Enabled". Exports will fail.');
  return { viewAllData, apiEnabled, warnings };
}
