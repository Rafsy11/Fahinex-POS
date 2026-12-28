import { MAX_PRODUCT_IMAGE_BYTES } from './validate-product-image';

const PRIMARY_MAX_EDGE_PX = 360;
const FALLBACK_MAX_EDGE_PX = 280;
const PRIMARY_WEBP_QUALITY = 0.8;
const PRIMARY_JPEG_QUALITY = 0.78;
const FALLBACK_QUALITY = 0.62;

export interface CompressedProductImage {
  dataUrl: string;
  mimeType: 'image/webp' | 'image/jpeg';
  byteSize: number;
}

function estimateBase64Bytes(dataUrl: string): number {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) return 0;
  const payload = dataUrl.slice(commaIdx + 1);
  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0;
  return Math.floor((payload.length * 3) / 4) - padding;
}

function loadImageFromFile(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('Gambar tidak dapat dibaca. Pilih file JPG, PNG, atau WebP yang valid.'));
    };
    img.src = objectUrl;
  });
}

function renderScaledThumbnail(
  img: HTMLImageElement,
  maxEdge: number,
  webpQuality: number,
  jpegQuality: number
): { dataUrl: string; mimeType: 'image/webp' | 'image/jpeg' } {
  const width = img.naturalWidth || img.width;
  const height = img.naturalHeight || img.height;
  const scale = Math.min(1, maxEdge / Math.max(width, height, 1));
  const targetWidth = Math.max(1, Math.round(width * scale));
  const targetHeight = Math.max(1, Math.round(height * scale));

  const canvas = document.createElement('canvas');
  canvas.width = targetWidth;
  canvas.height = targetHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Browser tidak mendukung pemrosesan gambar.');
  }

  // Fill with white so transparent PNGs stay clean on both light and dark themes
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, targetWidth, targetHeight);
  ctx.drawImage(img, 0, 0, targetWidth, targetHeight);

  const webpUrl = canvas.toDataURL('image/webp', webpQuality);
  if (webpUrl.startsWith('data:image/webp;base64,')) {
    return { dataUrl: webpUrl, mimeType: 'image/webp' };
  }

  return {
    dataUrl: canvas.toDataURL('image/jpeg', jpegQuality),
    mimeType: 'image/jpeg',
  };
}

/**
 * Compresses an uploaded product photo in the browser to a compact 360px WebP thumbnail
 * (with JPEG fallback on older WebViews) strictly capped at 60 KB decoded size.
 * Performs a second pass at 280px quality 0.62 when the first pass exceeds 60 KB.
 *
 * @param file - Selected `File` from `<input type="file" accept="image/jpeg,image/png,image/webp" />`.
 * @returns Compressed data URL, MIME type, and estimated decoded byte size.
 * @example
 * const thumb = await compressProductImage(file);
 */
export async function compressProductImage(file: File): Promise<CompressedProductImage> {
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
    throw new Error('Format file tidak didukung. Pilih foto JPG, PNG, atau WebP.');
  }

  const img = await loadImageFromFile(file);
  let result = renderScaledThumbnail(img, PRIMARY_MAX_EDGE_PX, PRIMARY_WEBP_QUALITY, PRIMARY_JPEG_QUALITY);
  let byteSize = estimateBase64Bytes(result.dataUrl);

  if (byteSize > MAX_PRODUCT_IMAGE_BYTES) {
    result = renderScaledThumbnail(img, FALLBACK_MAX_EDGE_PX, FALLBACK_QUALITY, FALLBACK_QUALITY);
    byteSize = estimateBase64Bytes(result.dataUrl);
  }

  if (byteSize <= 0 || byteSize > MAX_PRODUCT_IMAGE_BYTES) {
    throw new Error('Ukuran foto terlalu besar setelah dikompres (maks. 60 KB). Pilih gambar yang lebih sederhana.');
  }

  return {
    dataUrl: result.dataUrl,
    mimeType: result.mimeType,
    byteSize,
  };
}
