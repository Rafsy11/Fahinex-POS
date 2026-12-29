import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { uuid_ossp } from '@electric-sql/pglite/contrib/uuid_ossp';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { NextRequest } from 'next/server';
import { migrate } from '../scripts/migrate.mjs';
import { assertSchemaReady } from '../scripts/assert-schema.mjs';
import { db } from '../lib/db';
import { calculateOrderTax } from '../lib/pos/tax';
import { buildPrintableReceiptHtml } from '../lib/print/receipt';
import { generateEscPosCommands } from '../lib/print/escpos';
import { buildWhatsAppReceiptText } from '../lib/loyalty/whatsapp-receipt';
import { parseProductsCsv, MAX_CSV_IMPORT_ROWS } from '../lib/products/csv';
import { buildProductsTemplateWorkbook, parseProductsXlsxBuffer } from '../lib/exports/products-workbook';
import { POST as signup } from '../app/api/auth/signup/route';
import { PATCH as patchSettings } from '../app/api/store-settings/route';
import { GET as getPublicBranding } from '../app/api/store-settings/public/route';
import { POST as openShift } from '../app/api/cashier-sessions/open/route';
import { POST as checkout } from '../app/api/sales/route';
import { GET as getDailySummary } from '../app/api/sales/daily-summary/route';
import { GET as getNetProfit } from '../app/api/reports/net-profit/route';
import { GET as getAuditLogs } from '../app/api/audit-logs/route';
import { GET as getOpname, POST as postOpname } from '../app/api/products/stock-opname/route';
import { POST as importCsv } from '../app/api/products/import-csv/route';
import { GET as exportTenant } from '../app/api/tenant/export/route';
import { jakartaDate } from '../lib/date';

test('pure tax engine guarantees zero rounding drift across modes', () => {
  const off = calculateOrderTax({ netAfterDiscount: 50_000, taxEnabled: false, taxRatePct: 11, taxInclusive: true });
  assert.equal(off.taxEnabled, false);
  assert.equal(off.taxAmount, 0);
  assert.equal(off.grandTotal, 50_000);

  const inc = calculateOrderTax({ netAfterDiscount: 111_000, taxEnabled: true, taxLabel: 'PPN', taxRatePct: 11, taxInclusive: true });
  assert.equal(inc.taxBaseAmount, 100_000);
  assert.equal(inc.taxAmount, 11_000);
  assert.equal(inc.taxBaseAmount + inc.taxAmount, inc.grandTotal);
  assert.equal(inc.grandTotal, 111_000);

  const exc = calculateOrderTax({ netAfterDiscount: 50_000, taxEnabled: true, taxLabel: 'PB1', taxRatePct: 10, taxInclusive: false });
  assert.equal(exc.taxBaseAmount, 50_000);
  assert.equal(exc.taxAmount, 5_000);
  assert.equal(exc.grandTotal, 55_000);

  const oddInc = calculateOrderTax({ netAfterDiscount: 17_500, taxEnabled: true, taxLabel: 'PPN', taxRatePct: 11, taxInclusive: true });
  assert.equal(oddInc.taxBaseAmount + oddInc.taxAmount, oddInc.grandTotal);
});

