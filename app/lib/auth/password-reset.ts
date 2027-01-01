import * as crypto from 'node:crypto';
import { renderPasswordResetEmail } from '@/lib/email/templates';

export const RESET_TOKEN_TTL_MINUTES = 15;
const RESET_TOKEN_BYTES = 32;
const MS_PER_MINUTE = 60 * 1000;
const RESEND_API_URL = 'https://api.resend.com/emails';
const EMAIL_REQUEST_TIMEOUT_MS = 8_000;
const DEFAULT_LOCAL_APP_URL = 'http://localhost:3000';
const DEFAULT_SUPPORT_EMAIL = 'support@fahinex.com';

export type ResetTokenRequester = 'self' | 'platform_admin';

export interface ResetQueryable {
  query: (
    sql: string,
    params?: unknown[]
  ) => Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
}

export interface ResetTokenPair {
  rawToken: string;
  tokenHash: string;
  expiresAt: Date;
}

export interface IssuePasswordResetTokenParams {
  userId: string;
  tenantId: string;
  requestedBy: ResetTokenRequester;
  now?: Date;
}

export interface SendResetEmailParams {
  to: string;
  fullName: string;
  resetUrl: string;
}

export interface SendResetEmailResult {
  sent: boolean;
  provider: 'resend' | 'none';
}

function stripTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, '');
}

/**
 * Computes the lowercase SHA-256 hex digest of a raw password reset token.
 * Only the hash is stored in `core.password_reset_tokens`.
 *
 * @param rawToken - Opaque URL-safe token presented by the user.
 * @returns 64-character lowercase hex SHA-256 digest.
 * @example
 * const digest = hashResetToken(pair.rawToken);
 */
export function hashResetToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

/**
 * Generates a cryptographically strong 32-byte base64url reset token, its SHA-256 hash,
 * and expiration timestamp (`RESET_TOKEN_TTL_MINUTES` from `now`).
 *
 * @param now - Optional reference time (defaults to current clock).
 * @returns Raw token for delivery, hash for database storage, and expiry Date.
 * @example
 * const { rawToken, tokenHash, expiresAt } = generateResetTokenPair();
 */
export function generateResetTokenPair(now: Date = new Date()): ResetTokenPair {
  const rawToken = crypto.randomBytes(RESET_TOKEN_BYTES).toString('base64url');
  const tokenHash = hashResetToken(rawToken);
  const expiresAt = new Date(now.getTime() + RESET_TOKEN_TTL_MINUTES * MS_PER_MINUTE);
  return { rawToken, tokenHash, expiresAt };
}

/**
 * Invalidates all prior unused reset tokens for `userId` and persists a freshly generated
 * SHA-256-hashed token into `core.password_reset_tokens`.
 *
 * @param clientOrPool - Privileged PostgreSQL pool or transaction client.
 * @param params - Target user, tenant, requester channel, and optional clock override.
 * @returns Raw token (to embed in email/one-time link) and expiration timestamp.
 * @example
 * const { rawToken, expiresAt } = await issuePasswordResetToken(db, {
 *   userId,
 *   tenantId,
 *   requestedBy: 'self',
 * });
 */
