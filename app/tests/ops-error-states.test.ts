import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { PGlite } from '@electric-sql/pglite';
import { uuid_ossp } from '@electric-sql/pglite/contrib/uuid_ossp';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { migrate } from '../scripts/migrate.mjs';
import { db } from '../lib/db';
import {
  extractHttpResponseError,
  getHttpStatusFallbackMessage,
} from '../lib/api/client';
import {
  classifyOutboxReplayOutcome,
  describeOutboxConflictCode,
  replayOutboxSequentially,
  type OfflineSaleOutboxEntry,
} from '../lib/cache/offline-db';
import { GET as lookupGet } from '../app/api/products/lookup/route';
import { PATCH as productPatch } from '../app/api/products/[id]/route';
import { POST as adjustStockPost } from '../app/api/products/adjust-stock/route';
import { POST as convertStockPost } from '../app/api/products/convert-stock/route';
import { POST as conversionMapPost } from '../app/api/products/conversion-map/route';
import { POST as stockOpnamePost } from '../app/api/products/stock-opname/route';
import { POST as importCsvPost } from '../app/api/products/import-csv/route';
import { POST as closeSessionPost } from '../app/api/cashier-sessions/close/route';
import { POST as openSessionPost } from '../app/api/cashier-sessions/open/route';
import { POST as salesPost } from '../app/api/sales/route';
import { POST as salesCancelPost } from '../app/api/sales/cancel/route';
import { POST as salesConfirmManualPost } from '../app/api/sales/confirm-manual/route';
import { POST as signupPost } from '../app/api/auth/signup/route';
import { POST as postStaff } from '../app/api/staff/route';

interface AuthCtx {
  userId: string;
  role: string;
  tenantId: string;
  outletId: string;
}

function mkReq(url: string, method: string, body?: unknown, auth?: AuthCtx): NextRequest {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...(auth
      ? {
          'x-user-id': auth.userId,
          'x-user-role': auth.role,
          'x-tenant-id': auth.tenantId,
          'x-outlet-id': auth.outletId,
        }
      : {}),
  };
  return new NextRequest(url, {
    method,
    headers,
    ...(body !== undefined
      ? { body: typeof body === 'string' ? body : JSON.stringify(body) }
      : {}),
  });
}

function makeOutboxEntry(key: string, createdAt: string): OfflineSaleOutboxEntry {
  return {
    checkout_key: key,
    scopeKey: 't1:o1',
    offline_receipt_code: `OFF-261218-${key.slice(0, 4).toUpperCase()}`,
    created_at: createdAt,
    status: 'queued',
    attempts: 0,
    payload: {
      checkout_key: key,
      total_amount: 5000,
      discount: 0,
      payment_method: 'CASH',
      payment_received: 5000,
      change_given: 0,
      items: [
        {
          is_manual: true,
          custom_name: 'Es Teh',
          quantity: 1,
          unit_price: 5000,
          subtotal: 5000,
        },
      ],
    },
    receipt_snapshot: {
      cashier: 'Kasir',
      items: [{ name: 'Es Teh', qty: 1, unit_price: 5000, subtotal: 5000 }],
      total: 5000,
      discount: 0,
      payment_received: 5000,
      change: 0,
    },
  };
}

