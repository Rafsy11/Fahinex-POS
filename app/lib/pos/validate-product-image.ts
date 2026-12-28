import { createHash } from 'node:crypto';
import {
  hasMatchingImageMagicBytes,
  type AllowedImageSubtype,
} from './validate-proof-image';

export const MAX_PRODUCT_IMAGE_BYTES = 60 * 1024;
export const PRODUCT_IMAGE_HASH_RE = /^[0-9a-f]{12}$/;
const ALLOWED_PRODUCT_DATA_URL_RE = /^data:image\/(webp|jpeg|png);base64,([A-Za-z0-9+/=]+)$/;

export interface ProductImageValidationResult {
  ok: true;
  dataUrl: string;
  mimeType: `image/${AllowedImageSubtype}`;
  byteSize: number;
  imageHash: string;
}

export interface ProductImageValidationError {
  ok: false;
  message: string;
}

export interface DecodedProductImage {
  buffer: Buffer;
  mimeType: `image/${AllowedImageSubtype}`;
}

/**
 * Validates a base64 data URL for optional product catalog thumbnails.
 * Accepts only `image/webp`, `image/jpeg`, or `image/png`, verifies real image magic bytes,
 * enforces a 60 KB decoded limit, and returns a 12-hex SHA-256 content hash for delta sync & caching.
 *
 * @param raw - Unknown client-supplied value expected to be a data URL string.
 * @returns Validated image metadata including `imageHash`, or an Indonesian error message.
 * @example
 * const res = validateProductImageDataUrl(body.imageData);
 * if (!res.ok) return apiError('validation_error', res.message, 400);
 */
export function validateProductImageDataUrl(
  raw: unknown
): ProductImageValidationResult | ProductImageValidationError {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, message: 'Gambar produk wajib berupa data URL gambar yang valid.' };
  }

  const trimmed = raw.trim();
  const match = ALLOWED_PRODUCT_DATA_URL_RE.exec(trimmed);
  if (!match) {
    return {
      ok: false,
      message: 'Format foto produk tidak valid. Gunakan gambar WebP, JPG, atau PNG.',
    };
  }

  const subtype = match[1] as AllowedImageSubtype;
  const base64Payload = match[2];
  const padding = base64Payload.endsWith('==') ? 2 : base64Payload.endsWith('=') ? 1 : 0;
  const byteSize = Math.floor((base64Payload.length * 3) / 4) - padding;

  if (!Number.isFinite(byteSize) || byteSize <= 0) {
    return { ok: false, message: 'Isi file foto produk tidak dapat dibaca.' };
  }
  if (byteSize > MAX_PRODUCT_IMAGE_BYTES) {
    return {
      ok: false,
      message: 'Ukuran foto produk melebihi batas 60 KB. Kompres atau pilih foto lain.',
    };
  }
  if (!hasMatchingImageMagicBytes(base64Payload, subtype)) {
    return {
      ok: false,
      message: 'Isi file gambar tidak cocok dengan format WebP, JPG, atau PNG.',
    };
  }

  const decoded = Buffer.from(base64Payload, 'base64');
  if (decoded.length === 0 || decoded.length > MAX_PRODUCT_IMAGE_BYTES) {
    return {
      ok: false,
      message: 'Ukuran foto produk melebihi batas 60 KB.',
    };
  }

  const imageHash = createHash('sha256').update(decoded).digest('hex').slice(0, 12);

  return {
    ok: true,
    dataUrl: trimmed,
    mimeType: `image/${subtype}`,
    byteSize: decoded.length,
    imageHash,
  };
}

/**
 * Decodes a stored product image data URL into raw bytes and validated MIME type
 * for streaming from `GET /api/products/[id]/image`.
 *
 * @param dataUrl - Stored `data:image/(webp|jpeg|png);base64,...` string.
 * @returns Raw Buffer and MIME type, or `null` if invalid.
 * @example
 * const decoded = decodeProductImageDataUrl(row.image_data);
 */
export function decodeProductImageDataUrl(dataUrl: string | null | undefined): DecodedProductImage | null {
  if (typeof dataUrl !== 'string' || !dataUrl.trim()) return null;
  const match = ALLOWED_PRODUCT_DATA_URL_RE.exec(dataUrl.trim());
  if (!match) return null;
  const subtype = match[1] as AllowedImageSubtype;
  const payload = match[2];
  if (!hasMatchingImageMagicBytes(payload, subtype)) return null;
  const buffer = Buffer.from(payload, 'base64');
  if (buffer.length === 0 || buffer.length > MAX_PRODUCT_IMAGE_BYTES) return null;
  return { buffer, mimeType: `image/${subtype}` };
}
