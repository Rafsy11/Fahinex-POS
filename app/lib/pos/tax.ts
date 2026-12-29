/**
 * Pure optional transaction tax engine supporting non-PKP (disabled),
 * tax-inclusive (PPN included in shelf price), and tax-exclusive (added at checkout)
 * modes with guaranteed integer-rupiah reconciliation (`taxBaseAmount + taxAmount === grandTotal`).
 */

export const DEFAULT_TAX_LABEL = 'PPN';
export const DEFAULT_TAX_RATE_PCT = 11;
export const MIN_TAX_RATE_PCT = 0;
export const MAX_TAX_RATE_PCT = 50;
export const MAX_TAX_LABEL_LENGTH = 24;
export const MAX_STORE_NPWP_LENGTH = 32;

export const TAX_RATE_PRESETS = [
  { label: 'PPN', rate: 11, hint: 'PPN Umum 11%' },
  { label: 'PPN', rate: 12, hint: 'PPN 12%' },
  { label: 'PB1', rate: 10, hint: 'Pajak Resto PB1 10%' },
] as const;

export interface OrderTaxInput {
  netAfterDiscount: number;
  taxEnabled?: boolean;
  taxLabel?: string | null;
  taxRatePct?: number | null;
  taxInclusive?: boolean;
}

export interface OrderTaxResult {
  taxEnabled: boolean;
  taxLabel: string;
  taxRatePct: number;
  taxInclusive: boolean;
  taxBaseAmount: number;
  taxAmount: number;
  grandTotal: number;
}

/**
 * Normalizes a tax rate percentage into a finite value bounded to `[0, 50]` with 2 decimals.
 *
 * @param raw - Candidate percentage value from settings or database.
 * @returns Clamped percentage value, or `0` when non-finite.
 * @example
 * normalizeTaxRatePct(11.5); // 11.5
 */
export function normalizeTaxRatePct(raw: unknown): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return 0;
  const clamped = Math.min(MAX_TAX_RATE_PCT, Math.max(MIN_TAX_RATE_PCT, num));
  return Math.round(clamped * 100) / 100;
}

/**
 * Formats a concise human-readable tax rate string (e.g., `11%` or `10,5%`).
 *
 * @param ratePct - Percentage value (0–50).
 * @returns Formatted Indonesian percentage string.
 * @example
 * formatTaxRateLabel(11); // '11%'
 */
export function formatTaxRateLabel(ratePct: number): string {
  const normalized = normalizeTaxRatePct(ratePct);
  if (Number.isInteger(normalized)) return `${normalized}%`;
  return `${normalized.toLocaleString('id-ID', { maximumFractionDigits: 2 })}%`;
}

/**
 * Computes tax base (DPP), tax amount, and payable grand total from the post-discount order amount.
 * Guarantees zero rounding drift: `taxBaseAmount + taxAmount === grandTotal` in both modes.
 *
 * @param input - Post-discount order net amount and outlet tax settings.
 * @returns Deterministic tax breakdown suitable for checkout, receipts, and reports.
 * @example
 * calculateOrderTax({
 *   netAfterDiscount: 111000,
 *   taxEnabled: true,
 *   taxLabel: 'PPN',
 *   taxRatePct: 11,
 *   taxInclusive: true,
 * });
 * // { taxEnabled: true, taxLabel: 'PPN', taxRatePct: 11, taxInclusive: true, taxBaseAmount: 100000, taxAmount: 11000, grandTotal: 111000 }
 */
export function calculateOrderTax(input: OrderTaxInput): OrderTaxResult {
  const safeNet = Math.max(0, Math.round((Number(input.netAfterDiscount) || 0) * 100) / 100);
  const taxInclusive = input.taxInclusive !== false;
  const ratePct = normalizeTaxRatePct(input.taxRatePct);
  const cleanLabel = (input.taxLabel ?? '').trim().slice(0, MAX_TAX_LABEL_LENGTH) || DEFAULT_TAX_LABEL;

  if (!input.taxEnabled || ratePct <= 0 || safeNet <= 0) {
    return {
      taxEnabled: false,
      taxLabel: '',
      taxRatePct: 0,
      taxInclusive,
      taxBaseAmount: safeNet,
      taxAmount: 0,
      grandTotal: safeNet,
    };
  }

  if (taxInclusive) {
    const taxBaseAmount = Math.round(safeNet / (1 + ratePct / 100));
    const taxAmount = Math.max(0, Math.round((safeNet - taxBaseAmount) * 100) / 100);
    return {
      taxEnabled: true,
      taxLabel: cleanLabel,
      taxRatePct: ratePct,
      taxInclusive: true,
      taxBaseAmount,
      taxAmount,
      grandTotal: safeNet,
    };
  }

  const taxBaseAmount = safeNet;
  const taxAmount = Math.round((safeNet * ratePct) / 100);
  const grandTotal = Math.round((safeNet + taxAmount) * 100) / 100;
  return {
    taxEnabled: true,
    taxLabel: cleanLabel,
    taxRatePct: ratePct,
    taxInclusive: false,
    taxBaseAmount,
    taxAmount,
    grandTotal,
  };
}
