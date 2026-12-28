export const CATALOG_MONOGRAM_PALETTES = [
  'catalog-monogram-teal',
  'catalog-monogram-sky',
  'catalog-monogram-emerald',
  'catalog-monogram-amber',
  'catalog-monogram-rose',
  'catalog-monogram-violet',
  'catalog-monogram-indigo',
  'catalog-monogram-orange',
] as const;

export type CatalogMonogramTone = (typeof CATALOG_MONOGRAM_PALETTES)[number];

/**
 * Extracts a clean 2-letter uppercase monogram from a product name for fallback catalog cards.
 * Uses the first letter of the first two alphanumeric words, or the first two letters of one word.
 *
 * @param name - Product display name.
 * @returns 1–2 character uppercase monogram (defaults to `'PR'`).
 * @example
 * getProductMonogram('Es Kopi Susu'); // 'EK'
 * getProductMonogram('Indomie'); // 'IN'
 */
export function getProductMonogram(name: string | null | undefined): string {
  const cleaned = typeof name === 'string'
    ? name.replace(/[^\p{L}\p{N}\s]+/gu, ' ').trim()
    : '';
  if (!cleaned) return 'PR';

  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    const first = Array.from(parts[0])[0] ?? '';
    const second = Array.from(parts[1])[0] ?? '';
    return `${first}${second}`.toUpperCase();
  }

  return Array.from(parts[0]).slice(0, 2).join('').toUpperCase() || 'PR';
}

/**
 * Deterministically maps a product category (or product name fallback) to one of 8
 * accessible soft pastel palette CSS classes supporting both light and dark themes.
 *
 * @param seed - Category name or product name used as the hash input.
 * @returns CSS class name from `CATALOG_MONOGRAM_PALETTES`.
 * @example
 * getProductMonogramTone('Minuman'); // 'catalog-monogram-sky'
 */
export function getProductMonogramTone(seed: string | null | undefined): CatalogMonogramTone {
  const text = (typeof seed === 'string' ? seed : '').trim().toLowerCase();
  if (!text) return CATALOG_MONOGRAM_PALETTES[0];

  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const index = (hash >>> 0) % CATALOG_MONOGRAM_PALETTES.length;
  return CATALOG_MONOGRAM_PALETTES[index];
}
