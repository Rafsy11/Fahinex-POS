import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, requireRole } from '@/lib/rbac';
import { withTenantRead } from '@/lib/transaction';
import { enforceRateLimit } from '@/lib/rate-limiter';
import {
  apiError,
  parseIntQueryParam,
  parseIsoDateParam,
  rejectFutureIsoDate,
  wibDateRangeBounds,
} from '@/lib/api/response';
import { escapeCsvCell } from '@/lib/csv-export';
import { jakartaDate } from '@/lib/date';

const MAX_LIMIT = 100;
const DEFAULT_LIMIT = 50;
const MAX_CSV_EXPORT_ROWS = 1000;

const CATEGORY_ACTIONS: Record<string, readonly string[]> = {
  security: [
    'login_success',
    'login_failed',
    'logout',
    'staff_create',
    'staff_update',
    'password_reset_request',
    'password_reset_complete',
    'desktop_grant_issued',
    'desktop_grant_exchanged',
    'desktop_grant_exchange_failed',
    'session_revoked_single_device',
    'logout_blocked_open_shift',
  ],
  sales: [
    'sale_create',
    'sale_cancel',
    'sale_void',
    'transaction_create',
    'transaction_manual_confirm',
  ],
  stock: [
    'product_create',
    'product_update',
    'product_image_update',
    'product_image_delete',
    'product_delete',
    'stock_adjust',
    'stock_opname_commit',
    'products_csv_import',
    'warehouse_restock',
    'warehouse_product_create',
    'discount_proposal_create',
    'discount_proposal_approve',
    'discount_proposal_reject',
  ],
  finance: [
    'cash_movement_create',
    'float_adjust',
    'closing_perform',
    'opex_create',
    'opex_delete',
    'loyalty_customer_create',
    'loyalty_customer_update',
    'loyalty_customer_deactivate',
    'loyalty_program_update',
  ],
  settings: [
    'store_settings_update',
    'tenant_signup',
    'outlet_create',
    'outlet_update',
    'outlet_switch',
    'tenant_data_export',
    'tenant_close_account',
    'plan_quota_blocked',
    'support_report_submitted',
  ],
};

/**
 * GET /api/audit-logs
 * Returns RLS-isolated operational and security audit logs strictly for the tenant owner.
 * Supports filtering by category, status, date range (WIB), search keyword, pagination, and safe CSV export.
 */
