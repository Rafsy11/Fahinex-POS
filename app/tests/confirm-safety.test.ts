import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const APP_ROOT = path.resolve(__dirname, '..');

function readAppFile(relPath: string): string {
  return fs.readFileSync(path.join(APP_ROOT, relPath), 'utf8');
}

function listTsxFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listTsxFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.tsx')) {
      results.push(full);
    }
  }
  return results;
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

test('ConfirmDialog defaults focus to Cancel on destructive confirmations and exposes aria-describedby', () => {
  const src = readAppFile('components/ui/ConfirmDialog.tsx');

  assert.match(src, /details\?:\s*React\.ReactNode/, 'ConfirmDialog must expose optional details prop');
  assert.match(src, /const descId = React\.useId\(\)/, 'ConfirmDialog must generate unique descId');
  assert.match(src, /autoFocus=\{isDanger\}/, 'Cancel button must autofocus when tone="danger"');
  assert.match(
    src,
    /data-autofocus=\{isDanger \? 'true' : undefined\}/,
    'Cancel button must carry data-autofocus when tone="danger"'
  );
  assert.match(src, /autoFocus=\{!isDanger\}/, 'Confirm button must autofocus only for non-danger confirmations');
  assert.match(src, /aria-describedby=\{descId\}/, 'Confirm button must reference description via aria-describedby');
  assert.match(src, /<p id=\{descId\}/, 'Description paragraph must carry matching id={descId}');

  const cancelFocusIdx = src.indexOf('autoFocus={isDanger}');
  const confirmFocusIdx = src.indexOf('autoFocus={!isDanger}');
  assert.ok(cancelFocusIdx > 0 && confirmFocusIdx > cancelFocusIdx, 'Cancel button must precede Confirm button');
});

