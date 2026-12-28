import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { uuid_ossp } from '@electric-sql/pglite/contrib/uuid_ossp';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { NextRequest } from 'next/server';
import { migrate } from '../scripts/migrate.mjs';
import { db } from '../lib/db';
import {
  DEFAULT_STORE_SETTINGS,
  normalizeStoreSettings,
  sanitizeStoreSettingsPatch,
} from '../lib/store-settings-types';
import {
  normalizeDevicePreferences,
  resolveEffectivePosLayout,
} from '../lib/device/device-preferences';
import {
  MAX_PRODUCT_IMAGE_BYTES,
  decodeProductImageDataUrl,
  validateProductImageDataUrl,
} from '../lib/pos/validate-product-image';
import {
  CATALOG_MONOGRAM_PALETTES,
  getProductMonogram,
  getProductMonogramTone,
} from '../lib/pos/catalog-monogram';
import { GET as getProductsRoute } from '../app/api/products/route';
import {
  DELETE as deleteProductImageRoute,
  GET as getProductImageRoute,
  PUT as putProductImageRoute,
} from '../app/api/products/[id]/image/route';

const MIN_WEBP_BYTES = Buffer.from('RIFF\x1a\x00\x00\x00WEBPVP8 \x0e\x00\x00\x000123456789abcd', 'binary');
const MIN_WEBP_DATA_URL = `data:image/webp;base64,${MIN_WEBP_BYTES.toString('base64')}`;
const MIN_PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);
const MIN_PNG_DATA_URL = `data:image/png;base64,${MIN_PNG_BYTES.toString('base64')}`;

test('pos_layout_mode sanitization, normalization, and per-device override precedence', () => {
  assert.equal(DEFAULT_STORE_SETTINGS.pos_layout_mode, 'retail');
  assert.equal(sanitizeStoreSettingsPatch({ pos_layout_mode: 'invalid' }).valid, false);
  assert.equal(sanitizeStoreSettingsPatch({ pos_layout_mode: 'catalog' }).patch.pos_layout_mode, 'catalog');
  assert.equal(normalizeStoreSettings({ pos_layout_mode: 'catalog' }).pos_layout_mode, 'catalog');
  assert.equal(normalizeStoreSettings({ pos_layout_mode: 'unknown' as 'retail' }).pos_layout_mode, 'retail');

  const inheritPrefs = normalizeDevicePreferences({});
  assert.equal(inheritPrefs.pos_layout_override, 'inherit');
  assert.equal(resolveEffectivePosLayout({ pos_layout_mode: 'catalog' }, inheritPrefs), 'catalog');
  assert.equal(resolveEffectivePosLayout({ pos_layout_mode: 'retail' }, inheritPrefs), 'retail');

  const retailOverride = normalizeDevicePreferences({ pos_layout_override: 'retail' });
  assert.equal(resolveEffectivePosLayout({ pos_layout_mode: 'catalog' }, retailOverride), 'retail');

  const catalogOverride = normalizeDevicePreferences({ pos_layout_override: 'catalog' });
  assert.equal(resolveEffectivePosLayout({ pos_layout_mode: 'retail' }, catalogOverride), 'catalog');
});

