import { NextRequest, NextResponse } from 'next/server';
import { MANAGEMENT_ROLES, POS_OPERATOR_ROLES, requireRole, resolveTenantContext } from '@/lib/rbac';
import { tenantQuery, withTenantTransaction } from '@/lib/transaction';
import { enforceRateLimit } from '@/lib/rate-limiter';
import { apiError, parseUuidParam } from '@/lib/api/response';

/** GET: List all conversion mappings */
export async function GET(req: NextRequest) {
  const forbidden = requireRole(req, POS_OPERATOR_ROLES);
  if (forbidden) return forbidden;

  const tenantRes = resolveTenantContext(req);
  if (!tenantRes.ok) return tenantRes.errorResponse;
  const tenantCtx = tenantRes.context;

  try {
    const { rows } = await tenantQuery(
      tenantCtx,
      `SELECT cm.id, cm.source_product_id, cm.dest_product_id, cm.conversion_ratio, cm.auto_convert,
              sp.name as source_name, sp.barcode as source_barcode, sp.unit as source_unit, sp.stock_qty as source_stock,
              dp.name as dest_name, dp.barcode as dest_barcode, dp.unit as dest_unit, dp.stock_qty as dest_stock
       FROM warung.product_conversion_map cm
       JOIN warung.products sp ON cm.source_product_id = sp.id AND sp.is_active = true
       JOIN warung.products dp ON cm.dest_product_id = dp.id AND dp.is_active = true
       ORDER BY sp.name, dp.name`,
      [],
      { readOnly: true }
    );
    return NextResponse.json({ items: rows });
  } catch (err) {
    console.error('Error fetching conversion map:', err);
    return apiError('internal_error', 'Gagal memuat peta konversi produk.', 500);
  }
}

class StockBusinessError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, status: number, details?: Record<string, unknown>) {
    super(message);
    this.name = 'StockBusinessError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

/** POST: Create a new conversion mapping */
export async function POST(req: NextRequest) {
  const forbidden = requireRole(req, MANAGEMENT_ROLES);
  if (forbidden) return forbidden;

  const tenantRes = resolveTenantContext(req);
  if (!tenantRes.ok) return tenantRes.errorResponse;
  const tenantCtx = tenantRes.context;

  const rateLimited = enforceRateLimit(req, 'API_WRITE', '/api/products/conversion-map');
  if (rateLimited) return rateLimited;

  let body: Record<string, unknown>;
  try {
    const rawBody: unknown = await req.json();
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      return apiError('bad_request', 'Payload peta konversi tidak valid.', 400);
    }
    body = rawBody as Record<string, unknown>;
  } catch {
    return apiError('invalid_json', 'Format JSON tidak valid.', 400);
  }

  try {
    const { source_product_id, dest_product_id, conversion_ratio, auto_convert } = body;

    const sourceId = parseUuidParam(source_product_id as string | null | undefined);
    const destId = parseUuidParam(dest_product_id as string | null | undefined);
    if (!sourceId || !destId || !conversion_ratio) {
      return apiError('bad_request', 'Parameter tidak lengkap atau ID produk tidak valid.', 400);
    }

    if (sourceId === destId) {
      return apiError('bad_request', 'Produk sumber dan tujuan tidak boleh sama.', 400);
    }

    const ratio = Number(conversion_ratio);
    if (!Number.isFinite(ratio) || ratio <= 0 || ratio > 100_000) {
      return apiError('validation_error', 'Rasio konversi harus lebih besar dari 0.', 400);
    }

    const item = await withTenantTransaction(tenantCtx, async client => {
      const check = await client.query<{ id: string; name: string; is_active: boolean }>(
        'SELECT id, name, is_active FROM warung.products WHERE id = ANY($1::uuid[])',
        [[sourceId, destId]]
      );
      const foundById = new Map(check.rows.map(r => [r.id.toLowerCase(), r]));
      const src = foundById.get(sourceId);
      const dst = foundById.get(destId);
      if (!src) {
        throw new StockBusinessError('product_not_found', 'Produk sumber tidak ditemukan.', 404, {
          product_id: sourceId,
        });
      }
      if (!dst) {
        throw new StockBusinessError('product_not_found', 'Produk tujuan tidak ditemukan.', 404, {
          product_id: destId,
        });
      }
      if (!src.is_active) {
        throw new StockBusinessError(
          'product_inactive',
          `Produk sumber "${src.name}" sudah dinonaktifkan.`,
          409,
          { product_id: src.id, name: src.name }
        );
      }
      if (!dst.is_active) {
        throw new StockBusinessError(
          'product_inactive',
          `Produk tujuan "${dst.name}" sudah dinonaktifkan.`,
          409,
          { product_id: dst.id, name: dst.name }
        );
      }
      const { rows } = await client.query(
        `INSERT INTO warung.product_conversion_map (source_product_id, dest_product_id, conversion_ratio, auto_convert)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (source_product_id, dest_product_id)
         DO UPDATE SET conversion_ratio = $3, auto_convert = $4
         RETURNING *`,
        [sourceId, destId, ratio, auto_convert !== false]
      );
      return rows[0];
    });

    return NextResponse.json({ success: true, item });
  } catch (err) {
    if (err instanceof StockBusinessError) {
      return apiError(err.code, err.message, err.status, err.details);
    }
    console.error('Error creating conversion map:', err);
    return apiError('internal_error', 'Gagal menyimpan peta konversi.', 500);
  }
}

/** DELETE: Remove a conversion mapping */
export async function DELETE(req: NextRequest) {
  const forbidden = requireRole(req, MANAGEMENT_ROLES);
  if (forbidden) return forbidden;

  const tenantRes = resolveTenantContext(req);
  if (!tenantRes.ok) return tenantRes.errorResponse;
  const tenantCtx = tenantRes.context;

  const rateLimited = enforceRateLimit(req, 'API_WRITE', '/api/products/conversion-map');
  if (rateLimited) return rateLimited;

  let body: Record<string, unknown>;
  try {
    const rawBody: unknown = await req.json();
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      return apiError('bad_request', 'Payload hapus peta konversi tidak valid.', 400);
    }
    body = rawBody as Record<string, unknown>;
  } catch {
    return apiError('invalid_json', 'Format JSON tidak valid.', 400);
  }

  try {
    const id = parseUuidParam(body.id as string | null | undefined);
    if (!id) {
      return apiError('invalid_uuid', 'ID peta konversi tidak valid.', 400);
    }

    await tenantQuery(tenantCtx, 'DELETE FROM warung.product_conversion_map WHERE id = $1', [id], { lock: true });
    return NextResponse.json({ success: true });
  } catch (err) {
    console.error('Error deleting conversion map:', err);
    return apiError('internal_error', 'Gagal menghapus peta konversi.', 500);
  }
}