test('shared helpers: HTTP status fallbacks and outbox conflict/stop classification', async () => {
  assert.match(getHttpStatusFallbackMessage(401), /sesi/i);
  assert.match(getHttpStatusFallbackMessage(402), /langganan/i);
  assert.match(getHttpStatusFallbackMessage(403), /akses ditolak/i);
  assert.match(getHttpStatusFallbackMessage(429), /terlalu banyak permintaan/i);
  assert.match(getHttpStatusFallbackMessage(503), /gangguan sementara/i);
  assert.equal(getHttpStatusFallbackMessage(418, 'Custom fallback'), 'Custom fallback');

  const extracted = extractHttpResponseError({ status: 402 }, {});
  assert.match(extracted.message, /langganan/i);
  const extractedWithServerMsg = extractHttpResponseError(
    { status: 403 },
    { error: { code: 'tenant_suspended', message: 'Toko ditangguhkan.' } }
  );
  assert.equal(extractedWithServerMsg.code, 'tenant_suspended');
  assert.equal(extractedWithServerMsg.message, 'Toko ditangguhkan.');

  assert.equal(describeOutboxConflictCode('no_active_shift'), 'Shift Belum Dibuka');
  assert.equal(describeOutboxConflictCode('shift_required'), 'Shift Belum Dibuka');
  assert.equal(describeOutboxConflictCode('product_inactive'), 'Produk Nonaktif');
  assert.equal(describeOutboxConflictCode('product_not_found'), 'Produk Dihapus');
  assert.equal(describeOutboxConflictCode('insufficient_stock'), 'Konflik Stok / Harga');
  assert.equal(describeOutboxConflictCode('INSUFFICIENT_STOCK'), 'Konflik Stok / Harga');
  assert.equal(describeOutboxConflictCode('price_mismatch'), 'Konflik Stok / Harga');
  assert.equal(describeOutboxConflictCode('discount_limit_exceeded'), 'Batas Diskon');
  assert.equal(describeOutboxConflictCode('unknown_code'), 'Perlu Tinjauan');

  assert.equal(
    classifyOutboxReplayOutcome(409, { error: { code: 'no_active_shift' } }),
    'retry'
  );
  assert.equal(
    classifyOutboxReplayOutcome(409, { error: { code: 'shift_required' } }),
    'retry'
  );

  const entry = makeOutboxEntry('aaaa1111-0000-4000-8000-000000000001', '2026-12-18T01:00:00.000Z');
  const shiftSummary = await replayOutboxSequentially([entry], async () => ({
    ok: false,
    status: 409,
    body: { error: { code: 'no_active_shift', message: 'Shift belum dibuka.' } },
  }));
  assert.equal(shiftSummary.stoppedEarly, true);
  assert.equal(shiftSummary.stoppedReason, 'shift_required');
  assert.equal(shiftSummary.stoppedMessage, 'Shift belum dibuka.');
  assert.deepEqual(shiftSummary.retriedKeys, [entry.checkout_key]);

  const unauthSummary = await replayOutboxSequentially([entry], async () => ({
    ok: false,
    status: 401,
    body: {},
  }));
  assert.equal(unauthSummary.stoppedReason, 'unauthorized');

  const subSummary = await replayOutboxSequentially([entry], async () => ({
    ok: false,
    status: 402,
    body: {},
  }));
  assert.equal(subSummary.stoppedReason, 'subscription_expired');

  const suspSummary = await replayOutboxSequentially([entry], async () => ({
    ok: false,
    status: 403,
    body: { error: { code: 'tenant_suspended', message: 'Ditangguhkan.' } },
  }));
  assert.equal(suspSummary.stoppedReason, 'subscription_expired');

  const forbiddenSummary = await replayOutboxSequentially([entry], async () => ({
    ok: false,
    status: 403,
    body: { error: { code: 'forbidden', message: 'Ditolak.' } },
  }));
  assert.equal(forbiddenSummary.stoppedReason, 'forbidden');

  const serverSummary = await replayOutboxSequentially([entry], async () => ({
    ok: false,
    status: 500,
    body: {},
  }));
  assert.equal(serverSummary.stoppedReason, 'server_error');

  const netSummary = await replayOutboxSequentially([entry], async () => ({
    ok: false,
    status: 0,
    networkError: true,
  }));
  assert.equal(netSummary.stoppedReason, 'network');
});

