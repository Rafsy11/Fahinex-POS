-- Migration 039: Dual-mode POS layout ('retail' | 'catalog') and optional product thumbnail images.
-- 100% idempotent, zero table rewrites, verify-upgrade safe.

-- 1. Store/outlet default cashier layout mode
ALTER TABLE core.outlets
  ADD COLUMN IF NOT EXISTS pos_layout_mode TEXT NOT NULL DEFAULT 'retail';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_outlets_pos_layout_mode'
      AND conrelid = 'core.outlets'::regclass
  ) THEN
    ALTER TABLE core.outlets
      ADD CONSTRAINT chk_outlets_pos_layout_mode
      CHECK (pos_layout_mode IN ('retail', 'catalog'));
  END IF;
END $$;

ALTER TABLE core.store_settings
  ADD COLUMN IF NOT EXISTS pos_layout_mode TEXT NOT NULL DEFAULT 'retail';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_store_settings_pos_layout_mode'
      AND conrelid = 'core.store_settings'::regclass
  ) THEN
    ALTER TABLE core.store_settings
      ADD CONSTRAINT chk_store_settings_pos_layout_mode
      CHECK (pos_layout_mode IN ('retail', 'catalog'));
  END IF;
END $$;

-- 2. Optional product thumbnail image (WebP/JPEG/PNG data URL <= 60 KB) + 12-hex SHA-256 content hash
ALTER TABLE warung.products
  ADD COLUMN IF NOT EXISTS image_data TEXT,
  ADD COLUMN IF NOT EXISTS image_hash TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_products_image_hash_format'
      AND conrelid = 'warung.products'::regclass
  ) THEN
    ALTER TABLE warung.products
      ADD CONSTRAINT chk_products_image_hash_format
      CHECK (image_hash IS NULL OR image_hash ~ '^[0-9a-f]{12}$');
  END IF;
END $$;
