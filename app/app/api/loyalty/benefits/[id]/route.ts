import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { MANAGEMENT_ROLES, requireAuth, requireRole } from '@/lib/rbac';
import { enforceRateLimit } from '@/lib/rate-limiter';
import { withTenantTransaction } from '@/lib/transaction';
import { apiError, parseUuidParam } from '@/lib/api/response';
import { getClientIp, getUserAgent, logAudit } from '@/lib/audit-logger';

const patchBenefitSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  benefit_type: z.enum(['member_discount', 'cashback', 'free_item']).optional(),
  target_scope: z.enum(['global', 'product', 'category']).optional(),
  product_id: z.string().uuid().nullable().optional(),
  target_category: z.string().trim().max(80).nullable().optional(),
  value_type: z.enum(['percentage', 'fixed']).optional(),
  benefit_value: z.number().finite().min(0).max(1_000_000_000).optional(),
  max_cashback_amount: z.number().finite().min(0).max(1_000_000_000).nullable().optional(),
  min_purchase_amount: z.number().finite().min(0).max(1_000_000_000).optional(),
  free_product_id: z.string().uuid().nullable().optional(),
  free_qty: z.number().int().min(1).max(100).optional(),
  stamps_cost: z.number().int().min(0).max(100).optional(),
  is_active: z.boolean().optional(),
  starts_at: z.string().datetime({ offset: true }).nullable().optional(),
  expires_at: z.string().datetime({ offset: true }).nullable().optional(),
});

/**
 * PATCH /api/loyalty/benefits/[id]
 * Updates an existing member benefit rule (`MANAGEMENT_ROLES`).
 */
export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { errorResponse, userId, tenantContext } = requireAuth(req);
  if (errorResponse) return errorResponse;

  const forbidden = requireRole(req, MANAGEMENT_ROLES);
  if (forbidden) return forbidden;

  const rateLimited = enforceRateLimit(req, 'API_WRITE', '/api/loyalty/benefits/[id]');
  if (rateLimited) return rateLimited;

  const { id: rawId } = await context.params;
  const benefitId = parseUuidParam(rawId);
  if (!benefitId) return apiError('invalid_uuid', 'ID benefit member tidak valid.', 400);

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return apiError('invalid_json', 'Format JSON tidak valid.', 400);
  }

  const parsed = patchBenefitSchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiError('validation_error', parsed.error.issues[0]?.message || 'Perubahan benefit tidak valid.', 400);
  }

  const p = parsed.data;
  const entries = Object.entries(p).filter(([, v]) => v !== undefined);
  if (entries.length === 0) {
    return apiError('validation_error', 'Minimal satu field perubahan wajib dikirim.', 400);
  }

  try {
    const result = await withTenantTransaction(tenantContext, async client => {
      const existing = await client.query<{
        id: string;
        benefit_type: string;
        value_type: string;
        benefit_value: number;
        starts_at: string | Date | null;
        expires_at: string | Date | null;
      }>(
        `SELECT id, benefit_type, value_type, benefit_value::float AS benefit_value, starts_at, expires_at
         FROM warung.member_benefits
         WHERE id = $1
         FOR UPDATE`,
        [benefitId]
      );
      if (existing.rows.length === 0) return { kind: 'not_found' as const };

      const cur = existing.rows[0];
      const nextStarts = p.starts_at !== undefined ? p.starts_at : cur.starts_at;
      const nextExpires = p.expires_at !== undefined ? p.expires_at : cur.expires_at;
      if (nextStarts && nextExpires && new Date(nextExpires).getTime() < new Date(nextStarts).getTime()) {
        return { kind: 'invalid' as const, message: 'Tanggal berakhir tidak boleh sebelum tanggal mulai.' };
      }
      const nextType = p.benefit_type ?? cur.benefit_type;
      const nextValType = p.value_type ?? cur.value_type;
      const nextVal = p.benefit_value ?? cur.benefit_value;
      if (nextType !== 'free_item' && nextValType === 'percentage' && nextVal > 100) {
        return { kind: 'invalid' as const, message: 'Persentase diskon/cashback maksimal 100%.' };
      }

      const sets = ['updated_at = now()'];
      const vals: unknown[] = [];
      for (const [k, v] of entries) {
        vals.push(v);
        sets.push(`${k} = $${vals.length}`);
      }
      vals.push(benefitId);

      const upd = await client.query(
        `UPDATE warung.member_benefits
         SET ${sets.join(', ')}
         WHERE id = $${vals.length}
         RETURNING id, name, benefit_type, target_scope, product_id, target_category,
                   value_type, benefit_value::float AS benefit_value,
                   max_cashback_amount::float AS max_cashback_amount,
                   min_purchase_amount::float AS min_purchase_amount,
                   free_product_id, free_qty, stamps_cost, is_active, starts_at, expires_at, created_at, updated_at`,
        vals
      );
      return { kind: 'ok' as const, benefit: upd.rows[0] };
    });

    if (result.kind === 'not_found') return apiError('not_found', 'Benefit member tidak ditemukan.', 404);
    if (result.kind === 'invalid') return apiError('validation_error', result.message, 400);

    void logAudit({
      tenant_id: tenantContext.tenantId,
      user_id: userId,
      action: 'member_benefit_update',
      resource_type: 'member_benefit',
      resource_id: benefitId,
      ip_address: getClientIp(req),
      user_agent: getUserAgent(req),
      status: 'success',
      metadata: { updated_fields: entries.map(([k]) => k) },
    });

    return NextResponse.json({ benefit: result.benefit });
  } catch (err) {
    console.error('PATCH /api/loyalty/benefits/[id] error:', err);
    return apiError('internal_error', 'Gagal memperbarui benefit member.', 500);
  }
}

/**
 * DELETE /api/loyalty/benefits/[id]
 * Removes a member benefit rule (`MANAGEMENT_ROLES`).
 */
export async function DELETE(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { errorResponse, userId, tenantContext } = requireAuth(req);
  if (errorResponse) return errorResponse;

  const forbidden = requireRole(req, MANAGEMENT_ROLES);
  if (forbidden) return forbidden;

  const { id: rawId } = await context.params;
  const benefitId = parseUuidParam(rawId);
  if (!benefitId) return apiError('invalid_uuid', 'ID benefit member tidak valid.', 400);

  try {
    const deleted = await withTenantTransaction(tenantContext, async client => {
      const res = await client.query<{ id: string; name: string }>(
        'DELETE FROM warung.member_benefits WHERE id = $1 RETURNING id, name',
        [benefitId]
      );
      return res.rows[0] ?? null;
    });
    if (!deleted) return apiError('not_found', 'Benefit member tidak ditemukan.', 404);

    void logAudit({
      tenant_id: tenantContext.tenantId,
      user_id: userId,
      action: 'member_benefit_delete',
      resource_type: 'member_benefit',
      resource_id: benefitId,
      ip_address: getClientIp(req),
      user_agent: getUserAgent(req),
      status: 'success',
      metadata: { name: deleted.name },
    });

    return NextResponse.json({ ok: true, deleted_id: benefitId });
  } catch (err) {
    console.error('DELETE /api/loyalty/benefits/[id] error:', err);
    return apiError('internal_error', 'Gagal menghapus benefit member.', 500);
  }
}
