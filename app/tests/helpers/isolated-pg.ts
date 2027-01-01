import { randomBytes } from 'node:crypto';
import NativePg from 'pg';
import { PGlite } from '@electric-sql/pglite';
import { uuid_ossp } from '@electric-sql/pglite/contrib/uuid_ossp';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';

const SAFE_TEST_DB_PATH_RE = /^\/pos_test_[a-z0-9_]+$/;
const SAFE_PREFIX_RE = /[^a-z0-9_]/g;

export interface IsolatedTestDb {
  nativePool: NativePg.Pool | null;
  pg: {
    query(sql: string, params?: unknown[]): Promise<{ rows: unknown[]; affectedRows?: number | null }>;
    exec(sql: string): Promise<Array<{ rows: unknown[]; affectedRows?: number | null }>>;
    close(): Promise<void>;
  };
}

/**
 * Opens either an isolated PGlite WASM database (when `POS_TEST_DATABASE_URL` is unset)
 * or a brand-new per-test PostgreSQL database cloned from `POS_TEST_DATABASE_URL`
 * that is dropped automatically on `pg.close()`. Prevents collisions when test suites
 * execute concurrently against a shared CI PostgreSQL service container.
 *
 * @param prefix - Short alphanumeric label embedded in the temporary database name.
 * @returns Handle containing optional `nativePool` and unified `pg` wrapper.
 * @example
 * const { nativePool, pg } = await openIsolatedTestDb('integrity');
 */
export async function openIsolatedTestDb(prefix: string): Promise<IsolatedTestDb> {
  const nativeUrl = process.env.POS_TEST_DATABASE_URL;
  if (!nativeUrl) {
    const pglite = new PGlite({ extensions: { uuid_ossp, pgcrypto, pg_trgm } });
    return {
      nativePool: null,
      pg: {
        async query(sql: string, params?: unknown[]) {
          const r = await pglite.query(sql, params);
          return { rows: r.rows, affectedRows: r.affectedRows };
        },
        async exec(sql: string) {
          const res = await pglite.exec(sql);
          return res.map(item => ({ rows: item.rows, affectedRows: item.affectedRows }));
        },
        async close() {
          await pglite.close();
        },
      },
    };
  }

  const parsed = new URL(nativeUrl);
  if (!SAFE_TEST_DB_PATH_RE.test(parsed.pathname)) {
    throw new Error('Use an empty pos_test_* database only.');
  }

  const safePrefix = prefix.toLowerCase().replace(SAFE_PREFIX_RE, '').slice(0, 20) || 'suite';
  const isoName = `pos_test_${safePrefix}_${randomBytes(4).toString('hex')}`;
  const adminClient = new NativePg.Client({ connectionString: nativeUrl });
  await adminClient.connect();
  try {
    await adminClient.query(`CREATE DATABASE "${isoName}"`);
  } finally {
    await adminClient.end();
  }

  const isoUrlObj = new URL(nativeUrl);
  isoUrlObj.pathname = `/${isoName}`;
  const nativePool = new NativePg.Pool({ connectionString: isoUrlObj.toString(), max: 12 });
  const nativeClient = await nativePool.connect();

  return {
    nativePool,
    pg: {
      async query(sql: string, params?: unknown[]) {
        const r = await nativeClient.query(sql, params);
        return { rows: r.rows, affectedRows: r.rowCount };
      },
      async exec(sql: string) {
        const r = await nativeClient.query(sql);
        return (Array.isArray(r) ? r : [r]).map(item => ({ rows: item.rows, affectedRows: item.rowCount }));
      },
      async close() {
        nativeClient.release();
        await nativePool.end();
        const dropClient = new NativePg.Client({ connectionString: nativeUrl });
        await dropClient.connect();
        try {
          try {
            await dropClient.query(`DROP DATABASE IF EXISTS "${isoName}" WITH (FORCE)`);
          } catch {
            await dropClient.query(`DROP DATABASE IF EXISTS "${isoName}"`);
          }
        } finally {
          await dropClient.end();
        }
      },
    },
  };
}
