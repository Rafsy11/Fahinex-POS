-- Migration 040: Optional Tax Engine (PPN/PB1/Non-PKP) & Structured Bulk Stock Opname
-- 100% additive & idempotent; preserves all existing rows and columns, FORCE RLS enforced.

-- 1. Optional tax settings on core.outlets and legacy core.store_settings
ALTER TABLE core.outlets
  ADD COLUMN IF NOT EXISTS tax_enabled   BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS tax_label     VARCHAR(24) NOT NULL DEFAULT 'PPN',
  ADD COLUMN IF NOT EXISTS tax_rate_pct  NUMERIC(5,2) NOT NULL DEFAULT 11.00,
  ADD COLUMN IF NOT EXISTS tax_inclusive BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS store_npwp    VARCHAR(32) NOT NULL DEFAULT '';

ALTER TABLE core.store_settings
  ADD COLUMN IF NOT EXISTS tax_enabled   BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS tax_label     VARCHAR(24) NOT NULL DEFAULT 'PPN',
  ADD COLUMN IF NOT EXISTS tax_rate_pct  NUMERIC(5,2) NOT NULL DEFAULT 11.00,
  ADD COLUMN IF NOT EXISTS tax_inclusive BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS store_npwp    VARCHAR(32) NOT NULL DEFAULT '';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_outlets_tax_rate_pct'
      AND conrelid = 'core.outlets'::regclass
  ) THEN
    ALTER TABLE core.outlets
      ADD CONSTRAINT chk_outlets_tax_rate_pct
      CHECK (tax_rate_pct >= 0 AND tax_rate_pct <= 50);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_store_settings_tax_rate_pct'
      AND conrelid = 'core.store_settings'::regclass
  ) THEN
    ALTER TABLE core.store_settings
      ADD CONSTRAINT chk_store_settings_tax_rate_pct
      CHECK (tax_rate_pct >= 0 AND tax_rate_pct <= 50);
  END IF;
END $$;

-- 2. Immutable tax snapshot columns on warung.sales
ALTER TABLE warung.sales
  ADD COLUMN IF NOT EXISTS tax_label       VARCHAR(24) NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS tax_rate_pct    NUMERIC(5,2) NOT NULL DEFAULT 0.00,
  ADD COLUMN IF NOT EXISTS tax_inclusive   BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS tax_base_amount NUMERIC(12,2) NOT NULL DEFAULT 0.00,
  ADD COLUMN IF NOT EXISTS tax_amount      NUMERIC(12,2) NOT NULL DEFAULT 0.00;

-- Allow exclusive tax to be added on top of subtotal - discount - loyalty_reward_discount
ALTER TABLE warung.sales DROP CONSTRAINT IF EXISTS sales_valid_amounts_v22;
ALTER TABLE warung.sales ADD CONSTRAINT sales_valid_amounts_v22
  CHECK (
    subtotal >= 0
    AND discount >= 0
    AND COALESCE(loyalty_reward_discount, 0) >= 0
    AND COALESCE(tax_amount, 0) >= 0
    AND total_amount = subtotal - discount - COALESCE(loyalty_reward_discount, 0)
      + CASE WHEN COALESCE(tax_inclusive, true) THEN 0 ELSE COALESCE(tax_amount, 0) END
    AND total_amount >= 0
    AND payment_received >= 0
    AND change_given >= 0
    AND COALESCE(split_cash_amount, 0) >= 0
    AND COALESCE(split_qris_amount, 0) >= 0
  ) NOT VALID;

-- 3. Recreate warung.v_daily_summary with security_invoker=true, tax_collected, and inclusive tax excluded from gross_margin
DROP VIEW IF EXISTS warung.v_daily_summary;
CREATE VIEW warung.v_daily_summary WITH (security_invoker = true) AS
WITH sale_totals AS (
  SELECT
    id,
    tenant_id,
    outlet_id,
    created_at,
    total_amount,
    payment_method,
    split_cash_amount,
    split_qris_amount,
    discount,
    COALESCE(loyalty_reward_discount, 0::numeric) AS loyalty_reward_discount,
    COALESCE(tax_amount, 0::numeric) AS tax_amount,
    COALESCE(tax_inclusive, true) AS tax_inclusive
  FROM warung.sales
  WHERE status = 'completed'
),
item_totals AS (
  SELECT
    si.sale_id,
    SUM(
      si.subtotal - COALESCE(
        si.consignment_cost_snapshot,
        (SELECT cl.cost_share FROM warung.consignment_ledger cl WHERE cl.sale_item_id = si.id LIMIT 1),
        si.cost_price_snapshot
      ) * si.qty
    ) AS items_margin
  FROM warung.sale_items si
  GROUP BY si.sale_id
)
SELECT
  date_trunc('day', s.created_at) AS sale_date,
  COUNT(DISTINCT s.id) AS transaction_count,
  SUM(s.total_amount) AS gross_revenue,
  SUM(
    CASE
      WHEN s.payment_method = 'cash' THEN s.total_amount
      WHEN s.payment_method = 'split' THEN s.split_cash_amount
      ELSE 0::numeric
    END
  ) AS cash_revenue,
  SUM(
    CASE
      WHEN s.payment_method = 'qris' THEN s.total_amount
      WHEN s.payment_method = 'split' THEN s.split_qris_amount
      ELSE 0::numeric
    END
  ) AS qris_revenue,
  SUM(
    CASE
      WHEN s.payment_method = 'transfer' THEN s.total_amount
      ELSE 0::numeric
    END
  ) AS transfer_revenue,
  SUM(COALESCE(i.items_margin, 0::numeric))
    - SUM(s.discount)
    - SUM(s.loyalty_reward_discount)
    - SUM(CASE WHEN s.tax_inclusive THEN s.tax_amount ELSE 0::numeric END) AS gross_margin,
  s.tenant_id,
  s.outlet_id,
  SUM(s.tax_amount) AS tax_collected
