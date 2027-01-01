import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { PGlite } from '@electric-sql/pglite';
import { uuid_ossp } from '@electric-sql/pglite/contrib/uuid_ossp';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { migrate } from '../scripts/migrate.mjs';
import {
  sanitizeNumericFieldInput,
  validateNumericInputValue,
} from '../lib/pos/product-input-validation';
import { isPricingTierActive } from '../lib/pos/cart-stock';
import { computeMemberBenefitsEffect } from '../lib/loyalty/benefits';
import { sanitizePosMode } from '../lib/pos/mode';
import { KASIR_OPERATOR_ROLES } from '../lib/roles';
import {
  createOrIncrementBatch,
  deductStockFefo,
  restoreSaleBatches,
} from '../lib/products/batches';
import {
  replaceProductPricingTiers,
  validatePricingTiersArray,
} from '../lib/products/pricing-tiers';

test('QA-08 & QA-15: numeric sanitizer rejects negatives, qualitative text, and decimals without concatenating digits', () => {
  const neg = sanitizeNumericFieldInput('-3', { kind: 'quantity', previousValue: '5' });
  assert.equal(neg.hadNegativeSign, true);
  assert.equal(neg.digits, '5');
  assert.ok(neg.warning && neg.warning.includes('negatif'));

  const negConcat = sanitizeNumericFieldInput('5-3', { kind: 'quantity', previousValue: '5' });
  assert.equal(negConcat.hadNegativeSign, true);
  assert.equal(negConcat.digits, '5');
  assert.notEqual(negConcat.digits, '53');

  const qual = sanitizeNumericFieldInput('5abc', { kind: 'currency', previousValue: '5' });
  assert.equal(qual.hadQualitativeChars, true);
  assert.equal(qual.digits, '5');
  assert.ok(qual.warning && qual.warning.includes('angka'));

  const decInt = sanitizeNumericFieldInput('2.5', { kind: 'quantity', previousValue: '2' });
  assert.equal(decInt.hadDecimalSeparator, true);
  assert.equal(decInt.digits, '2');
  assert.ok(decInt.warning && decInt.warning.includes('bulat'));

  const vNeg = validateNumericInputValue('-10', { kind: 'quantity', min: 0, label: 'Batas Min Stok' });
  assert.equal(vNeg.valid, false);
  assert.equal(vNeg.hadNegativeSign, true);
  assert.ok(vNeg.warning);
});

test('QA-06: wholesale pricing tier validity window filters expired and future tiers', () => {
  const now = new Date('2027-01-01T12:00:00Z');
  assert.equal(isPricingTierActive({ starts_at: null, expires_at: null }, now), true);
  assert.equal(
    isPricingTierActive(
      { starts_at: '2026-12-01T00:00:00Z', expires_at: '2027-01-10T00:00:00Z' },
      now
    ),
    true
  );
  assert.equal(
    isPricingTierActive(
      { starts_at: '2026-12-01T00:00:00Z', expires_at: '2026-12-31T23:59:59Z' },
      now
    ),
    false
  );
  assert.equal(
    isPricingTierActive({ starts_at: '2027-01-02T00:00:00Z', expires_at: null }, now),
    false
  );

  const badRange = validatePricingTiersArray([
    {
      min_qty: 5,
      tier_price: 9000,
      name: 'Invalid',
      starts_at: '2027-02-01T00:00:00Z',
      expires_at: '2027-01-01T00:00:00Z',
    },
  ]);
  assert.equal(badRange.ok, false);
});

