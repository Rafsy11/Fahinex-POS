import { NextRequest, NextResponse } from 'next/server';
import { isManagementRole, POS_OPERATOR_ROLES, requireRole, resolveTenantContext } from '@/lib/rbac';
import { withTenantRead } from '@/lib/transaction';
import { queryShiftCashSummary } from '@/lib/cashier-session';
import { apiError } from '@/lib/api/response';

export async function GET(req: NextRequest) {
  const forbidden = requireRole(req, POS_OPERATOR_ROLES);
  if (forbidden) return forbidden;

  const tenantRes = resolveTenantContext(req);
  if (!tenantRes.ok) return tenantRes.errorResponse;
  const tenantCtx = tenantRes.context;

  const userRole = req.headers.get('x-user-role');
  const userId = req.headers.get('x-user-id');

  try {
    const isManager = isManagementRole(userRole);
    const query =
      isManager
        ? `SELECT s.id, s.opened_at, s.closed_at, s.starting_cash, s.expected_cash, s.actual_cash, s.cash_difference,
                  s.total_cash_sales, s.total_qris_sales, s.total_transfer_sales,
                  s.total_cash_in, s.total_cash_out, s.total_cash_opex, s.total_voided_sales,
                  s.status, s.notes, u.username as cashier_name
           FROM warung.cashier_sessions s
           JOIN core.users u ON s.cashier_id = u.id
           ORDER BY s.opened_at DESC
           LIMIT 100`
        : `SELECT s.id, s.opened_at, s.closed_at, s.starting_cash, s.expected_cash, s.actual_cash, s.cash_difference,
                  s.total_cash_sales, s.total_qris_sales, s.total_transfer_sales,
                  s.total_cash_in, s.total_cash_out, s.total_cash_opex, s.total_voided_sales,
                  s.status, s.notes, u.username as cashier_name
           FROM warung.cashier_sessions s
           JOIN core.users u ON s.cashier_id = u.id
           WHERE s.cashier_id = $1
           ORDER BY s.opened_at DESC
           LIMIT 100`;

    const params = isManager ? [] : [userId];
    const items = await withTenantRead(tenantCtx, async client => {
      const { rows } = await client.query(query, params);
      return Promise.all(
        rows.map(async row => {
          if (row.status !== 'open') return row;
          const summary = await queryShiftCashSummary(
            client,
            String(row.id),
            Number(row.starting_cash || 0)
          );
          return {
            ...row,
            expected_cash: summary.expectedCash,
            total_cash_sales: summary.cashSales,
            total_qris_sales: summary.qrisSales,
            total_transfer_sales: summary.transferSales,
            total_cash_in: summary.totalCashIn,
            total_cash_out: summary.totalCashOut,
            total_cash_opex: summary.totalCashOpex,
            total_voided_sales: summary.voidedSalesTotal,
          };
        })
      );
    });

    return NextResponse.json({ items });
  } catch (err) {
    console.error('cashier sessions list GET error:', err);
    return apiError('internal_error', 'Gagal memuat riwayat sesi kasir.', 500);
  }
}
