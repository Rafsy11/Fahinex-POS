import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { db } from '@/lib/db';
import { beginTransaction, withTenantRead } from '@/lib/transaction';
import { MANAGEMENT_ROLES, requireAuth, requireRole } from '@/lib/rbac';
import { enforceRateLimit } from '@/lib/rate-limiter';
import { apiError, parseUuidParam } from '@/lib/api/response';
import { getClientIp, getUserAgent, logAudit } from '@/lib/audit-logger';
import { jakartaDate } from '@/lib/date';
import { randomBytes } from 'node:crypto';
import { createOrIncrementBatch, deductStockFefo } from '@/lib/products/batches';

const MAX_OPNAME_ITEMS = 500;
const RECENT_SESSIONS_LIMIT = 20;

const opnameCommitSchema = z.object({
  note: z.string().trim().max(250).optional().default(''),
  items: z
    .array(
      z.object({
        product_id: z.string().uuid(),
        physical_qty: z.number().int().min(0).max(1_000_000),
      })
    )
    .min(1, 'Minimal 1 produk harus dihitung.')
    .max(MAX_OPNAME_ITEMS, `Maksimal ${MAX_OPNAME_ITEMS} produk per sesi opname.`),
});

function generateOpnameCode(): string {
  const datePart = jakartaDate().replaceAll('-', '').slice(2);
  const rand = randomBytes(2).toString('hex').toUpperCase();
  return `OPN-${datePart}-${rand}`;
}

/**
 * GET /api/products/stock-opname
 * Lists recent structured bulk stock opname sessions (`?sessionId=<uuid>` returns session line items).
 */
export async function GET(req: NextRequest) {
  const { errorResponse, tenantContext } = requireAuth(req);
  if (errorResponse) return errorResponse;

  const forbidden = requireRole(req, MANAGEMENT_ROLES);
  if (forbidden) return forbidden;

  const rawSessionId = req.nextUrl.searchParams.get('sessionId');

  try {
    if (rawSessionId) {
      const sessionId = parseUuidParam(rawSessionId);
      if (!sessionId) {
        return apiError('invalid_uuid', 'ID sesi opname tidak valid.', 400);
      }
      const detail = await withTenantRead(tenantContext, async client => {
        const sRes = await client.query(
          `SELECT s.id, s.code, s.note, s.total_items_counted, s.total_variance_items,
                  s.total_variance_qty::float AS total_variance_qty,
                  s.total_variance_value::float AS total_variance_value,
                  s.created_at,
                  COALESCE(u.full_name, u.username, 'Admin') AS created_by_name
           FROM warung.stock_opname_sessions s
           LEFT JOIN core.users u ON u.id = s.created_by
           WHERE s.id = $1
           LIMIT 1`,
          [sessionId]
        );
        if (sRes.rows.length === 0) return null;

        const iRes = await client.query(
          `SELECT id, product_id, product_name_snapshot, product_barcode_snapshot,
                  system_qty::float AS system_qty,
                  physical_qty::float AS physical_qty,
                  variance_qty::float AS variance_qty,
                  cost_price_snapshot::float AS cost_price_snapshot,
                  variance_value::float AS variance_value
           FROM warung.stock_opname_items
           WHERE session_id = $1
           ORDER BY ABS(variance_qty) DESC, product_name_snapshot ASC`,
          [sessionId]
        );
        return { session: sRes.rows[0], items: iRes.rows };
      });
      if (!detail) {
        return apiError('not_found', 'Sesi opname tidak ditemukan.', 404);
      }
      return NextResponse.json(detail);
    }

    const sessions = await withTenantRead(tenantContext, async client => {
      const res = await client.query(
        `SELECT s.id, s.code, s.note, s.total_items_counted, s.total_variance_items,
                s.total_variance_qty::float AS total_variance_qty,
                s.total_variance_value::float AS total_variance_value,
                s.created_at,
                COALESCE(u.full_name, u.username, 'Admin') AS created_by_name
         FROM warung.stock_opname_sessions s
         LEFT JOIN core.users u ON u.id = s.created_by
         ORDER BY s.created_at DESC
         LIMIT $1`,
        [RECENT_SESSIONS_LIMIT]
      );
      return res.rows;
    });

    return NextResponse.json({ sessions });
  } catch (err) {
    console.error('GET /api/products/stock-opname error:', err instanceof Error ? err.message : err);
    return apiError('internal_error', 'Gagal memuat riwayat stock opname.', 500);
  }
}

