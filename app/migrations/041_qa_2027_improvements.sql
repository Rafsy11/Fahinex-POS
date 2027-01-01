-- Migration 041: QA 2027 Remediation Schema
-- Covers:
--   - QA-02: Seamless branch reassignment in core.revoke_membership_sessions()
--   - QA-05: Flexible member benefits (member_discount, cashback, free_item) & cashback ledger
--   - QA-06: Validity period (starts_at, expires_at; NULL = permanent) on warung.product_pricing_tiers
--   - QA-07: True per-batch FEFO tracking (warung.product_batches & warung.sale_item_batch_allocations)
--   - QA-18: Early shift-close notification category ('shift_early_close') & shift schedule settings
--   - QA-19: Cashier idle auto-lock minutes setting (0 = off, 15, 20, 30)
-- 100% additive & idempotent; FORCE RLS enforced for pos_app.

-- 1. QA-07: FEFO Product Batches & Sale Batch Allocations
CREATE TABLE IF NOT EXISTS warung.product_batches (
  id            UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  tenant_id     UUID NOT NULL DEFAULT COALESCE(core.current_tenant_id(), core.default_tenant_id())
                  REFERENCES core.tenants(id) ON DELETE CASCADE,
  outlet_id     UUID NOT NULL DEFAULT COALESCE(core.current_outlet_id(), core.default_outlet_id())
                  REFERENCES core.outlets(id) ON DELETE RESTRICT,
  product_id    UUID NOT NULL REFERENCES warung.products(id) ON DELETE CASCADE,
  batch_code    VARCHAR(64) NOT NULL,
  expiry_date   DATE NULL,
  qty_initial   NUMERIC(12,2) NOT NULL CHECK (qty_initial >= 0),
  qty_remaining NUMERIC(12,2) NOT NULL CHECK (qty_remaining >= 0),
  cost_price    NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (cost_price >= 0),
  received_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  note          VARCHAR(250) NOT NULL DEFAULT '',
  created_by    UUID REFERENCES core.users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_product_batches_fefo
  ON warung.product_batches (tenant_id, outlet_id, product_id, expiry_date ASC NULLS LAST, received_at ASC, id ASC)
  WHERE qty_remaining > 0;

CREATE INDEX IF NOT EXISTS idx_product_batches_expiry
  ON warung.product_batches (tenant_id, outlet_id, expiry_date)
  WHERE qty_remaining > 0 AND expiry_date IS NOT NULL;

ALTER TABLE warung.product_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE warung.product_batches FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS p_product_batches_tenant_isolation ON warung.product_batches;
CREATE POLICY p_product_batches_tenant_isolation ON warung.product_batches
  FOR ALL
  USING (
    tenant_id = core.current_tenant_id()
    AND (core.current_outlet_id() IS NULL OR outlet_id = core.current_outlet_id())
  )
  WITH CHECK (
    tenant_id = core.current_tenant_id()
    AND (core.current_outlet_id() IS NULL OR outlet_id = core.current_outlet_id())
  );

CREATE TABLE IF NOT EXISTS warung.sale_item_batch_allocations (
  id                  BIGSERIAL PRIMARY KEY,
  tenant_id           UUID NOT NULL DEFAULT COALESCE(core.current_tenant_id(), core.default_tenant_id())
                        REFERENCES core.tenants(id) ON DELETE CASCADE,
  outlet_id           UUID NOT NULL DEFAULT COALESCE(core.current_outlet_id(), core.default_outlet_id())
                        REFERENCES core.outlets(id) ON DELETE RESTRICT,
  sale_id             UUID NOT NULL REFERENCES warung.sales(id) ON DELETE CASCADE,
  sale_item_id        BIGINT REFERENCES warung.sale_items(id) ON DELETE CASCADE,
  product_id          UUID NOT NULL REFERENCES warung.products(id) ON DELETE CASCADE,
  batch_id            UUID NOT NULL REFERENCES warung.product_batches(id) ON DELETE RESTRICT,
  qty                 NUMERIC(12,2) NOT NULL CHECK (qty > 0),
  cost_price_snapshot NUMERIC(12,2) NOT NULL DEFAULT 0,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_sale_item_batch_alloc_sale
  ON warung.sale_item_batch_allocations (tenant_id, outlet_id, sale_id);

CREATE INDEX IF NOT EXISTS idx_sale_item_batch_alloc_batch
  ON warung.sale_item_batch_allocations (batch_id);

ALTER TABLE warung.sale_item_batch_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE warung.sale_item_batch_allocations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS p_sale_item_batch_allocations_tenant_isolation ON warung.sale_item_batch_allocations;
CREATE POLICY p_sale_item_batch_allocations_tenant_isolation ON warung.sale_item_batch_allocations
  FOR ALL
  USING (
    tenant_id = core.current_tenant_id()
    AND (core.current_outlet_id() IS NULL OR outlet_id = core.current_outlet_id())
  )
  WITH CHECK (
    tenant_id = core.current_tenant_id()
    AND (core.current_outlet_id() IS NULL OR outlet_id = core.current_outlet_id())
  );

-- Backfill 1 initial batch for existing products with stock_qty > 0
INSERT INTO warung.product_batches (
  tenant_id, outlet_id, product_id, batch_code, expiry_date, qty_initial, qty_remaining, cost_price, note
)
SELECT
  p.tenant_id,
  p.outlet_id,
  p.id,
  'BATCH-AWAL',
  p.nearest_expiry_date,
  p.stock_qty,
  p.stock_qty,
  COALESCE(p.cost_price, 0),
  'Migrasi stok awal otomatis'
FROM warung.products p
WHERE p.stock_qty > 0
  AND NOT EXISTS (
    SELECT 1 FROM warung.product_batches b WHERE b.product_id = p.id
  );

-- 2. QA-06: Validity period (NULL = permanent) on warung.product_pricing_tiers
ALTER TABLE warung.product_pricing_tiers
  ADD COLUMN IF NOT EXISTS starts_at  TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_pricing_tiers_validity_window'
      AND conrelid = 'warung.product_pricing_tiers'::regclass
  ) THEN
    ALTER TABLE warung.product_pricing_tiers
      ADD CONSTRAINT chk_pricing_tiers_validity_window
      CHECK (expires_at IS NULL OR starts_at IS NULL OR expires_at >= starts_at);
  END IF;
END $$;

-- 3. QA-05: Member Benefits (member_discount, cashback, free_item) & Cashback Ledger
ALTER TABLE warung.customers
  ADD COLUMN IF NOT EXISTS cashback_balance  NUMERIC(14,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS lifetime_cashback NUMERIC(14,2) NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_customers_cashback_balance_nonneg'
      AND conrelid = 'warung.customers'::regclass
  ) THEN
    ALTER TABLE warung.customers
      ADD CONSTRAINT chk_customers_cashback_balance_nonneg
      CHECK (cashback_balance >= 0 AND lifetime_cashback >= 0);
  END IF;
END $$;

ALTER TABLE warung.sales
  ADD COLUMN IF NOT EXISTS loyalty_cashback_earned   NUMERIC(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS loyalty_cashback_redeemed NUMERIC(12,2) NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS warung.loyalty_cashback_ledger (
  id            BIGSERIAL PRIMARY KEY,
  tenant_id     UUID NOT NULL DEFAULT COALESCE(core.current_tenant_id(), core.default_tenant_id())
                  REFERENCES core.tenants(id) ON DELETE CASCADE,
  outlet_id     UUID NOT NULL DEFAULT COALESCE(core.current_outlet_id(), core.default_outlet_id())
                  REFERENCES core.outlets(id) ON DELETE RESTRICT,
  customer_id   UUID NOT NULL REFERENCES warung.customers(id) ON DELETE CASCADE,
  sale_id       UUID REFERENCES warung.sales(id) ON DELETE SET NULL,
  entry_type    VARCHAR(24) NOT NULL CHECK (entry_type IN ('earn', 'redeem', 'void_reversal', 'manual_adjust')),
  amount_delta  NUMERIC(14,2) NOT NULL,
  balance_after NUMERIC(14,2) NOT NULL CHECK (balance_after >= 0),
  note          VARCHAR(250) NOT NULL DEFAULT '',
  created_by    UUID REFERENCES core.users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_loyalty_cashback_ledger_customer
  ON warung.loyalty_cashback_ledger (tenant_id, outlet_id, customer_id, created_at DESC);

ALTER TABLE warung.loyalty_cashback_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE warung.loyalty_cashback_ledger FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS p_loyalty_cashback_ledger_tenant_isolation ON warung.loyalty_cashback_ledger;
CREATE POLICY p_loyalty_cashback_ledger_tenant_isolation ON warung.loyalty_cashback_ledger
  FOR ALL
  USING (
    tenant_id = core.current_tenant_id()
    AND (core.current_outlet_id() IS NULL OR outlet_id = core.current_outlet_id())
  )
  WITH CHECK (
    tenant_id = core.current_tenant_id()
    AND (core.current_outlet_id() IS NULL OR outlet_id = core.current_outlet_id())
  );

CREATE TABLE IF NOT EXISTS warung.member_benefits (
  id                  UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  tenant_id           UUID NOT NULL DEFAULT COALESCE(core.current_tenant_id(), core.default_tenant_id())
                        REFERENCES core.tenants(id) ON DELETE CASCADE,
  outlet_id           UUID NOT NULL DEFAULT COALESCE(core.current_outlet_id(), core.default_outlet_id())
                        REFERENCES core.outlets(id) ON DELETE RESTRICT,
  name                VARCHAR(120) NOT NULL,
  benefit_type        VARCHAR(24) NOT NULL CHECK (benefit_type IN ('member_discount', 'cashback', 'free_item')),
  target_scope        VARCHAR(16) NOT NULL DEFAULT 'global' CHECK (target_scope IN ('global', 'product', 'category')),
  product_id          UUID NULL REFERENCES warung.products(id) ON DELETE CASCADE,
  target_category     VARCHAR(80) NULL,
  value_type          VARCHAR(16) NOT NULL DEFAULT 'percentage' CHECK (value_type IN ('percentage', 'fixed')),
  benefit_value       NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (benefit_value >= 0),
  max_cashback_amount NUMERIC(12,2) NULL CHECK (max_cashback_amount IS NULL OR max_cashback_amount >= 0),
  min_purchase_amount NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (min_purchase_amount >= 0),
  free_product_id     UUID NULL REFERENCES warung.products(id) ON DELETE SET NULL,
  free_qty            INT NOT NULL DEFAULT 1 CHECK (free_qty >= 1),
  stamps_cost         INT NOT NULL DEFAULT 0 CHECK (stamps_cost >= 0),
  is_active           BOOLEAN NOT NULL DEFAULT true,
  starts_at           TIMESTAMPTZ NULL,
  expires_at          TIMESTAMPTZ NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (expires_at IS NULL OR starts_at IS NULL OR expires_at >= starts_at)
);

CREATE INDEX IF NOT EXISTS idx_member_benefits_scope_active
  ON warung.member_benefits (tenant_id, outlet_id, is_active, benefit_type, created_at DESC);

ALTER TABLE warung.member_benefits ENABLE ROW LEVEL SECURITY;
ALTER TABLE warung.member_benefits FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS p_member_benefits_tenant_isolation ON warung.member_benefits;
CREATE POLICY p_member_benefits_tenant_isolation ON warung.member_benefits
  FOR ALL
  USING (
    tenant_id = core.current_tenant_id()
    AND (core.current_outlet_id() IS NULL OR outlet_id = core.current_outlet_id())
  )
  WITH CHECK (
    tenant_id = core.current_tenant_id()
    AND (core.current_outlet_id() IS NULL OR outlet_id = core.current_outlet_id())
  );

-- 4. QA-18 & QA-19: Early shift-close notification category + shift schedule & idle lock settings
DO $$
DECLARE
  c_name text;
BEGIN
  FOR c_name IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = 'warung'
      AND rel.relname = 'owner_notifications'
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) ILIKE '%category%'
  LOOP
    EXECUTE format('ALTER TABLE warung.owner_notifications DROP CONSTRAINT %I', c_name);
  END LOOP;

  ALTER TABLE warung.owner_notifications
    ADD CONSTRAINT chk_owner_notifications_category
    CHECK (
      category IN (
        'warehouse_restock',
        'warehouse_product_create',
        'discount_proposal',
        'single_session_alert',
        'shift_early_close'
      )
    );
END $$;

ALTER TABLE core.outlets
  ADD COLUMN IF NOT EXISTS shift_closing_time                  VARCHAR(5) NULL,
  ADD COLUMN IF NOT EXISTS shift_early_close_threshold_minutes INT NOT NULL DEFAULT 30,
  ADD COLUMN IF NOT EXISTS shift_min_duration_minutes          INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS idle_lock_minutes                   INT NOT NULL DEFAULT 0;

ALTER TABLE core.store_settings
  ADD COLUMN IF NOT EXISTS shift_closing_time                  VARCHAR(5) NULL,
  ADD COLUMN IF NOT EXISTS shift_early_close_threshold_minutes INT NOT NULL DEFAULT 30,
  ADD COLUMN IF NOT EXISTS shift_min_duration_minutes          INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS idle_lock_minutes                   INT NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_outlets_shift_schedule_and_lock'
      AND conrelid = 'core.outlets'::regclass
  ) THEN
    ALTER TABLE core.outlets
      ADD CONSTRAINT chk_outlets_shift_schedule_and_lock
      CHECK (
        (shift_closing_time IS NULL OR shift_closing_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$')
        AND shift_early_close_threshold_minutes BETWEEN 0 AND 240
        AND shift_min_duration_minutes BETWEEN 0 AND 1440
        AND idle_lock_minutes IN (0, 15, 20, 30)
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_store_settings_shift_schedule_and_lock'
      AND conrelid = 'core.store_settings'::regclass
  ) THEN
    ALTER TABLE core.store_settings
      ADD CONSTRAINT chk_store_settings_shift_schedule_and_lock
      CHECK (
        (shift_closing_time IS NULL OR shift_closing_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$')
        AND shift_early_close_threshold_minutes BETWEEN 0 AND 240
        AND shift_min_duration_minutes BETWEEN 0 AND 1440
        AND idle_lock_minutes IN (0, 15, 20, 30)
      );
  END IF;
END $$;

-- 5. QA-02: Migrate active sessions in-place on pure branch reassignment
CREATE OR REPLACE FUNCTION core.revoke_membership_sessions()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
  IF OLD.role IS DISTINCT FROM NEW.role
     OR OLD.is_active IS DISTINCT FROM NEW.is_active
     OR (OLD.outlet_id IS DISTINCT FROM NEW.outlet_id AND NEW.outlet_id IS NULL) THEN
    DELETE FROM core.sessions
    WHERE user_id = NEW.user_id
      AND tenant_id = NEW.tenant_id;
  ELSIF OLD.outlet_id IS DISTINCT FROM NEW.outlet_id
        AND NEW.is_active = true
        AND NEW.outlet_id IS NOT NULL THEN
    UPDATE core.sessions
    SET outlet_id = NEW.outlet_id
    WHERE user_id = NEW.user_id
      AND tenant_id = NEW.tenant_id;
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_revoke_membership_sessions ON core.tenant_memberships;
CREATE TRIGGER trg_revoke_membership_sessions
  AFTER UPDATE ON core.tenant_memberships
  FOR EACH ROW EXECUTE FUNCTION core.revoke_membership_sessions();

-- 6. Least-privilege runtime role grants
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pos_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON warung.product_batches, warung.member_benefits TO pos_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON warung.sale_item_batch_allocations TO pos_app;
    GRANT SELECT, INSERT ON warung.loyalty_cashback_ledger TO pos_app;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA warung TO pos_app;
  END IF;
END $$;
