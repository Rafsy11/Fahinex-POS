-- Migration 038: Add branch-scoped 'admin' (Admin Toko / Kepala Cabang) role
-- 100% idempotent, zero table rewrites, verify-upgrade safe.

-- 1. Expand role CHECK constraint on core.users to include 'admin'
DO $$
DECLARE
  v_conname TEXT;
BEGIN
  FOR v_conname IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
    WHERE c.conrelid = 'core.users'::regclass
      AND c.contype = 'c'
      AND a.attname = 'role'
      AND c.conname <> 'chk_users_role_v3'
  LOOP
    EXECUTE format('ALTER TABLE core.users DROP CONSTRAINT IF EXISTS %I', v_conname);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_users_role_v3'
      AND conrelid = 'core.users'::regclass
  ) THEN
    ALTER TABLE core.users
      ADD CONSTRAINT chk_users_role_v3
      CHECK (role IN ('owner', 'admin', 'cashier', 'warehouse', 'agent_operator'));
  END IF;
END $$;

-- 2. Expand role CHECK constraint on core.tenant_memberships to include 'admin'
DO $$
DECLARE
  v_conname TEXT;
BEGIN
  FOR v_conname IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
    WHERE c.conrelid = 'core.tenant_memberships'::regclass
      AND c.contype = 'c'
      AND a.attname = 'role'
      AND c.conname <> 'chk_tenant_memberships_role_v3'
  LOOP
    EXECUTE format('ALTER TABLE core.tenant_memberships DROP CONSTRAINT IF EXISTS %I', v_conname);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_tenant_memberships_role_v3'
      AND conrelid = 'core.tenant_memberships'::regclass
  ) THEN
    ALTER TABLE core.tenant_memberships
      ADD CONSTRAINT chk_tenant_memberships_role_v3
      CHECK (role IN ('owner', 'admin', 'cashier', 'warehouse'));
  END IF;
END $$;
