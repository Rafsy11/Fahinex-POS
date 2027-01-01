import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import {
  MANAGEMENT_ROLES,
  POS_OPERATOR_ROLES,
  requireAuth,
  requireRole,
} from '@/lib/rbac';
import { enforceRateLimit } from '@/lib/rate-limiter';
import { withTenantRead, withTenantTransaction } from '@/lib/transaction';
import { apiError } from '@/lib/api/response';
import { getClientIp, getUserAgent, logAudit } from '@/lib/audit-logger';

const benefitSchema = z
  .object({
    name: z.string().trim().min(2, 'Nama benefit minimal 2 karakter.').max(120),
    benefit_type: z.enum(['member_discount', 'cashback', 'free_item']),
    target_scope: z.enum(['global', 'product', 'category']).default('global'),
    product_id: z.string().uuid().nullable().optional(),
    target_category: z.string().trim().max(80).nullable().optional(),
    value_type: z.enum(['percentage', 'fixed']).default('percentage'),
    benefit_value: z.number().finite().min(0, 'Nilai benefit tidak boleh negatif.').max(1_000_000_000).default(0),
    max_cashback_amount: z.number().finite().min(0, 'Batas maksimal cashback tidak boleh negatif.').max(1_000_000_000).nullable().optional(),
    min_purchase_amount: z.number().finite().min(0, 'Minimal belanja tidak boleh negatif.').max(1_000_000_000).default(0),
    free_product_id: z.string().uuid().nullable().optional(),
    free_qty: z.number().int().min(1, 'Jumlah item gratis minimal 1.').max(100).default(1),
    stamps_cost: z.number().int().min(0, 'Biaya stempel tidak boleh negatif.').max(100).default(0),
    is_active: z.boolean().default(true),
    starts_at: z.string().datetime({ offset: true }).nullable().optional(),
    expires_at: z.string().datetime({ offset: true }).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.benefit_type !== 'free_item' && data.benefit_value <= 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Nilai diskon / cashback harus lebih dari 0.',
        path: ['benefit_value'],
      });
    }
    if (
      data.benefit_type !== 'free_item' &&
      data.value_type === 'percentage' &&
      data.benefit_value > 100
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Persentase diskon / cashback maksimal 100%.',
        path: ['benefit_value'],
      });
    }
    if (data.benefit_type === 'free_item' && !data.free_product_id) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Pilih produk gratis untuk benefit item gratis.',
        path: ['free_product_id'],
      });
    }
    if (data.target_scope === 'product' && !data.product_id) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Pilih produk target untuk scope produk.',
        path: ['product_id'],
      });
    }
    if (data.target_scope === 'category' && !data.target_category?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Masukkan kategori target untuk scope kategori.',
        path: ['target_category'],
      });
    }
    if (data.starts_at && data.expires_at && new Date(data.expires_at).getTime() < new Date(data.starts_at).getTime()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Tanggal berakhir tidak boleh sebelum tanggal mulai.',
        path: ['expires_at'],
      });
    }
  });

/**
 * GET /api/loyalty/benefits
 * Lists member benefits for the active outlet (`?active_only=true` filters currently active rules for POS).
 */
export async function GET(req: NextRequest) {
  const { errorResponse, tenantContext } = requireAuth(req);
  if (errorResponse) return errorResponse;

  const forbidden = requireRole(req, POS_OPERATOR_ROLES);
  if (forbidden) return forbidden;

  const activeOnly = req.nextUrl.searchParams.get('active_only') === 'true';

  try {
    const items = await withTenantRead(tenantContext, async client => {
      const res = await client.query(
        `SELECT b.id,
                b.name,
                b.benefit_type,
                b.target_scope,
                b.product_id,
                p.name AS product_name,
                b.target_category,
                b.value_type,
                b.benefit_value::float AS benefit_value,
                b.max_cashback_amount::float AS max_cashback_amount,
                b.min_purchase_amount::float AS min_purchase_amount,
                b.free_product_id,
                fp.name AS free_product_name,
                b.free_qty,
                b.stamps_cost,
                b.is_active,
                b.starts_at,
                b.expires_at,
                b.created_at,
                b.updated_at
         FROM warung.member_benefits b
         LEFT JOIN warung.products p ON p.id = b.product_id
         LEFT JOIN warung.products fp ON fp.id = b.free_product_id
         ${activeOnly
           ? `WHERE b.is_active = true
              AND (b.starts_at IS NULL OR b.starts_at <= NOW())
              AND (b.expires_at IS NULL OR b.expires_at >= NOW())`
           : ''}
         ORDER BY b.is_active DESC, b.created_at DESC`
      );
      return res.rows;
    });

    return NextResponse.json({ items });
  } catch (err) {
    console.error('GET /api/loyalty/benefits error:', err);
    return apiError('internal_error', 'Gagal memuat daftar benefit member.', 500);
  }
}