test('QA-05: member benefits enforce best discount, anti-loop cashback, and free-item stamp rules', () => {
  const now = new Date('2027-01-01T12:00:00Z');
  const res = computeMemberBenefitsEffect({
    now,
    netAfterManualAndStamp: 100_000,
    customerCashbackBalance: 20_000,
    customerStampBalanceAfterStampOps: 5,
    redeemCashbackRequested: true,
    requestedFreeBenefitIds: ['free-auto', 'free-stamp'],
    items: [{ productId: 'p1', category: 'Minuman', subtotal: 100_000 }],
    benefits: [
      {
        id: 'disc-5',
        name: 'Diskon Member 5%',
        benefit_type: 'member_discount',
        target_scope: 'global',
        value_type: 'percentage',
        benefit_value: 5,
        min_purchase_amount: 50_000,
        free_qty: 1,
        stamps_cost: 0,
        is_active: true,
      },
      {
        id: 'disc-10',
        name: 'Diskon Minuman 10%',
        benefit_type: 'member_discount',
        target_scope: 'category',
        target_category: 'minuman',
        value_type: 'percentage',
        benefit_value: 10,
        min_purchase_amount: 50_000,
        free_qty: 1,
        stamps_cost: 0,
        is_active: true,
      },
      {
        id: 'cb-10',
        name: 'Cashback 10%',
        benefit_type: 'cashback',
        target_scope: 'global',
        value_type: 'percentage',
        benefit_value: 10,
        max_cashback_amount: 10_000,
        min_purchase_amount: 20_000,
        free_qty: 1,
        stamps_cost: 0,
        is_active: true,
      },
      {
        id: 'free-auto',
        name: 'Bonus Air Mineral',
        benefit_type: 'free_item',
        target_scope: 'global',
        value_type: 'fixed',
        benefit_value: 0,
        min_purchase_amount: 50_000,
        free_product_id: 'prod-water',
        free_product_name: 'Air Mineral',
        free_qty: 1,
        stamps_cost: 0,
        is_active: true,
      },
      {
        id: 'free-stamp',
        name: 'Tukar 4 Stempel Kopi',
        benefit_type: 'free_item',
        target_scope: 'global',
        value_type: 'fixed',
        benefit_value: 0,
        min_purchase_amount: 0,
        free_product_id: 'prod-coffee',
        free_product_name: 'Kopi Susu',
        free_qty: 1,
        stamps_cost: 4,
        is_active: true,
      },
    ],
  });

  // 100,000 - 10,000 (best member_discount) = 90,000 -> - 20,000 (cashback redeem) = 70,000 net payable
  // Anti-loop: 10% cashback earn MUST be computed on 70,000 (= 7,000), NOT 100,000 (= 10,000)!
  assert.equal(res.memberDiscountAmount, 10_000);
  assert.equal(res.appliedDiscountBenefit?.id, 'disc-10');
  assert.equal(res.cashbackRedeemed, 20_000);
  assert.equal(res.cashbackEarned, 7_000);
  assert.equal(res.freeItems.length, 2);
  assert.equal(res.stampsCostForFreeItems, 4);
});

test('QA-09: admin role is locked out of Kasir mode and excluded from KASIR_OPERATOR_ROLES', () => {
  assert.equal(KASIR_OPERATOR_ROLES.includes('admin' as never), false);
  assert.equal(KASIR_OPERATOR_ROLES.includes('owner'), true);
  assert.equal(KASIR_OPERATOR_ROLES.includes('cashier'), true);
  assert.equal(sanitizePosMode('warung', 'admin', true), 'admin');
  assert.equal(sanitizePosMode('warung', 'admin', false), 'admin');
  assert.equal(sanitizePosMode('warung', 'owner', true), 'warung');
  assert.equal(sanitizePosMode('admin', 'warehouse', true), 'warehouse');
});

