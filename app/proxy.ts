import { createHash } from 'node:crypto';
import { db } from '@/lib/db';
import { NextRequest, NextResponse } from 'next/server';
import { getJwtSecret } from '@/lib/runtime-env';
import { getSecurityHeaders } from '@/lib/security-headers';
import { evaluateTenantSubscription } from '@/lib/saas/plans';
import { setSessionCookie, signSessionJwt } from '@/lib/auth/session-token';

const SESSION_COOKIE = process.env.SESSION_COOKIE_NAME || 'pos_session';
const PUBLIC_PATHS = [
  '/login',
  '/signup',
  '/terms',
  '/privacy',
  '/forgot-password',
  '/reset-password',
  '/platform-admin',
  '/api/auth/login',
  '/api/auth/signup',
  '/api/auth/desktop-exchange',
  '/api/auth/forgot-password',
  '/api/auth/reset-password',
  '/api/health',
  '/api/store-settings/public',
  '/manifest.json',
  '/sw.js',
  '/offline.html',
];
const EXPIRED_ALLOWED_API_PATHS = new Set([
  '/api/auth/me',
  '/api/auth/logout',
  '/api/tenant/export',
]);
const STATE_MODIFYING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const JWT_SECRET = getJwtSecret();
const IS_DEV = process.env.NODE_ENV !== 'production';
const SECURITY_HEADERS = getSecurityHeaders(IS_DEV);

interface VerifiedSessionContext {
  userId: string;
  role: string;
  tenantId: string;
  outletId: string;
  accessAllowed: boolean;
  subscriptionState: string;
  rotatedJwt?: {
    token: string;
    tokenHash: string;
    maxAgeSec: number;
    previousTokenHash: string;
  };
}

type SessionFailureReason =
  | 'session_expired'
  | 'session_revoked'
  | 'account_disabled'
  | 'membership_inactive'
  | 'tenant_suspended'
  | 'tenant_archived'
  | 'outlet_inactive';

interface SessionFailureSpec {
  code: SessionFailureReason;
  status: 401 | 403;
  message: string;
}

const SESSION_FAILURES: Record<SessionFailureReason, SessionFailureSpec> = {
  session_expired: {
    code: 'session_expired',
    status: 401,
    message: 'Sesi Anda telah berakhir atau dicabut. Silakan masuk kembali.',
  },
  session_revoked: {
    code: 'session_revoked',
    status: 401,
    message: 'Hak akses atau cabang Anda berubah. Silakan masuk kembali.',
  },
  account_disabled: {
    code: 'account_disabled',
    status: 403,
    message: 'Akun Anda dinonaktifkan. Hubungi pemilik atau admin toko.',
  },
  membership_inactive: {
    code: 'membership_inactive',
    status: 403,
    message: 'Keanggotaan akun Anda di toko ini dinonaktifkan.',
  },
  tenant_suspended: {
    code: 'tenant_suspended',
    status: 403,
    message: 'Toko sedang ditangguhkan sementara. Hubungi pemilik toko atau admin Fahinex.',
  },
  tenant_archived: {
    code: 'tenant_archived',
    status: 403,
    message: 'Akun toko ini telah ditutup/diarsipkan.',
  },
  outlet_inactive: {
    code: 'outlet_inactive',
    status: 403,
    message: 'Cabang aktif Anda sedang dinonaktifkan. Hubungi pemilik toko.',
  },
};

