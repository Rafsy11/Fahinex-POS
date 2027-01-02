import { beginTransaction, tenantQuery } from '@/lib/transaction';
import { productFields, logStockChange, validateConsignmentPricing } from '@/lib/product-write';
import { createOrIncrementBatch, deductStockFefo, syncProductNearestExpiry } from '@/lib/products/batches';
import { replaceProductPricingTiers, validatePricingTiersArray } from '@/lib/products/pricing-tiers';
import { NextResponse } from 'next/server';
import { db as pool } from '@/lib/db';
import { MANAGEMENT_ROLES, requireRole, resolveTenantContext } from '@/lib/rbac';
import { enforceRateLimit } from '@/lib/rate-limiter';
import { logAudit, getClientIp, getUserAgent } from '@/lib/audit-logger';
import { apiError, parseUuidParam } from '@/lib/api/response';

const allowedUpdateColumns = new Set([
  'barcode',
  'name',
  'category',
  'unit',
  'cost_price',
  'sell_price',
  'stock_qty',
  'reorder_threshold',
  'is_consignment',
  'consignment_supplier_name',
  'consignment_cost_share',
  'nearest_expiry_date',
]);

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const forbidden = requireRole(req, MANAGEMENT_ROLES);
  if (forbidden) return forbidden;

  const tenantRes = resolveTenantContext(req);
  if (!tenantRes.ok) return tenantRes.errorResponse;
  const tenantCtx = tenantRes.context;

  const rateLimited = enforceRateLimit(req, 'API_WRITE', '/api/products/[id]');
  if (rateLimited) return rateLimited;

  const { id: rawId } = await params;
  const id = parseUuidParam(rawId);
  if (!id) {
    return apiError('invalid_uuid', 'Format ID produk tidak valid.', 400);
  }

  const userId = req.headers.get('x-user-id') ?? undefined;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return apiError('invalid_json', 'Format JSON tidak valid.', 400);
  }

  try {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return apiError('bad_request', 'Payload pembaruan tidak valid.', 400);
    }

    const rawObj = body as Record<string, unknown>;
    const hasPricingTiers = 'pricing_tiers' in rawObj;
    const rawTiers = rawObj.pricing_tiers;
    let validatedTiers: ReturnType<typeof validatePricingTiersArray> | null = null;
    if (hasPricingTiers && rawTiers !== undefined && rawTiers !== null) {
      validatedTiers = validatePricingTiersArray(rawTiers);
      if (!validatedTiers.ok) {
        return apiError('validation_error', validatedTiers.error, 400);
      }
    }
    const productBody = hasPricingTiers
      ? Object.fromEntries(Object.entries(rawObj).filter(([k]) => k !== 'pricing_tiers'))
      : rawObj;

    const validated = productFields.partial().strict().safeParse(productBody);
    if (!validated.success) {
      const invalidFields = Array.from(
        new Set(
          validated.error.issues.map(issue =>
            issue.path.length > 0 ? issue.path.join('.') : 'payload'
          )
        )
      );
      const message =
        invalidFields.length > 0
          ? `Nilai produk tidak valid pada field: ${invalidFields.join(', ')}.`
          : 'Nilai produk tidak valid.';
      return NextResponse.json(
        { error: { code: 'validation_error', message, details: validated.error.issues } },
        { status: 400 }
      );
    }

    const entries = Object.entries(validated.data);
    const invalidColumns = entries.map(([key]) => key).filter(key => !allowedUpdateColumns.has(key));
    if (invalidColumns.length > 0) {
      return apiError('bad_request', 'Field pembaruan tidak diizinkan.', 400, { fields: invalidColumns });
    }

    const updates: string[] = [];
    const values: unknown[] = [];
    let idx = 1;

    for (const [key, value] of entries) {
      updates.push(`${key} = $${idx}`);
      values.push(value);
      idx++;
    }

    if (updates.length === 0 && !validatedTiers) {
      return apiError('bad_request', 'Tidak ada field yang diperbarui.', 400);
    }

    const query =
      updates.length > 0
        ? `UPDATE warung.products SET ${[...updates, 'updated_at = now()'].join(', ')} WHERE id = $${idx} RETURNING *`
        : 'SELECT * FROM warung.products WHERE id = $1';
    values.push(id);

    const client = await pool.connect();
    let inTx = false;
    try {
      await beginTransaction(client, tenantCtx);
      inTx = true;
      const before = await client.query(
        `SELECT stock_qty, sell_price, is_consignment, consignment_cost_share,
                TO_CHAR(nearest_expiry_date, 'YYYY-MM-DD') AS nearest_expiry_date
         FROM warung.products WHERE id=$1 FOR UPDATE`,
        [id]
      );
      if (before.rows.length === 0) {
        await client.query('ROLLBACK');
        inTx = false;
        return apiError('not_found', 'Produk tidak ditemukan.', 404);
      }

      const effectiveConsignment =
        validated.data.is_consignment !== undefined
          ? Boolean(validated.data.is_consignment)
          : Boolean(before.rows[0].is_consignment);
      const effectiveSellPrice =
        validated.data.sell_price !== undefined
          ? Number(validated.data.sell_price)
          : Number(before.rows[0].sell_price);
      const effectiveCostShare =
        validated.data.consignment_cost_share !== undefined
          ? Number(validated.data.consignment_cost_share ?? 0)
          : Number(before.rows[0].consignment_cost_share ?? 0);

      const consignmentError = validateConsignmentPricing({
        is_consignment: effectiveConsignment,
        consignment_cost_share: effectiveCostShare,
        sell_price: effectiveSellPrice,
      });
      if (consignmentError) {
        await client.query('ROLLBACK');
        inTx = false;
        return apiError('validation_error', consignmentError, 400);
      }

      if (validated.data.barcode) {
        const { rows: conflictRows } = await client.query(
          'SELECT id, name, is_active FROM warung.products WHERE LOWER(BTRIM(barcode)) = LOWER(BTRIM($1)) AND id <> $2 FOR UPDATE',
          [validated.data.barcode, id]
        );
        if (conflictRows.length > 0) {
          const conflict = conflictRows[0];
          await client.query('ROLLBACK');
          inTx = false;
          const msg = conflict.is_active
            ? `Barcode "${validated.data.barcode}" sudah digunakan oleh produk "${conflict.name}".`
            : `Barcode "${validated.data.barcode}" sudah pernah terdaftar pada produk nonaktif "${conflict.name}".`;
          return apiError('barcode_exists', msg, 409, {
            conflictProductId: conflict.id,
            conflictProductName: conflict.name,
            conflictIsActive: Boolean(conflict.is_active),
          });
        }
      }

      const { rows } = await client.query(query, values);
      const prevStock = Number(before.rows[0].stock_qty);
      const nextStock = Number(rows[0].stock_qty);
      await logStockChange(
        client,
        id,
        prevStock,
        nextStock,
        userId || null,
        'Penyesuaian stok melalui editor produk'
      );
      if (nextStock > prevStock) {
        await createOrIncrementBatch(client, {
          productId: id,
          qty: nextStock - prevStock,
          expiryDate: validated.data.nearest_expiry_date ?? rows[0].nearest_expiry_date ?? null,
          costPrice: Number(rows[0].cost_price) || 0,
          note: 'Penambahan stok via editor produk',
          userId: userId || null,
        });
      } else if (nextStock < prevStock) {
        await deductStockFefo(client, {
          productId: id,
          qty: prevStock - nextStock,
        });
      } else if (validated.data.nearest_expiry_date !== undefined) {
        const prevExpiry: string | null = before.rows[0].nearest_expiry_date ?? null;
        const nextExpiry: string | null = validated.data.nearest_expiry_date;
        if (nextExpiry !== prevExpiry) {
          const activeBatches = await client.query<{ id: string }>(
            `SELECT id FROM warung.product_batches
             WHERE product_id = $1 AND qty_remaining > 0
             ORDER BY expiry_date ASC NULLS LAST, received_at ASC, id ASC
             FOR UPDATE`,
            [id]
          );
          if (activeBatches.rows.length === 1) {
            await client.query(
              `UPDATE warung.product_batches
               SET expiry_date = $2::date, updated_at = now()
               WHERE id = $1`,
              [activeBatches.rows[0].id, nextExpiry]
            );
          } else if (activeBatches.rows.length === 0 && nextStock > 0 && nextExpiry !== null) {
            await createOrIncrementBatch(client, {
              productId: id,
              qty: nextStock,
              expiryDate: nextExpiry,
              costPrice: Number(rows[0].cost_price) || 0,
              note: 'Tanggal kedaluwarsa diatur via editor produk',
              userId: userId || null,
            });
          }
        }
        const syncedNearest = await syncProductNearestExpiry(client, id);
        rows[0].nearest_expiry_date = syncedNearest;
      }
      if (validatedTiers && validatedTiers.ok) {
        await replaceProductPricingTiers(client, id, validatedTiers.tiers);
      }
      await client.query('COMMIT');
      inTx = false;

      void logAudit({
        tenant_id: tenantCtx.tenantId,
        user_id: userId,
        action: 'product_update',
        resource_type: 'product',
        resource_id: id,
        ip_address: getClientIp(req),
        user_agent: getUserAgent(req),
        status: 'success',
        metadata: { updated_fields: entries.map(([k]) => k) },
      });

      return NextResponse.json(rows[0]);
    } catch (err) {
      if (inTx) {
        await client.query('ROLLBACK').catch(() => {});
      }
      throw err;
    } finally {
      client.release();
    }
  } catch (err: unknown) {
    if (typeof err === 'object' && err !== null && 'code' in err && (err as { code?: string }).code === '23505') {
      return apiError('barcode_exists', 'Barcode ini sudah digunakan oleh produk lain.', 409);
    }
    console.error('Product PUT/PATCH Error:', err);
    return apiError('internal_error', 'Gagal memperbarui data produk.', 500);
  }
}

