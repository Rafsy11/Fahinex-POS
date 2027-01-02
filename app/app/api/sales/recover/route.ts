import { NextRequest, NextResponse } from 'next/server';
import { KASIR_OPERATOR_ROLES, requireRole, resolveTenantContext } from '@/lib/rbac';
import { withTenantRead } from '@/lib/transaction';
import { apiError, parseUuidParam } from '@/lib/api/response';

/**
 * GET /api/sales/recover[?key=<checkout_key>]
 * Recovers the cashier's oldest pending QRIS/Split sale (or a specific sale by `checkout_key`).
 * When `sale.receipt_snapshot` is present, its spread preserves `loyalty` (including `total_visits`
 * and `skipped_free_items`) and enriched `receipt` fields (`loyalty_stamp_reward_discount`,
 * `loyalty_total_visits`, `loyalty_free_items`).
 *
 * @param req - Incoming Next.js request.
 * @returns JSON `{ sale: ... | null }`.
 * @example
 * const res = await fetch('/api/sales/recover');
 */
export async function GET(req: NextRequest) {
  const denied = requireRole(req, KASIR_OPERATOR_ROLES);
  if (denied) return denied;

  const tenantRes = resolveTenantContext(req);
  if (!tenantRes.ok) return tenantRes.errorResponse;
  const tenantCtx = tenantRes.context;

  const rawKey = req.nextUrl.searchParams.get('key');
  const key = rawKey ? parseUuidParam(rawKey) : null;
  if (rawKey && !key) {
    return apiError('invalid_uuid', 'ID tidak valid.', 400);
  }

  try {
    const payload = await withTenantRead(tenantCtx, async client => {
      const { rows } = await client.query(
        `SELECT s.*, u.full_name FROM warung.sales s
         JOIN core.users u ON u.id=s.cashier_id
         WHERE s.cashier_id=$1 AND ${key ? 's.checkout_key=$2' : "s.status='pending'"}
         ORDER BY s.created_at ASC LIMIT 1`,
        key ? [req.headers.get('x-user-id'), key] : [req.headers.get('x-user-id')]
      );
      if (!rows.length) return { sale: null };
      const sale = rows[0];
      if (sale.receipt_snapshot && typeof sale.receipt_snapshot === 'object') {
        const snapshot = sale.receipt_snapshot as Record<string, unknown>;
        return {
          sale: {
            ...snapshot,
            ...(snapshot.loyalty !== undefined ? { loyalty: snapshot.loyalty } : {}),
            status: sale.status,
          },
        };
      }
      const items = await client.query(
        `SELECT COALESCE(si.custom_name, si.product_name_snapshot, p.name, 'Item Manual') as name,
                si.qty::float as qty, si.unit_price::float as unit_price, si.subtotal::float as subtotal
         FROM warung.sale_items si
         LEFT JOIN warung.products p ON p.id=si.product_id
         WHERE si.sale_id=$1
         ORDER BY si.id ASC`,
        [sale.id]
      );
      return {
        sale: {
          saleId: sale.id,
          transaction_code: sale.transaction_code,
          status: sale.status,
          total_amount: Number(sale.total_amount),
          receipt: {
            type: 'warung',
            transaction_code: sale.transaction_code,
            cashier: sale.full_name,
            items: items.rows,
            total: Number(sale.total_amount),
            discount: Number(sale.discount),
            payment_method: sale.payment_method.toUpperCase(),
            payment_received: Number(sale.payment_received),
            split_cash_amount: Number(sale.split_cash_amount),
            split_qris_amount: Number(sale.split_qris_amount),
            change: Number(sale.change_given),
            timestamp: sale.created_at,
            ...(Number(sale.tax_amount || 0) > 0
              ? {
                  tax_label: String(sale.tax_label || 'PPN'),
                  tax_rate_pct: Number(sale.tax_rate_pct || 0),
                  tax_inclusive: sale.tax_inclusive !== false,
                  tax_base_amount: Number(sale.tax_base_amount || 0),
                  tax_amount: Number(sale.tax_amount || 0),
                }
              : {}),
          },
        },
      };
    });
    return NextResponse.json(payload);
  } catch (err) {
    console.error('sales/recover GET error:', err);
    return apiError('internal_error', 'Gagal memulihkan transaksi terakhir.', 500);
  }
}