async function verifyToken(token: string): Promise<Record<string, unknown> | null> {
  try {
    const [header, payload, sig] = token.split('.');
    if (!header || !payload || !sig) return null;

    const encoder = new TextEncoder();

    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(JWT_SECRET),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    );

    const sigBase64 = sig.replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (sigBase64.length % 4)) % 4;
    const paddedSig = sigBase64 + '='.repeat(padLen);
    const sigBytes = Uint8Array.from(atob(paddedSig), c => c.charCodeAt(0));

    const dataBytes = encoder.encode(`${header}.${payload}`);
    const isValid = await crypto.subtle.verify('HMAC', key, sigBytes, dataBytes);
    if (!isValid) return null;

    const payloadBase64 = payload.replace(/-/g, '+').replace(/_/g, '/');
    const padPayloadLen = (4 - (payloadBase64.length % 4)) % 4;
    const paddedPayload = payloadBase64 + '='.repeat(padPayloadLen);
    const decoded = JSON.parse(atob(paddedPayload));

    if (decoded.exp > Math.floor(Date.now() / 1000)) {
      return decoded;
    }
    return null;
  } catch (err) {
    console.error('Token verification error:', err);
    return null;
  }
}

function applySecurityHeaders(res: NextResponse): NextResponse {
  for (const { key, value } of SECURITY_HEADERS) {
    res.headers.set(key, value);
  }
  return res;
}

function verifyFetchMetadataAndCsrf(req: NextRequest, pathname: string): NextResponse | null {
  if (!pathname.startsWith('/api/') || !STATE_MODIFYING_METHODS.has(req.method)) {
    return null;
  }

  // Modern Web Guidance: Reject browser cross-site state mutations before touching DB/auth.
  // Non-browser API clients (e.g. CLI harness) omit Sec-Fetch-Site and are authenticated via session cookie.
  const fetchSite = req.headers.get('sec-fetch-site');
  if (fetchSite && fetchSite.toLowerCase() === 'cross-site') {
    console.warn(`Fetch Metadata CSRF blocked: sec-fetch-site=${fetchSite} on ${pathname}`);
    return applySecurityHeaders(
      NextResponse.json(
        { error: { code: 'csrf_forbidden', message: 'Permintaan lintas situs ditolak (Fetch Metadata).' } },
        { status: 403 }
      )
    );
  }

  const origin = req.headers.get('origin') || req.headers.get('referer');
  const host = req.headers.get('host');
  if (origin && host) {
    try {
      const originHost = new URL(origin).host;
      if (originHost !== host) {
        console.warn(`CSRF blocked: origin ${originHost} does not match host ${host}`);
        return applySecurityHeaders(
          NextResponse.json(
            { error: { code: 'csrf_forbidden', message: 'Permintaan ditolak karena ketidaksesuaian asal (CSRF Protection).' } },
            { status: 403 }
          )
        );
      }
    } catch {
      return applySecurityHeaders(
        NextResponse.json(
          { error: { code: 'csrf_forbidden', message: 'Origin tidak valid.' } },
          { status: 403 }
        )
      );
    }
  }

  return null;
}

