import { beginTransaction, tenantQuery } from '@/lib/transaction';
import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { MANAGEMENT_ROLES, POS_OPERATOR_ROLES, requireRole, resolveTenantContext } from '@/lib/rbac';
import { enforceRateLimit } from '@/lib/rate-limiter';
import { apiError, parseUuidParam } from '@/lib/api/response';
import { replaceProductPricingTiers, validatePricingTiersArray } from '@/lib/products/pricing-tiers';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const forbidden = requireRole(req, POS_OPERATOR_ROLES);
  if (forbidden) return forbidden;

  const tenantRes = resolveTenantContext(req);
  if (!tenantRes.ok) return tenantRes.errorResponse;
  const tenantCtx = tenantRes.context;

  const { id: rawId } = await params;
  const id = parseUuidParam(rawId);
  if (!id) {
    return apiError('invalid_uuid', 'Format ID produk tidak valid.', 400);
  }

  try {
    const { rows } = await tenantQuery(
      tenantCtx,
      `SELECT id, product_id, min_qty::float as min_qty, tier_price::float as tier_price, name,
              starts_at, expires_at
       FROM warung.product_pricing_tiers
       WHERE product_id = $1
       ORDER BY min_qty ASC`,
      [id],
      { readOnly: true }
    );

    return NextResponse.json({ tiers: rows });
  } catch (err) {
    console.error('Error fetching tiers:', err);
    return apiError('internal_error', 'Gagal memuat tingkatan harga.', 500);
  }
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const forbidden = requireRole(req, MANAGEMENT_ROLES);
  if (forbidden) return forbidden;

  const tenantRes = resolveTenantContext(req);
  if (!tenantRes.ok) return tenantRes.errorResponse;
  const tenantCtx = tenantRes.context;

  const rateLimited = enforceRateLimit(req, 'API_WRITE', '/api/products/[id]/tiers');
  if (rateLimited) return rateLimited;

  const { id: rawId } = await params;
  const id = parseUuidParam(rawId);
  if (!id) {
    return apiError('invalid_uuid', 'Format ID produk tidak valid.', 400);
  }

  let rawTiers: unknown;
  try {
    const body = await req.json();
    rawTiers = body?.tiers;
  } catch {
    return apiError('bad_request', 'Format JSON tidak valid.', 400);
  }

  const validated = validatePricingTiersArray(rawTiers);
  if (!validated.ok) {
    return apiError('validation_error', validated.error, 400);
  }
  const normalized = validated.tiers;

  const client = await db.connect();
  let inTx = false;
  try {
    await beginTransaction(client, tenantCtx);
    inTx = true;

    const ownerCheck = await client.query('SELECT id FROM warung.products WHERE id = $1', [id]);
    if (ownerCheck.rows.length === 0) {
      await client.query('ROLLBACK');
      inTx = false;
      return apiError('not_found', 'Produk tidak ditemukan.', 404);
    }

    await replaceProductPricingTiers(client, id, normalized);

    await client.query('COMMIT');
    inTx = false;
    return NextResponse.json({ success: true, message: 'Skema harga grosir berhasil disimpan.' });
  } catch (err) {
    if (inTx) {
      await client.query('ROLLBACK').catch(() => {});
    }
    console.error('Error saving tiers:', err);
    return apiError('internal_error', 'Gagal menyimpan tingkatan harga.', 500);
  } finally {
    client.release();
  }
}
