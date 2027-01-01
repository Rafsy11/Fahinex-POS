/**
 * Branded, email-client-safe HTML & plain-text email templates for Fahinex POS.
 * Palette mirrors light-mode tokens in `app/app/globals.css`.
 */

const BRAND_COLORS = {
  bg: '#F8FAFC',
  surface: '#FFFFFF',
  surfaceSubtle: '#F1F5F9',
  border: '#E2E8F0',
  primary: '#008080',
  petroleum: '#044A4D',
  primarySoft: '#E6F4F4',
  text: '#0F172A',
  textMuted: '#475569',
  textSubtle: '#64748B',
  warningBg: '#FFFBEB',
  warningBorder: '#FDE68A',
  warningText: '#92400E',
  errorBg: '#FEF2F2',
  errorText: '#B91C1C',
} as const;

const DEFAULT_BRAND_ORIGIN = 'https://pos.fahinex.com';
const DEFAULT_SUPPORT_EMAIL = 'support@fahinex.com';
const EMAIL_FONT_STACK =
  "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif";
const MONO_FONT_STACK =
  "ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,'Liberation Mono',monospace";

export type SupportEmailCategory = 'bug' | 'billing' | 'account' | 'feature' | 'other';

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

export interface PasswordResetEmailInput {
  fullName: string;
  resetUrl: string;
  ttlMinutes: number;
  appPublicUrl?: string;
  supportEmail?: string;
}

export interface SupportReportEmailInput {
  ticketRef: string;
  category: SupportEmailCategory;
  categoryLabel: string;
  subject: string;
  message: string;
  contactEmail?: string;
  pageContext?: string;
  storeName: string;
  outletName: string;
  userName: string;
  userRole: string;
  tenantId: string;
  appPublicUrl?: string;
  supportEmail?: string;
}

interface EmailShellOptions {
  preheader: string;
  headerSubtitle: string;
  headerRightHtml?: string;
  bodyHtml: string;
  footerNote: string;
  logoUrl: string;
  supportEmail: string;
}

/**
 * Escapes HTML special characters for safe interpolation inside email templates.
 *
 * @param raw - Untrusted display string.
 * @returns Escaped string safe for HTML body and attribute contexts.
 * @example
 * escapeHtml('<script>"x"</script>'); // '&lt;script&gt;&quot;x&quot;&lt;/script&gt;'
 */
export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function resolveSupportEmail(override?: string): string {
  const candidate =
    override?.trim() ||
    (typeof process !== 'undefined' ? process.env.SUPPORT_EMAIL?.trim() : '') ||
    (typeof process !== 'undefined' ? process.env.NEXT_PUBLIC_SUPPORT_EMAIL?.trim() : '') ||
    DEFAULT_SUPPORT_EMAIL;
  return candidate;
}

/**
 * Resolves the absolute public HTTPS/HTTP logo URL used in Fahinex email headers.
 *
 * @param appPublicUrl - Optional override base URL.
 * @returns Full URL pointing to `/logo-192.png`.
 * @example
 * resolveEmailLogoUrl('https://pos.fahinex.com/'); // 'https://pos.fahinex.com/logo-192.png'
 */
export function resolveEmailLogoUrl(appPublicUrl?: string): string {
  const raw =
    appPublicUrl?.trim() ||
    (typeof process !== 'undefined' ? process.env.APP_PUBLIC_URL?.trim() : '') ||
    DEFAULT_BRAND_ORIGIN;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      const cleanPath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
      return `${parsed.origin}${cleanPath}/logo-192.png`;
    }
  } catch {
    // Fall back to canonical brand origin if configured URL is invalid
  }
  return `${DEFAULT_BRAND_ORIGIN}/logo-192.png`;
}

function validateActionUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('URL tautan email tidak valid.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Skema URL tautan email tidak didukung.');
  }
  return parsed.toString();
}

function getCategoryBadgeColors(category: SupportEmailCategory): { bg: string; color: string } {
  if (category === 'bug') {
    return { bg: BRAND_COLORS.errorBg, color: BRAND_COLORS.errorText };
  }
  if (category === 'billing') {
    return { bg: BRAND_COLORS.warningBg, color: BRAND_COLORS.warningText };
  }
  return { bg: BRAND_COLORS.primarySoft, color: BRAND_COLORS.petroleum };
}