test('Migration 041 idempotency, FORCE RLS, FEFO batches, wholesale date CHECK, live branch move trigger, and member cashback schema', async () => {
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

  const tmpMigDir = await mkdtemp(path.join(tmpdir(), 'pos-qa2027-'));
  try {
    await pg.exec(
      "DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='pos_admin') THEN CREATE ROLE pos_admin; END IF; END $$;"
    );
    await pg.exec(await readFile('../db/init/001_schema.sql', 'utf8'));
    await pg.exec(await readFile('../db/init/002_local_master_products.sql', 'utf8'));
    for (const file of await readdir('migrations')) {
      if (file.endsWith('.sql')) {
        await writeFile(path.join(tmpMigDir, file), await readFile(path.join('migrations', file)));
      }
    }
    await migrate(client, tmpMigDir);

    // Re-running migration 041 must be idempotent
    const mig041 = await readFile('migrations/041_qa_2027_improvements.sql', 'utf8');
    await pg.exec(mig041);

    // Verify FORCE RLS enabled on all new tenant-scoped tables
    const rlsRes = await client.query(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'warung'
         AND c.relname IN ('product_batches', 'sale_item_batch_allocations', 'loyalty_cashback_ledger', 'member_benefits')
       ORDER BY c.relname`
    );
    assert.equal(rlsRes.rows.length, 4);
    for (const row of rlsRes.rows) {
      assert.equal(row.relrowsecurity, true, `${row.relname} must enable RLS`);
      assert.equal(row.relforcerowsecurity, true, `${row.relname} must force RLS`);
    }

    // Seed tenant, 2 outlets, user, membership, active session
    const tenantId = randomUUID();
    const outletA = randomUUID();
    const outletB = randomUUID();
    const userId = randomUUID();
    const sessionTokenHash = `hash-${randomUUID()}`;
    const productId = randomUUID();
    const saleId = randomUUID();
    const customerId = randomUUID();

    await client.query(`INSERT INTO core.tenants (id, name, slug) VALUES ($1, 'Toko Awal', $2)`, [
      tenantId,
      `toko-${tenantId.slice(0, 8)}`,
    ]);
    await client.query(
      `INSERT INTO core.outlets (id, tenant_id, name, is_default) VALUES ($1, $3, 'Cabang A', true), ($2, $3, 'Cabang B', false)`,
      [outletA, outletB, tenantId]
    );
    await client.query(
      `INSERT INTO core.users (id, username, full_name, role, pin_hash, is_active)
       VALUES ($1, $2, 'Staf Gudang', 'warehouse', crypt('Secret2026', gen_salt('bf', 4)), true)`,
      [userId, `gdg_${userId.slice(0, 8)}`]
    );
    await client.query(
      `INSERT INTO core.tenant_memberships (tenant_id, user_id, outlet_id, role, is_active)
       VALUES ($1, $2, $3, 'warehouse', true)`,
      [tenantId, userId, outletA]
    );
    await client.query(
      `INSERT INTO core.sessions (token_hash, user_id, tenant_id, outlet_id, expires_at)
       VALUES ($1, $2, $3, $4, NOW() + INTERVAL '1 day')`,
      [sessionTokenHash, userId, tenantId, outletA]
    );

    // QA-01: Tenant name updates independently of outlet name
    await client.query(`UPDATE core.tenants SET name = 'Usaha Baru Fahinex' WHERE id = $1`, [tenantId]);
    const tCheck = await client.query(`SELECT name FROM core.tenants WHERE id = $1`, [tenantId]);
    const oCheck = await client.query(`SELECT name FROM core.outlets WHERE id = $1`, [outletA]);
    assert.equal(tCheck.rows[0].name, 'Usaha Baru Fahinex');
    assert.equal(oCheck.rows[0].name, 'Cabang A');

    // QA-02: Pure branch move migrates core.sessions.outlet_id WITHOUT deleting session
    await client.query(
      `UPDATE core.tenant_memberships SET outlet_id = $1 WHERE tenant_id = $2 AND user_id = $3`,
      [outletB, tenantId, userId]
    );
    const sAfterMove = await client.query(
      `SELECT outlet_id FROM core.sessions WHERE token_hash = $1`,
      [sessionTokenHash]
    );
    assert.equal(sAfterMove.rows.length, 1);
    assert.equal(sAfterMove.rows[0].outlet_id, outletB);

    // Changing role MUST revoke (delete) active sessions via trigger
    const roleSessionHash = `hash-role-${randomUUID()}`;
    await client.query(
      `INSERT INTO core.sessions (token_hash, user_id, tenant_id, outlet_id, expires_at)
       VALUES ($1, $2, $3, $4, NOW() + INTERVAL '1 day')`,
      [roleSessionHash, userId, tenantId, outletB]
    );
    await client.query(
      `UPDATE core.tenant_memberships SET role = 'cashier' WHERE tenant_id = $1 AND user_id = $2`,
      [tenantId, userId]
    );
    const sAfterRoleChange = await client.query(
      `SELECT token_hash FROM core.sessions WHERE token_hash = $1`,
      [roleSessionHash]
    );
    assert.equal(sAfterRoleChange.rows.length, 0);

    // Switch session context to tenant/outlet A for warung tables
    await client.query(`SELECT set_config('app.current_tenant_id', $1, false)`, [tenantId]);
    await client.query(`SELECT set_config('app.current_outlet_id', $1, false)`, [outletA]);

    // QA-19: Check idle_lock_minutes default & bounds
    const lockCol = await client.query(`SELECT idle_lock_minutes FROM core.outlets WHERE id = $1`, [outletA]);
    assert.ok(Number(lockCol.rows[0].idle_lock_minutes) >= 0);

    // QA-07: Product + FEFO batches + deduct + restore
    await client.query(
      `INSERT INTO warung.products (id, barcode, name, sell_price, cost_price, stock_qty, category)
       VALUES ($1, $2, 'Susu UHT', 10000, 7000, 15, 'Minuman')`,
      [productId, `BR-${productId.slice(0, 6)}`]
    );
    const b1 = await createOrIncrementBatch(client as unknown as PoolClient, {
      productId,
      qty: 5,
      expiryDate: '2027-02-01',
      costPrice: 6800,
      batchCode: 'BATCH-FEB',
    });
    await createOrIncrementBatch(client as unknown as PoolClient, {
      productId,
      qty: 10,
      expiryDate: '2027-06-01',
      costPrice: 7200,
      batchCode: 'BATCH-JUN',
    });
    assert.equal(b1.nearestExpiryDate, '2027-02-01');

    await client.query(
      `INSERT INTO warung.sales (id, transaction_code, cashier_id, total_amount, subtotal, discount, payment_method, payment_received, change_given, status)
       VALUES ($1, $2, $3, 70000, 70000, 0, 'cash', 70000, 0, 'completed')`,
      [saleId, `TRX-${saleId.slice(0, 8)}`, userId]
    );
    const ded = await deductStockFefo(client as unknown as PoolClient, {
      productId,
      qty: 7,
      saleId,
    });
    assert.equal(ded.allocations.length, 2);
    assert.equal(ded.allocations[0].qty, 5);
    assert.equal(ded.allocations[0].expiry_date, '2027-02-01');
    assert.equal(ded.allocations[1].qty, 2);
    assert.equal(ded.allocations[1].expiry_date, '2027-06-01');
    assert.equal(ded.nearestExpiryDate, '2027-06-01');

    const restored = await restoreSaleBatches(client as unknown as PoolClient, { saleId });
    assert.equal(restored, 2);
    const afterRestore = await client.query(
      `SELECT TO_CHAR(nearest_expiry_date, 'YYYY-MM-DD') AS nearest FROM warung.products WHERE id = $1`,
      [productId]
    );
    assert.equal(afterRestore.rows[0].nearest, '2027-02-01');

    // QA-06: Pricing tiers persistence + CHECK constraint
    await replaceProductPricingTiers(client as unknown as PoolClient, productId, [
      {
        min_qty: 6,
        tier_price: 9000,
        name: 'Promo 6+',
        starts_at: '2027-01-01T00:00:00Z',
        expires_at: '2027-01-31T23:59:59Z',
      },
    ]);
    await assert.rejects(
      () =>
        client.query(
          `INSERT INTO warung.product_pricing_tiers (product_id, min_qty, tier_price, name, starts_at, expires_at)
           VALUES ($1, 12, 8500, 'Bad', '2027-05-01T00:00:00Z', '2027-04-01T00:00:00Z')`,
          [productId]
        ),
      /check|constraint/i
    );

    // QA-05: Cashback non-negative CHECK
    await client.query(
      `INSERT INTO warung.customers (id, name, phone, phone_normalized, cashback_balance, lifetime_cashback)
       VALUES ($1, 'Budi', '081234567890', '6281234567890', 10000, 10000)`,
      [customerId]
    );
    await assert.rejects(
      () =>
        client.query(`UPDATE warung.customers SET cashback_balance = -1 WHERE id = $1`, [customerId]),
      /check|constraint/i
    );

    // QA-18: owner_notifications accepts 'shift_early_close'
    await client.query(
      `INSERT INTO warung.owner_notifications (category, title, message, metadata)
       VALUES ('shift_early_close', 'Shift Ditutup Lebih Awal', 'Tutup 45 menit lebih cepat', '{}'::jsonb)`
    );
    const notif = await client.query(
      `SELECT category FROM warung.owner_notifications WHERE category = 'shift_early_close'`
    );
    assert.equal(notif.rows.length, 1);
  } finally {
    await pg.close();
    await rm(tmpMigDir, { recursive: true, force: true });
  }
});
