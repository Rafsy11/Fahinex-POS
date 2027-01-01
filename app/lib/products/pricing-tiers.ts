import { z } from 'zod';
import type { PoolClient } from 'pg';

export const MAX_PRICING_TIERS = 50;
export const MAX_TIER_NAME_LENGTH = 50;

export const pricingTierInputSchema = z
  .object({
    min_qty: z
      .number({ message: 'Minimum grosir harus berupa angka.' })
      .int('Minimum grosir harus bilangan bulat.')
      .min(2, 'Minimum grosir minimal 2 unit.')
      .max(1_000_000, 'Minimum grosir terlalu besar.'),
    tier_price: z
      .number({ message: 'Harga grosir harus berupa angka.' })
      .finite('Harga grosir tidak valid.')
      .positive('Harga grosir harus lebih dari Rp 0.')
      .max(1_000_000_000, 'Harga grosir terlalu besar.'),
    name: z
      .string()
      .trim()
      .min(1, 'Nama skema grosir wajib diisi.')
      .max(MAX_TIER_NAME_LENGTH, `Nama skema grosir maksimal ${MAX_TIER_NAME_LENGTH} karakter.`),
    starts_at: z.string().datetime({ offset: true }).nullable().optional(),
    expires_at: z.string().datetime({ offset: true }).nullable().optional(),
  })
  .refine(
    t => {
      if (!t.starts_at || !t.expires_at) return true;
      return new Date(t.expires_at).getTime() >= new Date(t.starts_at).getTime();
    },
    { message: 'Tanggal berakhir harga grosir tidak boleh sebelum tanggal mulai.' }
  );

export type NormalizedPricingTierInput = {
  min_qty: number;
  tier_price: number;
  name: string;
  starts_at: string | null;
  expires_at: string | null;
};

/**
 * Validates a list of wholesale pricing tiers, enforcing integer `min_qty >= 2`,
 * uniqueness of `min_qty`, `tier_price > 0`, `name <= 50` chars, and valid date ranges.
 *
 * @param raw - Unknown array from API request body.
 * @returns Validated normalized list or localized error message.
 * @example
 * validatePricingTiersArray([{ min_qty: 12, tier_price: 2500, name: 'Grosir Lusin' }]);
 */
export function validatePricingTiersArray(
  raw: unknown
): { ok: true; tiers: NormalizedPricingTierInput[] } | { ok: false; error: string } {
  if (!Array.isArray(raw) || raw.length > MAX_PRICING_TIERS) {
    return {
      ok: false,
      error: `Format harga grosir tidak valid. Harus berupa array (maks. ${MAX_PRICING_TIERS}).`,
    };
  }

  const normalized: NormalizedPricingTierInput[] = [];
  const seenMinQty = new Set<number>();

  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: `Baris harga grosir #${i + 1} tidak valid.` };
    }
    const obj = item as Record<string, unknown>;
    const parsedMinQty = Number(obj.min_qty);
    const parsedPrice = Number(obj.tier_price);
    const name = typeof obj.name === 'string' ? obj.name.trim() : '';
    const rawStarts =
      obj.starts_at === '' || obj.starts_at === undefined ? null : obj.starts_at;
    const rawExpires =
      obj.expires_at === '' || obj.expires_at === undefined ? null : obj.expires_at;

    const toIsoOrInvalid = (v: unknown): string | null | '__INVALID__' => {
      if (v === null || v === undefined || v === '') return null;
      if (typeof v !== 'string') return '__INVALID__';
      const d = new Date(v);
      return Number.isNaN(d.getTime()) ? '__INVALID__' : d.toISOString();
    };

    const startsAt = toIsoOrInvalid(rawStarts);
    const expiresAt = toIsoOrInvalid(rawExpires);

    if (startsAt === '__INVALID__') {
      return { ok: false, error: `Tanggal mulai harga grosir #${i + 1} tidak valid.` };
    }
    if (expiresAt === '__INVALID__') {
      return { ok: false, error: `Tanggal berakhir harga grosir #${i + 1} tidak valid.` };
    }
    if (!Number.isInteger(parsedMinQty) || parsedMinQty < 2) {
      return {
        ok: false,
        error: `Minimum grosir baris #${i + 1} harus bilangan bulat minimal 2.`,
      };
    }
    if (seenMinQty.has(parsedMinQty)) {
      return {
        ok: false,
        error: `Duplikat jumlah minimum grosir (${parsedMinQty}). Gunakan nilai unik per tingkat.`,
      };
    }
    seenMinQty.add(parsedMinQty);

    if (!Number.isFinite(parsedPrice) || parsedPrice <= 0) {
      return {
        ok: false,
        error: `Harga grosir baris #${i + 1} harus lebih besar dari Rp 0.`,
      };
    }
    if (!name || name.length > MAX_TIER_NAME_LENGTH) {
      return {
        ok: false,
        error: `Nama skema grosir baris #${i + 1} wajib diisi (maks. ${MAX_TIER_NAME_LENGTH} karakter).`,
      };
    }
    if (startsAt && expiresAt && new Date(expiresAt).getTime() < new Date(startsAt).getTime()) {
      return {
        ok: false,
        error: `Tanggal berakhir harga grosir baris #${i + 1} tidak boleh sebelum tanggal mulai.`,
      };
    }

    normalized.push({
      min_qty: parsedMinQty,
      tier_price: Math.round(parsedPrice * 100) / 100,
      name,
      starts_at: startsAt,
      expires_at: expiresAt,
    });
  }

  return { ok: true, tiers: normalized };
}

/**
 * Replaces all wholesale pricing tiers for a product inside an active tenant transaction.
 *
 * @param client - Active PostgreSQL transaction client.
 * @param productId - Target product UUID.
 * @param tiers - Validated normalized tier array.
 */
export async function replaceProductPricingTiers(
  client: PoolClient,
  productId: string,
  tiers: readonly NormalizedPricingTierInput[]
): Promise<void> {
  await client.query('DELETE FROM warung.product_pricing_tiers WHERE product_id = $1', [productId]);

  if (tiers.length === 0) return;

  await client.query(
    `INSERT INTO warung.product_pricing_tiers (product_id, min_qty, tier_price, name, starts_at, expires_at)
     SELECT $1,
            unnest($2::numeric[]),
            unnest($3::numeric[]),
            unnest($4::text[]),
            unnest($5::timestamptz[]),
            unnest($6::timestamptz[])`,
    [
      productId,
      tiers.map(t => t.min_qty),
      tiers.map(t => t.tier_price),
      tiers.map(t => t.name),
      tiers.map(t => t.starts_at),
      tiers.map(t => t.expires_at),
    ]
  );
}
