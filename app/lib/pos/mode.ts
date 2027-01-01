import { isManagementRole } from '@/lib/roles';

/**
 * Canonical workspace modes exposed in the simplified POS UI.
 * Legacy `'agent'` mode is intentionally excluded and coerced safely.
 * `'warehouse'` is a strictly read-only stock monitoring & receiving workspace.
 */
export type PosMode = 'warung' | 'admin' | 'warehouse';

/**
 * Checks whether a raw mode string explicitly requests the retired Agent mode.
 *
 * @param raw - Raw mode value from URL query params or persisted storage.
 * @returns `true` if the raw value corresponds to `'agent'`.
 * @example
 * isAgentModeRequested('agent'); // true
 */
export function isAgentModeRequested(raw: string | null | undefined): boolean {
  return typeof raw === 'string' && raw.trim().toLowerCase() === 'agent';
}

/**
 * Sanitizes a raw POS mode value against allowed modes and the user's role.
 * Coerces `'agent'` and any unrecognized values safely,
 * locks `'warehouse'` users strictly to `'warehouse'`, locks `'admin'` users strictly to `'admin'`,
 * and grants `'admin'` or `'warung'` to `'owner'`.
 *
 * @param raw - Raw mode string from query parameter or `localStorage`.
 * @param userRole - Authenticated user role (`'owner'`, `'admin'`, `'cashier'`, `'warehouse'`).
 * @param defaultOwnerAdmin - Whether an unset mode defaults to `'admin'` for management accounts.
 * @returns A valid `PosMode` (`'warung'`, `'admin'`, or `'warehouse'`).
 * @example
 * sanitizePosMode('agent', 'cashier'); // 'warung'
 * sanitizePosMode('warung', 'admin', true); // 'admin'
 * sanitizePosMode(null, 'owner', true); // 'admin'
 * sanitizePosMode('admin', 'warehouse'); // 'warehouse'
 */
export function sanitizePosMode(
  raw: string | null | undefined,
  userRole?: string | null,
  defaultOwnerAdmin = true
): PosMode {
  if (userRole === 'warehouse') {
    return 'warehouse';
  }
  if (userRole === 'admin') {
    return 'admin';
  }

  const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  const isManager = isManagementRole(userRole);

  if (!normalized) {
    return isManager && defaultOwnerAdmin ? 'admin' : 'warung';
  }

  if (normalized === 'admin') {
    return isManager ? 'admin' : 'warung';
  }

  return 'warung';
}