export async function GET(req: NextRequest) {
  const { errorResponse, tenantContext } = requireAuth(req);
  if (errorResponse) return errorResponse;

  const forbidden = requireRole(req, ['owner']);
  if (forbidden) return forbidden;

  const rateLimited = enforceRateLimit(req, 'API_GENERAL', '/api/audit-logs');
  if (rateLimited) return rateLimited;

  const sp = req.nextUrl.searchParams;
  const format = (sp.get('format') || 'json').toLowerCase();
  const category = (sp.get('category') || 'all').toLowerCase();
  const status = (sp.get('status') || 'all').toLowerCase();
  const search = (sp.get('search') || '').trim().slice(0, 80);

  if (category !== 'all' && !(category in CATEGORY_ACTIONS)) {
    return apiError('bad_request', 'Kategori audit tidak valid.', 400);
  }
  if (!['all', 'success', 'failed'].includes(status)) {
    return apiError('bad_request', 'Filter status harus all, success, atau failed.', 400);
  }

  const rawStart = sp.get('startDate');
  const rawEnd = sp.get('endDate');
  const startDate = rawStart ? parseIsoDateParam(rawStart) : null;
  const endDate = rawEnd ? parseIsoDateParam(rawEnd) : null;

  if (rawStart && !startDate) {
    return apiError('bad_request', 'Format startDate harus YYYY-MM-DD.', 400);
  }
  if (rawEnd && !endDate) {
    return apiError('bad_request', 'Format endDate harus YYYY-MM-DD.', 400);
  }
  if (startDate && endDate && endDate < startDate) {
    return apiError('bad_request', 'endDate tidak boleh lebih awal dari startDate.', 400);
  }
  if (startDate) {
    const err = rejectFutureIsoDate(startDate, 'mulai');
    if (err) return err;
  }
  if (endDate) {
    const err = rejectFutureIsoDate(endDate, 'akhir');
    if (err) return err;
  }

  const limitParsed = parseIntQueryParam(sp.get('limit'), {
    min: 1,
    max: MAX_LIMIT,
    fallback: DEFAULT_LIMIT,
  });
  if ('error' in limitParsed) {
    return apiError('bad_request', `Limit tidak valid: ${limitParsed.error}`, 400);
  }

  const offsetParsed = parseIntQueryParam(sp.get('offset'), {
    min: 0,
    max: 50_000,
    fallback: 0,
  });
  if ('error' in offsetParsed) {
    return apiError('bad_request', `Offset tidak valid: ${offsetParsed.error}`, 400);
  }

  const conditions: string[] = [];
  const params: unknown[] = [];

  if (category !== 'all') {
    params.push(Array.from(CATEGORY_ACTIONS[category]));
    conditions.push(`a.action = ANY($${params.length}::text[])`);
  }

  if (status !== 'all') {
    params.push(status);
    conditions.push(`a.status = $${params.length}`);
  }

  if (startDate || endDate) {
    const [rangeStart, rangeEnd] = wibDateRangeBounds(startDate ?? '2020-01-01', endDate ?? jakartaDate());
    if (startDate) {
      params.push(rangeStart);
      conditions.push(`a.created_at >= $${params.length}::timestamptz`);
    }
    if (endDate) {
      params.push(rangeEnd);
      conditions.push(`a.created_at < $${params.length}::timestamptz`);
    }
  }

  if (search) {
    params.push(`%${search}%`);
    const pIdx = params.length;
    conditions.push(
      `(a.action ILIKE $${pIdx} OR COALESCE(a.resource_id, '') ILIKE $${pIdx} OR COALESCE(a.error_message, '') ILIKE $${pIdx} OR COALESCE(u.full_name, '') ILIKE $${pIdx} OR COALESCE(u.username, '') ILIKE $${pIdx} OR COALESCE(a.metadata::text, '') ILIKE $${pIdx})`
    );
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const queryLimit = format === 'csv' ? MAX_CSV_EXPORT_ROWS : limitParsed.value;
  const queryOffset = format === 'csv' ? 0 : offsetParsed.value;

  try {
    const result = await withTenantRead(
      { tenantId: tenantContext.tenantId, outletId: '' },
      async client => {
        const countRes = await client.query<{ total: number }>(
          `SELECT COUNT(*)::int AS total
           FROM core.audit_logs a
           LEFT JOIN core.users u ON u.id = a.user_id
           ${whereClause}`,
          params
        );

        const dataParams = [...params, queryLimit, queryOffset];
        const rowsRes = await client.query(
          `SELECT
             a.id,
             a.action,
             a.status,
             a.resource_type,
             a.resource_id,
             a.ip_address,
             a.user_agent,
             a.metadata,
             a.error_message,
             a.created_at,
             u.full_name AS actor_name,
             u.username AS actor_username,
             m.role AS actor_role
           FROM core.audit_logs a
           LEFT JOIN core.users u ON u.id = a.user_id
           LEFT JOIN core.tenant_memberships m
             ON m.user_id = a.user_id AND m.tenant_id = a.tenant_id
           ${whereClause}
           ORDER BY a.created_at DESC, a.id DESC
           LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          dataParams
        );

        return { total: Number(countRes.rows[0]?.total || 0), items: rowsRes.rows };
      }
    );

    if (format === 'csv') {
      const header = 'waktu,aksi,status,pelaku,role,resource_type,resource_id,ip_address,keterangan,metadata';
      const lines = result.items.map(row =>
        [
          escapeCsvCell(new Date(String(row.created_at)).toISOString()),
          escapeCsvCell(row.action),
          escapeCsvCell(row.status),
          escapeCsvCell(row.actor_name || row.actor_username || 'Sistem'),
          escapeCsvCell(row.actor_role || '-'),
          escapeCsvCell(row.resource_type || '-'),
          escapeCsvCell(row.resource_id || '-'),
          escapeCsvCell(row.ip_address || '-'),
          escapeCsvCell(row.error_message || ''),
          escapeCsvCell(row.metadata ? JSON.stringify(row.metadata) : ''),
        ].join(',')
      );
      const csv = `\uFEFF${[header, ...lines].join('\n')}`;
      return new NextResponse(csv, {
        status: 200,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="Log_Audit_Fahinex_${jakartaDate()}.csv"`,
          'Cache-Control': 'private, no-store',
        },
      });
    }

    return NextResponse.json({
      items: result.items,
      total: result.total,
      limit: limitParsed.value,
      offset: offsetParsed.value,
    });
  } catch (err) {
    console.error('GET /api/audit-logs error:', err instanceof Error ? err.message : err);
    return apiError('internal_error', 'Gagal memuat log audit.', 500);
  }
}