export async function issuePasswordResetToken(
  clientOrPool: ResetQueryable,
  params: IssuePasswordResetTokenParams
): Promise<{ rawToken: string; expiresAt: Date }> {
  const { rawToken, tokenHash, expiresAt } = generateResetTokenPair(params.now);

  await clientOrPool.query(
    `UPDATE core.password_reset_tokens
     SET used_at = now()
     WHERE user_id = $1 AND used_at IS NULL`,
    [params.userId]
  );

  await clientOrPool.query(
    `INSERT INTO core.password_reset_tokens
       (user_id, tenant_id, token_hash, requested_by, expires_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [params.userId, params.tenantId, tokenHash, params.requestedBy, expiresAt.toISOString()]
  );

  return { rawToken, expiresAt };
}

/**
 * Resolves the canonical public base URL for building password reset links.
 * Prefers `process.env.APP_PUBLIC_URL`, falls back to the incoming request origin
 * (respecting proxy headers only when `TRUST_PROXY_HEADERS=true`), or localhost.
 *
 * @param req - Optional incoming HTTP request.
 * @returns Base URL without a trailing slash (e.g. `https://app.fahinex.com`).
 * @example
 * const baseUrl = resolvePublicAppUrl(req);
 */
export function resolvePublicAppUrl(req?: Request): string {
  const configured = process.env.APP_PUBLIC_URL?.trim();
  if (configured) {
    try {
      const parsed = new URL(configured);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        const cleanPath = parsed.pathname === '/' ? '' : stripTrailingSlashes(parsed.pathname);
        return `${parsed.origin}${cleanPath}`;
      }
    } catch {
      // Fall through to request origin if APP_PUBLIC_URL is malformed
    }
  }

  if (process.env.NODE_ENV === 'production') {
    throw new Error('APP_PUBLIC_URL wajib dikonfigurasi di environment produksi untuk membuat tautan reset password.');
  }

  if (req) {
    if (process.env.TRUST_PROXY_HEADERS === 'true') {
      const proto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
      const host = req.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
      if ((proto === 'https' || proto === 'http') && host) {
        try {
          return new URL(`${proto}://${host}`).origin;
        } catch {
          // Fall through to req.url origin
        }
      }
    }

    try {
      const parsedReq = new URL(req.url);
      if (parsedReq.protocol === 'https:' || parsedReq.protocol === 'http:') {
        return parsedReq.origin;
      }
    } catch {
      // Fall through to localhost fallback
    }
  }

  return DEFAULT_LOCAL_APP_URL;
}

/**
 * Sends a password reset email through Resend (`https://api.resend.com/emails`) when
 * `RESEND_API_KEY` and `EMAIL_FROM` are configured. Never logs secrets, `rawToken`, or `resetUrl`.
 *
 * @param params - Recipient address, display name, and full reset URL.
 * @returns Delivery status and provider identifier (`'resend'` or `'none'`).
 * @example
 * const result = await sendResetEmailIfConfigured({
 *   to: 'owner@example.com',
 *   fullName: 'Budi Santoso',
 *   resetUrl: 'https://app.fahinex.com/reset-password?token=...',
 * });
 */
export async function sendResetEmailIfConfigured(
  params: SendResetEmailParams
): Promise<SendResetEmailResult> {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  const from = process.env.EMAIL_FROM?.trim();
  const to = params.to.trim();

  if (!apiKey || !from || !to) {
    return { sent: false, provider: 'none' };
  }

  let parsedResetUrl: URL;
  try {
    parsedResetUrl = new URL(params.resetUrl);
    if (parsedResetUrl.protocol !== 'https:' && parsedResetUrl.protocol !== 'http:') {
      return { sent: false, provider: 'none' };
    }
  } catch {
    return { sent: false, provider: 'none' };
  }

  const supportEmail =
    process.env.SUPPORT_EMAIL?.trim() ||
    process.env.NEXT_PUBLIC_SUPPORT_EMAIL?.trim() ||
    DEFAULT_SUPPORT_EMAIL;

  let rendered: ReturnType<typeof renderPasswordResetEmail>;
  try {
    rendered = renderPasswordResetEmail({
      fullName: params.fullName,
      resetUrl: parsedResetUrl.toString(),
      ttlMinutes: RESET_TOKEN_TTL_MINUTES,
      supportEmail,
    });
  } catch {
    return { sent: false, provider: 'none' };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), EMAIL_REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(RESEND_API_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to: [to],
        reply_to: supportEmail,
        subject: rendered.subject,
        text: rendered.text,
        html: rendered.html,
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      console.error(`Password reset email delivery failed with HTTP ${response.status}.`);
      return { sent: false, provider: 'resend' };
    }

    return { sent: true, provider: 'resend' };
  } catch {
    console.error('Password reset email delivery encountered a network or timeout error.');
    return { sent: false, provider: 'resend' };
  } finally {
    clearTimeout(timeout);
  }
}
