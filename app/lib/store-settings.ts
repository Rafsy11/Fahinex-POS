import { db } from '@/lib/db';
import {
  DEFAULT_OUTLET_ID,
  DEFAULT_TENANT_ID,
  type TenantContext,
} from '@/lib/tenant';
import { withTenantRead, withTenantTransaction } from '@/lib/transaction';
import {
  DEFAULT_STORE_SETTINGS,
  normalizeStoreSettings,
  type PublicStoreBranding,
  type StoreSettings,
  type StoreSettingsPatch,
} from '@/lib/store-settings-types';

const SELECT_OUTLET_SETTINGS_SQL = `
  SELECT
    t.name AS tenant_name,
    o.name AS store_name,
    o.subtitle AS store_subtitle,
    o.address AS store_address,
    o.phone AS store_phone,
    o.qris_nmid,
    o.qris_image_data,
    o.receipt_footer,
    o.print_mode,
    o.receipt_paper_width,
    o.pos_layout_mode,
    o.auto_print_receipt,
    o.split_payment_enabled,
    o.transfer_payment_enabled,
    o.session_duration_hours,
    o.remember_me_enabled,
    o.onboarding_dismissed,
    o.tax_enabled,
    o.tax_label,
    o.tax_rate_pct::float AS tax_rate_pct,
    o.tax_inclusive,
    o.store_npwp,
    o.shift_closing_time,
    o.shift_early_close_threshold_minutes,
    o.shift_min_duration_minutes,
    o.idle_lock_minutes,
    o.updated_at::text AS updated_at
  FROM core.outlets o
  JOIN core.tenants t ON t.id = o.tenant_id
  WHERE o.id = $1
  LIMIT 1
`;

const SELECT_DEFAULT_OUTLET_SQL = `
  SELECT
    t.name AS tenant_name,
    o.name AS store_name,
    o.subtitle AS store_subtitle,
    o.address AS store_address,
    o.phone AS store_phone,
    o.qris_nmid,
    o.qris_image_data,
    o.receipt_footer,
    o.print_mode,
    o.receipt_paper_width,
    o.pos_layout_mode,
    o.auto_print_receipt,
    o.split_payment_enabled,
    o.transfer_payment_enabled,
    o.session_duration_hours,
    o.remember_me_enabled,
    o.onboarding_dismissed,
    o.tax_enabled,
    o.tax_label,
    o.tax_rate_pct::float AS tax_rate_pct,
    o.tax_inclusive,
    o.store_npwp,
    o.shift_closing_time,
    o.shift_early_close_threshold_minutes,
    o.shift_min_duration_minutes,
    o.idle_lock_minutes,
    o.updated_at::text AS updated_at
  FROM core.outlets o
  JOIN core.tenants t ON t.id = o.tenant_id
  WHERE o.is_default = true
  ORDER BY o.created_at ASC
  LIMIT 1
`;

const SELECT_LEGACY_STORE_SETTINGS_SQL = `
  SELECT
    store_name,
    store_subtitle,
    store_address,
    store_phone,
    qris_nmid,
    qris_image_data,
    receipt_footer,
    print_mode,
    receipt_paper_width,
    pos_layout_mode,
    auto_print_receipt,
    split_payment_enabled,
    transfer_payment_enabled,
    session_duration_hours,
    remember_me_enabled,
    onboarding_dismissed,
    tax_enabled,
    tax_label,
    tax_rate_pct::float AS tax_rate_pct,
    tax_inclusive,
    store_npwp,
    shift_closing_time,
    shift_early_close_threshold_minutes,
    shift_min_duration_minutes,
    idle_lock_minutes,
    updated_at::text AS updated_at
  FROM core.store_settings
  WHERE id = 1
  LIMIT 1
`;