/**
 * POST /api/products/stock-opname
 * Atomically commits a multi-SKU physical stock count session under PostgreSQL RLS,
 * locking target products in sorted UUID order to avoid deadlocks and recording variances
 * in `stock_opname_sessions`, `stock_opname_items`, `stock_movements`, and `core.audit_logs`.
 */
export async function POST(req: NextRequest) {
  const { errorResponse, userId, tenantContext } = requireAuth(req);
  if (errorResponse) return errorResponse;

  const forbidden = requireRole(req, MANAGEMENT_ROLES);
  if (forbidden) return forbidden;

  const rateLimited = enforceRateLimit(req, 'API_WRITE', '/api/products/stock-opname');
  if (rateLimited) return rateLimited;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return apiError('invalid_json', 'Format JSON tidak valid.', 400);
  }

  const parsed = opnameCommitSchema.safeParse(body);
  if (!parsed.success) {
    return apiError('validation_error', parsed.error.issues[0]?.message || 'Data stock opname tidak valid.', 400);
  }

  // Deduplicate by product_id (last entry wins) and sort UUIDs to guarantee deadlock-free locking
  const countByProduct = new Map<string, number>();
  for (const item of parsed.data.items) {
    countByProduct.set(item.product_id.toLowerCase(), item.physical_qty);
  }
  const productIds = Array.from(countByProduct.keys()).sort();

  const client = await db.connect();
  let inTx = false;

  try {
    await beginTransaction(client, tenantContext);
    inTx = true;

    const prodRes = await client.query<{
      id: string;
      name: string;
      barcode: string | null;
      stock_qty: string | number;
      cost_price: string | number;
      is_active: boolean;
    }>(
      `SELECT id, name, barcode, stock_qty, cost_price, is_active
       FROM warung.products
       WHERE id = ANY($1::uuid[])
       ORDER BY id ASC
       FOR UPDATE`,
      [productIds]
    );

    const foundById = new Map(prodRes.rows.map(row => [row.id.toLowerCase(), row]));
    const missingIds = productIds.filter(id => !foundById.has(id));
    const inactiveProducts = prodRes.rows
      .filter(row => !row.is_active)
      .map(row => ({ id: row.id, name: row.name }));

    if (missingIds.length > 0) {
      await client.query('ROLLBACK');
      inTx = false;
      return apiError(
        'product_not_found',
        `${missingIds.length} produk tidak ditemukan di katalog cabang ini.`,
        404,
        { missing_ids: missingIds, inactive_products: inactiveProducts }
      );
    }

    if (inactiveProducts.length > 0) {
      await client.query('ROLLBACK');
      inTx = false;
      return apiError(
        'product_inactive',
        `Sebagian produk sudah dinonaktifkan: ${inactiveProducts.map(p => p.name).join(', ')}.`,
        409,
        { missing_ids: missingIds, inactive_products: inactiveProducts }
      );
    }

    const code = generateOpnameCode();
    const note = parsed.data.note.trim();

    let totalVarianceItems = 0;
    let totalVarianceQty = 0;
    let totalVarianceValue = 0;

    const preparedItems = prodRes.rows.map(prod => {
      const systemQty = Math.round(Number(prod.stock_qty || 0) * 100) / 100;
      const physicalQty = countByProduct.get(prod.id.toLowerCase()) ?? systemQty;
      const varianceQty = Math.round((physicalQty - systemQty) * 100) / 100;
      const costPrice = Number(prod.cost_price || 0);
      const varianceValue = Math.round(varianceQty * costPrice * 100) / 100;

      if (varianceQty !== 0) {
        totalVarianceItems += 1;
        totalVarianceQty = Math.round((totalVarianceQty + varianceQty) * 100) / 100;
        totalVarianceValue = Math.round((totalVarianceValue + varianceValue) * 100) / 100;
      }

      return {
        productId: prod.id,
        name: prod.name.slice(0, 150),
        barcode: (prod.barcode || '').slice(0, 64),
        systemQty,
        physicalQty,
        varianceQty,
        costPrice,
        varianceValue,
      };
    });

    const sessionRes = await client.query<{ id: string; created_at: string }>(
      `INSERT INTO warung.stock_opname_sessions
         (code, note, total_items_counted, total_variance_items, total_variance_qty, total_variance_value, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, created_at`,
      [
        code,
        note,
        preparedItems.length,
        totalVarianceItems,
        totalVarianceQty,
        totalVarianceValue,
        userId || null,
      ]
    );
    const sessionId = sessionRes.rows[0].id;

    await client.query(
      `INSERT INTO warung.stock_opname_items
         (session_id, product_id, product_name_snapshot, product_barcode_snapshot, system_qty, physical_qty, variance_qty, cost_price_snapshot, variance_value)
       SELECT $1, unnest($2::uuid[]), unnest($3::text[]), unnest($4::text[]), unnest($5::numeric[]),
              unnest($6::numeric[]), unnest($7::numeric[]), unnest($8::numeric[]), unnest($9::numeric[])`,
      [
        sessionId,
        preparedItems.map(i => i.productId),
        preparedItems.map(i => i.name),
        preparedItems.map(i => i.barcode),
        preparedItems.map(i => i.systemQty),
        preparedItems.map(i => i.physicalQty),
        preparedItems.map(i => i.varianceQty),
        preparedItems.map(i => i.costPrice),
        preparedItems.map(i => i.varianceValue),
      ]
    );

    const changedItems = preparedItems.filter(i => i.varianceQty !== 0);
    if (changedItems.length > 0) {
      await client.query(
        `UPDATE warung.products p
         SET stock_qty = v.physical_qty,
             updated_at = now()
         FROM (
           SELECT unnest($1::uuid[]) AS id,
                  unnest($2::numeric[]) AS physical_qty
         ) v
         WHERE p.id = v.id`,
        [
          changedItems.map(i => i.productId),
          changedItems.map(i => i.physicalQty),
        ]
      );

      const moveNote = note ? `Stock Opname ${code}: ${note}`.slice(0, 250) : `Stock Opname ${code}`;
      await client.query(
        `INSERT INTO warung.stock_movements
           (product_id, movement_type, qty_change, cost_price_snapshot, reference_id, note, created_by)
         SELECT unnest($1::uuid[]), 'adjustment', unnest($2::numeric[]), unnest($3::numeric[]), $4, $5, $6`,
        [
          changedItems.map(i => i.productId),
          changedItems.map(i => i.varianceQty),
          changedItems.map(i => i.costPrice),
          sessionId,
          moveNote,
          userId || null,
        ]
      );

      for (const item of changedItems) {
        if (item.varianceQty > 0) {
          await createOrIncrementBatch(client, {
            productId: item.productId,
            qty: item.varianceQty,
            costPrice: item.costPrice,
            note: moveNote,
            userId: userId || null,
          });
        } else if (item.varianceQty < 0) {
          await deductStockFefo(client, {
            productId: item.productId,
            qty: Math.abs(item.varianceQty),
          });
        }
      }
    }

    await client.query('COMMIT');
    inTx = false;

    void logAudit({
      tenant_id: tenantContext.tenantId,
      user_id: userId || undefined,
      action: 'stock_opname_commit',
      resource_type: 'stock_opname_session',
      resource_id: sessionId,
      ip_address: getClientIp(req),
      user_agent: getUserAgent(req),
      status: 'success',
      metadata: {
        code,
        total_items_counted: preparedItems.length,
        total_variance_items: totalVarianceItems,
        total_variance_qty: totalVarianceQty,
        total_variance_value: totalVarianceValue,
      },
    });

    return NextResponse.json(
      {
        session: {
          id: sessionId,
          code,
          note,
          total_items_counted: preparedItems.length,
          total_variance_items: totalVarianceItems,
          total_variance_qty: totalVarianceQty,
          total_variance_value: totalVarianceValue,
          created_at: sessionRes.rows[0].created_at,
        },
      },
      { status: 201 }
    );
  } catch (err) {
    if (inTx) {
      await client.query('ROLLBACK').catch(() => {});
    }
    console.error('POST /api/products/stock-opname error:', err instanceof Error ? err.message : err);
    return apiError('internal_error', 'Gagal menyimpan sesi stock opname.', 500);
  } finally {
    client.release();
  }
}
