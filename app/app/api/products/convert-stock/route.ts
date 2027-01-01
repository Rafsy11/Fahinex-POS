import { beginTransaction } from '@/lib/transaction';
import { NextResponse } from 'next/server';
import { db as pool } from '@/lib/db';
import { MANAGEMENT_ROLES, requireRole, resolveTenantContext } from '@/lib/rbac';
import { enforceRateLimit } from '@/lib/rate-limiter';
import { logAudit, getClientIp, getUserAgent } from '@/lib/audit-logger';
import { apiError, parseUuidParam } from '@/lib/api/response';
import { createOrIncrementBatch, deductStockFefo } from '@/lib/products/batches';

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

export async function POST(req: Request) {
  const forbidden = requireRole(req, MANAGEMENT_ROLES);
  if (forbidden) return forbidden;

  const tenantRes = resolveTenantContext(req);
  if (!tenantRes.ok) return tenantRes.errorResponse;
  const tenantCtx = tenantRes.context;

  const rateLimited = enforceRateLimit(req, 'API_WRITE', '/api/products/convert-stock');
  if (rateLimited) return rateLimited;

  const userId = req.headers.get('x-user-id') ?? undefined;

  let body: Record<string, unknown>;
  try {
    const rawBody: unknown = await req.json();
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      return apiError('bad_request', 'Payload konversi stok tidak valid.', 400);
    }
    body = rawBody as Record<string, unknown>;
  } catch {
    return apiError('invalid_json', 'Format JSON tidak valid.', 400);
  }

  try {
    const { sourceProductId: rawSource, destProductId: rawDest, sourceQty, ratio, note } = body;

    const sourceProductId = parseUuidParam(rawSource as string | null | undefined);
    const destProductId = parseUuidParam(rawDest as string | null | undefined);

    if (!sourceProductId || !destProductId || !sourceQty || !ratio) {
      return apiError('bad_request', 'Parameter tidak lengkap atau ID produk tidak valid.', 400);
    }

    const sQty = Number(sourceQty);
    const cRatio = Number(ratio);

    if (!Number.isFinite(sQty) || sQty <= 0 || !Number.isFinite(cRatio) || cRatio <= 0) {
      return apiError('bad_request', 'Jumlah konversi dan rasio harus lebih besar dari 0.', 400);
    }

    if (sourceProductId === destProductId) {
      return apiError('bad_request', 'Produk sumber dan produk tujuan tidak boleh sama.', 400);
    }

    const client = await pool.connect();
    let inTx = false;
    try {
      await beginTransaction(client, tenantCtx);
      inTx = true;

      const sourceRes = await client.query(
        'SELECT id, name, stock_qty, cost_price, is_active FROM warung.products WHERE id = $1 FOR UPDATE',
        [sourceProductId]
      );
      if (sourceRes.rowCount === 0) {
        throw new StockBusinessError('product_not_found', 'Produk sumber tidak ditemukan.', 404, {
          product_id: sourceProductId,
        });
      }

      const sourceProduct = sourceRes.rows[0];
      if (!sourceProduct.is_active) {
        throw new StockBusinessError(
          'product_inactive',
          `Produk sumber "${String(sourceProduct.name)}" sudah dinonaktifkan.`,
          409,
          { product_id: sourceProduct.id, name: sourceProduct.name }
        );
      }

      const currentStock = Number(sourceProduct.stock_qty);
      if (currentStock < sQty) {
        throw new StockBusinessError(
          'insufficient_stock',
          `Stok produk sumber tidak mencukupi. Stok saat ini: ${currentStock}`,
          409,
          { product_id: sourceProduct.id, available: currentStock, requested: sQty }
        );
      }

      const destRes = await client.query(
        'SELECT id, name, cost_price, is_active FROM warung.products WHERE id = $1 FOR UPDATE',
        [destProductId]
      );
      if (destRes.rowCount === 0) {
        throw new StockBusinessError('product_not_found', 'Produk tujuan tidak ditemukan.', 404, {
          product_id: destProductId,
        });
      }

      const destProduct = destRes.rows[0];
      if (!destProduct.is_active) {
        throw new StockBusinessError(
          'product_inactive',
          `Produk tujuan "${String(destProduct.name)}" sudah dinonaktifkan.`,
          409,
          { product_id: destProduct.id, name: destProduct.name }
        );
      }

      await client.query(
        'UPDATE warung.products SET stock_qty = stock_qty - $1, updated_at = now() WHERE id = $2',
        [sQty, sourceProductId]
      );
      const sourceDeduction = await deductStockFefo(client, {
        productId: sourceProductId,
        qty: sQty,
      });
      const inheritedExpiry =
        sourceDeduction.allocations.find(a => a.expiry_date)?.expiry_date ?? null;

      const totalDestQty = sQty * cRatio;
      await client.query(
        'UPDATE warung.products SET stock_qty = stock_qty + $1, updated_at = now() WHERE id = $2',
        [totalDestQty, destProductId]
      );
      await createOrIncrementBatch(client, {
        productId: destProductId,
        qty: totalDestQty,
        expiryDate: inheritedExpiry,
        costPrice: Number(destProduct.cost_price) || 0,
        note: `Konversi dari ${sourceProduct.name}`,
        userId: userId || null,
      });

      const defaultNote = `Konversi produk: ${sQty} ${sourceProduct.name} ke ${totalDestQty} ${destProduct.name}`;
      const finalNote = typeof note === 'string' && note.trim() ? note.trim() : defaultNote;

      await client.query(
        `INSERT INTO warung.stock_movements (product_id, movement_type, qty_change, cost_price_snapshot, note, created_by)
         VALUES ($1, 'adjustment', $2, $3, $4, $5),
                ($6, 'adjustment', $7, $8, $9, $5)`,
        [
          sourceProductId,
          -sQty,
          Number(sourceProduct.cost_price) || 0,
          `${finalNote} (Produk Asal)`,
          userId || null,
          destProductId,
          totalDestQty,
          Number(destProduct.cost_price) || 0,
          `${finalNote} (Produk Tujuan)`,
        ]
      );

      await client.query('COMMIT');
      inTx = false;

      void logAudit({
        tenant_id: tenantCtx.tenantId,
        user_id: userId,
        action: 'stock_adjust',
        resource_type: 'product_conversion',
        resource_id: sourceProductId,
        ip_address: getClientIp(req),
        user_agent: getUserAgent(req),
        status: 'success',
        metadata: { sourceProductId, destProductId, sQty, totalDestQty },
      });

      return NextResponse.json({ success: true, message: 'Konversi produk berhasil diselesaikan.' });
    } catch (e) {
      if (inTx) {
        await client.query('ROLLBACK').catch(() => {});
      }
      if (e instanceof StockBusinessError) {
        return apiError(e.code, e.message, e.status, e.details);
      }
      console.error('Error in convert-stock tx:', e);
      return apiError('internal_error', 'Gagal memproses konversi stok.', 500);
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('Error in convert-stock endpoint:', err);
    return apiError('internal_error', 'Gagal memproses konversi stok.', 500);
  }
}
