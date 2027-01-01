const CONTROL_CHARS_RE = /[\x00-\x1F\x7F]/g;
const MIN_DOUBLED_BARCODE_LENGTH = 12;
const VALID_BARCODE_BODY_RE = /^[A-Za-z0-9._-]+$/;
const CURRENCY_PREFIX_RE = /^\s*rp\.?\s*/i;
const QUALITATIVE_CHAR_RE = /[^0-9.,\s]/;
const DECIMAL_OR_SEP_RE = /[.,]/;

export const PRODUCT_CATEGORY_MAX_LENGTH = 50;

export const DEFAULT_PRODUCT_CATEGORIES = [
  'Umum',
  'Makanan',
  'Minuman',
  'Sembako',
  'Snack',
  'Bumbu Dapur',
  'Kebersihan',
  'Kebutuhan Rumah',
  'Kesehatan',
  'Rokok',
  'ATK',
  'Lainnya',
] as const;

export interface NumericSanitizeResult {
  digits: string;
  hadQualitativeChars: boolean;
  hadNegativeSign: boolean;
  hadDecimalSeparator: boolean;
  warning: string | null;
}

export interface NumericValidationResult {
  valid: boolean;
  value: number | null;
  hadNegativeSign: boolean;
  hadQualitativeChars: boolean;
  warning: string | null;
}

/**
 * Strips ASCII control characters and outer whitespace from barcode inputs.
 *
 * @param raw - Raw barcode string from keyboard or scanner.
 * @returns Cleaned barcode string.
 * @example
 * normalizeBarcodeInput('  899000100001\r\n'); // '899000100001'
 */
export function normalizeBarcodeInput(raw: string): string {
  if (!raw) return '';
  return raw.replace(CONTROL_CHARS_RE, '').trim();
}

/**
 * Detects an accidental doubled barcode scan where the exact same barcode string
 * was concatenated twice in a single input (e.g. `899000100001899000100001`).
 *
 * @param rawBarcode - Current barcode input value.
 * @returns The single deduplicated barcode if a doubled scan is detected, otherwise `null`.
 * @example
 * detectDoubledBarcodeScan('899000100001899000100001'); // '899000100001'
 */
export function detectDoubledBarcodeScan(rawBarcode: string): string | null {
  const cleaned = normalizeBarcodeInput(rawBarcode);
  if (cleaned.length < MIN_DOUBLED_BARCODE_LENGTH || cleaned.length % 2 !== 0) {
    return null;
  }
  const half = cleaned.length / 2;
  const firstHalf = cleaned.slice(0, half);
  const secondHalf = cleaned.slice(half);
  if (firstHalf !== secondHalf) return null;
  if (!VALID_BARCODE_BODY_RE.test(firstHalf)) return null;
  // Avoid false positives on trivial repeated single-digit placeholders like "000000000000".
  if (new Set(firstHalf).size < 2) return null;
  return firstHalf;
}

/**
 * Checks whether a barcode already exists in the given product list using
 * case-insensitive trimmed matching, optionally excluding the product being edited.
 *
 * @param rawBarcode - Candidate barcode string.
 * @param products - Product list to check against.
 * @param excludeProductId - Optional product ID to ignore during edit flows.
 * @returns Conflicting product record or `null` when unique.
 * @example
 * findDuplicateBarcodeProduct(' 899001 ', products, editingId);
 */
export function findDuplicateBarcodeProduct<
  T extends { id: string; barcode?: string | null; name: string },
>(
  rawBarcode: string,
  products: readonly T[],
  excludeProductId?: string | null
): T | null {
  const needle = normalizeBarcodeInput(rawBarcode).toLowerCase();
  if (!needle) return null;
  return (
    products.find(product => {
      if (excludeProductId && product.id === excludeProductId) return false;
      const existing = normalizeBarcodeInput(product.barcode ?? '').toLowerCase();
      return existing.length > 0 && existing === needle;
    }) ?? null
  );
}

/**
 * Validates raw text entered into a numeric field without silently concatenating digits
 * around minus signs, decimals, or letters (e.g. `5` + `-3` must NOT become `53`).
 *
 * @param raw - Raw text entered or pasted by the user.
 * @param options - Context (`kind`, `allowDecimal`, `min`, `max`, `label`, `previousValue`).
 * @returns Extracted digit string (or `previousValue` when rejected), flags, and localized warning.
 * @example
 * sanitizeNumericFieldInput('-3', { kind: 'quantity' });
 * // { digits: '', hadNegativeSign: true, hadQualitativeChars: false, hadDecimalSeparator: false, warning: 'Nilai tidak boleh negatif...' }
 */
