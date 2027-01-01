/**
 * Client- and server-safe role definitions, preset RBAC groups, and display helpers.
 * Never import `next/server` in this module so client components can reuse it cleanly.
 */
export type UserRole = 'owner' | 'admin' | 'cashier' | 'warehouse';

export const OWNER_ONLY_ROLES: readonly UserRole[] = ['owner'] as const;
export const MANAGEMENT_ROLES: readonly UserRole[] = ['owner', 'admin'] as const;
export const KASIR_OPERATOR_ROLES: readonly UserRole[] = ['owner', 'cashier'] as const;
export const POS_OPERATOR_ROLES: readonly UserRole[] = ['owner', 'admin', 'cashier'] as const;
export const CATALOG_READ_ROLES: readonly UserRole[] = [
  'owner',
  'admin',
  'cashier',
  'warehouse',
] as const;
export const STOCK_OPERATOR_ROLES: readonly UserRole[] = ['owner', 'admin', 'warehouse'] as const;

/**
 * Checks whether the given role is the tenant owner (`'owner'`).
 *
 * @param role - Role string from session header or auth profile.
 * @returns `true` only when `role === 'owner'`.
 * @example
 * isOwnerRole('owner'); // true
 * isOwnerRole('admin'); // false
 */
export function isOwnerRole(role?: string | null): boolean {
  return role === 'owner';
}

/**
 * Checks whether the given role has branch or tenant management access (`'owner'` or `'admin'`).
 *
 * @param role - Role string from session header or auth profile.
 * @returns `true` for `'owner'` or `'admin'`.
 * @example
 * isManagementRole('admin'); // true
 * isManagementRole('cashier'); // false
 */
export function isManagementRole(role?: string | null): boolean {
  return role === 'owner' || role === 'admin';
}

/**
 * Returns the localized Indonesian display label for a POS role.
 *
 * @param role - Role identifier.
 * @param compact - When `true`, uses shorter labels suitable for header pills.
 * @returns Display label string.
 * @example
 * getRoleLabel('admin'); // 'Admin Toko'
 * getRoleLabel('admin', true); // 'Admin'
 */
export function getRoleLabel(role?: string | null, compact = false): string {
  switch (role) {
    case 'owner':
      return 'Pemilik';
    case 'admin':
      return compact ? 'Admin' : 'Admin Toko';
    case 'warehouse':
      return compact ? 'Gudang' : 'Staf Gudang';
    default:
      return 'Kasir';
  }
}

/**
 * Returns the two-letter avatar initials for a POS role.
 *
 * @param role - Role identifier.
 * @returns Two-letter uppercase initials.
 * @example
 * getRoleInitials('admin'); // 'AD'
 */
export function getRoleInitials(role?: string | null): string {
  switch (role) {
    case 'owner':
      return 'OW';
    case 'admin':
      return 'AD';
    case 'warehouse':
      return 'GD';
    default:
      return 'CA';
  }
}
