-- Step 21 Phase C/D: Purchasing, Monthly Budgets, Goods Receipts, and Price Revisions
-- Applied ONLY to step-21-test (never staging/production during Stage 2A).

CREATE TABLE IF NOT EXISTS public.purchasing_budget_periods (
  org_id TEXT NOT NULL,
  period_month TEXT NOT NULL CHECK (period_month ~ '^\d{4}-\d{2}$'),
  budget_limit_paisa BIGINT NOT NULL CHECK (budget_limit_paisa >= 0),
  committed_paisa BIGINT NOT NULL DEFAULT 0 CHECK (committed_paisa >= 0),
  spent_paisa BIGINT NOT NULL DEFAULT 0 CHECK (spent_paisa >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, period_month)
);

CREATE TABLE IF NOT EXISTS public.purchase_orders (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  supplier_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN (
      'draft',
      'pending_approval',
      'approved',
      'placed',
      'partially_received',
      'received',
      'rejected',
      'cancelled',
      'partially_received_cancelled'
    )
  ),
  supplier_is_established_snapshot BOOLEAN NOT NULL,
  total_paisa BIGINT NOT NULL DEFAULT 0 CHECK (total_paisa >= 0),
  committed_paisa BIGINT NOT NULL DEFAULT 0 CHECK (committed_paisa >= 0),
  spent_paisa BIGINT NOT NULL DEFAULT 0 CHECK (spent_paisa >= 0),
  cancelled_paisa BIGINT NOT NULL DEFAULT 0 CHECK (cancelled_paisa >= 0),
  budget_period_month TEXT CHECK (budget_period_month IS NULL OR budget_period_month ~ '^\d{4}-\d{2}$'),
  placed_business_date DATE,
  expected_delivery_date DATE,
  requires_owner_approval BOOLEAN NOT NULL DEFAULT false,
  approval_reason TEXT NOT NULL DEFAULT '',
  over_budget_approved BOOLEAN NOT NULL DEFAULT false,
  created_by TEXT NOT NULL,
  approved_by TEXT,
  self_approved BOOLEAN NOT NULL DEFAULT false,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  placed_at TIMESTAMPTZ,
  approved_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, supplier_id) REFERENCES public.suppliers (org_id, id)
);

CREATE INDEX IF NOT EXISTS purchase_orders_supplier_date_idx
  ON public.purchase_orders (org_id, supplier_id, placed_business_date, status);

CREATE TABLE IF NOT EXISTS public.purchase_order_lines (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  purchase_order_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  pack_id TEXT,
  pack_name_snapshot TEXT NOT NULL,
  pack_multiplier_snapshot BIGINT NOT NULL CHECK (pack_multiplier_snapshot > 0),
  ordered_pack_qty BIGINT NOT NULL CHECK (ordered_pack_qty > 0),
  ordered_base_qty BIGINT NOT NULL CHECK (ordered_base_qty > 0),
  received_accepted_base_qty BIGINT NOT NULL DEFAULT 0 CHECK (received_accepted_base_qty >= 0),
  received_damaged_base_qty BIGINT NOT NULL DEFAULT 0 CHECK (received_damaged_base_qty >= 0),
  cancelled_base_qty BIGINT NOT NULL DEFAULT 0 CHECK (cancelled_base_qty >= 0),
  CHECK (received_accepted_base_qty + received_damaged_base_qty + cancelled_base_qty <= ordered_base_qty),
  unit_pack_cost_paisa BIGINT NOT NULL CHECK (unit_pack_cost_paisa >= 0),
  line_total_paisa BIGINT NOT NULL CHECK (line_total_paisa >= 0),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, purchase_order_id) REFERENCES public.purchase_orders (org_id, id),
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, id),
  FOREIGN KEY (org_id, pack_id) REFERENCES public.product_packs (org_id, id)
);

CREATE TABLE IF NOT EXISTS public.goods_receipts (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  purchase_order_id TEXT NOT NULL,
  received_by TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  operation_id TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, operation_id),
  FOREIGN KEY (org_id, purchase_order_id) REFERENCES public.purchase_orders (org_id, id)
);

CREATE TABLE IF NOT EXISTS public.goods_receipt_lines (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  receipt_id TEXT NOT NULL,
  po_line_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  lot_id TEXT NOT NULL,
  accepted_base_qty BIGINT NOT NULL DEFAULT 0 CHECK (accepted_base_qty >= 0),
  damaged_base_qty BIGINT NOT NULL DEFAULT 0 CHECK (damaged_base_qty >= 0),
  expired_base_qty BIGINT NOT NULL DEFAULT 0 CHECK (expired_base_qty >= 0),
  CHECK (accepted_base_qty + damaged_base_qty > 0),
  pack_name_snapshot TEXT NOT NULL,
  pack_multiplier_snapshot BIGINT NOT NULL CHECK (pack_multiplier_snapshot > 0),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, receipt_id) REFERENCES public.goods_receipts (org_id, id),
  FOREIGN KEY (org_id, po_line_id) REFERENCES public.purchase_order_lines (org_id, id),
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, id),
  FOREIGN KEY (org_id, lot_id) REFERENCES public.inventory_lots (org_id, id)
);

CREATE TABLE IF NOT EXISTS public.supplier_price_revisions (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  purchase_order_id TEXT NOT NULL,
  po_line_id TEXT NOT NULL,
  receipt_id TEXT,
  scope TEXT NOT NULL CHECK (scope IN ('remaining_quantity', 'specific_receipt', 'entire_line')),
  original_unit_pack_cost_paisa BIGINT NOT NULL CHECK (original_unit_pack_cost_paisa >= 0),
  proposed_unit_pack_cost_paisa BIGINT NOT NULL CHECK (proposed_unit_pack_cost_paisa >= 0),
  affected_pack_qty BIGINT NOT NULL CHECK (affected_pack_qty > 0),
  delta_paisa BIGINT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
  proposed_by TEXT NOT NULL,
  reviewed_by TEXT,
  self_approved BOOLEAN NOT NULL DEFAULT false,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reviewed_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, purchase_order_id) REFERENCES public.purchase_orders (org_id, id),
  FOREIGN KEY (org_id, po_line_id) REFERENCES public.purchase_order_lines (org_id, id),
  FOREIGN KEY (org_id, receipt_id) REFERENCES public.goods_receipts (org_id, id)
);

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'purchasing_budget_periods', 'purchase_orders', 'purchase_order_lines',
    'goods_receipts', 'goods_receipt_lines', 'supplier_price_revisions'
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

GRANT SELECT, INSERT, UPDATE ON TABLE
  public.purchasing_budget_periods,
  public.purchase_orders,
  public.purchase_order_lines,
  public.supplier_price_revisions
TO stockroom_connector;

GRANT SELECT, INSERT ON TABLE
  public.goods_receipts,
  public.goods_receipt_lines
TO stockroom_connector;
