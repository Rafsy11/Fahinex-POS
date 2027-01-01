import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { beginTransaction } from '@/lib/transaction';
import { MANAGEMENT_ROLES, requireAuth, requireRole } from '@/lib/rbac';
import { enforceRateLimit } from '@/lib/rate-limiter';
import { getClientIp, getUserAgent, logAudit } from '@/lib/audit-logger';
import { MAX_CSV_IMPORT_ROWS, type CsvProductRow } from '@/lib/products/csv';
import { apiError } from '@/lib/api/response';
import { createOrIncrementBatch, deductStockFefo } from '@/lib/products/batches';

const MAX_SKIPPED_ROW_DETAILS = 50;

type ImportRowValidationResult =
  | { ok: true; row: CsvProductRow }
  | { ok: false; barcode: string; reason: string };

function validateImportRow(raw: unknown): ImportRowValidationResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, barcode: '', reason: 'Format baris tidak valid.' };
  }
  const r = raw as Record<string, unknown>;
  const barcode = typeof r.barcode === 'string' ? r.barcode.trim().slice(0, 64) : '';
  const name = typeof r.name === 'string' ? r.name.trim().slice(0, 150) : '';
  const category = typeof r.category === 'string' && r.category.trim() ? r.category.trim().slice(0, 60) : 'Lainnya';
  const unit = typeof r.unit === 'string' && r.unit.trim() ? r.unit.trim().slice(0, 30) : 'pcs';
  const costPrice = Number(r.cost_price ?? 0);
  const sellPrice = Number(r.sell_price ?? 0);
  const stockQty = Number(r.stock_qty ?? 0);
  const reorderThreshold = Number(r.reorder_threshold ?? 5);
  const hasConsignmentFlag = typeof r.is_consignment === 'boolean';
  const isConsignment = hasConsignmentFlag ? (r.is_consignment as boolean) : undefined;
  const hasSupplier = typeof r.consignment_supplier_name === 'string';
  const supplierName = hasSupplier ? (r.consignment_supplier_name as string).trim().slice(0, 120) : undefined;
  const costShareRaw = r.consignment_cost_share;
  const costShare =
    costShareRaw !== undefined && costShareRaw !== null && Number.isFinite(Number(costShareRaw)) && Number(costShareRaw) >= 0
      ? Math.round(Number(costShareRaw))
      : undefined;
  const wMin = Number(r.wholesale_min_qty);
  const wPrice = Number(r.wholesale_price);
  const hasWholesale = Number.isFinite(wMin) && wMin >= 2 && Number.isFinite(wPrice) && wPrice > 0;

  if (!barcode) return { ok: false, barcode: '', reason: 'Barcode kosong.' };
  if (!name) return { ok: false, barcode, reason: 'Nama produk kosong.' };
  if (!Number.isFinite(sellPrice) || sellPrice <= 0) {
    return { ok: false, barcode, reason: 'Harga jual harus lebih dari 0.' };
  }
  if (!Number.isFinite(costPrice) || costPrice < 0) {
    return { ok: false, barcode, reason: 'Harga modal tidak boleh negatif.' };
  }
  if (!Number.isFinite(stockQty) || stockQty < 0) {
    return { ok: false, barcode, reason: 'Stok tidak boleh negatif.' };
  }
  if (
    r.reorder_threshold !== undefined &&
    r.reorder_threshold !== null &&
    r.reorder_threshold !== '' &&
    (!Number.isFinite(reorderThreshold) || reorderThreshold < 0)
  ) {
    return { ok: false, barcode, reason: 'Batas min stok tidak boleh negatif.' };
  }
  if (
    r.wholesale_min_qty !== undefined &&
    r.wholesale_min_qty !== null &&
    r.wholesale_min_qty !== '' &&
    (!Number.isFinite(wMin) || !Number.isInteger(wMin) || wMin < 2)
  ) {
    return { ok: false, barcode, reason: 'Minim grosir harus bilangan bulat >= 2.' };
  }
  if (
    r.wholesale_price !== undefined &&
    r.wholesale_price !== null &&
    r.wholesale_price !== '' &&
    (!Number.isFinite(wPrice) || wPrice <= 0)
  ) {
    return { ok: false, barcode, reason: 'Harga grosir harus > 0.' };
  }

  return {
    ok: true,
    row: {
      barcode,
      name,
      category,
      unit,
      cost_price: Math.round(costPrice),
      sell_price: Math.round(sellPrice),
      stock_qty: Math.round(stockQty),
      reorder_threshold: Number.isFinite(reorderThreshold) && reorderThreshold >= 0 ? Math.round(reorderThreshold) : 5,
      ...(hasWholesale ? { wholesale_min_qty: Math.round(wMin), wholesale_price: Math.round(wPrice) } : {}),
      ...(isConsignment !== undefined ? { is_consignment: isConsignment } : {}),
      ...(supplierName !== undefined ? { consignment_supplier_name: supplierName } : {}),
      ...(costShare !== undefined ? { consignment_cost_share: costShare } : {}),
    },
  };
}

