import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { extractApiError } from '../lib/api/client';
import { generateEscPosCommands } from '../lib/print/escpos';
import { jakartaDate } from '../lib/date';
import { DEFAULT_STORE_SETTINGS } from '../lib/store-settings-types';

const ROOT = path.resolve(process.cwd(), '..');

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

test('BUG-01 & BUG-02: error handlers use extractApiError and ToastProvider guards non-strings', () => {
  assert.equal(
    extractApiError({ error: { code: 'plan_limit_reached', message: 'Batas tercapai' } }).message,
    'Batas tercapai'
  );
  assert.equal(extractApiError({ error: 'Legacy string' }).message, 'Legacy string');
  assert.equal(extractApiError({ error: {} }, 'Fallback').message, 'Fallback');

  for (const file of [
    'app/components/pos/CashSessionModal.tsx',
    'app/components/pos/QrisPaymentModal.tsx',
    'app/components/pos/AdminWorkspace.tsx',
    'app/components/pos/admin/StaffManagementTab.tsx',
    'app/components/pos/admin/ProductManagementTab.tsx',
    'app/components/pos/admin/ConsignmentProcurementTabs.tsx',
    'app/components/pos/admin/OperationalExpensesTab.tsx',
    'app/components/ui/ToastProvider.tsx',
  ]) {
    const src = readRepoFile(file);
    assert.match(src, /extract(?:Api|HttpResponse)Error/, `${file} must normalize API errors via extractApiError/extractHttpResponseError`);
  }

  const toastSrc = readRepoFile('app/components/ui/ToastProvider.tsx');
  assert.match(toastSrc, /typeof msg === 'string'/);
});

test('BUG-06, BUG-07, BUG-08, BUG-27: PaymentPanel filters global promos, allows Rp 0 payable, guards QRIS & Enter', () => {
  const src = readRepoFile('app/components/pos/PaymentPanel.tsx');
  assert.match(src, /d\.discount_type === 'global'/);
  assert.match(src, /const canPay = warungTotal > 0/);
  assert.match(src, /qrisReceived === 0 \|\| qrisReceived >= grandTotal/);
  assert.match(src, /shortcutsEnabled = true/);
  assert.match(src, /if \(!shortcutsEnabled\) return;/);
  assert.match(src, /dialog\[open\], \[role="dialog"\]\[aria-modal="true"\]/);

  const pageSrc = readRepoFile('app/app/page.tsx');
  assert.match(pageSrc, /\{!isPaymentDrawerOpen && \(\s*<PaymentPanel/);
  assert.match(pageSrc, /shortcutsEnabled=\{isPaymentDrawerOpen\}/);
  assert.match(pageSrc, /Number\(data\?\.sell_price \?\? data\?\.price \?\? 0\) <= 0/);
});

test('BUG-09: useGlobalHotkeys guards open modals, binds once, and requires min barcode length', () => {
  const src = readRepoFile('app/lib/keyboard/useGlobalHotkeys.ts');
  assert.match(src, /MIN_SCANNER_BARCODE_LENGTH = 4/);
  assert.match(src, /isBlockingModalOpen && e\.key !== 'Escape'/);
  assert.match(src, /configRef\.current = config/);
  assert.match(src, /\}, \[\]\);/);
});

test('BUG-13: discount validity dates use Asia/Jakarta WIB helper instead of UTC slice', () => {
  // 2026-12-27T17:00:00Z is 2026-12-28 00:00 WIB
  assert.equal(jakartaDate(new Date('2026-12-27T17:00:00.000Z')), '2026-12-28');

  const discountsTab = readRepoFile('app/components/pos/admin/DiscountsTab.tsx');
  assert.match(discountsTab, /return jakartaDate\(d\);/);
  assert.doesNotMatch(discountsTab, /toISOString\(\)\.slice\(0, 10\)/);

  const warehouseView = readRepoFile('app/components/pos/WarehouseStockView.tsx');
  assert.match(warehouseView, /setPropStartsDate\(jakartaDate\(start\)\)/);
  assert.match(warehouseView, /setPropExpiresDate\(jakartaDate\(end\)\)/);
});