export async function PUT(req: Request, context: { params: Promise<{ id: string }> }) {
  return PATCH(req, context);
}

export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const forbidden = requireRole(req, MANAGEMENT_ROLES);
  if (forbidden) return forbidden;

  const tenantRes = resolveTenantContext(req);
  if (!tenantRes.ok) return tenantRes.errorResponse;
  const tenantCtx = tenantRes.context;

  const rateLimited = enforceRateLimit(req, 'API_WRITE', '/api/products/[id]');
  if (rateLimited) return rateLimited;

  const { id: rawId } = await params;
  const id = parseUuidParam(rawId);
  if (!id) {
    return apiError('invalid_uuid', 'Format ID produk tidak valid.', 400);
  }

  try {
    const { rows } = await tenantQuery(
      tenantCtx,
      `UPDATE warung.products SET is_active = false, updated_at = now() WHERE id = $1 RETURNING id, name`,
      [id],
      { lock: true }
    );
    if (rows.length === 0) return apiError('not_found', 'Produk tidak ditemukan.', 404);

    void logAudit({
      tenant_id: tenantCtx.tenantId,
      user_id: req.headers.get('x-user-id') ?? undefined,
      action: 'product_delete',
      resource_type: 'product',
      resource_id: id,
      ip_address: getClientIp(req),
      user_agent: getUserAgent(req),
      status: 'success',
      metadata: { product_name: rows[0].name },
    });

    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error('Product DELETE Error:', err);
    return apiError('internal_error', 'Gagal menghapus produk.', 500);
  }
}
