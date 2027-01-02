import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { uuid_ossp } from '@electric-sql/pglite/contrib/uuid_ossp';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { loginSchema, validateRequest } from '../lib/validation';
import { sanitizeLoginRedirect } from '../lib/auth-redirect';
import { migrate } from '../scripts/migrate.mjs';
import { db } from '../lib/db';
import { POST as loginRoute } from '../app/api/auth/login/route';

test('loginSchema aligns with staff-validation username rules including dots and trimming', () => {
  const validDotted = validateRequest(loginSchema, {
    username: '  kasir.pagi  ',
    pin: '123456',
  });
  assert.equal(validDotted.success, true);
  if (validDotted.success) {
    assert.equal(validDotted.data.username, 'kasir.pagi');
  }

  assert.equal(validateRequest(loginSchema, { username: 'ab', pin: '123456' }).success, false);
  assert.equal(validateRequest(loginSchema, { username: 'kasir 1', pin: '123456' }).success, false);
  assert.equal(validateRequest(loginSchema, { username: 'kasir<1>', pin: '123456' }).success, false);
  assert.equal(validateRequest(loginSchema, { username: 'kasir.pagi', pin: '123' }).success, false);
});

test('sanitizeLoginRedirect allows internal targets and blocks open-redirect payloads', () => {
  assert.equal(sanitizeLoginRedirect('/pos/reports?range=7d'), '/pos/reports?range=7d');
  assert.equal(sanitizeLoginRedirect(null), '/');
  assert.equal(sanitizeLoginRedirect('/mobile'), '/');

  // Open-redirect & non-whitelisted paths must fall back cleanly
  assert.equal(sanitizeLoginRedirect('//evil.example/phish'), '/');
  assert.equal(sanitizeLoginRedirect('https://evil.example'), '/');
  assert.equal(sanitizeLoginRedirect('/\\evil.example'), '/');
  assert.equal(sanitizeLoginRedirect('javascript:alert(1)'), '/');
  assert.equal(sanitizeLoginRedirect('/api/auth/logout'), '/');
});