FROM sale_totals s
LEFT JOIN item_totals i ON s.id = i.sale_id
GROUP BY s.tenant_id, s.outlet_id, date_trunc('day', s.created_at)
ORDER BY date_trunc('day', s.created_at) DESC;

-- 4. Append-only structured bulk stock opname sessions and line items
CREATE TABLE IF NOT EXISTS warung.stock_opname_sessions (
  id                   UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  tenant_id            UUID NOT NULL DEFAULT COALESCE(core.current_tenant_id(), core.default_tenant_id())
                         REFERENCES core.tenants(id) ON DELETE CASCADE,
  outlet_id            UUID NOT NULL DEFAULT COALESCE(core.current_outlet_id(), core.default_outlet_id())
                         REFERENCES core.outlets(id) ON DELETE RESTRICT,
  code                 VARCHAR(40) NOT NULL,
  note                 VARCHAR(250) NOT NULL DEFAULT '',
  total_items_counted  INTEGER NOT NULL DEFAULT 0 CHECK (total_items_counted >= 0),
  total_variance_items INTEGER NOT NULL DEFAULT 0 CHECK (total_variance_items >= 0),
  total_variance_qty   NUMERIC(12,2) NOT NULL DEFAULT 0.00,
  total_variance_value NUMERIC(14,2) NOT NULL DEFAULT 0.00,
  created_by           UUID REFERENCES core.users(id) ON DELETE SET NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS warung.stock_opname_items (
  id                       BIGSERIAL PRIMARY KEY,
  tenant_id                UUID NOT NULL DEFAULT COALESCE(core.current_tenant_id(), core.default_tenant_id())
                             REFERENCES core.tenants(id) ON DELETE CASCADE,
  outlet_id                UUID NOT NULL DEFAULT COALESCE(core.current_outlet_id(), core.default_outlet_id())
                             REFERENCES core.outlets(id) ON DELETE RESTRICT,
  session_id               UUID NOT NULL REFERENCES warung.stock_opname_sessions(id) ON DELETE CASCADE,
  product_id               UUID NOT NULL REFERENCES warung.products(id) ON DELETE CASCADE,
  product_name_snapshot    VARCHAR(150) NOT NULL,
  product_barcode_snapshot VARCHAR(64) NOT NULL DEFAULT '',
  system_qty               NUMERIC(12,2) NOT NULL,
  physical_qty             NUMERIC(12,2) NOT NULL CHECK (physical_qty >= 0),
  variance_qty             NUMERIC(12,2) NOT NULL,
  cost_price_snapshot      NUMERIC(12,2) NOT NULL DEFAULT 0.00,
  variance_value           NUMERIC(14,2) NOT NULL DEFAULT 0.00
);

CREATE INDEX IF NOT EXISTS idx_stock_opname_sessions_scope
  ON warung.stock_opname_sessions (tenant_id, outlet_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_stock_opname_items_session
  ON warung.stock_opname_items (session_id);

ALTER TABLE warung.stock_opname_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE warung.stock_opname_sessions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS p_stock_opname_sessions_tenant_isolation ON warung.stock_opname_sessions;
CREATE POLICY p_stock_opname_sessions_tenant_isolation ON warung.stock_opname_sessions
  FOR ALL
  USING (
    tenant_id = core.current_tenant_id()
    AND (core.current_outlet_id() IS NULL OR outlet_id = core.current_outlet_id())
  )
  WITH CHECK (
    tenant_id = core.current_tenant_id()
    AND (core.current_outlet_id() IS NULL OR outlet_id = core.current_outlet_id())
  );

ALTER TABLE warung.stock_opname_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE warung.stock_opname_items FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS p_stock_opname_items_tenant_isolation ON warung.stock_opname_items;
CREATE POLICY p_stock_opname_items_tenant_isolation ON warung.stock_opname_items
  FOR ALL
  USING (
    tenant_id = core.current_tenant_id()
    AND (core.current_outlet_id() IS NULL OR outlet_id = core.current_outlet_id())
  )
  WITH CHECK (
    tenant_id = core.current_tenant_id()
    AND (core.current_outlet_id() IS NULL OR outlet_id = core.current_outlet_id())
  );

-- 5. Least-privilege grants for pos_app runtime role
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pos_app') THEN
    GRANT SELECT, INSERT ON warung.stock_opname_sessions, warung.stock_opname_items TO pos_app;
    GRANT SELECT ON warung.v_daily_summary TO pos_app;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA warung TO pos_app;
  END IF;
END $$;
