import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireAuth, requireRole } from '@/lib/rbac';
import { withTenantTransaction } from '@/lib/transaction';
import { apiError, parseUuidParam } from '@/lib/api/response';
import { updateOutletSchema, validateRequest } from '@/lib/validation';
import { logAudit, getClientIp, getUserAgent } from '@/lib/audit-logger';
import { getPlanLimits } from '@/lib/saas/plans';

const OUTLET_RETURNING_FIELDS = `
  id,
  tenant_id,
  name,
  subtitle,
  address,
  phone,
  print_mode,
  receipt_paper_width,
  auto_print_receipt,
  split_payment_enabled,
  transfer_payment_enabled,
  is_default,
  is_active,
  created_at,
  updated_at
`;

/**
 * Updates metadata, active state, or main-branch designation (`is_default`) of an existing outlet.
 */
export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { errorResponse, userId, tenantContext } = requireAuth(req);
  if (errorResponse) return errorResponse;
  const roleError = requireRole(req, ['owner']);
  if (roleError) return roleError;

  const { id } = await context.params;
  const outletId = parseUuidParam(id);
  if (!outletId) {
    return apiError('invalid_id', 'ID cabang tidak valid.', 400);
  }

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return apiError('invalid_json', 'Format permintaan tidak valid.', 400);
  }

  const validation = validateRequest(updateOutletSchema, rawBody);
  if (!validation.success) {
    return apiError('validation_error', validation.error, 400);
  }

  const patch = validation.data;

  try {
    const outcome = await withTenantTransaction(tenantContext, async client => {
      const existingRes = await client.query<{ id: string; is_default: boolean; is_active: boolean }>(
        'SELECT id, is_default, is_active FROM core.outlets WHERE id = $1 FOR UPDATE',
        [outletId]
      );
      const existing = existingRes.rows[0];
      if (!existing) {
        return { kind: 'not_found' as const };
      }

      if (existing.is_default && patch.is_active === false) {
        return { kind: 'cannot_deactivate_default' as const };
      }

      if (existing.is_default && patch.is_default === false) {
        return { kind: 'cannot_unset_default' as const };
      }

      const promotingToDefault = patch.is_default === true && !existing.is_default;
      const effectiveNextActive =
        patch.is_active !== undefined ? patch.is_active : existing.is_active;
      if (promotingToDefault && !effectiveNextActive) {
        return { kind: 'cannot_set_inactive_default' as const };
      }

      if (!existing.is_active && patch.is_active === true) {
        const tenantRes = await client.query<{ plan_tier: string }>(
          'SELECT plan_tier FROM core.tenants WHERE id = $1 FOR UPDATE',
          [tenantContext.tenantId]
        );
        const planTier = tenantRes.rows[0]?.plan_tier ?? 'starter';
        const limits = getPlanLimits(planTier);
        const countRes = await client.query<{ cnt: number }>(
          'SELECT COUNT(*)::int AS cnt FROM core.outlets WHERE tenant_id = $1 AND is_active = true',
          [tenantContext.tenantId]
        );
        const activeCount = Number(countRes.rows[0]?.cnt ?? 0);
        if (activeCount >= limits.maxOutlets) {
          return {
            kind: 'quota_exceeded' as const,
            planTier,
            planLabel: limits.label,
            currentCount: activeCount,
            maxAllowed: limits.maxOutlets,
          };
        }
      }

      if (promotingToDefault) {
        await client.query(
          `UPDATE core.outlets
           SET is_default = false, updated_at = NOW()
           WHERE tenant_id = $1 AND is_default = true AND id <> $2`,
          [tenantContext.tenantId, outletId]
        );
      }

      const sets: string[] = ['updated_at = NOW()'];
      const vals: unknown[] = [];

      if (patch.name !== undefined) {
        vals.push(patch.name);
        sets.push(`name = $${vals.length}`);
      }
      if (patch.subtitle !== undefined) {
        vals.push(patch.subtitle);
        sets.push(`subtitle = $${vals.length}`);
      }
      if (patch.address !== undefined) {
        vals.push(patch.address);
        sets.push(`address = $${vals.length}`);
      }
      if (patch.phone !== undefined) {
        vals.push(patch.phone);
        sets.push(`phone = $${vals.length}`);
      }
      if (patch.is_active !== undefined) {
        vals.push(patch.is_active);
        sets.push(`is_active = $${vals.length}`);
      }
      if (promotingToDefault) {
        sets.push('is_default = true');
      }

      vals.push(outletId);
      const updated = await client.query(
        `UPDATE core.outlets
         SET ${sets.join(', ')}
         WHERE id = $${vals.length}
         RETURNING ${OUTLET_RETURNING_FIELDS}`,
        vals
      );

      return { kind: 'updated' as const, outlet: updated.rows[0], promoted: promotingToDefault };
    });

    if (outcome.kind === 'not_found') {
      return apiError('not_found', 'Cabang tidak ditemukan.', 404);
    }
    if (outcome.kind === 'cannot_deactivate_default') {
      return apiError(
        'cannot_deactivate_default_outlet',
        'Cabang utama tidak dapat dinonaktifkan.',
        400
      );
    }
    if (outcome.kind === 'cannot_unset_default') {
      return apiError(
        'cannot_unset_default_outlet',
        'Pilih cabang lain sebagai cabang utama untuk mengganti cabang utama saat ini.',
        400
      );
    }
    if (outcome.kind === 'cannot_set_inactive_default') {
      return apiError(
        'cannot_set_inactive_outlet_default',
        'Cabang nonaktif tidak dapat dijadikan cabang utama. Aktifkan cabang terlebih dahulu.',
        409
      );
    }
    if (outcome.kind === 'quota_exceeded') {
      return apiError(
        'plan_limit_reached',
        `Batas cabang paket ${outcome.planLabel} (${outcome.maxAllowed} cabang) telah tercapai. Upgrade paket untuk mengaktifkan cabang.`,
        403,
        {
          resource: 'outlets',
          plan_tier: outcome.planTier,
          current: outcome.currentCount,
          max: outcome.maxAllowed,
        }
      );
    }

    void logAudit({
      tenant_id: tenantContext.tenantId,
      user_id: userId,
      action: outcome.promoted ? 'outlet_set_default' : 'outlet_update',
      resource_type: 'outlet',
      resource_id: outletId,
      ip_address: getClientIp(req),
      user_agent: getUserAgent(req),
      status: 'success',
      metadata: { fields: Object.keys(patch) },
    });

    return NextResponse.json({ outlet: outcome.outlet });
  } catch (err) {
    console.error('PATCH /api/outlets/[id] error:', err instanceof Error ? err.message : err);
    return apiError('internal_error', 'Gagal memperbarui cabang.', 500);
  }
}

