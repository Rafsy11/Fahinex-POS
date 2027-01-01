import { NextResponse } from 'next/server';
import { resolveTenantContext, type TenantContext } from '@/lib/tenant';
import { type UserRole } from '@/lib/roles';

export {
  OWNER_ONLY_ROLES,
  MANAGEMENT_ROLES,
  KASIR_OPERATOR_ROLES,
  POS_OPERATOR_ROLES,
  CATALOG_READ_ROLES,
  STOCK_OPERATOR_ROLES,
  isOwnerRole,
  isManagementRole,
  getRoleLabel,
  getRoleInitials,
  type UserRole,
} from '@/lib/roles';

export function requireRole(req: Request, allowedRoles: readonly UserRole[]) {
  const userRole = req.headers.get('x-user-role');

  if (!userRole || !allowedRoles.includes(userRole as UserRole)) {
    return NextResponse.json(
      { error: { code: 'forbidden', message: 'Akses ditolak.' } },
      { status: 403 }
    );
  }

  return null;
}

export function requireAuth(req: Request):
  | {
      errorResponse: NextResponse;
      userId: null;
      userRole: null;
      tenantId: null;
      outletId: null;
      tenantContext: null;
    }
  | {
      errorResponse: null;
      userId: string;
      userRole: UserRole;
      tenantId: string;
      outletId: string;
      tenantContext: TenantContext;
    } {
  const userId = req.headers.get('x-user-id');
  const userRole = req.headers.get('x-user-role');

  if (!userId || !userRole) {
    return {
      errorResponse: NextResponse.json(
        { error: { code: 'unauthorized', message: 'Akses ditolak. Silakan login terlebih dahulu.' } },
        { status: 401 }
      ),
      userId: null,
      userRole: null,
      tenantId: null,
      outletId: null,
      tenantContext: null,
    };
  }

  const tenantRes = resolveTenantContext(req);
  if (!tenantRes.ok) {
    return {
      errorResponse: tenantRes.errorResponse,
      userId: null,
      userRole: null,
      tenantId: null,
      outletId: null,
      tenantContext: null,
    };
  }

  return {
    errorResponse: null,
    userId,
    userRole: userRole as UserRole,
    tenantId: tenantRes.context.tenantId,
    outletId: tenantRes.context.outletId,
    tenantContext: tenantRes.context,
  };
}

export { resolveTenantContext, type TenantContext } from '@/lib/tenant';