/**
 * POST /api/loyalty/benefits
 * Creates a new member benefit rule (`member_discount`, `cashback`, or `free_item`).
 */
export async function POST(req: NextRequest) {
  const { errorResponse, userId, tenantContext } = requireAuth(req);
  if (errorResponse) return errorResponse;

  const forbidden = requireRole(req, MANAGEMENT_ROLES);
  if (forbidden) return forbidden;

  const rateLimited = enforceRateLimit(req, 'API_WRITE', '/api/loyalty/benefits');
  if (rateLimited) return rateLimited;

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return apiError('invalid_json', 'Format JSON tidak valid.', 400);
  }

  const parsed = benefitSchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiError(
      'validation_error',
      parsed.error.issues[0]?.message || 'Data benefit member tidak valid.',
      400
    );
  }

  const d = parsed.data;
  try {
    const created = await withTenantTransaction(tenantContext, async client => {
      if (d.target_scope === 'product' && d.product_id) {
        const check = await client.query('SELECT id FROM warung.products WHERE id = $1 LIMIT 1', [d.product_id]);
        if (check.rows.length === 0) return { error: 'Produk target tidak ditemukan.' as const };
      }
      if (d.benefit_type === 'free_item' && d.free_product_id) {
        const check = await client.query('SELECT id FROM warung.products WHERE id = $1 LIMIT 1', [d.free_product_id]);
        if (check.rows.length === 0) return { error: 'Produk item gratis tidak ditemukan.' as const };
      }

      const ins = await client.query(
        `INSERT INTO warung.member_benefits (
           name, benefit_type, target_scope, product_id, target_category,
           value_type, benefit_value, max_cashback_amount, min_purchase_amount,
           free_product_id, free_qty, stamps_cost, is_active, starts_at, expires_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
         RETURNING id, name, benefit_type, target_scope, product_id, target_category,
                   value_type, benefit_value::float AS benefit_value,
                   max_cashback_amount::float AS max_cashback_amount,
                   min_purchase_amount::float AS min_purchase_amount,
                   free_product_id, free_qty, stamps_cost, is_active, starts_at, expires_at, created_at, updated_at`,
        [
          d.name,
          d.benefit_type,
          d.target_scope,
          d.target_scope === 'product' ? d.product_id ?? null : null,
          d.target_scope === 'category' ? d.target_category?.trim() ?? null : null,
          d.value_type,
          d.benefit_type === 'free_item' ? 0 : d.benefit_value,
          d.benefit_type === 'cashback' ? d.max_cashback_amount ?? null : null,
          d.min_purchase_amount,
          d.benefit_type === 'free_item' ? d.free_product_id ?? null : null,
          d.benefit_type === 'free_item' ? d.free_qty : 1,
          d.benefit_type === 'free_item' ? d.stamps_cost : 0,
          d.is_active,
          d.starts_at ?? null,
          d.expires_at ?? null,
        ]
      );
      return { benefit: ins.rows[0] };
    });

    if ('error' in created) {
      return apiError('not_found', created.error || 'Data benefit tidak ditemukan.', 404);
    }

    void logAudit({
      tenant_id: tenantContext.tenantId,
      user_id: userId,
      action: 'member_benefit_create',
      resource_type: 'member_benefit',
      resource_id: String(created.benefit.id),
      ip_address: getClientIp(req),
      user_agent: getUserAgent(req),
      status: 'success',
      metadata: { name: d.name, benefit_type: d.benefit_type },
    });

    return NextResponse.json({ benefit: created.benefit }, { status: 201 });
  } catch (err) {
    console.error('POST /api/loyalty/benefits error:', err);
    return apiError('internal_error', 'Gagal menyimpan benefit member.', 500);
  }
}