test('commercial readiness gaps: tax E2E, audit trail RLS, bulk stock opname, 2000-row import, export v2, and login privacy', async () => {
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
  const originalExplicitFlag = process.env.REQUIRE_EXPLICIT_TENANT_MEMBERSHIP;
  db.query = client.query as typeof db.query;
  db.connect = (async () => client) as unknown as typeof db.connect;

  try {
    await pg.exec("DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='pos_admin') THEN CREATE ROLE pos_admin; END IF; END $$;");
    await pg.exec(await readFile('../db/init/001_schema.sql', 'utf8'));
    await pg.exec(await readFile('../db/init/002_local_master_products.sql', 'utf8'));
    await migrate(client, path.resolve('migrations'));
    await assertSchemaReady(client, path.resolve('migrations'));

    const mkReq = (
      url: string,
      method: string,
      body?: unknown,
      headers: Record<string, string> = {}
    ) =>
      new NextRequest(`http://localhost:3000${url}`, {
        method,
        headers: {
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...headers,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });

    // Signup Tenant A & Tenant B
    const signupA = await signup(
      mkReq('/api/auth/signup', 'POST', {
        fullName: 'Owner Alpha',
        storeName: 'Toko Alpha PKP',
        email: 'alpha@example.com',
        password: 'Password123',
        acceptedTerms: true,
      })
    );
    assert.equal(signupA.status, 201);
    const dataA = await signupA.json();
    const hdrA = {
      'x-user-id': String(dataA.user.id),
      'x-user-role': 'owner',
      'x-tenant-id': String(dataA.user.tenant_id),
      'x-outlet-id': String(dataA.user.outlet_id),
    };

    const signupB = await signup(
      mkReq('/api/auth/signup', 'POST', {
        fullName: 'Owner Beta',
        storeName: 'Toko Beta Rahasia',
        email: 'beta@example.com',
        password: 'Password123',
        acceptedTerms: true,
      })
    );
    assert.equal(signupB.status, 201);
    const dataB = await signupB.json();
    const hdrB = {
      'x-user-id': String(dataB.user.id),
      'x-user-role': 'owner',
      'x-tenant-id': String(dataB.user.tenant_id),
      'x-outlet-id': String(dataB.user.outlet_id),
    };

    // 1. Login branding privacy under REQUIRE_EXPLICIT_TENANT_MEMBERSHIP=true
    process.env.REQUIRE_EXPLICIT_TENANT_MEMBERSHIP = 'true';
    const anonBranding = await (await getPublicBranding(mkReq('/api/store-settings/public', 'GET'))).json();
    assert.equal(anonBranding.store_name, 'Fahinex POS');

    // 2. Expanded CSV & Excel Template (2,000 limit + wholesale & consignment columns)
    assert.equal(MAX_CSV_IMPORT_ROWS, 2000);
    const wb = buildProductsTemplateWorkbook('Toko Alpha PKP');
    const xlsxBuf = Buffer.from(await wb.xlsx.writeBuffer());
    const parsedXlsx = await parseProductsXlsxBuffer(xlsxBuf);
    assert.equal(parsedXlsx.errors.length, 0);
    assert.equal(parsedXlsx.rows.length, 2);
    assert.equal(parsedXlsx.rows[0].wholesale_min_qty, 10);
    assert.equal(parsedXlsx.rows[0].wholesale_price, 1800);

    const parsedCsv = parseProductsCsv(
      [
        'barcode,name,category,unit,cost_price,sell_price,stock_qty,reorder_threshold,wholesale_min_qty,wholesale_price,is_consignment,consignment_supplier_name,consignment_cost_share',
        '899900001,Kopi Alpha,Minuman,pcs,10000,111000,20,5,5,105000,Ya,Supplier X,8000',
        '899900002,Teh Alpha,Minuman,pcs,4000,10000,30,5,,,Tidak,,',
      ].join('\n')
    );
    assert.equal(parsedCsv.errors.length, 0);
    const impRes = await importCsv(mkReq('/api/products/import-csv', 'POST', { rows: parsedCsv.rows }, hdrA));
    assert.equal(impRes.status, 200);
    const impJson = await impRes.json();
    assert.equal(impJson.created, 2);

    // Confirm wholesale tier & consignment persisted for Tenant A
    const prodCheck = await client.query(
      `SELECT p.id, p.barcode, p.is_consignment, p.consignment_supplier_name, t.min_qty::int AS min_qty, t.tier_price::int AS tier_price
       FROM warung.products p
       LEFT JOIN warung.product_pricing_tiers t ON t.product_id = p.id
       WHERE p.tenant_id = $1 AND p.barcode = '899900001'`,
      [dataA.user.tenant_id]
    );
    assert.equal(prodCheck.rows[0].is_consignment, true);
    assert.equal(prodCheck.rows[0].consignment_supplier_name, 'Supplier X');
    assert.equal(prodCheck.rows[0].min_qty, 5);
    assert.equal(prodCheck.rows[0].tier_price, 105000);
    const kopiId = String(prodCheck.rows[0].id);

    const tehRow = await client.query(
      `SELECT id FROM warung.products WHERE tenant_id = $1 AND barcode = '899900002'`,
      [dataA.user.tenant_id]
    );
    const tehId = String(tehRow.rows[0].id);

    // 3. Tax E2E: Inclusive PPN 11% + NPWP
    const patchInc = await patchSettings(
      mkReq('/api/store-settings', 'PATCH', {
        tax_enabled: true,
        tax_label: 'PPN',
        tax_rate_pct: 11,
        tax_inclusive: true,
        store_npwp: '01.234.567.8-901.000',
      }, hdrA)
    );
    assert.equal(patchInc.status, 200);

    const openA = await openShift(
      mkReq('/api/cashier-sessions/open', 'POST', { startingCash: 100000 }, hdrA)
    );
    assert.equal(openA.status, 201);

    const saleIncRes = await checkout(
      mkReq('/api/sales', 'POST', {
        checkout_key: randomUUID(),
        total_amount: 111000,
        discount: 0,
        payment_method: 'CASH',
        payment_received: 120000,
        change_given: 9000,
        items: [{ product_id: kopiId, is_manual: false, quantity: 1, unit_price: 111000, subtotal: 111000 }],
      }, hdrA)
    );
    assert.equal(saleIncRes.status, 201);
    const saleInc = await saleIncRes.json();
    assert.equal(saleInc.receipt.tax_base_amount, 100000);
    assert.equal(saleInc.receipt.tax_amount, 11000);
    assert.equal(saleInc.receipt.tax_inclusive, true);

    // Verify receipt renderers include NPWP, DPP, and PPN
    const htmlReceipt = buildPrintableReceiptHtml(saleInc.receipt, {
      store_name: 'Toko Alpha PKP',
      store_npwp: '01.234.567.8-901.000',
      receipt_paper_width: 58,
    });
    assert.match(htmlReceipt, /NPWP: 01\.234\.567\.8-901\.000/);
    assert.match(htmlReceipt, /DPP/);
    assert.match(htmlReceipt, /PPN 11% \(Termasuk\)/);

    const escPosStr = new TextDecoder().decode(
      generateEscPosCommands(saleInc.receipt, 32, {
        store_name: 'Toko Alpha PKP',
        store_npwp: '01.234.567.8-901.000',
      })
    );
    assert.match(escPosStr, /NPWP: 01\.234\.567\.8-901\.000/);
    assert.match(escPosStr, /DPP/);

    const waText = buildWhatsAppReceiptText(saleInc.receipt, { store_name: 'Toko Alpha PKP' });
    assert.match(waText, /DPP:/);
    assert.match(waText, /PPN 11% \(Termasuk\):/);

    // Switch to Exclusive PB1 10% and make second sale
    await patchSettings(
      mkReq('/api/store-settings', 'PATCH', {
        tax_enabled: true,
        tax_label: 'PB1',
        tax_rate_pct: 10,
        tax_inclusive: false,
      }, hdrA)
    );
    const saleExcRes = await checkout(
      mkReq('/api/sales', 'POST', {
        checkout_key: randomUUID(),
        total_amount: 50000,
        discount: 0,
        payment_method: 'CASH',
        payment_received: 60000,
        change_given: 5000,
        items: [{ product_id: tehId, is_manual: false, quantity: 5, unit_price: 10000, subtotal: 50000 }],
      }, hdrA)
    );
    assert.equal(saleExcRes.status, 201);
    const saleExc = await saleExcRes.json();
    assert.equal(saleExc.total_amount, 55000);
    assert.equal(saleExc.receipt.tax_amount, 5000);
    assert.equal(saleExc.receipt.tax_base_amount, 50000);

    // Check daily summary & net-profit report subtract inclusive tax from margin and expose tax_collected = 16,000
    const today = jakartaDate();
    const sumJson = await (await getDailySummary(mkReq(`/api/sales/daily-summary?date=${today}`, 'GET', undefined, hdrA))).json();
    assert.equal(Number(sumJson.tax_collected), 16000);

    const pnlJson = await (
      await getNetProfit(mkReq(`/api/reports/net-profit?startDate=${today}&endDate=${today}`, 'GET', undefined, hdrA))
    ).json();
    assert.equal(Number(pnlJson.tax_collected), 16000);
    // Net sales excl. tax = (111000 - 11000) + 50000 = 150000
    assert.equal(Number(pnlJson.gross_revenue), 150000);

    // 4. Structured Bulk Stock Opname
    const cashierDenied = await postOpname(
      mkReq('/api/products/stock-opname', 'POST', { items: [{ product_id: tehId, physical_qty: 10 }] }, { ...hdrA, 'x-user-role': 'cashier' })
    );
    assert.equal(cashierDenied.status, 403);

    const opnameRes = await postOpname(
      mkReq('/api/products/stock-opname', 'POST', {
        note: 'Opname Akhir Bulan',
        items: [
          { product_id: kopiId, physical_qty: 17 }, // was 19 after 1 sold -> -2
          { product_id: tehId, physical_qty: 28 },  // was 25 after 5 sold -> +3
        ],
      }, hdrA)
    );
    assert.equal(opnameRes.status, 201);
    const opnameJson = await opnameRes.json();
    assert.equal(opnameJson.session.total_items_counted, 2);
    assert.equal(opnameJson.session.total_variance_items, 2);

    const opnameList = await (await getOpname(mkReq('/api/products/stock-opname', 'GET', undefined, hdrA))).json();
    assert.equal(opnameList.sessions.length, 1);
    const opnameDetail = await (
      await getOpname(mkReq(`/api/products/stock-opname?sessionId=${opnameJson.session.id}`, 'GET', undefined, hdrA))
    ).json();
    assert.equal(opnameDetail.items.length, 2);

    // 5. Audit Trail RLS isolation + RBAC + safe CSV export
    const auditDenied = await getAuditLogs(
      mkReq('/api/audit-logs', 'GET', undefined, { ...hdrA, 'x-user-role': 'admin' })
    );
    assert.equal(auditDenied.status, 403);

    // Allow fire-and-forget audit logs to settle
    await new Promise(resolve => setTimeout(resolve, 30));

    const auditA = await (await getAuditLogs(mkReq('/api/audit-logs?category=stock', 'GET', undefined, hdrA))).json();
    assert.ok(auditA.items.some((r: { action: string }) => r.action === 'stock_opname_commit'));

    const auditB = await (await getAuditLogs(mkReq('/api/audit-logs', 'GET', undefined, hdrB))).json();
    assert.ok(auditB.items.every((r: { action: string }) => r.action !== 'stock_opname_commit'));

    const auditCsvRes = await getAuditLogs(mkReq('/api/audit-logs?format=csv', 'GET', undefined, hdrA));
    assert.equal(auditCsvRes.status, 200);
    assert.match(auditCsvRes.headers.get('content-type') || '', /text\/csv/);
    const csvText = await auditCsvRes.text();
    assert.match(csvText, /stock_opname_commit/);

    // 6. Full Tenant Export v2
    const exportRes = await exportTenant(mkReq('/api/tenant/export', 'GET', undefined, hdrA));
    assert.equal(exportRes.status, 200);
    const exportJson = await exportRes.json();
    assert.equal(exportJson.schema_version, 'fahinex-export-v2');
    assert.ok(Array.isArray(exportJson.product_pricing_tiers));
    assert.ok(Array.isArray(exportJson.stock_opname_sessions));
    assert.ok(Array.isArray(exportJson.customers));
    assert.ok(Array.isArray(exportJson.operational_expenses));
    assert.equal(exportJson.stock_opname_sessions.length, 1);
  } finally {
    process.env.REQUIRE_EXPLICIT_TENANT_MEMBERSHIP = originalExplicitFlag;
    db.query = originalQuery;
    db.connect = originalConnect;
    await pg.close();
  }
});