const OUTLET_COLUMN_MAP: Record<Exclude<keyof StoreSettingsPatch, 'tenant_name'>, string> = {
  store_name: 'name',
  store_subtitle: 'subtitle',
  store_address: 'address',
  store_phone: 'phone',
  qris_nmid: 'qris_nmid',
  qris_image_data: 'qris_image_data',
  receipt_footer: 'receipt_footer',
  print_mode: 'print_mode',
  receipt_paper_width: 'receipt_paper_width',
  pos_layout_mode: 'pos_layout_mode',
  auto_print_receipt: 'auto_print_receipt',
  split_payment_enabled: 'split_payment_enabled',
  transfer_payment_enabled: 'transfer_payment_enabled',
  session_duration_hours: 'session_duration_hours',
  remember_me_enabled: 'remember_me_enabled',
  onboarding_dismissed: 'onboarding_dismissed',
  tax_enabled: 'tax_enabled',
  tax_label: 'tax_label',
  tax_rate_pct: 'tax_rate_pct',
  tax_inclusive: 'tax_inclusive',
  store_npwp: 'store_npwp',
  shift_closing_time: 'shift_closing_time',
  shift_early_close_threshold_minutes: 'shift_early_close_threshold_minutes',
  shift_min_duration_minutes: 'shift_min_duration_minutes',
  idle_lock_minutes: 'idle_lock_minutes',
};

/**
 * Loads store/outlet settings scoped to the active tenant & outlet under PostgreSQL RLS.
 *
 * @param ctx - Optional verified TenantContext (defaults to single-store default tenant/outlet).
 * @returns Normalized StoreSettings record.
 * @example
 * const settings = await getStoreSettings(tenantContext);
 */
export async function getStoreSettings(ctx?: TenantContext): Promise<StoreSettings> {
  const effectiveCtx: TenantContext = ctx ?? {
    tenantId: DEFAULT_TENANT_ID,
    outletId: DEFAULT_OUTLET_ID,
  };

  try {
    return await withTenantRead(effectiveCtx, async client => {
      const byOutlet = await client.query(SELECT_OUTLET_SETTINGS_SQL, [effectiveCtx.outletId]);
      if (byOutlet.rows.length > 0) {
        return normalizeStoreSettings(byOutlet.rows[0] as Partial<StoreSettings>);
      }

      const fallbackOutlet = await client.query(SELECT_DEFAULT_OUTLET_SQL);
      if (fallbackOutlet.rows.length > 0) {
        return normalizeStoreSettings(fallbackOutlet.rows[0] as Partial<StoreSettings>);
      }

      if (effectiveCtx.tenantId === DEFAULT_TENANT_ID) {
        const legacy = await client.query(SELECT_LEGACY_STORE_SETTINGS_SQL);
        if (legacy.rows.length > 0) {
          return normalizeStoreSettings(legacy.rows[0] as Partial<StoreSettings>);
        }
      }

      return { ...DEFAULT_STORE_SETTINGS };
    });
  } catch {
    return { ...DEFAULT_STORE_SETTINGS };
  }
}

/**
 * Loads minimal non-sensitive store branding for unauthenticated screens (e.g. Login).
 * Optionally resolves branding for a specific tenant slug.
 *
 * @param tenantSlug - Optional tenant slug from query/subdomain.
 * @returns Store name and subtitle only.
 * @example
 * const branding = await getPublicStoreBranding('toko-sejahtera');
 */
export async function getPublicStoreBranding(tenantSlug?: string | null): Promise<PublicStoreBranding> {
  try {
    const cleanSlug = tenantSlug?.trim().toLowerCase();
    if (cleanSlug) {
      const res = await db.query(
        `SELECT o.name AS store_name, o.subtitle AS store_subtitle, o.session_duration_hours, o.remember_me_enabled
         FROM core.outlets o
         JOIN core.tenants t ON t.id = o.tenant_id
         WHERE t.slug = $1 AND t.status IN ('active', 'trial') AND o.is_default = true
         LIMIT 1`,
        [cleanSlug]
      );
      if (res.rows.length > 0) {
        const normalized = normalizeStoreSettings(res.rows[0] as Partial<StoreSettings>);
        return {
          store_name: normalized.store_name,
          store_subtitle: normalized.store_subtitle,
          session_duration_hours: normalized.session_duration_hours,
          remember_me_enabled: normalized.remember_me_enabled,
        };
      }
    }

    // In explicit multi-tenant SaaS mode, avoid exposing the first/default tenant's store name
    // when `/login` is accessed without `?tenant=<slug>`.
    if (!cleanSlug && process.env.REQUIRE_EXPLICIT_TENANT_MEMBERSHIP === 'true') {
      return {
        store_name: 'Fahinex POS',
        store_subtitle: DEFAULT_STORE_SETTINGS.store_subtitle,
        session_duration_hours: DEFAULT_STORE_SETTINGS.session_duration_hours,
        remember_me_enabled: DEFAULT_STORE_SETTINGS.remember_me_enabled,
      };
    }

    const legacy = await db.query(SELECT_LEGACY_STORE_SETTINGS_SQL);
    if (legacy.rows.length > 0) {
      const normalized = normalizeStoreSettings(legacy.rows[0] as Partial<StoreSettings>);
      return {
        store_name: normalized.store_name,
        store_subtitle: normalized.store_subtitle,
        session_duration_hours: normalized.session_duration_hours,
        remember_me_enabled: normalized.remember_me_enabled,
      };
    }
  } catch {
    // Fall through to defaults
  }

  return {
    store_name: DEFAULT_STORE_SETTINGS.store_name,
    store_subtitle: DEFAULT_STORE_SETTINGS.store_subtitle,
    session_duration_hours: DEFAULT_STORE_SETTINGS.session_duration_hours,
    remember_me_enabled: DEFAULT_STORE_SETTINGS.remember_me_enabled,
  };
}

