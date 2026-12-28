import { NextResponse } from 'next/server';
import { MANAGEMENT_ROLES, requireRole, resolveTenantContext } from '@/lib/rbac';
import { tenantQuery } from '@/lib/transaction';

export async function GET(req: Request) {
  const forbidden = requireRole(req, MANAGEMENT_ROLES);
  if (forbidden) return forbidden;

  const tenantRes = resolveTenantContext(req);
  if (!tenantRes.ok) return tenantRes.errorResponse;
  const tenantCtx = tenantRes.context;

  try {
    const { rows } = await tenantQuery(
      tenantCtx,
      `SELECT 
         sm.movement_type,
         COUNT(*)::int as total_occurrences,
         SUM(ABS(sm.qty_change))::float as total_qty,
         SUM(ABS(sm.qty_change) * sm.cost_price_snapshot)::float as total_loss, COUNT(*) FILTER (WHERE sm.cost_price_snapshot IS NULL)::int as unknown_cost_count
       FROM warung.stock_movements sm
       JOIN warung.products p ON sm.product_id = p.id
       WHERE sm.movement_type IN ('damaged', 'expired', 'stolen')
       GROUP BY sm.movement_type`,
      [],
      { readOnly: true }
    );

    return NextResponse.json({ summary: rows });
  } catch (err) {
    const error = err as Error;
    console.error('Error fetching shrinkage summary:', error);
    return NextResponse.json(
      { error: { code: 'internal_error', message: 'Gagal memproses ringkasan penyusutan.' } },
      { status: 500 }
    );
  }
}
