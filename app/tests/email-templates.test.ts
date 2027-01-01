import test from 'node:test';
import assert from 'node:assert/strict';
import {
  escapeHtml,
  renderPasswordResetEmail,
  renderSupportReportEmail,
  resolveEmailLogoUrl,
} from '../lib/email/templates';

test('escapeHtml escapes all HTML special characters safely', () => {
  assert.equal(
    escapeHtml(`<script>alert("x" & 'y')</script>`),
    '&lt;script&gt;alert(&quot;x&quot; &amp; &#39;y&#39;)&lt;/script&gt;'
  );
});

test('resolveEmailLogoUrl normalizes trailing slashes and rejects unsafe schemes', () => {
  assert.equal(
    resolveEmailLogoUrl('https://pos.fahinex.com/'),
    'https://pos.fahinex.com/logo-192.png'
  );
  assert.equal(
    resolveEmailLogoUrl('javascript:alert(1)'),
    'https://pos.fahinex.com/logo-192.png'
  );
});

test('renderPasswordResetEmail produces branded HTML, plain text, escaping, and rejects unsafe URLs', () => {
  const rendered = renderPasswordResetEmail({
    fullName: 'Budi <Owner> & Co',
    resetUrl: 'https://pos.fahinex.com/reset-password?token=abc_123',
    ttlMinutes: 15,
    appPublicUrl: 'https://pos.fahinex.com',
    supportEmail: 'support@fahinex.com',
  });

  assert.equal(rendered.subject, 'Reset Password Akun Fahinex POS');
  assert.match(rendered.html, /#008080/);
  assert.match(rendered.html, /https:\/\/pos\.fahinex\.com\/logo-192\.png/);
  assert.match(rendered.html, /Budi &lt;Owner&gt; &amp; Co/);
  assert.doesNotMatch(rendered.html, /Budi <Owner>/);
  assert.match(rendered.html, /15 menit/);
  assert.match(rendered.html, /https:\/\/pos\.fahinex\.com\/reset-password\?token=abc_123/);
  assert.match(rendered.text, /Halo Budi <Owner> & Co,/);
  assert.match(rendered.text, /https:\/\/pos\.fahinex\.com\/reset-password\?token=abc_123/);

  assert.throws(
    () =>
      renderPasswordResetEmail({
        fullName: 'Budi',
        resetUrl: 'javascript:alert(1)',
        ttlMinutes: 15,
      }),
    /Skema URL/
  );
});

test('renderSupportReportEmail renders ticket badge, category tints, metadata table, and escapes content', () => {
  const bugEmail = renderSupportReportEmail({
    ticketRef: 'SUP-20270101-ABC123',
    category: 'bug',
    categoryLabel: 'Kendala / Bug Aplikasi',
    subject: 'Printer <Error>',
    message: 'Baris 1\n<script>alert(1)</script>',
    contactEmail: 'owner@toko.test',
    pageContext: '/app?tab=pos',
    storeName: 'Toko "Maju"',
    outletName: 'Cabang Utama',
    userName: 'Rina',
    userRole: 'owner',
    tenantId: '00000000-0000-4000-8000-000000000001',
    appPublicUrl: 'https://pos.fahinex.com',
  });

  assert.equal(bugEmail.subject, '[SUP-20270101-ABC123] Kendala / Bug Aplikasi: Printer <Error>');
  assert.match(bugEmail.html, /SUP-20270101-ABC123/);
  assert.match(bugEmail.html, /#FEF2F2/);
  assert.match(bugEmail.html, /mailto:owner@toko\.test/);
  assert.match(bugEmail.html, /Toko &quot;Maju&quot;/);
  assert.match(bugEmail.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(bugEmail.html, /<script>/);
  assert.match(bugEmail.text, /Tiket: SUP-20270101-ABC123/);
  assert.match(bugEmail.text, /Email Balasan: owner@toko\.test/);

  const billingEmail = renderSupportReportEmail({
    ticketRef: 'SUP-20270101-DEF456',
    category: 'billing',
    categoryLabel: 'Langganan & Pembayaran',
    subject: 'Konfirmasi transfer',
    message: 'Sudah transfer paket Pro.',
    storeName: 'Toko A',
    outletName: 'Pusat',
    userName: 'Andi',
    userRole: 'owner',
    tenantId: '00000000-0000-4000-8000-000000000002',
  });
  assert.match(billingEmail.html, /#FFFBEB/);

  const featureEmail = renderSupportReportEmail({
    ticketRef: 'SUP-20270101-GHI789',
    category: 'feature',
    categoryLabel: 'Saran Pengembangan',
    subject: 'Usul fitur',
    message: 'Mohon pertimbangkan fitur X.',
    storeName: 'Toko B',
    outletName: 'Pusat',
    userName: 'Siti',
    userRole: 'owner',
    tenantId: '00000000-0000-4000-8000-000000000003',
  });
  assert.match(featureEmail.html, /#E6F4F4/);
});
