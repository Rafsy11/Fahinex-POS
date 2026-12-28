import { NextResponse } from 'next/server';
import {
  CATALOG_READ_ROLES,
  MANAGEMENT_ROLES,
  requireRole,
  resolveTenantContext,
} from '@/lib/rbac';
import { enforceRateLimit } from '@/lib/rate-limiter';
import { logAudit, getClientIp, getUserAgent } from '@/lib/audit-logger';
import { tenantQuery, withTenantRead } from '@/lib/transaction';
import { apiError, parseUuidParam } from '@/lib/api/response';
import {
  decodeProductImageDataUrl,
  PRODUCT_IMAGE_HASH_RE,
  validateProductImageDataUrl,
} from '@/lib/pos/validate-product-image';

/**
 * GET /api/products/[id]/image
 * Streams the validated binary product thumbnail with ETag caching.
 * Supports immutable long-term caching when `?v=<image_hash>` matches the stored hash.
 */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const forbidden = requireRole(req, CATALOG_READ_ROLES);
  if (forbidden) return forbidden;

  const tenantRes = resolveTenantContext(req);
  if (!tenantRes.ok) return tenantRes.errorResponse;
  const tenantCtx = tenantRes.context;

  const { id: rawId } = await params;
  const id = parseUuidParam(rawId);
  if (!id) {
    return apiError('invalid_uuid', 'Format ID produk tidak valid.', 400);
  }

  try {
    const row = await withTenantRead(tenantCtx, async client => {
      const res = await client.query<{
        image_data: string | null;
        image_hash: string | null;
      }>(
        `SELECT image_data, image_hash
         FROM warung.products
         WHERE id = $1 AND is_active = true
         LIMIT 1`,
        [id]
      );
      return res.rows[0] ?? null;
    });

    if (!row || !row.image_data || !row.image_hash) {
      return apiError('not_found', 'Foto produk tidak tersedia.', 404);
    }

    const etag = `"${row.image_hash}"`;
    const ifNoneMatch = req.headers.get('if-none-match');
    const url = new URL(req.url);
    const versionParam = url.searchParams.get('v')?.trim() ?? '';
    const isImmutableMatch =
      PRODUCT_IMAGE_HASH_RE.test(versionParam) && versionParam === row.image_hash;
    const cacheControl = isImmutableMatch
      ? 'private, max-age=31536000, immutable'
      : 'private, max-age=300, must-revalidate';

    if (ifNoneMatch && (ifNoneMatch === etag || ifNoneMatch === `W/${etag}` || ifNoneMatch === row.image_hash)) {
      return new NextResponse(null, {
        status: 304,
        headers: {
          ETag: etag,
          'Cache-Control': cacheControl,
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }

    const decoded = decodeProductImageDataUrl(row.image_data);
    if (!decoded) {
      return apiError('not_found', 'Foto produk tidak valid atau rusak.', 404);
    }

    return new NextResponse(new Uint8Array(decoded.buffer), {
      status: 200,
      headers: {
        'Content-Type': decoded.mimeType,
        'Content-Length': String(decoded.buffer.length),
        ETag: etag,
        'Cache-Control': cacheControl,
        'X-Content-Type-Options': 'nosniff',
        'Cross-Origin-Resource-Policy': 'same-origin',
      },
    });
  } catch (err) {
    console.error('Product image GET error:', err);
    return apiError('internal_error', 'Gagal memuat foto produk.', 500);
  }
}

/**
 * PUT /api/products/[id]/image
 * Validates and persists a compressed product thumbnail (WebP/JPEG/PNG <= 60 KB)
 * alongside its 12-hex SHA-256 content hash for delta sync and cache busting.
 */
export async function PUT(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const forbidden = requireRole(req, MANAGEMENT_ROLES);
  if (forbidden) return forbidden;

  const tenantRes = resolveTenantContext(req);
  if (!tenantRes.ok) return tenantRes.errorResponse;
  const tenantCtx = tenantRes.context;

  const rateLimited = enforceRateLimit(req, 'API_WRITE', '/api/products/[id]/image');
  if (rateLimited) return rateLimited;

  const { id: rawId } = await params;
  const id = parseUuidParam(rawId);
  if (!id) {
    return apiError('invalid_uuid', 'Format ID produk tidak valid.', 400);
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return apiError('bad_request', 'Payload JSON tidak valid.', 400);
  }

  const rawImage =
    body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>).image_data ?? (body as Record<string, unknown>).imageData
      : undefined;

  const validated = validateProductImageDataUrl(rawImage);
  if (!validated.ok) {
    return apiError('validation_error', validated.message, 400);
  }

  try {
    const { rows } = await tenantQuery<{ id: string; name: string; image_hash: string }>(
      tenantCtx,
      `UPDATE warung.products
       SET image_data = $1, image_hash = $2, updated_at = NOW()
       WHERE id = $3 AND is_active = true
       RETURNING id, name, image_hash`,
      [validated.dataUrl, validated.imageHash, id],
      { lock: true }
    );

    if (rows.length === 0) {
      return apiError('not_found', 'Produk tidak ditemukan.', 404);
    }

    void logAudit({
      tenant_id: tenantCtx.tenantId,
      user_id: req.headers.get('x-user-id') ?? undefined,
      action: 'product_image_update',
      resource_type: 'product',
      resource_id: id,
      ip_address: getClientIp(req),
      user_agent: getUserAgent(req),
      status: 'success',
      metadata: {
        product_name: rows[0].name,
        image_hash: validated.imageHash,
        mime_type: validated.mimeType,
        byte_size: validated.byteSize,
      },
    });

    return NextResponse.json({
      ok: true,
      id: rows[0].id,
      has_image: true,
      image_version: rows[0].image_hash,
      byte_size: validated.byteSize,
      mime_type: validated.mimeType,
    });
  } catch (err) {
    console.error('Product image PUT error:', err);
    return apiError('internal_error', 'Gagal menyimpan foto produk.', 500);
  }
}

/**
 * DELETE /api/products/[id]/image
 * Removes the stored thumbnail and hash from a product.
 */
export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const forbidden = requireRole(req, MANAGEMENT_ROLES);
  if (forbidden) return forbidden;

  const tenantRes = resolveTenantContext(req);
  if (!tenantRes.ok) return tenantRes.errorResponse;
  const tenantCtx = tenantRes.context;

  const rateLimited = enforceRateLimit(req, 'API_WRITE', '/api/products/[id]/image');
  if (rateLimited) return rateLimited;

  const { id: rawId } = await params;
  const id = parseUuidParam(rawId);
  if (!id) {
    return apiError('invalid_uuid', 'Format ID produk tidak valid.', 400);
  }

  try {
    const { rows } = await tenantQuery<{ id: string; name: string }>(
      tenantCtx,
      `UPDATE warung.products
       SET image_data = NULL, image_hash = NULL, updated_at = NOW()
       WHERE id = $1 AND is_active = true
       RETURNING id, name`,
      [id],
      { lock: true }
    );

    if (rows.length === 0) {
      return apiError('not_found', 'Produk tidak ditemukan.', 404);
    }

    void logAudit({
      tenant_id: tenantCtx.tenantId,
      user_id: req.headers.get('x-user-id') ?? undefined,
      action: 'product_image_delete',
      resource_type: 'product',
      resource_id: id,
      ip_address: getClientIp(req),
      user_agent: getUserAgent(req),
      status: 'success',
      metadata: { product_name: rows[0].name },
    });

    return NextResponse.json({
      ok: true,
      id: rows[0].id,
      has_image: false,
      image_version: null,
    });
  } catch (err) {
    console.error('Product image DELETE error:', err);
    return apiError('internal_error', 'Gagal menghapus foto produk.', 500);
  }
}