/**
 * POST /api/products/import-csv
 * Atomically batch-upserts up to 500 validated catalog products from CSV (owner-only).
 */
export async function POST(req: NextRequest) {
  const { errorResponse, userId, tenantContext } = requireAuth(req);
  if (errorResponse) return errorResponse;

  const forbidden = requireRole(req, MANAGEMENT_ROLES);
  if (forbidden) return forbidden;

  const rateLimited = enforceRateLimit(req, 'API_WRITE', '/api/products/import-csv');
  if (rateLimited) return rateLimited;

  let body: { rows?: unknown[] };
  try {
    body = await req.json();
  } catch {
    return apiError('invalid_json', 'Format JSON tidak valid.', 400);
  }

  if (!Array.isArray(body?.rows) || body.rows.length === 0) {
    return apiError('validation_error', 'Daftar produk untuk diimpor kosong.', 400);
  }
  if (body.rows.length > MAX_CSV_IMPORT_ROWS) {
    return apiError('validation_error', `Maksimal ${MAX_CSV_IMPORT_ROWS} produk per batch impor.`, 400);
  }

  const deduped = new Map<string, CsvProductRow>();
  let invalidCount = 0;
  const skippedRows: Array<{ row: number; barcode: string; reason: string }> = [];
  for (let i = 0; i < body.rows.length; i++) {
    const result = validateImportRow(body.rows[i]);
    if (!result.ok) {
      invalidCount++;
      if (skippedRows.length < MAX_SKIPPED_ROW_DETAILS) {
        skippedRows.push({ row: i + 1, barcode: result.barcode, reason: result.reason });
      }
      continue;
    }
    deduped.set(result.row.barcode.trim().toLowerCase(), result.row);
  }

  if (deduped.size === 0) {
    return apiError('validation_error', 'Tidak ada baris produk yang valid untuk diimpor.', 400, {
      skipped: invalidCount,
      skipped_rows: skippedRows,
    });
  }

  const allRows = Array.from(deduped.values());
  const allBarcodesLower = allRows.map(r => r.barcode.trim().toLowerCase());

  const client = await db.connect();
  let inTx = false;

  try {
    await beginTransaction(client, tenantContext);
    inTx = true;

    await client.query(`SELECT set_config('app.price_change_source', 'bulk_update', true)`);

    // 1. Batch-lock existing products by normalized lowercase barcode
    const existingRes = await client.query(
      'SELECT id, barcode, stock_qty FROM warung.products WHERE LOWER(BTRIM(barcode)) = ANY($1::text[]) ORDER BY id ASC FOR UPDATE',
      [allBarcodesLower]
    );
    const existingMap = new Map<string, { id: string; stock_qty: number }>();
    for (const row of existingRes.rows as Array<{ id: string; barcode: string; stock_qty: string | number }>) {
      existingMap.set(row.barcode.trim().toLowerCase(), { id: row.id, stock_qty: Number(row.stock_qty) || 0 });
    }

    const toUpdate: Array<CsvProductRow & { id: string; prev_stock: number }> = [];
    const toInsert: CsvProductRow[] = [];

    for (const row of allRows) {
      const existing = existingMap.get(row.barcode.trim().toLowerCase());
      if (existing) {
        toUpdate.push({ ...row, id: existing.id, prev_stock: existing.stock_qty });
      } else {
        toInsert.push(row);
      }
    }

    const movements: Array<{ productId: string; qtyDelta: number; costPrice: number; note: string }> = [];

    // 2. Batch-update existing products
    const wholesaleUpserts: Array<{ productId: string; minQty: number; tierPrice: number }> = [];
    if (toUpdate.length > 0) {
      await client.query(
        `UPDATE warung.products p
         SET name = v.name,
             category = v.category,
             unit = v.unit,
             cost_price = v.cost_price,
             sell_price = v.sell_price,
             stock_qty = v.stock_qty,
             reorder_threshold = v.reorder_threshold,
             is_consignment = COALESCE(v.is_consignment, p.is_consignment),
             consignment_supplier_name = COALESCE(NULLIF(v.consignment_supplier_name, ''), p.consignment_supplier_name),
             consignment_cost_share = COALESCE(v.consignment_cost_share, p.consignment_cost_share),
             is_active = true,
             updated_at = NOW()
         FROM (
           SELECT unnest($1::uuid[]) AS id,
                  unnest($2::text[]) AS name,
                  unnest($3::text[]) AS category,
                  unnest($4::text[]) AS unit,
                  unnest($5::numeric[]) AS cost_price,
                  unnest($6::numeric[]) AS sell_price,
                  unnest($7::numeric[]) AS stock_qty,
                  unnest($8::int[]) AS reorder_threshold,
                  unnest($9::boolean[]) AS is_consignment,
                  unnest($10::text[]) AS consignment_supplier_name,
                  unnest($11::numeric[]) AS consignment_cost_share
         ) v
         WHERE p.id = v.id`,
        [
          toUpdate.map(r => r.id),
          toUpdate.map(r => r.name),
          toUpdate.map(r => r.category),
          toUpdate.map(r => r.unit),
          toUpdate.map(r => r.cost_price),
          toUpdate.map(r => r.sell_price),
          toUpdate.map(r => r.stock_qty),
          toUpdate.map(r => r.reorder_threshold),
          toUpdate.map(r => (typeof r.is_consignment === 'boolean' ? r.is_consignment : null)),
          toUpdate.map(r => r.consignment_supplier_name ?? null),
          toUpdate.map(r => (r.consignment_cost_share !== undefined && r.consignment_cost_share !== null ? r.consignment_cost_share : null)),
        ]
      );

      for (const r of toUpdate) {
        const delta = r.stock_qty - r.prev_stock;
        if (delta !== 0) {
          movements.push({
            productId: r.id,
            qtyDelta: delta,
            costPrice: r.cost_price,
            note: 'Impor CSV katalog',
          });
        }
        if (r.wholesale_min_qty && r.wholesale_min_qty >= 2 && r.wholesale_price && r.wholesale_price > 0) {
          wholesaleUpserts.push({ productId: r.id, minQty: r.wholesale_min_qty, tierPrice: r.wholesale_price });
        }
      }
    }

    // 3. Batch-insert new products
    if (toInsert.length > 0) {
      const insertedRes = await client.query(
        `INSERT INTO warung.products
         (barcode, name, category, unit, cost_price, sell_price, stock_qty, reorder_threshold, is_consignment, consignment_supplier_name, consignment_cost_share, is_active)
         SELECT unnest($1::text[]), unnest($2::text[]), unnest($3::text[]), unnest($4::text[]),
                unnest($5::numeric[]), unnest($6::numeric[]), unnest($7::numeric[]), unnest($8::int[]),
                unnest($9::boolean[]), unnest($10::text[]), unnest($11::numeric[]), true
         RETURNING id, barcode`,
        [
          toInsert.map(r => r.barcode),
          toInsert.map(r => r.name),
          toInsert.map(r => r.category),
          toInsert.map(r => r.unit),
          toInsert.map(r => r.cost_price),
          toInsert.map(r => r.sell_price),
          toInsert.map(r => r.stock_qty),
          toInsert.map(r => r.reorder_threshold),
          toInsert.map(r => Boolean(r.is_consignment)),
          toInsert.map(r => r.consignment_supplier_name || null),
          toInsert.map(r => (r.consignment_cost_share !== undefined && r.consignment_cost_share !== null ? r.consignment_cost_share : 0)),
        ]
      );

      const insertedByBarcode = new Map<string, string>();
      for (const row of insertedRes.rows as Array<{ id: string; barcode: string }>) {
        insertedByBarcode.set(row.barcode, row.id);
      }

      for (const r of toInsert) {
        const newId = insertedByBarcode.get(r.barcode);
        if (newId && r.stock_qty > 0) {
          movements.push({
            productId: newId,
            qtyDelta: r.stock_qty,
            costPrice: r.cost_price,
            note: 'Stok awal impor CSV',
          });
        }
        if (newId && r.wholesale_min_qty && r.wholesale_min_qty >= 2 && r.wholesale_price && r.wholesale_price > 0) {
          wholesaleUpserts.push({ productId: newId, minQty: r.wholesale_min_qty, tierPrice: r.wholesale_price });
        }
      }
    }

    // 3b. Optional wholesale tier upsert (`name = 'Grosir'`)
    if (wholesaleUpserts.length > 0) {
      const wProductIds = wholesaleUpserts.map(w => w.productId);
      await client.query(
        `DELETE FROM warung.product_pricing_tiers
         WHERE product_id = ANY($1::uuid[]) AND name = 'Grosir'`,
        [wProductIds]
      );
      await client.query(
        `INSERT INTO warung.product_pricing_tiers (product_id, min_qty, tier_price, name)
         SELECT unnest($1::uuid[]), unnest($2::numeric[]), unnest($3::numeric[]), 'Grosir'`,
        [
          wProductIds,
          wholesaleUpserts.map(w => w.minQty),
          wholesaleUpserts.map(w => w.tierPrice),
        ]
      );
    }

    // 4. Batch-insert stock movements & sync FEFO batches
    if (movements.length > 0) {
      await client.query(
        `INSERT INTO warung.stock_movements (product_id, movement_type, qty_change, cost_price_snapshot, note, created_by)
         SELECT unnest($1::uuid[]), 'adjustment', unnest($2::numeric[]), unnest($3::numeric[]), unnest($4::text[]), $5`,
        [
          movements.map(m => m.productId),
          movements.map(m => m.qtyDelta),
          movements.map(m => m.costPrice),
          movements.map(m => m.note),
          userId || null,
        ]
      );
      for (const m of movements) {
        if (m.qtyDelta > 0) {
          await createOrIncrementBatch(client, {
            productId: m.productId,
            qty: m.qtyDelta,
            costPrice: m.costPrice,
            note: m.note,
            userId: userId || null,
          });
        } else if (m.qtyDelta < 0) {
          await deductStockFefo(client, {
            productId: m.productId,
            qty: Math.abs(m.qtyDelta),
          });
        }
      }
    }

    await client.query('COMMIT');
    inTx = false;

    const created = toInsert.length;
    const updated = toUpdate.length;

    await logAudit({
      tenant_id: tenantContext.tenantId,
      user_id: userId || undefined,
      action: 'products_csv_import',
      resource_type: 'product',
      ip_address: getClientIp(req),
      user_agent: getUserAgent(req),
      metadata: { created, updated, invalidCount },
      status: 'success',
    });

    return NextResponse.json(
      { created, updated, skipped: invalidCount, skipped_rows: skippedRows },
      { status: 200 }
    );
  } catch (err) {
    if (inTx) {
      await client.query('ROLLBACK').catch(() => {});
    }
    console.error('products import-csv error:', err);
    return apiError('internal_error', 'Gagal memproses impor CSV produk.', 500);
  } finally {
    client.release();
  }
}