export async function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;

  const csrfBlocked = verifyFetchMetadataAndCsrf(req, pathname);
  if (csrfBlocked) return csrfBlocked;

  if (
    PUBLIC_PATHS.some(p => pathname === p) ||
    pathname.startsWith('/api/platform/') ||
    pathname.startsWith('/_next') ||
    pathname.startsWith('/favicon')
  ) {
    return applySecurityHeaders(NextResponse.next());
  }

  const token = req.cookies.get(SESSION_COOKIE)?.value;
  let verifiedSession: VerifiedSessionContext | null = null;
  let sessionFailure: SessionFailureSpec | null = null;

  if (token) {
    const decoded = await verifyToken(token);
    if (decoded) {
      try {
        const currentTokenHash = createHash('sha256').update(token).digest('hex');
        const session = await db.query(
          `SELECT
             s.user_id,
             s.tenant_id,
             s.outlet_id,
             s.expires_at,
             s.session_family_id,
             (s.expires_at <= now()) AS session_expired,
             u.username,
             u.full_name,
             u.is_active AS user_is_active,
             m.is_active AS membership_is_active,
             m.role AS membership_role,
             m.outlet_id AS membership_outlet_id,
             t.plan_tier,
             t.status AS tenant_status,
             t.trial_ends_at,
             t.subscription_ends_at,
             t.grace_days,
             o.is_active AS outlet_is_active
           FROM core.sessions s
           LEFT JOIN core.users u ON u.id = s.user_id
           LEFT JOIN core.tenant_memberships m ON m.user_id = s.user_id AND m.tenant_id = s.tenant_id
           LEFT JOIN core.tenants t ON t.id = s.tenant_id
           LEFT JOIN core.outlets o ON o.id = s.outlet_id AND o.tenant_id = s.tenant_id
           WHERE s.token_hash = $1
             AND s.user_id = $2
           LIMIT 1`,
          [currentTokenHash, decoded.sub]
        );

        const row = session.rows[0];
        if (!row || row.session_expired === true) {
          sessionFailure = SESSION_FAILURES.session_expired;
        } else if (row.user_is_active !== true) {
          sessionFailure = SESSION_FAILURES.account_disabled;
        } else if (row.membership_is_active !== true) {
          sessionFailure = SESSION_FAILURES.membership_inactive;
        } else if (row.tenant_status === 'archived') {
          sessionFailure = SESSION_FAILURES.tenant_archived;
        } else if (row.tenant_status === 'suspended' && row.membership_role !== 'owner') {
          sessionFailure = SESSION_FAILURES.tenant_suspended;
        } else if (row.outlet_is_active !== true) {
          sessionFailure = SESSION_FAILURES.outlet_inactive;
        } else {
          const tokenRole = String(decoded.role ?? '');
          const tokenTenantId = decoded.tenant_id ? String(decoded.tenant_id) : null;
          const tokenOutletId = decoded.outlet_id ? String(decoded.outlet_id) : null;

          const roleMatches = row.membership_role === tokenRole;
          const tenantMatches = !tokenTenantId || row.tenant_id === tokenTenantId;
          const outletMatches = !tokenOutletId || row.outlet_id === tokenOutletId;
          const seamlessOutletTransfer =
            roleMatches &&
            tenantMatches &&
            !outletMatches &&
            row.membership_role !== 'owner' &&
            Boolean(row.membership_outlet_id) &&
            row.outlet_id === row.membership_outlet_id;

          if (!roleMatches || !tenantMatches || (!outletMatches && !seamlessOutletTransfer)) {
            sessionFailure = SESSION_FAILURES.session_revoked;
          } else {
            const sub = evaluateTenantSubscription({
              status: row.tenant_status ? String(row.tenant_status) : null,
              plan_tier: row.plan_tier ? String(row.plan_tier) : null,
              trial_ends_at: row.trial_ends_at as string | Date | null,
              subscription_ends_at: row.subscription_ends_at as string | Date | null,
              grace_days: row.grace_days != null ? Number(row.grace_days) : null,
            });
            let rotatedJwt: VerifiedSessionContext['rotatedJwt'];
            if (seamlessOutletTransfer) {
              const expiresMs = row.expires_at ? new Date(row.expires_at as string | Date).getTime() : 0;
              const remainingSec = Math.max(300, Math.floor((expiresMs - Date.now()) / 1000));
              const signed = signSessionJwt(
                {
                  sub: String(row.user_id),
                  username: String(row.username || ''),
                  full_name: String(row.full_name || ''),
                  role: String(row.membership_role),
                  tenant_id: String(row.tenant_id),
                  outlet_id: String(row.outlet_id),
                },
                remainingSec
              );
              await db.query(
                `INSERT INTO core.sessions (token_hash, user_id, tenant_id, outlet_id, expires_at, session_family_id)
                 VALUES ($1, $2, $3, $4, $5, $6)
                 ON CONFLICT (token_hash) DO NOTHING`,
                [
                  signed.tokenHash,
                  row.user_id,
                  row.tenant_id,
                  row.outlet_id,
                  new Date(Date.now() + remainingSec * 1000).toISOString(),
                  row.session_family_id ?? null,
                ]
              );
              await db.query(
                `UPDATE core.sessions
                 SET expires_at = LEAST(expires_at, now() + interval '15 seconds')
                 WHERE token_hash = $1 AND user_id = $2`,
                [currentTokenHash, row.user_id]
              );
              rotatedJwt = {
                token: signed.token,
                tokenHash: signed.tokenHash,
                maxAgeSec: remainingSec,
                previousTokenHash: currentTokenHash,
              };
            }
            verifiedSession = {
              userId: String(row.user_id),
              role: String(row.membership_role),
              tenantId: String(row.tenant_id),
              outletId: String(row.outlet_id),
              accessAllowed: sub.access_allowed,
              subscriptionState: sub.state,
              rotatedJwt,
            };
          }
        }
      } catch (err) {
        console.error('Session DB check failed:', err instanceof Error ? err.message : err);
        return applySecurityHeaders(
          NextResponse.json(
            { error: { code: 'service_unavailable', message: 'Database belum siap. Coba kembali.' } },
            { status: 503 }
          )
        );
      }
    }
  }

  const requestHeaders = new Headers(req.headers);
  // Always strip any client-supplied spoofed identity or tenant headers
  requestHeaders.delete('x-user-id');
  requestHeaders.delete('x-user-role');
  requestHeaders.delete('x-tenant-id');
  requestHeaders.delete('x-outlet-id');

  if (!verifiedSession) {
    if (pathname.startsWith('/api/')) {
      if (sessionFailure) {
        return applySecurityHeaders(
          NextResponse.json(
            { error: { code: sessionFailure.code, message: sessionFailure.message } },
            { status: sessionFailure.status }
          )
        );
      }
      return applySecurityHeaders(
        NextResponse.json(
          { error: { code: 'unauthorized', message: 'Sesi tidak valid atau telah berakhir.' } },
          { status: 401 }
        )
      );
    }
    const loginUrl = req.nextUrl.clone();
    loginUrl.pathname = '/login';
    loginUrl.search = '';
    loginUrl.searchParams.set('next', pathname + req.nextUrl.search);
    if (sessionFailure) {
      loginUrl.searchParams.set('reason', sessionFailure.code);
    }
    return applySecurityHeaders(NextResponse.redirect(loginUrl));
  }

  if (
    !verifiedSession.accessAllowed &&
    pathname.startsWith('/api/') &&
    !EXPIRED_ALLOWED_API_PATHS.has(pathname)
  ) {
    if (verifiedSession.subscriptionState === 'suspended') {
      return applySecurityHeaders(
        NextResponse.json(
          {
            error: {
              code: 'tenant_suspended',
              message:
                'Toko Anda sedang ditangguhkan oleh admin Fahinex. Data tetap dapat diekspor.',
            },
          },
          { status: 403 }
        )
      );
    }
    return applySecurityHeaders(
      NextResponse.json(
        {
          error: {
            code: 'subscription_expired',
            message:
              'Masa uji coba atau langganan toko Anda telah berakhir. Hubungi admin Fahinex untuk perpanjangan.',
          },
        },
        { status: 402 }
      )
    );
  }

  requestHeaders.set('x-user-id', verifiedSession.userId);
  requestHeaders.set('x-user-role', verifiedSession.role);
  requestHeaders.set('x-tenant-id', verifiedSession.tenantId);
  requestHeaders.set('x-outlet-id', verifiedSession.outletId);

  const response = NextResponse.next({
    request: {
      headers: requestHeaders,
    },
  });

  if (verifiedSession.rotatedJwt) {
    setSessionCookie(response, req, verifiedSession.rotatedJwt.token, verifiedSession.rotatedJwt.maxAgeSec);
    response.headers.set('X-Outlet-Reassigned', verifiedSession.outletId);
  }

  // Authenticated pages and API data must not be shared by an HTTP cache.
  response.headers.set('Cache-Control', 'private, no-store');

  return applySecurityHeaders(response);
}

export const config = {
  matcher: ['/api/:path*', '/((?!_next/static|_next/image|favicon.ico|.*\\.png|.*\\.svg|.*\\.jpg|.*\\.jpeg).*)'],
};
