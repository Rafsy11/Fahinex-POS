import { beginTransaction } from '@/lib/transaction';
import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { isManagementRole, KASIR_OPERATOR_ROLES, requireRole, resolveTenantContext } from '@/lib/rbac';
import { enforceRateLimit } from '@/lib/rate-limiter';
import { logAudit, getClientIp, getUserAgent } from '@/lib/audit-logger';
import { apiError, parseUuidParam } from '@/lib/api/response';
import { restoreSaleBatches } from '@/lib/products/batches';

class SaleActionError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, status: number, details?: Record<string, unknown>) {
    super(message);
    this.name = 'SaleActionError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export async function POST(req: NextRequest) {
  const forbidden = requireRole(req, KASIR_OPERATOR_ROLES);
  if (forbidden) return forbidden;

  const tenantRes = resolveTenantContext(req);
  if (!tenantRes.ok) return tenantRes.errorResponse;
  const tenantCtx = tenantRes.context;

  const rateLimited = enforceRateLimit(req, 'API_WRITE', '/api/sales/cancel');
  if (rateLimited) return rateLimited;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return apiError('invalid_json', 'Format JSON tidak valid.', 400);
  }

  try {
    const rawSaleId =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as { saleId?: string | null }).saleId
        : null;
    const saleId = parseUuidParam(rawSaleId);
    if (!saleId) {
      return apiError('invalid_uuid', 'ID transaksi tidak valid atau kosong.', 400);
    }

    const userId = req.headers.get('x-user-id') ?? undefined;
    const client = await db.connect();
    let inTx = false;

    try {
      await beginTransaction(client, tenantCtx);
      inTx = true;

      const saleRes = await client.query(
        `SELECT id, transaction_code, status, payment_method, cashier_id,
                customer_id, loyalty_stamps_earned, loyalty_stamps_redeemed,
                COALESCE(loyalty_cashback_earned, 0)::float AS loyalty_cashback_earned,
                COALESCE(loyalty_cashback_redeemed, 0)::float AS loyalty_cashback_redeemed
         FROM warung.sales WHERE id = $1 FOR UPDATE`,
        [saleId]
      );

      if (saleRes.rows.length === 0) {
        throw new SaleActionError('sale_not_found', 'Transaksi penjualan tidak ditemukan.', 404);
      }

      const sale = saleRes.rows[0];

      if (!isManagementRole(req.headers.get('x-user-role')) && sale.cashier_id !== userId) {
        throw new SaleActionError('sale_forbidden', 'Transaksi bukan milik kasir ini.', 403);
      }
      if (sale.status === 'voided') {
        await client.query('COMMIT');
        inTx = false;
        return NextResponse.json({ success: true });
      }
      if (sale.status !== 'pending') {
        throw new SaleActionError(
          'invalid_sale_status',
          `Tidak dapat membatalkan transaksi dengan status '${sale.status}'.`,
          409,
          { status: sale.status }
        );
      }

      const itemsRes = await client.query(
        'SELECT id, product_id, qty FROM warung.sale_items WHERE sale_id = $1',
        [saleId]
      );

      const allSaleItemIds = itemsRes.rows.map(r => r.id);
      const physicalItems = itemsRes.rows.filter(r => r.product_id !== null);

      // 1. Batch restore stock & log void_return movements for physical catalog items
      if (physicalItems.length > 0) {
        const prodIds = physicalItems.map(r => r.product_id as string);
        const qtys = physicalItems.map(r => Number(r.qty));

        await client.query(
          `UPDATE warung.products p
           SET stock_qty = p.stock_qty + v.qty, updated_at = now()
           FROM (SELECT unnest($1::uuid[]) AS id, unnest($2::numeric[]) AS qty) v
           WHERE p.id = v.id`,
          [prodIds, qtys]
        );

        await client.query(
          `INSERT INTO warung.stock_movements (product_id, movement_type, qty_change, reference_id, note, created_by)
           SELECT unnest($1::uuid[]), 'void_return', unnest($2::numeric[]), $3, $4, $5`,
          [prodIds, qtys, saleId, `Pembatalan ${sale.transaction_code}`, userId || null]
        );
        await restoreSaleBatches(client, { saleId });
      }

      // 2. Clean up orphan unpaid consignment ledger rows linked to voided items
      if (allSaleItemIds.length > 0) {
        await client.query(
          `DELETE FROM warung.consignment_ledger
           WHERE sale_item_id = ANY($1::bigint[]) AND status = 'unpaid'`,
          [allSaleItemIds]
        );
      }

      // 3. Reverse loyalty stamps, cashback balance & visit count atomically if attached to a member
      const earnedStamps = Number(sale.loyalty_stamps_earned || 0);
      const redeemedStamps = Number(sale.loyalty_stamps_redeemed || 0);
      const earnedCashback = Number(sale.loyalty_cashback_earned || 0);
      const redeemedCashback = Number(sale.loyalty_cashback_redeemed || 0);
      if (sale.customer_id) {
        const custRes = await client.query(
          `SELECT id, stamp_balance, COALESCE(cashback_balance, 0)::float AS cashback_balance
           FROM warung.customers WHERE id = $1 FOR UPDATE`,
          [sale.customer_id]
        );
        if (custRes.rows.length > 0) {
          const currentBalance = Number(custRes.rows[0].stamp_balance || 0);
          const reversalDelta = redeemedStamps - earnedStamps;
          const nextBalance = Math.max(0, currentBalance + reversalDelta);

          const curCashback = Number(custRes.rows[0].cashback_balance || 0);
          const cashbackDelta = redeemedCashback - earnedCashback;
          const nextCashback = Math.max(0, Math.round((curCashback + cashbackDelta) * 100) / 100);

          await client.query(
            `UPDATE warung.customers
             SET stamp_balance = $1,
                 lifetime_stamps = GREATEST(0, lifetime_stamps - $2),
                 cashback_balance = $4,
                 lifetime_cashback = GREATEST(0, lifetime_cashback - $5),
                 total_visits = GREATEST(0, total_visits - 1),
                 updated_at = now()
             WHERE id = $3`,
            [nextBalance, earnedStamps, sale.customer_id, nextCashback, earnedCashback]
          );

          if (earnedStamps > 0 || redeemedStamps > 0) {
            await client.query(
              `INSERT INTO warung.loyalty_stamp_ledger
                 (customer_id, sale_id, entry_type, stamps_delta, balance_after, note, created_by)
               VALUES ($1, $2, 'void_reversal', $3, $4, $5, $6)`,
              [
                sale.customer_id,
                saleId,
                reversalDelta,
                nextBalance,
                `Pembatalan transaksi ${sale.transaction_code}`,
                userId || null,
              ]
            );
          }

          if (earnedCashback > 0 || redeemedCashback > 0) {
            await client.query(
              `INSERT INTO warung.loyalty_cashback_ledger
                 (customer_id, sale_id, entry_type, amount_delta, balance_after, note, created_by)
               VALUES ($1, $2, 'void_reversal', $3, $4, $5, $6)`,
              [
                sale.customer_id,
                saleId,
                cashbackDelta,
                nextCashback,
                `Pembatalan transaksi ${sale.transaction_code}`,
                userId || null,
              ]
            );
          }
        }
      }

      // 4. Set sale status to 'voided'
      await client.query("UPDATE warung.sales SET status = 'voided' WHERE id = $1", [saleId]);

      await client.query('COMMIT');
      inTx = false;

      void logAudit({
        tenant_id: tenantCtx.tenantId,
        user_id: userId,
        action: 'sale_cancel',
        resource_type: 'sale',
        resource_id: saleId,
        ip_address: getClientIp(req),
        user_agent: getUserAgent(req),
        status: 'success',
        metadata: { transaction_code: sale.transaction_code, restored_items: physicalItems.length },
      });

      return NextResponse.json({ success: true, message: 'Sale cancelled successfully and stock restored.' });
    } catch (txError) {
      if (inTx) {
        await client.query('ROLLBACK').catch(() => {});
      }
      if (txError instanceof SaleActionError) {
        return apiError(txError.code, txError.message, txError.status, txError.details);
      }
      console.error('Error cancelling sale tx:', txError);
      return apiError('internal_error', 'Gagal membatalkan transaksi.', 500);
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('Error cancelling sale:', err);
    return apiError('internal_error', 'Gagal membatalkan transaksi.', 500);
  }
}
