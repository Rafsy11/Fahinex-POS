import { NextRequest, NextResponse } from 'next/server';
import { CATALOG_READ_ROLES, requireRole, resolveTenantContext } from '@/lib/rbac';
import { tenantQuery } from '@/lib/transaction';
import { apiError, parseIntQueryParam } from '@/lib/api/response';

export async function GET(req: NextRequest) {
  const forbidden = requireRole(req, CATALOG_READ_ROLES);
  if (forbidden) return forbidden;

  const tenantRes = resolveTenantContext(req);
  if (!tenantRes.ok) return tenantRes.errorResponse;
  const tenantCtx = tenantRes.context;

  const daysParsed = parseIntQueryParam(req.nextUrl.searchParams.get('days'), {
    min: 1,
    max: 365,
    fallback: 7,
  });
  if ('error' in daysParsed) {
    return apiError('bad_request', `Parameter days tidak valid: ${daysParsed.error}`, 400);
  }
  const days = daysParsed.value;

  try {
    const { rows } = await tenantQuery(
      tenantCtx,
      `SELECT p.id,
              b.id AS batch_id,
              b.batch_code,
              p.barcode,
              p.name,
              p.category,
              p.unit,
              b.qty_remaining::float AS stock_qty,
              p.stock_qty::float AS product_stock_qty,
              TO_CHAR(b.expiry_date, 'YYYY-MM-DD') AS nearest_expiry_date,
              (b.expiry_date - (NOW() AT TIME ZONE 'Asia/Jakarta')::date)::int AS days_until_expiry,
              (SELECT COUNT(*)::int FROM warung.product_batches bx WHERE bx.product_id = p.id AND bx.qty_remaining > 0) AS active_batch_count
       FROM warung.product_batches b
       JOIN warung.products p ON p.id = b.product_id
       WHERE p.is_active = true
         AND b.qty_remaining > 0
         AND b.expiry_date IS NOT NULL
         AND b.expiry_date <= (NOW() AT TIME ZONE 'Asia/Jakarta')::date + $1::int
       ORDER BY b.expiry_date ASC, b.received_at ASC`,
      [days],
      { readOnly: true }
    );

    return NextResponse.json({ items: rows, count: rows.length });
  } catch (err) {
    console.error('Error fetching expiring products:', err);
    return apiError('internal_error', 'Gagal memuat daftar produk mendekati kadaluarsa.', 500);
  }
}