export function sanitizeNumericFieldInput(
  raw: string,
  options?: { kind?: 'currency' | 'quantity'; allowDecimal?: boolean; previousValue?: string }
): NumericSanitizeResult {
  const kind = options?.kind ?? 'currency';
  const allowDecimal = Boolean(options?.allowDecimal);
  const withoutCurrency = kind === 'currency' ? raw.replace(CURRENCY_PREFIX_RE, '') : raw;

  // Reject minus sign explicitly instead of silently stripping it into a positive concatenation
  const hadNegativeSign = /[\u2212-]/.test(withoutCurrency);
  if (hadNegativeSign) {
    return {
      digits: options?.previousValue ?? '',
      hadQualitativeChars: false,
      hadNegativeSign: true,
      hadDecimalSeparator: false,
      warning: 'Nilai tidak boleh negatif (minus). Masukkan angka 0 atau positif.',
    };
  }

  // Flag decimal/comma separators on integer fields (e.g. Batas Min Stok, Minim Grosir, Qty)
  const hasDecimalSep =
    kind === 'quantity' && !allowDecimal && DECIMAL_OR_SEP_RE.test(withoutCurrency);
  if (hasDecimalSep) {
    return {
      digits: options?.previousValue ?? '',
      hadQualitativeChars: false,
      hadNegativeSign: false,
      hadDecimalSeparator: true,
      warning: 'Masukkan angka bulat tanpa tanda desimal atau koma.',
    };
  }

  const hadQualitativeChars = QUALITATIVE_CHAR_RE.test(withoutCurrency);
  if (hadQualitativeChars) {
    const warning =
      kind === 'currency'
        ? 'Masukkan nominal dalam angka saja (contoh: 5000). Huruf atau teks tidak diterima.'
        : 'Masukkan jumlah dalam angka saja (contoh: 10). Huruf atau teks tidak diterima.';
    return {
      digits: options?.previousValue ?? '',
      hadQualitativeChars: true,
      hadNegativeSign: false,
      hadDecimalSeparator: false,
      warning,
    };
  }

  if (allowDecimal) {
    const normalized = withoutCurrency.replace(/,/g, '.').replace(/\s+/g, '');
    const parts = normalized.split('.');
    const cleaned = parts.length > 2 ? `${parts[0]}.${parts.slice(1).join('')}` : normalized;
    return {
      digits: cleaned,
      hadQualitativeChars: false,
      hadNegativeSign: false,
      hadDecimalSeparator: false,
      warning: null,
    };
  }

  const digits = raw.replace(/[^0-9]/g, '');
  return {
    digits,
    hadQualitativeChars: false,
    hadNegativeSign: false,
    hadDecimalSeparator: false,
    warning: null,
  };
}

/**
 * Strictly validates a numeric input string before submission, rejecting negatives,
 * qualitative text, unexpected decimals, and out-of-range numbers.
 *
 * @param raw - Raw string or number value from form state.
 * @param options - Validation constraints (`kind`, `allowDecimal`, `min`, `max`, `label`, `required`).
 * @returns Validation result with parsed numeric value or localized warning message.
 * @example
 * validateNumericInputValue('-5', { kind: 'quantity', min: 0, label: 'Batas Min Stok' });
 */