test('Zero native window.confirm / window.alert / window.prompt calls exist in app/components', () => {
  const files = listTsxFiles(path.join(APP_ROOT, 'components'));
  const offenders: string[] = [];

  for (const filePath of files) {
    const cleaned = stripComments(fs.readFileSync(filePath, 'utf8'));
    if (/\bwindow\.(confirm|alert|prompt)\s*\(/.test(cleaned)) {
      offenders.push(path.relative(APP_ROOT, filePath));
    }
  }

  assert.deepEqual(offenders, [], `Found forbidden native dialog calls in: ${offenders.join(', ')}`);
});

test('PlatformAdminConsole guards plan dropdown, reset link, undo, logout, and quick extend with ConfirmDialog', () => {
  const src = readAppFile('components/platform/PlatformAdminConsole.tsx');

  assert.match(src, /import ConfirmDialog from '@\/components\/ui\/ConfirmDialog'/);
  assert.doesNotMatch(src, /quickConfirmDialogRef/, 'quickConfirmDialogRef should be replaced by ConfirmDialog');

  for (const id of [
    'platform-quick-extend-confirm-dialog',
    'platform-plan-change-confirm-dialog',
    'platform-reset-password-confirm-dialog',
    'platform-undo-confirm-dialog',
    'platform-logout-confirm-dialog',
  ]) {
    assert.ok(src.includes(`id="${id}"`), `Missing ConfirmDialog id="${id}"`);
  }

  // Ensure plan <select> onChange queues confirmation instead of calling patchTenant directly
  const planSelectIdx = src.indexOf('aria-label={`Paket untuk ${tenant.name}`}');
  assert.ok(planSelectIdx > 0, 'Plan select must exist');
  const planSelectSnippet = src.slice(planSelectIdx, planSelectIdx + 500);
  assert.match(planSelectSnippet, /setPendingPlanChange/, 'Plan select must open confirmation dialog');
  assert.doesNotMatch(planSelectSnippet, /patchTenant\s*\(/, 'Plan select onChange must not call patchTenant directly');

  // Verify native dialogs prevent scroll chaining and define closedby declaratively
  const cleanedSrc = stripComments(src).replace(/\{\/\*[\s\S]*?\*\/\}/g, '');
  const dialogCount = (cleanedSrc.match(/<dialog\b/g) || []).length;
  const closedByCount = (cleanedSrc.match(/closedby:/g) || []).length;
  const backdropContainCount = (cleanedSrc.match(/backdrop:overflow-hidden backdrop:overscroll-contain/g) || []).length;
  assert.equal(dialogCount, 4, 'Expected 4 remaining native <dialog> elements in PlatformAdminConsole');
  assert.equal(closedByCount, 4, 'All 4 native <dialog> elements must specify closedby');
  assert.equal(backdropContainCount, 4, 'All 4 native <dialog> elements must specify backdrop scroll containment');
});

test('All Wave 2 and Wave 3 files import and mount required ConfirmDialog instances', () => {
  const expectations: Array<{ file: string; ids: string[] }> = [
    {
      file: 'components/pos/admin/StoreSettingsTab.tsx',
      ids: [
        'settings-toggle-outlet-confirm-dialog',
        'settings-default-outlet-confirm-dialog',
        'settings-switch-outlet-confirm-dialog',
        'settings-kiosk-enable-confirm-dialog',
        'settings-install-update-confirm-dialog',
        'settings-critical-save-confirm-dialog',
      ],
    },
    {
      file: 'components/pos/admin/StaffManagementTab.tsx',
      ids: ['staff-edit-confirm-dialog', 'staff-toggle-confirm-dialog'],
    },
    {
      file: 'components/pos/admin/ProductManagementTab.tsx',
      ids: [
        'product-csv-import-confirm-dialog',
        'product-edit-risk-confirm-dialog',
        'product-confirm-dialog',
      ],
    },
    {
      file: 'components/pos/admin/DiscountsTab.tsx',
      ids: ['discounts-toggle-confirm-dialog', 'discounts-delete-confirm-dialog'],
    },
    {
      file: 'components/pos/admin/LoyaltyMembersTab.tsx',
      ids: [
        'loyalty-toggle-benefit-confirm-dialog',
        'loyalty-save-program-confirm-dialog',
        'loyalty-manual-adjust-confirm-dialog',
        'loyalty-delete-benefit-dialog',
        'loyalty-deactivate-member-dialog',
      ],
    },
    {
      file: 'components/pos/ProductBatchesModal.tsx',
      ids: ['batch-adjust-confirm-dialog'],
    },
    {
      file: 'components/pos/admin/StockAuditTabs.tsx',
      ids: ['stock-adjust-confirm-dialog'],
    },
    {
      file: 'components/pos/admin/ProductConversionTab.tsx',
      ids: ['conversion-execute-confirm-dialog', 'conversion-confirm-dialog'],
    },
    {
      file: 'components/pos/admin/ConsignmentProcurementTabs.tsx',
      ids: ['consignment-settle-confirm-dialog'],
    },
    {
      file: 'components/layout/AppShell.tsx',
      ids: [
        'owner-notif-action-confirm-dialog',
        'app-shell-switch-outlet-confirm-dialog',
        'app-shell-logout-confirm-dialog',
      ],
    },
    {
      file: 'components/layout/BottomNav.tsx',
      ids: ['bottom-nav-switch-outlet-confirm-dialog', 'bottom-nav-logout-confirm-dialog'],
    },
    {
      file: 'components/pos/CashSessionModal.tsx',
      ids: ['cash-session-close-confirm-dialog', 'cash-session-open-logout-confirm-dialog'],
    },
    {
      file: 'components/pos/QrisPaymentModal.tsx',
      ids: ['qris-action-confirm-dialog'],
    },
  ];

  for (const { file, ids } of expectations) {
    const src = readAppFile(file);
    assert.match(
      src,
      /import ConfirmDialog from '@\/components\/ui\/ConfirmDialog'/,
      `${file} must import ConfirmDialog`
    );
    for (const id of ids) {
      assert.ok(src.includes(`id="${id}"`), `${file} must mount ConfirmDialog id="${id}"`);
    }
  }

  // Extra content checks for high-stakes confirmation previews
  const consignment = readAppFile('components/pos/admin/ConsignmentProcurementTabs.tsx');
  assert.match(consignment, /Total setoran dibayar/, 'Consignment settle dialog must display total payout');
  assert.match(consignment, /Catatan belum lunas/, 'Consignment settle dialog must display unpaid item count');

  const cashModal = readAppFile('components/pos/CashSessionModal.tsx');
  assert.match(cashModal, /\/api\/cashier-sessions\/cash-status/, 'CashSessionModal must fetch expected cash preview');
  assert.match(cashModal, /Selisih Kas/, 'Close shift confirm must show cash difference');

  const appShell = readAppFile('components/layout/AppShell.tsx');
  assert.match(appShell, /cashier-logout-shift-guard/, 'Cashier active-shift logout guard must remain intact');
});