/**
 * Applies a validated partial update to the active tenant outlet settings inside an RLS transaction.
 * Mirrors updates to `core.store_settings` when modifying the single-store default outlet.
 *
 * @param patch - Sanitized StoreSettingsPatch from sanitizeStoreSettingsPatch.
 * @param ctx - Optional verified TenantContext.
 * @returns Updated StoreSettings record.
 * @example
 * const updated = await updateStoreSettings({ split_payment_enabled: true }, tenantContext);
 */
export async function updateStoreSettings(
  patch: StoreSettingsPatch,
  ctx?: TenantContext
): Promise<StoreSettings> {
  const effectiveCtx: TenantContext = ctx ?? {
    tenantId: DEFAULT_TENANT_ID,
    outletId: DEFAULT_OUTLET_ID,
  };

  const allEntries = Object.entries(patch) as [keyof StoreSettingsPatch, unknown][];
  if (allEntries.length === 0) {
    return getStoreSettings(effectiveCtx);
  }

  const tenantNamePatch = patch.tenant_name;
  const outletEntries = allEntries.filter(
    (entry): entry is [Exclude<keyof StoreSettingsPatch, 'tenant_name'>, unknown] =>
      entry[0] !== 'tenant_name'
  );

  return withTenantTransaction(effectiveCtx, async client => {
    let syncedTenantName: string | undefined;
    if (tenantNamePatch !== undefined) {
      const tRes = await client.query<{ name: string }>(
        `UPDATE core.tenants
         SET name = $1, updated_at = NOW()
         WHERE id = $2
         RETURNING name`,
        [tenantNamePatch, effectiveCtx.tenantId]
      );
      syncedTenantName = tRes.rows[0]?.name ?? tenantNamePatch;
    }

    if (outletEntries.length > 0) {
      const outletSetClauses = outletEntries.map(([col], idx) => `${OUTLET_COLUMN_MAP[col]} = $${idx + 1}`);
      const outletValues = outletEntries.map(([, val]) => val);
      outletValues.push(effectiveCtx.outletId);

      await client.query(
        `UPDATE core.outlets
         SET ${outletSetClauses.join(', ')}, updated_at = NOW()
         WHERE id = $${outletValues.length}`,
        outletValues
      );

      if (
        effectiveCtx.tenantId === DEFAULT_TENANT_ID &&
        effectiveCtx.outletId === DEFAULT_OUTLET_ID
      ) {
        await client.query('INSERT INTO core.store_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING');
        const legacySetClauses = outletEntries.map(([col], idx) => `${col} = $${idx + 1}`);
        const legacyValues = outletEntries.map(([, val]) => val);
        await client.query(
          `UPDATE core.store_settings
           SET ${legacySetClauses.join(', ')}, updated_at = NOW()
           WHERE id = 1`,
          legacyValues
        );
      }
    }

    const latest = await client.query(SELECT_OUTLET_SETTINGS_SQL, [effectiveCtx.outletId]);
    if (latest.rows.length > 0) {
      const row = latest.rows[0] as Partial<StoreSettings>;
      return normalizeStoreSettings({
        ...row,
        tenant_name: syncedTenantName ?? row.tenant_name,
      });
    }

    return normalizeStoreSettings({
      ...DEFAULT_STORE_SETTINGS,
      ...(syncedTenantName ? { tenant_name: syncedTenantName } : {}),
    });
  });
}