test('validateProductImageDataUrl accepts real WebP/PNG <=60KB and rejects SVG, spoofed, and oversized payloads', () => {
  const webpOk = validateProductImageDataUrl(MIN_WEBP_DATA_URL);
  assert.equal(webpOk.ok, true);
  if (webpOk.ok) {
    assert.equal(webpOk.mimeType, 'image/webp');
    assert.match(webpOk.imageHash, /^[0-9a-f]{12}$/);
    const decoded = decodeProductImageDataUrl(webpOk.dataUrl);
    assert.ok(decoded);
    assert.equal(decoded.mimeType, 'image/webp');
  }

  const pngOk = validateProductImageDataUrl(MIN_PNG_DATA_URL);
  assert.equal(pngOk.ok, true);

  // Reject SVG XSS vector
  const svgRes = validateProductImageDataUrl('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=');
  assert.equal(svgRes.ok, false);

  // Reject spoofed MIME header with non-image bytes
  const spoofedRes = validateProductImageDataUrl(
    `data:image/webp;base64,${Buffer.from('not-a-webp-image').toString('base64')}`
  );
  assert.equal(spoofedRes.ok, false);

  // Reject payload exceeding 60 KB
  const oversized = Buffer.alloc(MAX_PRODUCT_IMAGE_BYTES + 1, 0x00);
  MIN_PNG_BYTES.copy(oversized, 0);
  const bigRes = validateProductImageDataUrl(`data:image/png;base64,${oversized.toString('base64')}`);
  assert.equal(bigRes.ok, false);
});

test('getProductMonogram and getProductMonogramTone are deterministic across inputs', () => {
  assert.equal(getProductMonogram('Es Kopi Susu'), 'EK');
  assert.equal(getProductMonogram('Indomie'), 'IN');
  assert.equal(getProductMonogram(''), 'PR');

  const t1 = getProductMonogramTone('Minuman');
  const t2 = getProductMonogramTone('minuman');
  assert.equal(t1, t2);
  assert.ok(CATALOG_MONOGRAM_PALETTES.includes(t1));
});