test('POST /api/auth/login authenticates dotted usernames case-insensitively and blocks inactive accounts', async () => {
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
    await pg.exec("DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='pos_admin') THEN CREATE ROLE pos_admin; END IF; END $$;");
    await pg.exec(await readFile('../db/init/001_schema.sql', 'utf8'));
    await pg.exec(await readFile('../db/init/002_local_master_products.sql', 'utf8'));
    await migrate(client, path.resolve('migrations'));

    // Seed active dotted cashier + inactive cashier
    await client.query(
      `INSERT INTO core.users (username, pin_hash, full_name, role, is_active)
       VALUES
         ('kasir.pagi', crypt('654321', gen_salt('bf', 10)), 'Siti Pagi', 'cashier', true),
         ('kasir.nonaktif', crypt('654321', gen_salt('bf', 10)), 'Budi Nonaktif', 'cashier', false)`
    );

    // 1. Mixed-case dotted username logs in cleanly and creates a core.sessions record
    const okRes = await loginRoute(
      new Request('http://127.0.0.1:3000/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '127.0.0.10' },
        body: JSON.stringify({ username: '  Kasir.Pagi ', pin: '654321' }),
      })
    );
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.equal(okBody.user.username, 'kasir.pagi');
    assert.equal(okBody.user.role, 'cashier');

    const sessions = await client.query(
      'SELECT token_hash, EXTRACT(EPOCH FROM (expires_at - NOW()))::int AS ttl_sec FROM core.sessions WHERE user_id = $1',
      [okBody.user.id]
    );
    assert.equal(sessions.rows.length, 1);
    const defaultTtl = Number(sessions.rows[0].ttl_sec);
    assert.ok(defaultTtl > 80_000 && defaultTtl <= 86_500, `Expected ~24h session TTL, got ${defaultTtl}`);

    // 1b. Legacy rememberMe: true is accepted without 400 (Desktop v0.1.3 compatibility)
    //     but ignored so session expiry and cookie Max-Age stay bounded to ~24h (never 30d).
    const rememberRes = await loginRoute(
      new Request('http://127.0.0.1:3000/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '127.0.0.13' },
        body: JSON.stringify({ username: 'kasir.pagi', pin: '654321', rememberMe: true }),
      })
    );
    assert.equal(rememberRes.status, 200);
    const setCookie = rememberRes.headers.get('set-cookie') || '';
    assert.match(setCookie, /Max-Age=86400/i);
    assert.doesNotMatch(setCookie, /Max-Age=2592000/i);
    const rememberedSessions = await client.query(
      'SELECT EXTRACT(EPOCH FROM (expires_at - NOW()))::int AS ttl_sec FROM core.sessions WHERE user_id = $1 ORDER BY expires_at DESC LIMIT 1',
      [okBody.user.id]
    );
    const rememberTtl = Number(rememberedSessions.rows[0].ttl_sec);
    assert.ok(rememberTtl > 80_000 && rememberTtl <= 86_500, `Expected ~24h session TTL even with legacy rememberMe:true, got ${rememberTtl}`);

    // 2. Wrong PIN returns 401 invalid_credentials (Opsi A generic message)
    const badPinRes = await loginRoute(
      new Request('http://127.0.0.1:3000/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '127.0.0.11' },
        body: JSON.stringify({ username: 'kasir.pagi', pin: '000000' }),
      })
    );
    assert.equal(badPinRes.status, 401);
    assert.equal((await badPinRes.json()).error.code, 'invalid_credentials');

    // 3. Deactivated staff with valid PIN returns 403 account_disabled
    const inactiveRes = await loginRoute(
      new Request('http://127.0.0.1:3000/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '127.0.0.12' },
        body: JSON.stringify({ username: 'kasir.nonaktif', pin: '654321' }),
      })
    );
    assert.equal(inactiveRes.status, 403);
    assert.equal((await inactiveRes.json()).error.code, 'account_disabled');

    // 4. Deactivated staff with wrong PIN returns 401 invalid_credentials (zero enumeration)
    const inactiveBadPinRes = await loginRoute(
      new Request('http://127.0.0.1:3000/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '127.0.0.14' },
        body: JSON.stringify({ username: 'kasir.nonaktif', pin: '000000' }),
      })
    );
    assert.equal(inactiveBadPinRes.status, 401);
    assert.equal((await inactiveBadPinRes.json()).error.code, 'invalid_credentials');

    // 5. Unknown user returns 401 invalid_credentials
    const unknownRes = await loginRoute(
      new Request('http://127.0.0.1:3000/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '127.0.0.15' },
        body: JSON.stringify({ username: 'tidak.ada.user', pin: '654321' }),
      })
    );
    assert.equal(unknownRes.status, 401);
    assert.equal((await unknownRes.json()).error.code, 'invalid_credentials');

    // 6. Malformed JSON returns 400 invalid_json
    const badJsonRes = await loginRoute(
      new Request('http://127.0.0.1:3000/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '127.0.0.16' },
        body: '{not-valid-json',
      })
    );
    assert.equal(badJsonRes.status, 400);
    assert.equal((await badJsonRes.json()).error.code, 'invalid_json');

    // 7. Staff assigned to inactive outlet returns 403 outlet_inactive (no silent fallback to active default outlet)
    const tenantRes = await client.query('SELECT id FROM core.tenants ORDER BY created_at ASC LIMIT 1');
    const tenantId = String(tenantRes.rows[0].id);
    const deadOutletRes = await client.query(
      `INSERT INTO core.outlets (tenant_id, name, is_default, is_active)
       VALUES ($1, 'Cabang Tutup', false, false)
       RETURNING id`,
      [tenantId]
    );
    const deadOutletId = String(deadOutletRes.rows[0].id);
    const staffDeadRes = await client.query(
      `INSERT INTO core.users (username, pin_hash, full_name, role, is_active)
       VALUES ('kasir.cabangmati', crypt('654321', gen_salt('bf', 10)), 'Kasir Cabang Mati', 'cashier', true)
       RETURNING id`
    );
    const staffDeadId = String(staffDeadRes.rows[0].id);
    await client.query(
      `INSERT INTO core.tenant_memberships (tenant_id, user_id, outlet_id, role, is_active)
       VALUES ($1, $2, $3, 'cashier', true)`,
      [tenantId, staffDeadId, deadOutletId]
    );

    const deadOutletLoginRes = await loginRoute(
      new Request('http://127.0.0.1:3000/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '127.0.0.17' },
        body: JSON.stringify({ username: 'kasir.cabangmati', pin: '654321' }),
      })
    );
    assert.equal(deadOutletLoginRes.status, 403);
    assert.equal((await deadOutletLoginRes.json()).error.code, 'outlet_inactive');
  } finally {
    db.query = originalQuery;
    db.connect = originalConnect;
    await pg.close();
  }
});

test('LoginFormView and StoreSettingsTab omit the removed 30-day remember-me option', async () => {
  const loginSrc = await readFile(path.resolve('components/auth/LoginFormView.tsx'), 'utf8');
  assert.doesNotMatch(loginSrc, /id="remember-me"/);
  assert.doesNotMatch(loginSrc, /Ingat selama 30 hari/);

  const settingsSrc = await readFile(
    path.resolve('components/pos/admin/StoreSettingsTab.tsx'),
    'utf8'
  );
  assert.doesNotMatch(settingsSrc, /id="settings-remember-me-enabled"/);
});