test('BUG-14 & BUG-24: SubscriptionBanner hides export for non-owners and AppShell reloads notifications per outlet', () => {
  const banner = readRepoFile('app/components/pos/SubscriptionBanner.tsx');
  assert.match(banner, /isOwner = false/);
  assert.match(banner, /\{isOwner && \([\s\S]*id="btn-banner-export-data"/);

  const shell = readRepoFile('app/components/layout/AppShell.tsx');
  assert.match(shell, /isOwner=\{isOwnerRole\(userRole\)\}/);
  assert.match(shell, /\[isManager, activeOutletId, fetchOwnerNotifications\]/);
});

test('BUG-26: generateEscPosCommands prints loyalty reward discount, member name, and stamp progress', () => {
  const raw = new TextDecoder().decode(
    generateEscPosCommands(
      {
        type: 'warung',
        transaction_code: 'TRX-LOY-001',
        cashier: 'Kasir',
        items: [{ name: 'Kopi', qty: 2, unit_price: 10_000, subtotal: 20_000 }],
        total: 13_000,
        discount: 2_000,
        loyalty_reward_discount: 5_000,
        customer_name: 'Bu Siti',
        loyalty_stamp_balance: 3,
        loyalty_stamps_target: 10,
        payment_method: 'CASH',
        payment_received: 20_000,
        change: 7_000,
        timestamp: new Date('2026-12-28T03:00:00Z'),
      },
      undefined,
      DEFAULT_STORE_SETTINGS
    )
  );
  assert.match(raw, /Subtotal/);
  assert.match(raw, /20\.000/);
  assert.match(raw, /Diskon/);
  assert.match(raw, /Reward Member/);
  assert.match(raw, /5\.000/);
  assert.match(raw, /Member/);
  assert.match(raw, /Bu Siti/);
  assert.match(raw, /3\/10/);
});

test('BUG-21, BUG-32, BUG-33, BUG-34, BUG-43, BUG-45: offline desktop UI/build safeguards present', () => {
  const posHtml = readRepoFile('desktop/ui/pos.html');
  assert.match(posHtml, /id="manual-item-error"/);
  assert.match(posHtml, /id="outbox-dialog-status"/);

  const posApp = readRepoFile('desktop/ui/pos-app.js');
  assert.match(posApp, /leavingConfirmed/);
  assert.match(posApp, /offline_get_products_by_ids/);
  assert.match(posApp, /isDiscountActiveNow/);
  assert.match(posApp, /isWarehouseRole/);
  assert.match(posApp, /if \(modalOpen && e\.key !== 'Escape'\) return;/);
  assert.match(posApp, /el\.inputCashReceived\.value = ''/);

  const buildRs = readRepoFile('desktop/src-tauri/build.rs');
  assert.match(buildRs, /\.\.\/ui\/escpos-lite\.js/);
  assert.match(buildRs, /"offline_get_products_by_ids"/);
  assert.match(buildRs, /"get_secondary_display_open"/);

  const kioskRs = readRepoFile('desktop/src-tauri/src/kiosk.rs');
  assert.match(kioskRs, /if \(e\.repeat\) return;/);
});

test('BUG-QA-01..06: public store-settings routes, launcher updater fields, disabled menu CSS, select labels, and NO IPC dedup', () => {
  const provider = readRepoFile('app/components/providers/StoreSettingsProvider.tsx');
  assert.match(provider, /PUBLIC_STORE_SETTINGS_ROUTES/);
  for (const route of ['/login', '/forgot-password', '/reset-password', '/terms', '/privacy']) {
    assert.ok(provider.includes(`'${route}'`), `missing public route ${route}`);
  }

  const launcherJs = readRepoFile('desktop/ui/launcher.js');
  assert.match(launcherJs, /upd\.update_available/);
  assert.match(launcherJs, /upd\.latest_version/);
  assert.match(launcherJs, /el\.btnInstallUpdate\.classList\.remove\('hidden'\)/);
  assert.match(launcherJs, /el\.statusBar\.classList\.toggle\('hidden', Boolean\(missing\)\)/);

  const posCss = readRepoFile('desktop/ui/pos.css');
  assert.match(posCss, /\.utility-menu-item:disabled\s*\{[\s\S]*cursor:\s*not-allowed/);

  const indexHtml = readRepoFile('desktop/ui/index.html');
  assert.match(indexHtml, /id="scale-protocol"[^>]*aria-label="Protokol timbangan"/);
  assert.match(indexHtml, /id="customer-display-baud-rate"[^>]*aria-label="Baud rate layar pelanggan"/);
  assert.match(indexHtml, /id="barcode-baud-rate"[^>]*aria-label="Baud rate scanner barcode"/);

  const posApp = readRepoFile('desktop/ui/pos-app.js');
  assert.match(posApp, /el\.syncStatusMessage\.textContent = '';\s*showDialogOrToast\(/);
});

test('BUG-QA-07..11: single PaymentPanel mount, discount toggle glyph, F2 copy, filter select ids, and non-label radio group heading', () => {
  const pageSrc = readRepoFile('app/app/page.tsx');
  assert.match(pageSrc, /\{!isPaymentDrawerOpen && \(\s*<PaymentPanel/);

  const paymentSrc = readRepoFile('app/components/pos/PaymentPanel.tsx');
  assert.match(paymentSrc, /className="group pos-payment-group pos-discount/);
  assert.match(paymentSrc, /group-open:hidden/);

  const shortcutsSrc = readRepoFile('app/components/pos/KeyboardShortcutsModal.tsx');
  assert.match(shortcutsSrc, /Pemilik \/ Admin Toko/);

  const productsTab = readRepoFile('app/components/pos/admin/ProductManagementTab.tsx');
  assert.match(productsTab, /id="products-filter-category"/);
  assert.match(productsTab, /id="products-filter-status"/);
  assert.match(productsTab, /id="products-page-size"/);

  const indexHtml = readRepoFile('desktop/ui/index.html');
  assert.match(indexHtml, /id="low-spec-mode-label" class="field-label"/);
  assert.match(indexHtml, /aria-labelledby="low-spec-mode-label"/);

  const launcherCss = readRepoFile('desktop/ui/launcher.css');
  assert.match(launcherCss, /\.field label,\s*\.field \.field-label/);
});