test('migration 039 and product image API enforce ETag 304, no base64 leak in catalog list, and RLS isolation', async () => {
  const pg = new PGlite({ extensions: { uuid_ossp, pgcrypto, pg_trgm } });
  const client = {
    async query(sql: string, params?: unknown[]) {
      const result = params?.length ? await pg.query(sql, params) : (await pg.exec(sql)).at(-1)!;
      return {
        rows: result.rows as Record<string, unknown>[],
        rowCount: result.rows.length || result.affectedRows || 0,
      };
    },
    release() {},
  };

  const originalQuery = db.query;
  const originalConnect = db.connect;
  db.query = client.query as typeof db.query;
  db.connect = (async () => client) as unknown as typeof db.connect;

  try {
    await pg.exec(
      "DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='pos_admin') THEN CREATE ROLE pos_admin; END IF; END $$;"
    );
    await pg.exec(await readFile('../db/init/001_schema.sql', 'utf8'));
    await pg.exec(await readFile('../db/init/002_local_master_products.sql', 'utf8'));
    await migrate(client, path.resolve('migrations'));

    // Verify migration 039 columns exist
    const migRes = await client.query(
      "SELECT 1 FROM warung.schema_migrations WHERE filename='039_pos_layout_and_product_images.sql'"
    );
    assert.equal(migRes.rows.length, 1);

    const ownerId = (await client.query("SELECT id FROM core.users WHERE username='admin'")).rows[0]
      .id as string;
    const tenantARes = await client.query('SELECT id FROM core.tenants LIMIT 1');
    const tenantA = tenantARes.rows[0].id as string;
    const outletARes = await client.query(
      'SELECT id FROM core.outlets WHERE tenant_id=$1 AND is_default=true LIMIT 1',
      [tenantA]
    );
    const outletA = outletARes.rows[0].id as string;

    // Seed a product in tenant A
    const prodId = randomUUID();
    await client.query(
      `INSERT INTO warung.products (id, tenant_id, outlet_id, barcode, name, category, unit, cost_price, sell_price, stock_qty, is_active)
       VALUES ($1, $2, $3, '899TESTIMG1', 'Kopi Aren', 'Minuman', 'cup', 8000, 18000, 20, true)`,
      [prodId, tenantA, outletA]
    );

    // Seed a second isolated tenant B
    const tenantB = randomUUID();
    const outletB = randomUUID();
    await client.query(
      `INSERT INTO core.tenants (id, slug, name, status) VALUES ($1, 'toko-lain', 'Toko Lain', 'active')`,
      [tenantB]
    );
    await client.query(
      `INSERT INTO core.outlets (id, tenant_id, name, is_default) VALUES ($1, $2, 'Cabang B', true)`,
      [outletB, tenantB]
    );

    const ownerHeadersA = {
      'x-user-id': ownerId,
      'x-user-role': 'owner',
      'x-tenant-id': tenantA,
      'x-outlet-id': outletA,
      'content-type': 'application/json',
    };
    const ownerHeadersB = {
      'x-user-id': ownerId,
      'x-user-role': 'owner',
      'x-tenant-id': tenantB,
      'x-outlet-id': outletB,
    };

    // PUT image on tenant A
    const putReq = new NextRequest(`http://localhost/api/products/${prodId}/image`, {
      method: 'PUT',
      headers: ownerHeadersA,
      body: JSON.stringify({ image_data: MIN_WEBP_DATA_URL }),
    });
    const putRes = await putProductImageRoute(putReq, { params: Promise.resolve({ id: prodId }) });
    assert.equal(putRes.status, 200);
    const putBody = (await putRes.json()) as { has_image: boolean; image_version: string };
    assert.equal(putBody.has_image, true);
    assert.match(putBody.image_version, /^[0-9a-f]{12}$/);

    // GET /api/products must return has_image + image_version and NEVER leak image_data
    const listReq = new NextRequest('http://localhost/api/products?limit=20', {
      headers: ownerHeadersA,
    });
    const listRes = await getProductsRoute(listReq);
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as { items: Array<Record<string, unknown>> };
    const found = listBody.items.find(it => it.id === prodId);
    assert.ok(found);
    assert.equal(found.has_image, true);
    assert.equal(found.image_version, putBody.image_version);
    assert.equal('image_data' in found, false);

    // GET image returns binary WebP with ETag + immutable Cache-Control
    const getReq = new NextRequest(
      `http://localhost/api/products/${prodId}/image?v=${putBody.image_version}`,
      { headers: ownerHeadersA }
    );
    const getRes = await getProductImageRoute(getReq, { params: Promise.resolve({ id: prodId }) });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get('content-type'), 'image/webp');
    assert.equal(getRes.headers.get('etag'), `"${putBody.image_version}"`);
    assert.equal(getRes.headers.get('x-content-type-options'), 'nosniff');
    assert.match(getRes.headers.get('cache-control') || '', /immutable/);

    // GET with matching If-None-Match returns 304
    const revalReq = new NextRequest(
      `http://localhost/api/products/${prodId}/image?v=${putBody.image_version}`,
      {
        headers: {
          ...ownerHeadersA,
          'if-none-match': `"${putBody.image_version}"`,
        },
      }
    );
    const revalRes = await getProductImageRoute(revalReq, {
      params: Promise.resolve({ id: prodId }),
    });
    assert.equal(revalRes.status, 304);

    // Cross-tenant GET from tenant B must return 404 (RLS isolation)
    const crossReq = new NextRequest(`http://localhost/api/products/${prodId}/image`, {
      headers: ownerHeadersB,
    });
    const crossRes = await getProductImageRoute(crossReq, {
      params: Promise.resolve({ id: prodId }),
    });
    assert.equal(crossRes.status, 404);

    // DELETE removes image cleanly
    const delReq = new NextRequest(`http://localhost/api/products/${prodId}/image`, {
      method: 'DELETE',
      headers: ownerHeadersA,
    });
    const delRes = await deleteProductImageRoute(delReq, {
      params: Promise.resolve({ id: prodId }),
    });
    assert.equal(delRes.status, 200);

    const afterDelReq = new NextRequest(`http://localhost/api/products/${prodId}/image`, {
      headers: ownerHeadersA,
    });
    const afterDelRes = await getProductImageRoute(afterDelReq, {
      params: Promise.resolve({ id: prodId }),
    });
    assert.equal(afterDelRes.status, 404);
  } finally {
    db.query = originalQuery;
    db.connect = originalConnect;
    await pg.close();
  }
});
