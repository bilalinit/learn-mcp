-- Step 21 Phase C/D: Normalized 3NF Inventory Core Schema
-- Applied ONLY to step-21-test (never staging/production during Stage 2A).

CREATE TABLE IF NOT EXISTS public.product_categories (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS public.products (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  sku TEXT NOT NULL,
  name TEXT NOT NULL,
  category_id TEXT NOT NULL,
  base_unit TEXT NOT NULL,
  reorder_min_base_qty BIGINT NOT NULL DEFAULT 0 CHECK (reorder_min_base_qty >= 0),
  is_active BOOLEAN NOT NULL DEFAULT true,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, category_id) REFERENCES public.product_categories (org_id, id)
);

CREATE TABLE IF NOT EXISTS public.product_packs (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  pack_name TEXT NOT NULL,
  base_unit_multiplier BIGINT NOT NULL CHECK (base_unit_multiplier > 0),
  is_default BOOLEAN NOT NULL DEFAULT false,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, product_id, pack_name),
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, id)
);

CREATE TABLE IF NOT EXISTS public.suppliers (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  is_established BOOLEAN NOT NULL DEFAULT false,
  established_by TEXT,
  established_at TIMESTAMPTZ,
  default_lead_time_days INTEGER NOT NULL DEFAULT 7 CHECK (default_lead_time_days >= 0),
  phone TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  is_active BOOLEAN NOT NULL DEFAULT true,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS public.product_suppliers (
  org_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  supplier_id TEXT NOT NULL,
  lead_time_days INTEGER NOT NULL DEFAULT 7 CHECK (lead_time_days >= 0),
  last_unit_cost_paisa BIGINT NOT NULL DEFAULT 0 CHECK (last_unit_cost_paisa >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, product_id, supplier_id),
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, id),
  FOREIGN KEY (org_id, supplier_id) REFERENCES public.suppliers (org_id, id)
);

CREATE TABLE IF NOT EXISTS public.customers (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  area TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id)
);

CREATE TABLE IF NOT EXISTS public.storage_areas (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS public.inventory_lots (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  supplier_id TEXT,
  storage_area_id TEXT,
  supplier_batch_no TEXT NOT NULL DEFAULT '',
  expiry_date DATE,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  physical_base_qty BIGINT NOT NULL CHECK (physical_base_qty >= 0),
  quarantined_base_qty BIGINT NOT NULL DEFAULT 0 CHECK (
    quarantined_base_qty >= 0 AND quarantined_base_qty <= physical_base_qty
  ),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, id),
  FOREIGN KEY (org_id, supplier_id) REFERENCES public.suppliers (org_id, id),
  FOREIGN KEY (org_id, storage_area_id) REFERENCES public.storage_areas (org_id, id)
);

CREATE INDEX IF NOT EXISTS inventory_lots_fefo_idx
  ON public.inventory_lots (org_id, product_id, expiry_date ASC NULLS LAST, received_at ASC, id ASC);

CREATE TABLE IF NOT EXISTS public.stock_movements (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  lot_id TEXT NOT NULL,
  pack_id TEXT,
  movement_type TEXT NOT NULL CHECK (
    movement_type IN (
      'receipt',
      'dispatch',
      'adjustment',
      'quarantine',
      'quarantine_release',
      'disposal',
      'opening_import'
    )
  ),
  base_qty_delta BIGINT NOT NULL CHECK (base_qty_delta <> 0),
  entered_qty BIGINT NOT NULL CHECK (entered_qty <> 0),
  pack_name_snapshot TEXT NOT NULL,
  pack_multiplier_snapshot BIGINT NOT NULL CHECK (pack_multiplier_snapshot > 0),
  reference_type TEXT NOT NULL,
  reference_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  actor_user_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, operation_id, lot_id, movement_type),
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, id),
  FOREIGN KEY (org_id, lot_id) REFERENCES public.inventory_lots (org_id, id),
  FOREIGN KEY (org_id, pack_id) REFERENCES public.product_packs (org_id, id)
);

CREATE INDEX IF NOT EXISTS stock_movements_product_created_idx
  ON public.stock_movements (org_id, product_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.reservations (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  order_ref TEXT NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN (
      'open',
      'partially_fulfilled',
      'fulfilled',
      'cancelled',
      'partially_fulfilled_cancelled'
    )
  ),
  requested_base_qty BIGINT NOT NULL CHECK (requested_base_qty > 0),
  fulfilled_base_qty BIGINT NOT NULL DEFAULT 0 CHECK (fulfilled_base_qty >= 0),
  cancelled_base_qty BIGINT NOT NULL DEFAULT 0 CHECK (cancelled_base_qty >= 0),
  CHECK (fulfilled_base_qty + cancelled_base_qty <= requested_base_qty),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, customer_id) REFERENCES public.customers (org_id, id),
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, id)
);

