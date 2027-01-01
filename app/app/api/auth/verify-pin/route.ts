import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { db } from '@/lib/db';
import { requireAuth } from '@/lib/rbac';
import { rateLimiter, getRateLimitActor } from '@/lib/rate-limiter';
import { getClientIp, getUserAgent, logAudit } from '@/lib/audit-logger';
import { apiError } from '@/lib/api/response';

const VERIFY_PIN_MAX_ATTEMPTS = 5;
const VERIFY_PIN_WINDOW_MS = 5 * 60 * 1000;
const DUMMY_BCRYPT_HASH = '$2a$12$e8Y5lqfQvM1wS5YgC6eIquP9lC6dC0x7.hEaL1lG6qJ2bC8kL4e2G';

const verifyPinSchema = z.object({
  pin: z.string().min(4, 'PIN atau password minimal 4 karakter.').max(128),
  override_username: z.string().trim().max(100).optional(),
});

/**
 * POST /api/auth/verify-pin
 * Verifies the active cashier's PIN/password (or same-tenant owner / same-outlet admin override)
 * to unlock an idle-locked POS screen without resetting the active cart or shift.
 */
export async function POST(req: NextRequest) {
  const { errorResponse, userId, userRole, tenantContext } = requireAuth(req);
  if (errorResponse) return errorResponse;

  const rateKey = `verify_pin:${getRateLimitActor(req)}`;
  if (rateLimiter.isRateLimited(rateKey, VERIFY_PIN_MAX_ATTEMPTS, VERIFY_PIN_WINDOW_MS)) {
    const retryAfter = rateLimiter.getTimeUntilReset(rateKey, VERIFY_PIN_WINDOW_MS);
    return NextResponse.json(
      {
        error: {
          code: 'rate_limited',
          message: `Terlalu banyak percobaan PIN gagal. Coba lagi dalam ${retryAfter} detik.`,
        },
      },
      { status: 429, headers: { 'Retry-After': retryAfter.toString() } }
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return apiError('invalid_json', 'Format permintaan tidak valid.', 400);
  }

  const parsed = verifyPinSchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiError(
      'validation_error',
      parsed.error.issues[0]?.message || 'PIN/password tidak valid.',
      400
    );
  }

  const { pin, override_username } = parsed.data;
  const ip = getClientIp(req);
  const userAgent = getUserAgent(req);

  try {
    const overrideIdentifier = override_username?.trim().toLowerCase() ?? '';
    if (overrideIdentifier) {
      const candidateRes = await db.query<{
        id: string;
        username: string;
        role: string;
        outlet_id: string | null;
        matched: boolean;
      }>(
        `SELECT
           u.id,
           u.username,
           m.role,
           m.outlet_id,
           (u.pin_hash = crypt($2, COALESCE(NULLIF(u.pin_hash, ''), $5))) AS matched
         FROM core.tenant_memberships m
         JOIN core.users u ON u.id = m.user_id
         WHERE m.tenant_id = $3
           AND m.is_active = true
           AND u.is_active = true
           AND (LOWER(u.username) = $1 OR LOWER(COALESCE(u.email, '')) = $1)
           AND (
             m.role = 'owner'
             OR (m.role = 'admin' AND m.outlet_id = $4)
           )
         LIMIT 1`,
        [overrideIdentifier, pin, tenantContext.tenantId, tenantContext.outletId, DUMMY_BCRYPT_HASH]
      );

      const candidate = candidateRes.rows[0];
      if (!candidate || candidate.matched !== true) {
        void logAudit({
          tenant_id: tenantContext.tenantId,
          user_id: userId,
          action: 'cashier_unlock_override_failed',
          resource_type: 'session',
          resource_id: userId,
          ip_address: ip,
          user_agent: userAgent,
          status: 'failed',
          metadata: { role: userRole },
        });
        return apiError(
          'invalid_override_credentials',
          'Username atau PIN/password otorisasi owner/admin tidak cocok.',
          401
        );
      }

      rateLimiter.reset(rateKey);
      void logAudit({
        tenant_id: tenantContext.tenantId,
        user_id: userId,
        action: 'cashier_unlock_override_success',
        resource_type: 'session',
        resource_id: userId,
        ip_address: ip,
        user_agent: userAgent,
        status: 'success',
        metadata: { override_by: candidate.id, override_role: candidate.role },
      });

      return NextResponse.json({
        ok: true,
        unlocked_by: candidate.role === 'owner' ? 'owner_override' : 'admin_override',
      });
    }

    const selfRes = await db.query<{ id: string; matched: boolean }>(
      `SELECT u.id, (u.pin_hash = crypt($2, COALESCE(NULLIF(u.pin_hash, ''), $3))) AS matched
       FROM core.users u
       WHERE u.id = $1 AND u.is_active = true
       LIMIT 1`,
      [userId, pin, DUMMY_BCRYPT_HASH]
    );
    const selfRow = selfRes.rows[0];
    if (!selfRow || selfRow.matched !== true) {
      void logAudit({
        tenant_id: tenantContext.tenantId,
        user_id: userId,
        action: 'cashier_unlock_failed',
        resource_type: 'session',
        resource_id: userId,
        ip_address: ip,
        user_agent: userAgent,
        status: 'failed',
      });
      return apiError('invalid_pin', 'PIN atau password salah. Coba kembali.', 401);
    }

    rateLimiter.reset(rateKey);
    void logAudit({
      tenant_id: tenantContext.tenantId,
      user_id: userId,
      action: 'cashier_unlock_success',
      resource_type: 'session',
      resource_id: userId,
      ip_address: ip,
      user_agent: userAgent,
      status: 'success',
    });

    return NextResponse.json({ ok: true, unlocked_by: 'self' });
  } catch (err) {
    console.error('verify-pin error:', err instanceof Error ? err.message : err);
    return apiError('internal_error', 'Gagal memverifikasi PIN.', 500);
  }
}