function renderEmailShell({
  preheader,
  headerSubtitle,
  headerRightHtml = '',
  bodyHtml,
  footerNote,
  logoUrl,
  supportEmail,
}: EmailShellOptions): string {
  const year = new Date().getUTCFullYear();
  const safePreheader = escapeHtml(preheader);
  const safeLogoUrl = escapeHtml(logoUrl);
  const safeSubtitle = escapeHtml(headerSubtitle);
  const safeSupportEmail = escapeHtml(supportEmail);
  const safeFooterNote = escapeHtml(footerNote);

  return `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta name="color-scheme" content="light" />
  <meta name="supported-color-schemes" content="light" />
  <title>Fahinex POS</title>
</head>
<body style="margin:0;padding:0;background-color:${BRAND_COLORS.bg};color:${BRAND_COLORS.text};font-family:${EMAIL_FONT_STACK};-webkit-font-smoothing:antialiased;">
  <div style="display:none;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:${BRAND_COLORS.bg};">${safePreheader}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;background-color:${BRAND_COLORS.bg};padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:560px;background-color:${BRAND_COLORS.surface};border:1px solid ${BRAND_COLORS.border};border-radius:12px;overflow:hidden;">
          <tr>
            <td style="height:4px;background-color:${BRAND_COLORS.primary};font-size:0;line-height:0;">&nbsp;</td>
          </tr>
          <tr>
            <td style="padding:20px 28px;border-bottom:1px solid ${BRAND_COLORS.border};">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td style="vertical-align:middle;">
                    <table role="presentation" cellpadding="0" cellspacing="0" border="0">
                      <tr>
                        <td style="vertical-align:middle;padding-right:12px;">
                          <img src="${safeLogoUrl}" width="36" height="36" alt="Fahinex POS" style="display:block;width:36px;height:36px;border-radius:8px;border:0;" />
                        </td>
                        <td style="vertical-align:middle;">
                          <div style="font-size:16px;font-weight:700;color:${BRAND_COLORS.text};line-height:1.25;letter-spacing:-0.01em;">Fahinex POS</div>
                          <div style="font-size:12px;color:${BRAND_COLORS.textSubtle};line-height:1.35;">${safeSubtitle}</div>
                        </td>
                      </tr>
                    </table>
                  </td>
                  ${headerRightHtml ? `<td align="right" style="vertical-align:middle;padding-left:12px;">${headerRightHtml}</td>` : ''}
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:28px 28px 24px;">
              ${bodyHtml}
            </td>
          </tr>
          <tr>
            <td style="padding:18px 28px;background-color:${BRAND_COLORS.bg};border-top:1px solid ${BRAND_COLORS.border};">
              <p style="margin:0 0 6px;font-size:12px;line-height:1.5;color:${BRAND_COLORS.textSubtle};">${safeFooterNote}</p>
              <p style="margin:0;font-size:12px;line-height:1.5;color:${BRAND_COLORS.textSubtle};">&copy; ${year} Fahinex POS &middot; Bantuan: <a href="mailto:${safeSupportEmail}" style="color:${BRAND_COLORS.primary};text-decoration:none;font-weight:600;">${safeSupportEmail}</a></p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

/**
 * Renders the branded password reset email in both HTML and plain-text formats.
 *
 * @param params - Recipient display name, reset URL, TTL minutes, and optional origin/support overrides.
 * @returns Subject, plain-text body, and client-safe HTML document.
 * @example
 * const email = renderPasswordResetEmail({
 *   fullName: 'Budi Santoso',
 *   resetUrl: 'https://pos.fahinex.com/reset-password?token=abc',
 *   ttlMinutes: 15,
 * });
 */
export function renderPasswordResetEmail(params: PasswordResetEmailInput): RenderedEmail {
  const safeUrlRaw = validateActionUrl(params.resetUrl);
  const displayName = params.fullName.trim() || 'Pengguna Fahinex';
  const supportEmail = resolveSupportEmail(params.supportEmail);
  const logoUrl = resolveEmailLogoUrl(params.appPublicUrl);
  const ttlMinutes = Math.max(1, Math.floor(params.ttlMinutes));

  const safeName = escapeHtml(displayName);
  const safeHref = escapeHtml(safeUrlRaw);
  const subject = 'Reset Password Akun Fahinex POS';

  const bodyHtml = `
    <div style="margin:0 0 14px;">
      <span style="display:inline-block;padding:4px 10px;background-color:${BRAND_COLORS.primarySoft};color:${BRAND_COLORS.petroleum};border-radius:999px;font-size:11px;font-weight:700;letter-spacing:0.04em;text-transform:uppercase;">Keamanan Akun</span>
    </div>
    <h1 style="margin:0 0 12px;font-size:21px;font-weight:700;color:${BRAND_COLORS.text};line-height:1.3;letter-spacing:-0.02em;">Atur Ulang Password Anda</h1>
    <p style="margin:0 0 20px;font-size:14px;line-height:1.6;color:${BRAND_COLORS.textMuted};">Halo <strong style="color:${BRAND_COLORS.text};">${safeName}</strong>, kami menerima permintaan untuk mengatur ulang password akun Fahinex POS Anda. Klik tombol di bawah untuk membuat password baru.</p>
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 22px;">
      <tr>
        <td style="border-radius:8px;background-color:${BRAND_COLORS.primary};">
          <a href="${safeHref}" style="display:inline-block;padding:13px 24px;font-size:14px;font-weight:700;color:#FFFFFF;text-decoration:none;border-radius:8px;">Atur Ulang Password</a>
        </td>
      </tr>
    </table>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 18px;background-color:${BRAND_COLORS.warningBg};border:1px solid ${BRAND_COLORS.warningBorder};border-radius:8px;">
      <tr>
        <td style="padding:12px 14px;font-size:13px;line-height:1.5;color:${BRAND_COLORS.warningText};">
          Tautan ini berlaku selama <strong>${ttlMinutes} menit</strong> dan hanya dapat digunakan satu kali.
        </td>
      </tr>
    </table>
    <p style="margin:0 0 8px;font-size:12px;line-height:1.5;color:${BRAND_COLORS.textSubtle};">Jika tombol tidak berfungsi, salin dan buka tautan berikut di browser:</p>
    <div style="padding:10px 12px;background-color:${BRAND_COLORS.surfaceSubtle};border:1px solid ${BRAND_COLORS.border};border-radius:8px;font-family:${MONO_FONT_STACK};font-size:11px;line-height:1.5;color:${BRAND_COLORS.petroleum};word-break:break-all;">${safeHref}</div>
  `;

  const html = renderEmailShell({
    preheader: `Tautan reset password akun Fahinex POS Anda berlaku selama ${ttlMinutes} menit.`,
    headerSubtitle: 'Sistem Kasir & Operasional',
    bodyHtml,
    footerNote:
      'Jika Anda tidak meminta reset password, abaikan email ini. Password lama Anda tetap aman dan tidak berubah.',
    logoUrl,
    supportEmail,
  });

  const text = [
    `Halo ${displayName},`,
    '',
    'Kami menerima permintaan untuk mengatur ulang password akun Fahinex POS Anda.',
    `Buka tautan berikut (berlaku ${ttlMinutes} menit dan hanya satu kali pakai):`,
    safeUrlRaw,
    '',
    'Jika Anda tidak meminta reset password, abaikan email ini. Password lama Anda tetap aman.',
    '',
    `Bantuan Fahinex POS: ${supportEmail}`,
  ].join('\n');

  return { subject, text, html };
}

function renderMetadataRow(label: string, valueHtml: string, isLast = false): string {
  const borderStyle = isLast ? '' : `border-bottom:1px solid ${BRAND_COLORS.border};`;
  return `<tr>
    <td style="padding:9px 12px;font-size:12px;font-weight:600;color:${BRAND_COLORS.textSubtle};vertical-align:top;width:130px;${borderStyle}">${escapeHtml(label)}</td>
    <td style="padding:9px 12px;font-size:13px;color:${BRAND_COLORS.text};vertical-align:top;word-break:break-word;${borderStyle}">${valueHtml}</td>
  </tr>`;
}

/**
 * Renders the branded internal support ticket notification email for `support@fahinex.com`.
 *
 * @param params - Ticket reference, category, store/user context, and message body.
 * @returns Subject, plain-text body, and client-safe HTML document.
 * @example
 * const email = renderSupportReportEmail({
 *   ticketRef: 'SUP-20270101-ABC123',
 *   category: 'bug',
 *   categoryLabel: 'Kendala / Bug Aplikasi',
 *   subject: 'Struk tidak tercetak',
 *   message: 'Printer Bluetooth terputus setelah update.',
 *   storeName: 'Toko Makmur',
 *   outletName: 'Cabang Utama',
 *   userName: 'Rina',
 *   userRole: 'owner',
 *   tenantId: '00000000-0000-4000-8000-000000000001',
 * });
 */
export function renderSupportReportEmail(params: SupportReportEmailInput): RenderedEmail {
  const supportEmail = resolveSupportEmail(params.supportEmail);
  const logoUrl = resolveEmailLogoUrl(params.appPublicUrl);
  const badge = getCategoryBadgeColors(params.category);

  const safeTicket = escapeHtml(params.ticketRef);
  const safeCategory = escapeHtml(params.categoryLabel);
  const safeSubject = escapeHtml(params.subject);
  const safeStore = escapeHtml(params.storeName);
  const safeOutlet = escapeHtml(params.outletName);
  const safeUser = escapeHtml(params.userName);
  const safeRole = escapeHtml(params.userRole);
  const safeTenantId = escapeHtml(params.tenantId);
  const safeMessage = escapeHtml(params.message);
  const contactEmail = params.contactEmail?.trim() || '';
  const pageContext = params.pageContext?.trim() || '';

  const metadataRows: Array<{ label: string; valueHtml: string }> = [
    {
      label: 'No. Tiket',
      valueHtml: `<span style="font-family:${MONO_FONT_STACK};font-weight:700;color:${BRAND_COLORS.petroleum};">${safeTicket}</span>`,
    },
    {
      label: 'Toko / Cabang',
      valueHtml: `<strong>${safeStore}</strong> <span style="color:${BRAND_COLORS.textSubtle};">(${safeOutlet})</span>`,
    },
    {
      label: 'Pengirim',
      valueHtml: `${safeUser} <span style="color:${BRAND_COLORS.textSubtle};">(${safeRole})</span>`,
    },
  ];

  if (contactEmail) {
    const safeReply = escapeHtml(contactEmail);
    metadataRows.push({
      label: 'Email Balasan',
      valueHtml: `<a href="mailto:${safeReply}" style="color:${BRAND_COLORS.primary};text-decoration:none;font-weight:600;">${safeReply}</a>`,
    });
  }

  if (pageContext) {
    metadataRows.push({
      label: 'Konteks',
      valueHtml: `<span style="font-family:${MONO_FONT_STACK};font-size:12px;color:${BRAND_COLORS.textMuted};">${escapeHtml(pageContext)}</span>`,
    });
  }

  metadataRows.push({
    label: 'Tenant ID',
    valueHtml: `<span style="font-family:${MONO_FONT_STACK};font-size:11px;color:${BRAND_COLORS.textSubtle};">${safeTenantId}</span>`,
  });

  const rowsHtml = metadataRows
    .map((row, idx) => renderMetadataRow(row.label, row.valueHtml, idx === metadataRows.length - 1))
    .join('');

  const headerRightHtml = `<span style="display:inline-block;padding:5px 10px;background-color:${BRAND_COLORS.primarySoft};color:${BRAND_COLORS.petroleum};border-radius:6px;font-family:${MONO_FONT_STACK};font-size:11px;font-weight:700;white-space:nowrap;">${safeTicket}</span>`;

  const bodyHtml = `
    <div style="margin:0 0 12px;">
      <span style="display:inline-block;padding:4px 10px;background-color:${badge.bg};color:${badge.color};border-radius:999px;font-size:11px;font-weight:700;letter-spacing:0.03em;text-transform:uppercase;">${safeCategory}</span>
    </div>
    <h1 style="margin:0 0 18px;font-size:20px;font-weight:700;color:${BRAND_COLORS.text};line-height:1.35;letter-spacing:-0.015em;">${safeSubject}</h1>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 20px;background-color:${BRAND_COLORS.bg};border:1px solid ${BRAND_COLORS.border};border-radius:8px;overflow:hidden;">
      ${rowsHtml}
    </table>
    <div style="margin:0 0 8px;font-size:12px;font-weight:700;color:${BRAND_COLORS.textSubtle};text-transform:uppercase;letter-spacing:0.04em;">Isi Pesan</div>
    <div style="padding:14px 16px;background-color:${BRAND_COLORS.surfaceSubtle};border-left:3px solid ${BRAND_COLORS.primary};border-radius:0 8px 8px 0;font-size:14px;line-height:1.65;color:${BRAND_COLORS.text};white-space:pre-wrap;word-break:break-word;">${safeMessage}</div>
  `;

  const footerNote = contactEmail
    ? `Balas langsung email ini untuk menjawab pengguna di ${contactEmail}.`
    : 'Laporan ini dikirim otomatis dari formulir Hubungi Dukungan di dalam aplikasi Fahinex POS.';

  const html = renderEmailShell({
    preheader: `[${params.ticketRef}] ${params.categoryLabel} dari ${params.storeName}: ${params.subject}`,
    headerSubtitle: 'Pusat Laporan Dukungan',
    headerRightHtml,
    bodyHtml,
    footerNote,
    logoUrl,
    supportEmail,
  });

  const textLines = [
    `Tiket: ${params.ticketRef}`,
    `Kategori: ${params.categoryLabel}`,
    `Subjek: ${params.subject}`,
    `Toko / Cabang: ${params.storeName} (${params.outletName})`,
    `Tenant ID: ${params.tenantId}`,
    `Pengirim: ${params.userName} [${params.userRole}]`,
    contactEmail ? `Email Balasan: ${contactEmail}` : null,
    pageContext ? `Konteks: ${pageContext}` : null,
    '',
    'Isi Pesan:',
    params.message,
  ].filter((line): line is string => line !== null);

  return {
    subject: `[${params.ticketRef}] ${params.categoryLabel}: ${params.subject}`,
    text: textLines.join('\n'),
    html,
  };
}