test('ops-error-states PGlite: lookup, close, sales, cancel, confirm-manual, adjust-stock, convert, opname, import-csv', async (t) => {
  const pg = new PGlite({ extensions: { uuid_ossp, pgcrypto, pg_trgm } });
  const client = {
    async query(sql: string, params?: unknown[]) {
      const result = params?.length ? await pg.query(sql, params) : (await pg.exec(sql)).at(-1)!;
      return {
        rows: result.rows as Record<string, unknown>[],
        rowCount: result.rows.length || result.affectedRows || 0,
      };
    },
    release() {},
  };

  const originalQuery = db.query;
  const originalConnect = db.connect;
  db.query = client.query as typeof db.query;
  db.connect = (async () => client) as unknown as typeof db.connect;

  try {
    await pg.exec(
      "DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='pos_admin') THEN CREATE ROLE pos_admin; END IF; END $$;"
    );
    await pg.exec(await readFile('../db/init/001_schema.sql', 'utf8'));
    await pg.exec(await readFile('../db/init/002_local_master_products.sql', 'utf8'));
    await migrate(client, path.resolve('migrations'));

    const signupRes = await signupPost(
      mkReq('http://localhost/api/auth/signup', 'POST', {
        fullName: 'Owner Ops',
        storeName: 'Toko Ops Test',
        email: 'owner@opstest.local',
        password: 'Password123!',
        acceptedTerms: true,
      })
    );
    assert.equal(signupRes.status, 201);
    const ownerUser = (await signupRes.json()).user;
    const owner: AuthCtx = {
      userId: ownerUser.id as string,
      role: 'owner',
      tenantId: ownerUser.tenant_id as string,
      outletId: ownerUser.outlet_id as string,
    };

    const staff1Res = await postStaff(
      mkReq(
        'http://localhost/api/staff',
        'POST',
        {
          username: 'kasir1ops',
          full_name: 'Kasir Satu',
          role: 'cashier',
          pin: 'K4s1rOne',
          outlet_id: owner.outletId,
        },
        owner
      )
    );
    assert.equal(staff1Res.status, 201);
    const cashier1Id =
      (await staff1Res.json()).user?.id ??
      ((await client.query("SELECT id FROM core.users WHERE username='kasir1ops'")).rows[0]
        .id as string);
    const cashier1: AuthCtx = {
      userId: cashier1Id,
      role: 'cashier',
      tenantId: owner.tenantId,
      outletId: owner.outletId,
    };

    const staff2Res = await postStaff(
      mkReq(
        'http://localhost/api/staff',
        'POST',
        {
          username: 'kasir2ops',
          full_name: 'Kasir Dua',
          role: 'cashier',
          pin: 'K4s1rTwo',
          outlet_id: owner.outletId,
        },
        owner
      )
    );
    assert.equal(staff2Res.status, 201);
    const cashier2Id =
      (await staff2Res.json()).user?.id ??
      ((await client.query("SELECT id FROM core.users WHERE username='kasir2ops'")).rows[0]
        .id as string);
    const cashier2: AuthCtx = {
      userId: cashier2Id,
      role: 'cashier',
      tenantId: owner.tenantId,
      outletId: owner.outletId,
    };

    const activeProdId = randomUUID();
    const inactiveProdId = randomUUID();
    const destProdId = randomUUID();
    const missingProdId = randomUUID();
    const activeCustId = randomUUID();
    const inactiveCustId = randomUUID();

    await client.query(
      `INSERT INTO warung.products (id, tenant_id, outlet_id, barcode, name, cost_price, sell_price, stock_qty, is_active)
       VALUES
         ($1, $4, $5, 'OPS-ACT-1', 'Kopi Aktif', 4000, 10000, 5, true),
         ($2, $4, $5, 'OPS-INA-1', 'Teh Nonaktif', 2000, 5000, 10, false),
         ($3, $4, $5, 'OPS-DST-1', 'Sachet Ecer', 500, 1500, 2, true)`,
      [activeProdId, inactiveProdId, destProdId, owner.tenantId, owner.outletId]
    );

    await client.query(
      `INSERT INTO warung.customers (id, tenant_id, outlet_id, name, phone, phone_normalized, stamp_balance, lifetime_stamps, total_visits, is_active)
       VALUES
         ($1, $3, $4, 'Budi Aktif', '081211110001', '6281211110001', 1, 1, 1, true),
         ($2, $3, $4, 'Siti Nonaktif', '081211110002', '628121110002', 10, 10, 5, false)`,
      [activeCustId, inactiveCustId, owner.tenantId, owner.outletId]
    );

    await client.query(
      `INSERT INTO warung.loyalty_programs (tenant_id, enabled, program_name, stamps_target, min_spend_per_stamp, reward_discount_amount, earn_on_redemption)
       VALUES ($1, false, 'Stempel Ops', 5, 5000, 2000, false)
       ON CONFLICT (tenant_id) DO UPDATE SET enabled=false, stamps_target=5, min_spend_per_stamp=5000, reward_discount_amount=2000`,
      [owner.tenantId]
    );

    await t.test('lookup distinguishes validation_error, product_not_found, and product_inactive', async () => {
      const badRes = await lookupGet(mkReq('http://localhost/api/products/lookup?barcode=%20%20', 'GET', undefined, cashier1));
      assert.equal(badRes.status, 400);
      assert.equal((await badRes.json()).error.code, 'validation_error');

      const missingRes = await lookupGet(mkReq('http://localhost/api/products/lookup?barcode=NOPE-999', 'GET', undefined, cashier1));
      assert.equal(missingRes.status, 404);
      assert.equal((await missingRes.json()).error.code, 'product_not_found');

      const inactiveRes = await lookupGet(mkReq('http://localhost/api/products/lookup?barcode=OPS-INA-1', 'GET', undefined, cashier1));
      assert.equal(inactiveRes.status, 409);
      const inactiveBody = await inactiveRes.json();
      assert.equal(inactiveBody.error.code, 'product_inactive');
      assert.match(inactiveBody.error.message, /Teh Nonaktif/);
      assert.equal(inactiveBody.error.details.product_id, inactiveProdId);
    });

    await t.test('products/[id] PATCH returns invalid_json and lists invalid Zod fields', async () => {
      const badJson = await productPatch(
        mkReq(`http://localhost/api/products/${activeProdId}`, 'PATCH', '{bad', owner),
        { params: Promise.resolve({ id: activeProdId }) }
      );
      assert.equal(badJson.status, 400);
      assert.equal((await badJson.json()).error.code, 'invalid_json');

      const badField = await productPatch(
        mkReq(`http://localhost/api/products/${activeProdId}`, 'PATCH', { sell_price: -50 }, owner),
        { params: Promise.resolve({ id: activeProdId }) }
      );
      assert.equal(badField.status, 400);
      const fieldBody = await badField.json();
      assert.equal(fieldBody.error.code, 'validation_error');
      assert.match(fieldBody.error.message, /sell_price/);
    });

    await t.test('cashier-sessions/close validates json, empty actualCash, no_active_shift, and pending_qris_exists', async () => {
      const badJson = await closeSessionPost(
        mkReq('http://localhost/api/cashier-sessions/close', 'POST', '{broken', cashier1)
      );
      assert.equal(badJson.status, 400);
      assert.equal((await badJson.json()).error.code, 'invalid_json');

      for (const emptyVal of [null, undefined, '', '   ']) {
        const res = await closeSessionPost(
          mkReq(
            'http://localhost/api/cashier-sessions/close',
            'POST',
            emptyVal === undefined ? {} : { actualCash: emptyVal },
            cashier1
          )
        );
        assert.equal(res.status, 400);
        assert.equal((await res.json()).error.code, 'validation_error');
      }

      const noShift = await closeSessionPost(
        mkReq('http://localhost/api/cashier-sessions/close', 'POST', { actualCash: 0 }, cashier1)
      );
      assert.equal(noShift.status, 404);
      assert.equal((await noShift.json()).error.code, 'no_active_shift');

      const openRes = await openSessionPost(
        mkReq('http://localhost/api/cashier-sessions/open', 'POST', { startingCash: 100000 }, cashier1)
      );
      assert.equal(openRes.status, 201);

      const qrisRes = await salesPost(
        mkReq(
          'http://localhost/api/sales',
          'POST',
          {
            checkout_key: randomUUID(),
            total_amount: 10000,
            discount: 0,
            payment_method: 'QRIS',
            payment_received: 10000,
            change_given: 0,
            items: [{ product_id: activeProdId, quantity: 1, unit_price: 10000, subtotal: 10000 }],
          },
          cashier1
        )
      );
      assert.equal(qrisRes.status, 201);
      const pendingSaleId = (await qrisRes.json()).saleId as string;

      const blockedClose = await closeSessionPost(
        mkReq('http://localhost/api/cashier-sessions/close', 'POST', { actualCash: 100000 }, cashier1)
      );
      assert.equal(blockedClose.status, 409);
      assert.equal((await blockedClose.json()).error.code, 'pending_qris_exists');

      // Test cancel/confirm-manual authorization & status guards on pendingSaleId
      const cancelBadJson = await salesCancelPost(
        mkReq('http://localhost/api/sales/cancel', 'POST', '{bad', cashier1)
      );
      assert.equal(cancelBadJson.status, 400);
      assert.equal((await cancelBadJson.json()).error.code, 'invalid_json');

      const cancelNotFound = await salesCancelPost(
        mkReq('http://localhost/api/sales/cancel', 'POST', { saleId: randomUUID() }, cashier1)
      );
      assert.equal(cancelNotFound.status, 404);
      assert.equal((await cancelNotFound.json()).error.code, 'sale_not_found');

      const cancelForbidden = await salesCancelPost(
        mkReq('http://localhost/api/sales/cancel', 'POST', { saleId: pendingSaleId }, cashier2)
      );
      assert.equal(cancelForbidden.status, 403);
      assert.equal((await cancelForbidden.json()).error.code, 'sale_forbidden');

      const confirmBadJson = await salesConfirmManualPost(
        mkReq('http://localhost/api/sales/confirm-manual', 'POST', '{bad', cashier1)
      );
      assert.equal(confirmBadJson.status, 400);
      assert.equal((await confirmBadJson.json()).error.code, 'invalid_json');

      const confirmNotFound = await salesConfirmManualPost(
        mkReq('http://localhost/api/sales/confirm-manual', 'POST', { saleId: randomUUID() }, cashier1)
      );
      assert.equal(confirmNotFound.status, 404);
      assert.equal((await confirmNotFound.json()).error.code, 'sale_not_found');

      const confirmForbidden = await salesConfirmManualPost(
        mkReq('http://localhost/api/sales/confirm-manual', 'POST', { saleId: pendingSaleId }, cashier2)
      );
      assert.equal(confirmForbidden.status, 403);
      assert.equal((await confirmForbidden.json()).error.code, 'sale_forbidden');

      // Confirm pending sale -> cancelling completed sale returns 409 invalid_sale_status
      const confirmOk = await salesConfirmManualPost(
        mkReq('http://localhost/api/sales/confirm-manual', 'POST', { saleId: pendingSaleId }, cashier1)
      );
      assert.equal(confirmOk.status, 200);

      const cancelCompleted = await salesCancelPost(
        mkReq('http://localhost/api/sales/cancel', 'POST', { saleId: pendingSaleId }, cashier1)
      );
      assert.equal(cancelCompleted.status, 409);
      assert.equal((await cancelCompleted.json()).error.code, 'invalid_sale_status');

      // Pending sale on closed shift -> confirm-manual returns 409 shift_closed
      const qrisClosedRes = await salesPost(
        mkReq(
          'http://localhost/api/sales',
          'POST',
          {
            checkout_key: randomUUID(),
            total_amount: 10000,
            discount: 0,
            payment_method: 'QRIS',
            payment_received: 10000,
            change_given: 0,
            items: [{ product_id: activeProdId, quantity: 1, unit_price: 10000, subtotal: 10000 }],
          },
          cashier1
        )
      );
      assert.equal(qrisClosedRes.status, 201);
      const qrisClosedSaleId = (await qrisClosedRes.json()).saleId as string;
      const qrisSessionRow = (
        await client.query('SELECT session_id FROM warung.sales WHERE id = $1', [qrisClosedSaleId])
      ).rows[0];
      await client.query("UPDATE warung.cashier_sessions SET status = 'closed' WHERE id = $1", [
        qrisSessionRow.session_id,
      ]);

      const shiftClosedConfirm = await salesConfirmManualPost(
        mkReq('http://localhost/api/sales/confirm-manual', 'POST', { saleId: qrisClosedSaleId }, owner)
      );
      assert.equal(shiftClosedConfirm.status, 409);
      assert.equal((await shiftClosedConfirm.json()).error.code, 'shift_closed');

      // Void sale -> confirm-manual returns 409 invalid_sale_status
      await client.query("UPDATE warung.sales SET status = 'voided' WHERE id = $1", [qrisClosedSaleId]);
      const confirmVoided = await salesConfirmManualPost(
        mkReq('http://localhost/api/sales/confirm-manual', 'POST', { saleId: qrisClosedSaleId }, owner)
      );
      assert.equal(confirmVoided.status, 409);
      assert.equal((await confirmVoided.json()).error.code, 'invalid_sale_status');
    });

    await t.test('sales POST returns distinct BusinessError codes and masks raw PG errors', async () => {
      const badJson = await salesPost(mkReq('http://localhost/api/sales', 'POST', '{bad', cashier1));
      assert.equal(badJson.status, 400);
      assert.equal((await badJson.json()).error.code, 'invalid_json');

      // Open shift for cashier1 for checkout error checks
      const openRes = await openSessionPost(
        mkReq('http://localhost/api/cashier-sessions/open', 'POST', { startingCash: 50000 }, cashier1)
      );
      assert.equal(openRes.status, 201);

      // No active shift for cashier2
      const noShiftSale = await salesPost(
        mkReq(
          'http://localhost/api/sales',
          'POST',
          {
            checkout_key: randomUUID(),
            total_amount: 10000,
            discount: 0,
            payment_method: 'CASH',
            payment_received: 10000,
            change_given: 0,
            items: [{ product_id: activeProdId, quantity: 1, unit_price: 10000, subtotal: 10000 }],
          },
          cashier2
        )
      );
      assert.equal(noShiftSale.status, 409);
      assert.equal((await noShiftSale.json()).error.code, 'no_active_shift');

      // Duplicate cart item
      const dupRes = await salesPost(
        mkReq(
          'http://localhost/api/sales',
          'POST',
          {
            checkout_key: randomUUID(),
            total_amount: 20000,
            discount: 0,
            payment_method: 'CASH',
            payment_received: 20000,
            change_given: 0,
            items: [
              { product_id: activeProdId, quantity: 1, unit_price: 10000, subtotal: 10000 },
              { product_id: activeProdId, quantity: 1, unit_price: 10000, subtotal: 10000 },
            ],
          },
          cashier1
        )
      );
      assert.equal(dupRes.status, 400);
      assert.equal((await dupRes.json()).error.code, 'duplicate_cart_item');

      // Product not found
      const missingRes = await salesPost(
        mkReq(
          'http://localhost/api/sales',
          'POST',
          {
            checkout_key: randomUUID(),
            total_amount: 10000,
            discount: 0,
            payment_method: 'CASH',
            payment_received: 10000,
            change_given: 0,
            items: [{ product_id: missingProdId, quantity: 1, unit_price: 10000, subtotal: 10000 }],
          },
          cashier1
        )
      );
      assert.equal(missingRes.status, 404);
      assert.equal((await missingRes.json()).error.code, 'product_not_found');

      // Product inactive
      const inactiveRes = await salesPost(
        mkReq(
          'http://localhost/api/sales',
          'POST',
          {
            checkout_key: randomUUID(),
            total_amount: 5000,
            discount: 0,
            payment_method: 'CASH',
            payment_received: 5000,
            change_given: 0,
            items: [{ product_id: inactiveProdId, quantity: 1, unit_price: 5000, subtotal: 5000 }],
          },
          cashier1
        )
      );
      assert.equal(inactiveRes.status, 409);
      const inactiveSaleBody = await inactiveRes.json();
      assert.equal(inactiveSaleBody.error.code, 'product_inactive');
      assert.match(inactiveSaleBody.error.message, /Teh Nonaktif/);

      // Customer not found
      const custMissing = await salesPost(
        mkReq(
          'http://localhost/api/sales',
          'POST',
          {
            checkout_key: randomUUID(),
            total_amount: 10000,
            discount: 0,
            payment_method: 'CASH',
            payment_received: 10000,
            change_given: 0,
            customer_id: randomUUID(),
            items: [{ product_id: activeProdId, quantity: 1, unit_price: 10000, subtotal: 10000 }],
          },
          cashier1
        )
      );
      assert.equal(custMissing.status, 404);
      assert.equal((await custMissing.json()).error.code, 'customer_not_found');

      // Customer inactive
      const custInactive = await salesPost(
        mkReq(
          'http://localhost/api/sales',
          'POST',
          {
            checkout_key: randomUUID(),
            total_amount: 10000,
            discount: 0,
            payment_method: 'CASH',
            payment_received: 10000,
            change_given: 0,
            customer_id: inactiveCustId,
            items: [{ product_id: activeProdId, quantity: 1, unit_price: 10000, subtotal: 10000 }],
          },
          cashier1
        )
      );
      assert.equal(custInactive.status, 409);
      const custInactiveBody = await custInactive.json();
      assert.equal(custInactiveBody.error.code, 'customer_inactive');
      assert.match(custInactiveBody.error.message, /Siti Nonaktif/);

      // Loyalty disabled
      const loyaltyDisabled = await salesPost(
        mkReq(
          'http://localhost/api/sales',
          'POST',
          {
            checkout_key: randomUUID(),
            total_amount: 10000,
            discount: 0,
            payment_method: 'CASH',
            payment_received: 10000,
            change_given: 0,
            customer_id: activeCustId,
            redeem_loyalty_reward: true,
            items: [{ product_id: activeProdId, quantity: 1, unit_price: 10000, subtotal: 10000 }],
          },
          cashier1
        )
      );
      assert.equal(loyaltyDisabled.status, 409);
      assert.equal((await loyaltyDisabled.json()).error.code, 'loyalty_disabled');

      // Enable loyalty -> insufficient stamps
      await client.query('UPDATE warung.loyalty_programs SET enabled = true WHERE tenant_id = $1', [
        owner.tenantId,
      ]);
      const lowStamps = await salesPost(
        mkReq(
          'http://localhost/api/sales',
          'POST',
          {
            checkout_key: randomUUID(),
            total_amount: 10000,
            discount: 0,
            payment_method: 'CASH',
            payment_received: 10000,
            change_given: 0,
            customer_id: activeCustId,
            redeem_loyalty_reward: true,
            items: [{ product_id: activeProdId, quantity: 1, unit_price: 10000, subtotal: 10000 }],
          },
          cashier1
        )
      );
      assert.equal(lowStamps.status, 400);
      assert.equal((await lowStamps.json()).error.code, 'insufficient_stamps');

      // Customer required when redeem_loyalty_reward=true without customer_id
      const custReq = await salesPost(
        mkReq(
          'http://localhost/api/sales',
          'POST',
          {
            checkout_key: randomUUID(),
            total_amount: 10000,
            discount: 0,
            payment_method: 'CASH',
            payment_received: 10000,
            change_given: 0,
            redeem_loyalty_reward: true,
            items: [{ product_id: activeProdId, quantity: 1, unit_price: 10000, subtotal: 10000 }],
          },
          cashier1
        )
      );
      assert.equal(custReq.status, 400);
      assert.equal((await custReq.json()).error.code, 'customer_required');

      // Payment validation error (payment_received < payable)
      const payInvalid = await salesPost(
        mkReq(
          'http://localhost/api/sales',
          'POST',
          {
            checkout_key: randomUUID(),
            total_amount: 10000,
            discount: 0,
            payment_method: 'CASH',
            payment_received: 5000,
            change_given: 0,
            items: [{ product_id: activeProdId, quantity: 1, unit_price: 10000, subtotal: 10000 }],
          },
          cashier1
        )
      );
      assert.equal(payInvalid.status, 400);
      assert.equal((await payInvalid.json()).error.code, 'payment_validation_error');

      // Checkout key conflict
      const conflictKey = randomUUID();
      const firstSale = await salesPost(
        mkReq(
          'http://localhost/api/sales',
          'POST',
          {
            checkout_key: conflictKey,
            total_amount: 10000,
            discount: 0,
            payment_method: 'CASH',
            payment_received: 10000,
            change_given: 0,
            items: [{ product_id: activeProdId, quantity: 1, unit_price: 10000, subtotal: 10000 }],
          },
          cashier1
        )
      );
      assert.equal(firstSale.status, 201);

      const conflictSale = await salesPost(
        mkReq(
          'http://localhost/api/sales',
          'POST',
          {
            checkout_key: conflictKey,
            total_amount: 20000,
            discount: 0,
            payment_method: 'CASH',
            payment_received: 20000,
            change_given: 0,
            items: [{ product_id: activeProdId, quantity: 2, unit_price: 10000, subtotal: 20000 }],
          },
          cashier1
        )
      );
      assert.equal(conflictSale.status, 409);
      assert.equal((await conflictSale.json()).error.code, 'checkout_key_conflict');

      // Simulate PG 40001 -> 503 db_busy and generic PG error -> 500 internal_error without SQL leak
      const realConnect = db.connect;
      try {
        db.connect = (async () => ({
          async query(sql: string, params?: unknown[]) {
            if (sql.includes('warung.products')) {
              const e = Object.assign(new Error('SELECT * FROM secret_table failed'), {
                code: '40001',
              });
              throw e;
            }
            return client.query(sql, params);
          },
          release() {},
        })) as unknown as typeof db.connect;

        const busyRes = await salesPost(
          mkReq(
            'http://localhost/api/sales',
            'POST',
            {
              checkout_key: randomUUID(),
              total_amount: 10000,
              discount: 0,
              payment_method: 'CASH',
              payment_received: 10000,
              change_given: 0,
              items: [{ product_id: activeProdId, quantity: 1, unit_price: 10000, subtotal: 10000 }],
            },
            cashier1
          )
        );
        assert.equal(busyRes.status, 503);
        const busyBody = await busyRes.json();
        assert.equal(busyBody.error.code, 'db_busy');
        assert.doesNotMatch(busyBody.error.message, /secret_table/i);

        db.connect = (async () => ({
          async query(sql: string, params?: unknown[]) {
            if (sql.includes('warung.products')) {
              const e = Object.assign(new Error('relation warung.secret_sql does not exist'), {
                code: '42P01',
              });
              throw e;
            }
            return client.query(sql, params);
          },
          release() {},
        })) as unknown as typeof db.connect;

        const internalRes = await salesPost(
          mkReq(
            'http://localhost/api/sales',
            'POST',
            {
              checkout_key: randomUUID(),
              total_amount: 10000,
              discount: 0,
              payment_method: 'CASH',
              payment_received: 10000,
              change_given: 0,
              items: [{ product_id: activeProdId, quantity: 1, unit_price: 10000, subtotal: 10000 }],
            },
            cashier1
          )
        );
        assert.equal(internalRes.status, 500);
        const internalBody = await internalRes.json();
        assert.equal(internalBody.error.code, 'internal_error');
        assert.doesNotMatch(internalBody.error.message, /secret_sql/i);
      } finally {
        db.connect = realConnect;
      }
    });

    await t.test('adjust-stock, convert-stock, conversion-map, and stock-opname distinguish not_found, inactive, insufficient_stock', async () => {
      // adjust-stock
      const adjBadJson = await adjustStockPost(
        mkReq('http://localhost/api/products/adjust-stock', 'POST', '{bad', owner)
      );
      assert.equal(adjBadJson.status, 400);
      assert.equal((await adjBadJson.json()).error.code, 'invalid_json');

      const adjMissing = await adjustStockPost(
        mkReq(
          'http://localhost/api/products/adjust-stock',
          'POST',
          { productId: missingProdId, movementType: 'restock', qtyChange: 5 },
          owner
        )
      );
      assert.equal(adjMissing.status, 404);
      assert.equal((await adjMissing.json()).error.code, 'product_not_found');

      const adjInactive = await adjustStockPost(
        mkReq(
          'http://localhost/api/products/adjust-stock',
          'POST',
          { productId: inactiveProdId, movementType: 'restock', qtyChange: 5 },
          owner
        )
      );
      assert.equal(adjInactive.status, 409);
      const adjInactiveBody = await adjInactive.json();
      assert.equal(adjInactiveBody.error.code, 'product_inactive');
      assert.match(adjInactiveBody.error.message, /Teh Nonaktif/);

      const adjInsufficient = await adjustStockPost(
        mkReq(
          'http://localhost/api/products/adjust-stock',
          'POST',
          { productId: activeProdId, movementType: 'damaged', qtyChange: 999 },
          owner
        )
      );
      assert.equal(adjInsufficient.status, 409);
      assert.equal((await adjInsufficient.json()).error.code, 'insufficient_stock');

      // convert-stock
      const convBadJson = await convertStockPost(
        mkReq('http://localhost/api/products/convert-stock', 'POST', '{bad', owner)
      );
      assert.equal(convBadJson.status, 400);
      assert.equal((await convBadJson.json()).error.code, 'invalid_json');

      const convInactive = await convertStockPost(
        mkReq(
          'http://localhost/api/products/convert-stock',
          'POST',
          { sourceProductId: inactiveProdId, destProductId: destProdId, sourceQty: 1, ratio: 10 },
          owner
        )
      );
      assert.equal(convInactive.status, 409);
      assert.equal((await convInactive.json()).error.code, 'product_inactive');

      const convLow = await convertStockPost(
        mkReq(
          'http://localhost/api/products/convert-stock',
          'POST',
          { sourceProductId: activeProdId, destProductId: destProdId, sourceQty: 99, ratio: 10 },
          owner
        )
      );
      assert.equal(convLow.status, 409);
      assert.equal((await convLow.json()).error.code, 'insufficient_stock');

      // conversion-map
      const mapBadJson = await conversionMapPost(
        mkReq('http://localhost/api/products/conversion-map', 'POST', '{bad', owner)
      );
      assert.equal(mapBadJson.status, 400);
      assert.equal((await mapBadJson.json()).error.code, 'invalid_json');

      const mapInactive = await conversionMapPost(
        mkReq(
          'http://localhost/api/products/conversion-map',
          'POST',
          { source_product_id: activeProdId, dest_product_id: inactiveProdId, conversion_ratio: 10 },
          owner
        )
      );
      assert.equal(mapInactive.status, 409);
      assert.equal((await mapInactive.json()).error.code, 'product_inactive');

      // stock-opname
      const opBadJson = await stockOpnamePost(
        mkReq('http://localhost/api/products/stock-opname', 'POST', '{bad', owner)
      );
      assert.equal(opBadJson.status, 400);
      assert.equal((await opBadJson.json()).error.code, 'invalid_json');

      const opMissing = await stockOpnamePost(
        mkReq(
          'http://localhost/api/products/stock-opname',
          'POST',
          {
            items: [
              { product_id: missingProdId, physical_qty: 1 },
              { product_id: inactiveProdId, physical_qty: 2 },
            ],
          },
          owner
        )
      );
      assert.equal(opMissing.status, 404);
      const opMissingBody = await opMissing.json();
      assert.equal(opMissingBody.error.code, 'product_not_found');
      assert.deepEqual(opMissingBody.error.details.missing_ids, [missingProdId]);
      assert.equal(opMissingBody.error.details.inactive_products[0].name, 'Teh Nonaktif');

      const opInactive = await stockOpnamePost(
        mkReq(
          'http://localhost/api/products/stock-opname',
          'POST',
          { items: [{ product_id: inactiveProdId, physical_qty: 2 }] },
          owner
        )
      );
      assert.equal(opInactive.status, 409);
      const opInactiveBody = await opInactive.json();
      assert.equal(opInactiveBody.error.code, 'product_inactive');
      assert.match(opInactiveBody.error.message, /Teh Nonaktif/);
      assert.deepEqual(opInactiveBody.error.details.missing_ids, []);
      assert.equal(opInactiveBody.error.details.inactive_products[0].id, inactiveProdId);
    });

    await t.test('import-csv returns skipped_rows details capped at 50', async () => {
      const badJson = await importCsvPost(
        mkReq('http://localhost/api/products/import-csv', 'POST', '{bad', owner)
      );
      assert.equal(badJson.status, 400);
      assert.equal((await badJson.json()).error.code, 'invalid_json');

      const invalidRows = Array.from({ length: 55 }, (_, i) => ({
        barcode: `BAD-${i + 1}`,
        name: `Produk Rusak ${i + 1}`,
        sell_price: 0,
        cost_price: 1000,
        stock_qty: 1,
      }));
      const res = await importCsvPost(
        mkReq(
          'http://localhost/api/products/import-csv',
          'POST',
          {
            rows: [
              {
                barcode: 'GOOD-IMP-1',
                name: 'Produk Valid Impor',
                sell_price: 5000,
                cost_price: 3000,
                stock_qty: 4,
              },
              ...invalidRows,
            ],
          },
          owner
        )
      );
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.created, 1);
      assert.equal(body.skipped, 55);
      assert.equal(body.skipped_rows.length, 50);
      assert.deepEqual(body.skipped_rows[0], {
        row: 2,
        barcode: 'BAD-1',
        reason: 'Harga jual harus lebih dari 0.',
      });
    });
  } finally {
    db.query = originalQuery;
    db.connect = originalConnect;
    await pg.close();
  }
});