CREATE INDEX IF NOT EXISTS reservations_open_product_idx
  ON public.reservations (org_id, product_id, status);

CREATE TABLE IF NOT EXISTS public.dispatches (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  reservation_id TEXT,
  customer_id TEXT,
  reference_no TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  dispatched_by TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, operation_id),
  FOREIGN KEY (org_id, reservation_id) REFERENCES public.reservations (org_id, id),
  FOREIGN KEY (org_id, customer_id) REFERENCES public.customers (org_id, id)
);

CREATE TABLE IF NOT EXISTS public.dispatch_lines (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  dispatch_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  lot_id TEXT NOT NULL,
  base_qty BIGINT NOT NULL CHECK (base_qty > 0),
  entered_qty BIGINT NOT NULL CHECK (entered_qty > 0),
  pack_name_snapshot TEXT NOT NULL,
  pack_multiplier_snapshot BIGINT NOT NULL CHECK (pack_multiplier_snapshot > 0),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, dispatch_id) REFERENCES public.dispatches (org_id, id),
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, id),
  FOREIGN KEY (org_id, lot_id) REFERENCES public.inventory_lots (org_id, id)
);

CREATE TABLE IF NOT EXISTS public.quarantine_records (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  lot_id TEXT NOT NULL,
  quarantined_base_qty BIGINT NOT NULL CHECK (quarantined_base_qty > 0),
  disposed_base_qty BIGINT NOT NULL DEFAULT 0 CHECK (disposed_base_qty >= 0),
  released_base_qty BIGINT NOT NULL DEFAULT 0 CHECK (released_base_qty >= 0),
  CHECK (disposed_base_qty + released_base_qty <= quarantined_base_qty),
  status TEXT NOT NULL CHECK (status IN ('open', 'partially_resolved', 'disposed', 'released')),
  reason TEXT NOT NULL,
  reported_by TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, id),
  FOREIGN KEY (org_id, lot_id) REFERENCES public.inventory_lots (org_id, id)
);

CREATE TABLE IF NOT EXISTS public.quarantine_disposals (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  quarantine_id TEXT NOT NULL,
  disposed_base_qty BIGINT NOT NULL CHECK (disposed_base_qty > 0),
  reason TEXT NOT NULL,
  approved_by TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, operation_id),
  FOREIGN KEY (org_id, quarantine_id) REFERENCES public.quarantine_records (org_id, id)
);

CREATE TABLE IF NOT EXISTS public.stock_adjustments (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  lot_id TEXT NOT NULL,
  expected_before_base_qty BIGINT NOT NULL CHECK (expected_before_base_qty >= 0),
  counted_after_base_qty BIGINT NOT NULL CHECK (counted_after_base_qty >= 0),
  expected_lot_version INTEGER NOT NULL CHECK (expected_lot_version >= 1),
  expected_product_version INTEGER NOT NULL CHECK (expected_product_version >= 1),
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
  requested_by TEXT NOT NULL,
  reviewed_by TEXT,
  self_approved BOOLEAN NOT NULL DEFAULT false,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reviewed_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, id),
  FOREIGN KEY (org_id, lot_id) REFERENCES public.inventory_lots (org_id, id)
);

-- Enable + force RLS on every table
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'product_categories', 'products', 'product_packs', 'suppliers',
    'product_suppliers', 'customers', 'storage_areas', 'inventory_lots',
    'stock_movements', 'reservations', 'dispatches', 'dispatch_lines',
    'quarantine_records', 'quarantine_disposals', 'stock_adjustments'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_tenant_isolation', t);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I USING (org_id = NULLIF(current_setting(''app.tenant_id'', true), '''')) WITH CHECK (org_id = NULLIF(current_setting(''app.tenant_id'', true), ''''))',
      t || '_tenant_isolation',
      t
    );
  END LOOP;
END
$$;

-- Least-privilege runtime grants (append-only tables get SELECT, INSERT only)
GRANT SELECT, INSERT, UPDATE ON TABLE
  public.product_categories,
  public.products,
  public.product_packs,
  public.suppliers,
  public.product_suppliers,
  public.customers,
  public.storage_areas,
  public.inventory_lots,
  public.reservations,
  public.quarantine_records,
  public.stock_adjustments
TO stockroom_connector;

GRANT SELECT, INSERT ON TABLE
  public.stock_movements,
  public.dispatches,
  public.dispatch_lines,
  public.quarantine_disposals
TO stockroom_connector;