const OUTLET_DELETE_TABLES_ORDERED: readonly string[] = [
  'warung.sale_item_batch_allocations',
  'warung.sale_items',
  'warung.stock_opname_items',
  'warung.cashier_cash_movements',
  'warung.loyalty_stamp_ledger',
  'warung.loyalty_cashback_ledger',
  'warung.debt_ledger',
  'warung.consignment_ledger',
  'warung.stock_movements',
  'warung.product_price_history',
  'warung.product_pricing_tiers',
  'warung.product_conversion_map',
  'warung.product_batches',
  'warung.member_benefits',
  'warung.sales',
  'warung.cashier_sessions',
  'warung.discounts',
  'warung.customers',
  'warung.operational_expenses',
  'warung.owner_notifications',
  'warung.stock_opname_sessions',
  'warung.products',
];

/**
 * Permanently deletes a non-default, non-active outlet branch inside the owner's tenant
 * after explicit name confirmation and safety checks (no open shifts or assigned staff).
 */
export async function DELETE(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { errorResponse, userId, tenantContext } = requireAuth(req);
  if (errorResponse) return errorResponse;
  const roleError = requireRole(req, ['owner']);
  if (roleError) return roleError;

  const { id } = await context.params;
  const outletId = parseUuidParam(id);
  if (!outletId) {
    return apiError('invalid_id', 'ID cabang tidak valid.', 400);
  }

  let body: unknown = null;
  try {
    body = await req.json();
  } catch {
    return apiError('invalid_json', 'Format konfirmasi penghapusan tidak valid.', 400);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return apiError('invalid_json', 'Format konfirmasi penghapusan tidak valid.', 400);
  }
  const rawConfirmName = (body as { confirmName?: unknown }).confirmName;
  const confirmName = typeof rawConfirmName === 'string' ? rawConfirmName.trim() : '';

  if (outletId === tenantContext.outletId) {
    return apiError(
      'cannot_delete_active_outlet',
      'Pindah ke cabang lain terlebih dahulu sebelum menghapus cabang yang sedang aktif.',
      409
    );
  }

  const client = await db.connect();
  let inTx = false;
  try {
    await client.query('BEGIN');
    inTx = true;

    const existingRes = await client.query<{ id: string; name: string; is_default: boolean }>(
      `SELECT id, name, is_default
       FROM core.outlets
       WHERE id = $1 AND tenant_id = $2
       FOR UPDATE`,
      [outletId, tenantContext.tenantId]
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      await client.query('ROLLBACK');
      inTx = false;
      return apiError('not_found', 'Cabang tidak ditemukan.', 404);
    }

    if (existing.is_default) {
      await client.query('ROLLBACK');
      inTx = false;
      return apiError(
        'cannot_delete_default_outlet',
        'Cabang utama tidak dapat dihapus. Jadikan cabang lain sebagai cabang utama terlebih dahulu.',
        400
      );
    }

    if (!confirmName || confirmName.toLowerCase() !== existing.name.trim().toLowerCase()) {
      await client.query('ROLLBACK');
      inTx = false;
      return apiError(
        'confirmation_mismatch',
        `Ketik nama cabang "${existing.name}" secara tepat untuk mengonfirmasi penghapusan.`,
        400
      );
    }

    const openShiftRes = await client.query(
      `SELECT 1 FROM warung.cashier_sessions
       WHERE tenant_id = $1 AND outlet_id = $2 AND status = 'open'
       LIMIT 1`,
      [tenantContext.tenantId, outletId]
    );
    if (openShiftRes.rows.length > 0) {
      await client.query('ROLLBACK');
      inTx = false;
      return apiError(
        'open_shift_exists',
        'Cabang ini masih memiliki shift kasir terbuka. Tutup shift terlebih dahulu.',
        409
      );
    }

    const staffRes = await client.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt
       FROM core.tenant_memberships
       WHERE tenant_id = $1 AND outlet_id = $2 AND role <> 'owner' AND is_active = true`,
      [tenantContext.tenantId, outletId]
    );
    if (Number(staffRes.rows[0]?.cnt ?? 0) > 0) {
      await client.query('ROLLBACK');
      inTx = false;
      return apiError(
        'outlet_has_assigned_staff',
        'Cabang ini masih memiliki karyawan tertugaskan. Pindahkan atau hapus karyawan terlebih dahulu.',
        409
      );
    }

    for (const table of OUTLET_DELETE_TABLES_ORDERED) {
      await client.query(
        `DELETE FROM ${table} WHERE tenant_id = $1 AND outlet_id = $2`,
        [tenantContext.tenantId, outletId]
      );
    }

    await client.query(
      'DELETE FROM core.desktop_auth_grants WHERE tenant_id = $1 AND outlet_id = $2',
      [tenantContext.tenantId, outletId]
    );
    await client.query(
      'DELETE FROM core.sessions WHERE tenant_id = $1 AND outlet_id = $2',
      [tenantContext.tenantId, outletId]
    );
    await client.query(
      `DELETE FROM core.tenant_memberships
       WHERE tenant_id = $1 AND outlet_id = $2 AND is_active = false AND role <> 'owner'`,
      [tenantContext.tenantId, outletId]
    );
    await client.query(
      `UPDATE core.tenant_memberships
       SET outlet_id = NULL
       WHERE tenant_id = $1 AND outlet_id = $2 AND role = 'owner'`,
      [tenantContext.tenantId, outletId]
    );
    await client.query(
      'DELETE FROM core.outlets WHERE id = $1 AND tenant_id = $2',
      [outletId, tenantContext.tenantId]
    );

    await client.query('COMMIT');
    inTx = false;

    void logAudit({
      tenant_id: tenantContext.tenantId,
      user_id: userId,
      action: 'outlet_delete',
      resource_type: 'outlet',
      resource_id: outletId,
      ip_address: getClientIp(req),
      user_agent: getUserAgent(req),
      status: 'success',
      metadata: { outlet_name: existing.name },
    });

    return NextResponse.json({ ok: true, deleted_id: outletId, deleted_name: existing.name });
  } catch (err) {
    if (inTx) await client.query('ROLLBACK').catch(() => {});
    console.error('DELETE /api/outlets/[id] error:', err instanceof Error ? err.message : err);
    return apiError('internal_error', 'Gagal menghapus cabang.', 500);
  } finally {
    client.release();
  }
}
