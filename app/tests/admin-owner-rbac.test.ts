import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { uuid_ossp } from '@electric-sql/pglite/contrib/uuid_ossp';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { NextRequest } from 'next/server';
import { migrate } from '../scripts/migrate.mjs';
import { verifyUpgrade } from '../scripts/verify-upgrade.mjs';
import { assertSchemaReady } from '../scripts/assert-schema.mjs';
import { db } from '../lib/db';
import {
  getMinPasswordLengthForRole,
  validateStaffCreateInput,
  validateStaffUpdateInput,
} from '../lib/staff-validation';
import { sanitizePosMode } from '../lib/pos/mode';
import { getRoleInitials, getRoleLabel, isManagementRole, isOwnerRole } from '../lib/roles';
import { GET as getAuthMe } from '../app/api/auth/me/route';
import { POST as login } from '../app/api/auth/login/route';
import { POST as switchOutlet } from '../app/api/auth/switch-outlet/route';
import { GET as getStaff, POST as postStaff } from '../app/api/staff/route';
import { PATCH as patchSettings } from '../app/api/store-settings/route';
import { POST as postOutlet } from '../app/api/outlets/route';
import { GET as getLoyaltySettings, PATCH as patchLoyaltySettings } from '../app/api/loyalty/settings/route';
import { GET as getNetProfit } from '../app/api/reports/net-profit/route';
import { GET as exportFinancial } from '../app/api/exports/financial/route';
import { GET as exportDailyReport } from '../app/api/exports/daily-report/route';
import { GET as getProductPerf } from '../app/api/sales/product-performance/route';
import { POST as postAiCommand } from '../app/api/ai/command/route';
import { GET as exportTenant } from '../app/api/tenant/export/route';
import { POST as closeAccount } from '../app/api/tenant/close-account/route';
import { POST as postProduct } from '../app/api/products/route';
import { POST as postDiscount } from '../app/api/discounts/route';
import { POST as postDiscountProposal } from '../app/api/discounts/proposals/route';
import { GET as getNotifications } from '../app/api/notifications/route';
import { PATCH as patchNotification } from '../app/api/notifications/[id]/route';
import { POST as postExpense } from '../app/api/expenses/route';
import { GET as getSessions } from '../app/api/cashier-sessions/route';
import { POST as openShift } from '../app/api/cashier-sessions/open/route';
import { POST as checkout } from '../app/api/sales/route';
import { POST as voidSale } from '../app/api/sales/[id]/void/route';
import { jakartaDate } from '../lib/date';

interface AuthCtx {
  userId: string;
  role: string;
  tenantId: string;
  outletId: string;
}

