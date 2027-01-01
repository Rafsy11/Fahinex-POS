import { NextRequest, NextResponse } from 'next/server';
import { KASIR_OPERATOR_ROLES, requireAuth, requireRole } from '@/lib/rbac';
import { tenantQuery } from '@/lib/transaction';
import { apiError } from '@/lib/api/response';

export async function GET(req: NextRequest) {
  const { errorResponse, userId: cashierId, tenantContext } = requireAuth(req);
  if (errorResponse) return errorResponse;

  const forbidden = requireRole(req, KASIR_OPERATOR_ROLES);
  if (forbidden) return forbidden;

  try {
    const { rows } = await tenantQuery(
      tenantContext,
      `SELECT id, cashier_id, opened_at, starting_cash, status 
       FROM warung.cashier_sessions 
       WHERE cashier_id = $1 AND status = 'open' 
       ORDER BY opened_at DESC 
       LIMIT 1`,
      [cashierId],
      { readOnly: true }
    );

    if (rows.length === 0) {
      return NextResponse.json({ session: null });
    }

    return NextResponse.json({ session: rows[0] });
  } catch (err) {
    console.error('active session GET error:', err);
    return apiError('internal_error', 'Gagal memeriksa sesi kasir aktif.', 500);
  }
}