export function validateNumericInputValue(
  raw: string | number | null | undefined,
  options?: {
    kind?: 'currency' | 'quantity';
    allowDecimal?: boolean;
    min?: number;
    max?: number;
    label?: string;
    required?: boolean;
  }
): NumericValidationResult {
  const kind = options?.kind ?? 'quantity';
  const allowDecimal = Boolean(options?.allowDecimal);
  const label = options?.label ? `${options.label} ` : 'Nilai ';
  const str = raw === null || raw === undefined ? '' : String(raw).trim();

  if (!str) {
    if (options?.required) {
      return {
        valid: false,
        value: null,
        hadNegativeSign: false,
        hadQualitativeChars: false,
        warning: `${label}wajib diisi dengan angka.`,
      };
    }
    return { valid: true, value: null, hadNegativeSign: false, hadQualitativeChars: false, warning: null };
  }

  const cleanedCurrency = kind === 'currency' ? str.replace(CURRENCY_PREFIX_RE, '').trim() : str;
  if (/[\u2212-]/.test(cleanedCurrency)) {
    return {
      valid: false,
      value: null,
      hadNegativeSign: true,
      hadQualitativeChars: false,
      warning: `${label}tidak boleh negatif (minus). Masukkan angka 0 atau positif.`,
    };
  }

  if (kind === 'quantity' && !allowDecimal && DECIMAL_OR_SEP_RE.test(cleanedCurrency)) {
    return {
      valid: false,
      value: null,
      hadNegativeSign: false,
      hadQualitativeChars: false,
      warning: `${label}harus berupa angka bulat tanpa tanda desimal atau koma.`,
    };
  }

  if (QUALITATIVE_CHAR_RE.test(cleanedCurrency)) {
    return {
      valid: false,
      value: null,
      hadNegativeSign: false,
      hadQualitativeChars: true,
      warning: `${label}hanya boleh berisi angka. Huruf atau teks tidak diterima.`,
    };
  }

  const normalized =
    kind === 'currency'
      ? cleanedCurrency.replace(/\./g, '').replace(/,/g, '').replace(/\s+/g, '')
      : cleanedCurrency.replace(/,/g, '.').replace(/\s+/g, '');
  const parsed = Number(normalized);

  if (!Number.isFinite(parsed)) {
    return {
      valid: false,
      value: null,
      hadNegativeSign: false,
      hadQualitativeChars: true,
      warning: `${label}bukan angka yang valid.`,
    };
  }
  if (parsed < 0) {
    return {
      valid: false,
      value: null,
      hadNegativeSign: true,
      hadQualitativeChars: false,
      warning: `${label}tidak boleh negatif (minus).`,
    };
  }
  if (!allowDecimal && !Number.isInteger(parsed)) {
    return {
      valid: false,
      value: null,
      hadNegativeSign: false,
      hadQualitativeChars: false,
      warning: `${label}harus berupa angka bulat.`,
    };
  }
  if (options?.min !== undefined && parsed < options.min) {
    return {
      valid: false,
      value: null,
      hadNegativeSign: parsed < 0,
      hadQualitativeChars: false,
      warning: `${label}minimal ${options.min.toLocaleString('id-ID')}.`,
    };
  }
  if (options?.max !== undefined && parsed > options.max) {
    return {
      valid: false,
      value: null,
      hadNegativeSign: false,
      hadQualitativeChars: false,
      warning: `${label}maksimal ${options.max.toLocaleString('id-ID')}.`,
    };
  }

  return {
    valid: true,
    value: parsed,
    hadNegativeSign: false,
    hadQualitativeChars: false,
    warning: null,
  };
}

/**
 * Normalizes a stored category value for human-readable UI display.
 *
 * @param category - Stored category name (may be `'general'`, empty, or custom).
 * @returns Clean display label, mapping `'general'` and empty values to `'Umum'`.
 * @example
 * normalizeCategoryDisplay('general'); // 'Umum'
 */
export function normalizeCategoryDisplay(category?: string | null): string {
  const trimmed = (category ?? '').trim();
  if (!trimmed || trimmed.toLowerCase() === 'general') return 'Umum';
  return trimmed;
}

/**
 * Merges standard UMKM category presets with unique custom categories already present
 * in the store catalog, deduplicated case-insensitively.
 *
 * @param products - Products whose `category` field should be collected.
 * @param extraCategories - Optional additional categories to include.
 * @returns Ordered, deduplicated array of category labels.
 * @example
 * mergeCategoryOptions([{ category: 'Frozen Food' }, { category: 'general' }]);
 */
export function mergeCategoryOptions(
  products: readonly { category?: string | null }[],
  extraCategories: readonly string[] = []
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  const pushUnique = (raw?: string | null) => {
    const label = normalizeCategoryDisplay(raw);
    const key = label.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(label);
    }
  };

  for (const preset of DEFAULT_PRODUCT_CATEGORIES) {
    pushUnique(preset);
  }
  for (const extra of extraCategories) {
    if (extra && extra.trim()) pushUnique(extra);
  }
  const customFromStore: string[] = [];
  for (const product of products) {
    const label = normalizeCategoryDisplay(product.category);
    const key = label.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      customFromStore.push(label);
    }
  }
  customFromStore.sort((a, b) => a.localeCompare(b, 'id-ID'));

  return [...result, ...customFromStore];
}