function mkReq(url: string, method: string, body?: unknown, auth?: AuthCtx, cookie?: string) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-forwarded-for': `10.10.0.${Math.floor(Math.random() * 200) + 1}`,
  };
  if (auth) {
    headers['x-user-id'] = auth.userId;
    headers['x-user-role'] = auth.role;
    headers['x-tenant-id'] = auth.tenantId;
    headers['x-outlet-id'] = auth.outletId;
  }
  if (cookie) {
    headers.cookie = cookie;
  }
  return new NextRequest(url, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

test('admin vs owner role validation and mode helpers', () => {
  assert.equal(isOwnerRole('owner'), true);
  assert.equal(isOwnerRole('admin'), false);
  assert.equal(isManagementRole('owner'), true);
  assert.equal(isManagementRole('admin'), true);
  assert.equal(isManagementRole('cashier'), false);
  assert.equal(isManagementRole('warehouse'), false);

  assert.equal(getRoleLabel('admin'), 'Admin Toko');
  assert.equal(getRoleLabel('admin', true), 'Admin');
  assert.equal(getRoleInitials('admin'), 'AD');

  assert.equal(getMinPasswordLengthForRole('owner'), 8);
  assert.equal(getMinPasswordLengthForRole('admin'), 8);
  assert.equal(getMinPasswordLengthForRole('cashier'), 6);
  assert.equal(getMinPasswordLengthForRole('warehouse'), 6);

  assert.equal(sanitizePosMode(null, 'admin', true), 'admin');
  assert.equal(sanitizePosMode('admin', 'admin', false), 'admin');
  assert.equal(sanitizePosMode('warung', 'admin', true), 'admin');
  assert.equal(sanitizePosMode('agent', 'admin', true), 'admin');
  assert.equal(sanitizePosMode(null, 'admin', false), 'admin');

  // Short password (< 8) rejected for admin
  const shortPin = validateStaffCreateInput({
    username: 'admin01',
    full_name: 'Admin Satu',
    role: 'admin',
    pin: 'abc123',
    outlet_id: randomUUID(),
  });
  assert.equal(shortPin.valid, false);
  assert.match(shortPin.error || '', /Admin Toko minimal 8/);

  // Explicit null outlet_id rejected for admin
  const nullOutlet = validateStaffCreateInput({
    username: 'admin01',
    full_name: 'Admin Satu',
    role: 'admin',
    pin: 'Admin123',
    outlet_id: null,
  });
  assert.equal(nullOutlet.valid, false);
  assert.match(nullOutlet.error || '', /Admin Toko, Kasir, dan Staf Gudang/);

  // Valid admin create & update payloads pass
  const validCreate = validateStaffCreateInput({
    username: 'admin01',
    full_name: 'Admin Satu',
    role: 'admin',
    pin: 'Admin123',
    outlet_id: randomUUID(),
  });
  assert.equal(validCreate.valid, true);
  assert.equal(validCreate.data?.role, 'admin');

  const validUpdate = validateStaffUpdateInput({ role: 'admin', pin: 'Admin456' });
  assert.equal(validUpdate.valid, true);
  assert.equal(validUpdate.patch?.role, 'admin');
});

test('038_admin_role migration, branch isolation, allowed ops, owner-only 403s, and single active session', async () => {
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

  const oldDir = await mkdtemp(path.join(tmpdir(), 'pos-038-upgrade-'));
  try {
    await pg.exec(
      "DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='pos_admin') THEN CREATE ROLE pos_admin; END IF; END $$;"
    );
    await pg.exec(await readFile('../db/init/001_schema.sql', 'utf8'));
    await pg.exec(await readFile('../db/init/002_local_master_products.sql', 'utf8'));

    for (const file of await readdir('migrations')) {
      if (file.endsWith('.sql') && file < '038') {
        await writeFile(path.join(oldDir, file), await readFile(path.join('migrations', file)));
      }
    }
    await migrate(client, oldDir);

    // Pre-038 constraint must reject 'admin' role
    await assert.rejects(
      () =>
        client.query(
          "INSERT INTO core.users (username, pin_hash, full_name, role, is_active) VALUES ('pre038admin', 'x', 'Pre', 'admin', true)"
        ),
      /chk_users_role_v2|check constraint/i
    );

    // Upgrade to 038 and assert idempotency + schema readiness
    await verifyUpgrade(client, path.resolve('migrations'));
    await assertSchemaReady(client, path.resolve('migrations'));

    // Seed tenant (pro tier so 2 outlets allowed) + Outlet A & Outlet B + Owner
    const tenantId = randomUUID();
    const outletA = randomUUID();
    const outletB = randomUUID();
    const ownerId = randomUUID();
    await client.query(
      `INSERT INTO core.tenants (id, name, slug, plan_tier, status, trial_ends_at)
       VALUES ($1, 'Toko Maju', $2, 'pro', 'active', now() + interval '30 days')`,
      [tenantId, `toko-maju-${tenantId.slice(0, 6)}`]
    );
    await client.query(
      `INSERT INTO core.outlets (id, tenant_id, name, is_default, is_active)
       VALUES ($1, $3, 'Cabang A', true, true), ($2, $3, 'Cabang B', false, true)`,
      [outletA, outletB, tenantId]
    );
    await client.query(
      `INSERT INTO core.users (id, username, email, pin_hash, full_name, role, is_active)
       VALUES ($1, 'owner01', 'owner01@toko.test', crypt('Owner123', gen_salt('bf', 10)), 'Pemilik Toko', 'owner', true)`,
      [ownerId]
    );
    await client.query(
      `INSERT INTO core.tenant_memberships (tenant_id, user_id, outlet_id, role, is_active)
       VALUES ($1, $2, NULL, 'owner', true)`,
      [tenantId, ownerId]
    );

    const ownerAuth: AuthCtx = { userId: ownerId, role: 'owner', tenantId, outletId: outletA };

    // 1. POST /api/staff rejects admin without outlet_id
    const noOutletAdminRes = await postStaff(
      mkReq(
        'http://localhost/api/staff',
        'POST',
        {
          username: 'admin00',
          full_name: 'Admin Tanpa Cabang',
          role: 'admin',
          pin: 'Admin123',
          outlet_id: null,
        },
        ownerAuth
      )
    );
    assert.equal(noOutletAdminRes.status, 400);

    // 2. Owner creates Admin A (Outlet A), Admin B (Outlet B), Cashier A (Outlet A), Warehouse A (Outlet A)
    const createStaff = async (payload: Record<string, unknown>) => {
      const r = await postStaff(mkReq('http://localhost/api/staff', 'POST', payload, ownerAuth));
      assert.equal(r.status, 201, `expected 201 creating ${payload.username}: ${await r.clone().text()}`);
      const json = (await r.json()) as { staff: { id: string; role: string; outlet_id: string } };
      return json.staff;
    };

    const adminA = await createStaff({
      username: 'admin01',
      full_name: 'Admin Cabang A',
      role: 'admin',
      pin: 'Admin123',
      outlet_id: outletA,
    });
    assert.equal(adminA.role, 'admin');
    assert.equal(adminA.outlet_id, outletA);

    const adminB = await createStaff({
      username: 'admin02',
      full_name: 'Admin Cabang B',
      role: 'admin',
      pin: 'Admin456',
      outlet_id: outletB,
    });
    const cashierA = await createStaff({
      username: 'kasir01',
      full_name: 'Kasir Cabang A',
      role: 'cashier',
      pin: 'Kasir1',
      outlet_id: outletA,
    });
    const warehouseA = await createStaff({
      username: 'gudang01',
      full_name: 'Gudang Cabang A',
      role: 'warehouse',
      pin: 'Gudang1',
      outlet_id: outletA,
    });

    const adminAAuth: AuthCtx = { userId: adminA.id, role: 'admin', tenantId, outletId: outletA };
    const cashierAAuth: AuthCtx = { userId: cashierA.id, role: 'cashier', tenantId, outletId: outletA };
    const warehouseAAuth: AuthCtx = { userId: warehouseA.id, role: 'warehouse', tenantId, outletId: outletA };

    // 3. Admin Allowed Ops on Outlet A (200/201/202)
    const prodRes = await postProduct(
      mkReq(
        'http://localhost/api/products',
        'POST',
        {
          barcode: '8990001112223',
          name: 'Teh Botol Cabang A',
          category: 'Minuman',
          unit: 'pcs',
          cost_price: 3000,
          sell_price: 5000,
          stock_qty: 20,
          reorder_threshold: 5,
        },
        adminAAuth
      )
    );
    assert.equal(prodRes.status, 201);
    const createdProduct = (await prodRes.json()) as { id: string };

    const discRes = await postDiscount(
      mkReq(
        'http://localhost/api/discounts',
        'POST',
        {
          name: 'Promo Admin A',
          discount_type: 'product',
          value_type: 'fixed',
          discount_value: 500,
          product_id: createdProduct.id,
          is_active: true,
        },
        adminAAuth
      )
    );
    assert.equal(discRes.status, 201);

    const propRes = await postDiscountProposal(
      mkReq(
        'http://localhost/api/discounts/proposals',
        'POST',
        {
          operation: 'create',
          target_scope: 'product',
          product_id: createdProduct.id,
          name: 'Usul Diskon Gudang',
          value_type: 'percentage',
          discount_value: 10,
          reason: 'Stok melimpah',
        },
        warehouseAAuth
      )
    );
    assert.equal(propRes.status, 202);
    const propJson = (await propRes.json()) as { proposal: { id: string } };

    const notifListRes = await getNotifications(
      mkReq('http://localhost/api/notifications', 'GET', undefined, adminAAuth)
    );
    assert.equal(notifListRes.status, 200);
    const notifList = (await notifListRes.json()) as { items: Array<{ id: string }> };
    assert.ok(notifList.items.some(i => i.id === propJson.proposal.id));

    const approveRes = await patchNotification(
      mkReq(
        `http://localhost/api/notifications/${propJson.proposal.id}`,
        'PATCH',
        { action: 'approve' },
        adminAAuth
      ),
      { params: Promise.resolve({ id: propJson.proposal.id }) }
    );
    assert.equal(approveRes.status, 200);

    const expRes = await postExpense(
      mkReq(
        'http://localhost/api/expenses',
        'POST',
        {
          expense_date: jakartaDate(),
          category: 'kemasan',
          description: 'Kantong plastik cabang A',
          amount: 15000,
          payment_source: 'cash',
          deduct_from_drawer: false,
        },
        adminAAuth
      )
    );
    assert.equal(expRes.status, 201);

    const loyaltyGetRes = await getLoyaltySettings(
      mkReq('http://localhost/api/loyalty/settings', 'GET', undefined, adminAAuth)
    );
    assert.equal(loyaltyGetRes.status, 200);

    const sessionsRes = await getSessions(
      mkReq('http://localhost/api/cashier-sessions', 'GET', undefined, adminAAuth)
    );
    assert.equal(sessionsRes.status, 200);

    // 4. Direct Void & Same-Branch vs Cross-Branch Admin Override
    const openCashierShift = await openShift(
      mkReq('http://localhost/api/cashier-sessions/open', 'POST', { startingCash: 100000 }, cashierAAuth)
    );
    assert.equal(openCashierShift.status, 201);

    const mkSale = async () => {
      const r = await checkout(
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
            items: [
              {
                product_id: createdProduct.id,
                is_manual: false,
                quantity: 1,
                unit_price: 5000,
                subtotal: 5000,
              },
            ],
          },
          cashierAAuth
        )
      );
      // Note: product has active fixed 500 discount + approved 10% proposal -> use manual item for deterministic total
      return r;
    };
    const rFirst = await mkSale();
    assert.ok(rFirst.status === 201 || rFirst.status === 409);

    const mkManualSale = async () => {
      const r = await checkout(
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
            items: [
              {
                is_manual: true,
                custom_name: 'Es Batu Manual',
                quantity: 1,
                unit_price: 10000,
                subtotal: 10000,
              },
            ],
          },
          cashierAAuth
        )
      );
      assert.equal(r.status, 201, `expected 201 manual sale: ${await r.clone().text()}`);
      return (await r.json()) as { saleId: string };
    };

    const sale1 = await mkManualSale();
    const sale2 = await mkManualSale();

    // Direct void by same-outlet Admin A succeeds
    const directVoidRes = await voidSale(
      mkReq(
        `http://localhost/api/sales/${sale1.saleId}/void`,
        'POST',
        { reason: 'Salah input transaksi kasir' },
        adminAAuth
      ),
      { params: Promise.resolve({ id: sale1.saleId }) }
    );
    assert.equal(directVoidRes.status, 200);

    // Cross-branch Admin B override for Cashier A MUST be rejected (403)
    const crossBranchVoid = await voidSale(
      mkReq(
        `http://localhost/api/sales/${sale2.saleId}/void`,
        'POST',
        {
          reason: 'Coba void lintas cabang',
          owner_username: 'admin02',
          owner_pin: 'Admin456',
        },
        cashierAAuth
      ),
      { params: Promise.resolve({ id: sale2.saleId }) }
    );
    assert.equal(crossBranchVoid.status, 403);
    assert.ok(adminB.id);

    // Same-branch Admin A override for Cashier A succeeds (200)
    const sameBranchVoid = await voidSale(
      mkReq(
        `http://localhost/api/sales/${sale2.saleId}/void`,
        'POST',
        {
          reason: 'Disetujui admin cabang A',
          owner_username: 'admin01',
          owner_pin: 'Admin123',
        },
        cashierAAuth
      ),
      { params: Promise.resolve({ id: sale2.saleId }) }
    );
    assert.equal(sameBranchVoid.status, 200);

    // 5. ALL Owner-only routes MUST return 403 for Admin A
    const today = jakartaDate();
    assert.equal((await getStaff(mkReq('http://localhost/api/staff', 'GET', undefined, adminAAuth))).status, 403);
    assert.equal(
      (
        await postStaff(
          mkReq(
            'http://localhost/api/staff',
            'POST',
            { username: 'kasir99', full_name: 'Kasir Illegal', role: 'cashier', pin: 'Kasir1', outlet_id: outletA },
            adminAAuth
          )
        )
      ).status,
      403
    );
    assert.equal(
      (
        await patchSettings(
          mkReq('http://localhost/api/store-settings', 'PATCH', { store_name: 'Hacked' }, adminAAuth)
        )
      ).status,
      403
    );
    assert.equal(
      (await postOutlet(mkReq('http://localhost/api/outlets', 'POST', { name: 'Cabang Illegal' }, adminAAuth))).status,
      403
    );
    assert.equal(
      (
        await patchLoyaltySettings(
          mkReq('http://localhost/api/loyalty/settings', 'PATCH', { enabled: false }, adminAAuth)
        )
      ).status,
      403
    );
    assert.equal(
      (await getNetProfit(mkReq(`http://localhost/api/reports/net-profit?date=${today}`, 'GET', undefined, adminAAuth)))
        .status,
      403
    );
    assert.equal(
      (
        await exportFinancial(
          mkReq(`http://localhost/api/exports/financial?startDate=${today}&endDate=${today}`, 'GET', undefined, adminAAuth)
        )
      ).status,
      403
    );
    assert.equal(
      (
        await exportDailyReport(
          mkReq(`http://localhost/api/exports/daily-report?date=${today}`, 'GET', undefined, adminAAuth)
        )
      ).status,
      403
    );
    assert.equal(
      (
        await getProductPerf(
          mkReq(`http://localhost/api/sales/product-performance?date=${today}`, 'GET', undefined, adminAAuth)
        )
      ).status,
      403
    );
    assert.equal(
      (await postAiCommand(mkReq('http://localhost/api/ai/command', 'POST', { prompt: 'Halo' }, adminAAuth))).status,
      403
    );
    assert.equal(
      (await exportTenant(mkReq('http://localhost/api/tenant/export', 'GET', undefined, adminAAuth))).status,
      403
    );
    assert.equal(
      (
        await closeAccount(
          mkReq('http://localhost/api/tenant/close-account', 'POST', { password: 'x', confirmation: 'HAPUS' }, adminAAuth)
        )
      ).status,
      403
    );

    // 5b. QA-09: Admin MUST receive 403 on pure Kasir counter/shift endpoints
    assert.equal(
      (
        await openShift(
          mkReq('http://localhost/api/cashier-sessions/open', 'POST', { startingCash: 50000 }, adminAAuth)
        )
      ).status,
      403
    );
    assert.equal(
      (
        await checkout(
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
              items: [{ is_manual: true, custom_name: 'Admin Block', quantity: 1, unit_price: 5000, subtotal: 5000 }],
            },
            adminAAuth
          )
        )
      ).status,
      403
    );

    // 6. GET /api/auth/me pins Admin A to Outlet A only, and switch-outlet to Outlet B returns 403
    const meRes = await getAuthMe(mkReq('http://localhost/api/auth/me', 'GET', undefined, adminAAuth));
    assert.equal(meRes.status, 200);
    const meJson = (await meRes.json()) as { role: string; outlets: Array<{ id: string }> };
    assert.equal(meJson.role, 'admin');
    assert.deepEqual(
      meJson.outlets.map(o => o.id),
      [outletA]
    );

    const switchRes = await switchOutlet(
      mkReq('http://localhost/api/auth/switch-outlet', 'POST', { outlet_id: outletB }, adminAAuth)
    );
    assert.equal(switchRes.status, 403);

    // 7. Single Active Session policy revokes previous session when Admin A logs in again
    const login1 = await login(
      mkReq('http://localhost/api/auth/login', 'POST', { username: 'admin01', pin: 'Admin123' })
    );
    assert.equal(login1.status, 200);
    const countAfter1 = await client.query(
      'SELECT COUNT(*)::int AS cnt FROM core.sessions WHERE user_id = $1 AND expires_at > now()',
      [adminA.id]
    );
    assert.equal(Number(countAfter1.rows[0].cnt), 1);

    const login2 = await login(
      mkReq('http://localhost/api/auth/login', 'POST', { username: 'admin01', pin: 'Admin123' })
    );
    assert.equal(login2.status, 200);
    const countAfter2 = await client.query(
      'SELECT COUNT(*)::int AS cnt FROM core.sessions WHERE user_id = $1 AND expires_at > now()',
      [adminA.id]
    );
    assert.equal(Number(countAfter2.rows[0].cnt), 1);

    const revokeLogs = await client.query(
      "SELECT COUNT(*)::int AS cnt FROM core.audit_logs WHERE user_id = $1 AND action = 'session_revoked_single_device'",
      [adminA.id]
    );
    assert.ok(Number(revokeLogs.rows[0].cnt) >= 1);
  } finally {
    db.query = originalQuery;
    db.connect = originalConnect;
    await pg.close();
    await rm(oldDir, { recursive: true, force: true });
  }
});
