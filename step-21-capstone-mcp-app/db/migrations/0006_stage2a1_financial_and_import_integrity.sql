-- Stage 2A.1: Financial integrity, explicit over-budget authorization, and CSV row-occurrence PK

-- 1. Immutable-qty + mutable-financial snapshot on goods_receipt_lines
ALTER TABLE public.goods_receipt_lines
  ADD COLUMN IF NOT EXISTS unit_pack_cost_paisa BIGINT,
  ADD COLUMN IF NOT EXISTS line_total_paisa BIGINT;

UPDATE public.goods_receipt_lines grl
SET unit_pack_cost_paisa = pol.unit_pack_cost_paisa,
    line_total_paisa =
      ((grl.accepted_base_qty + grl.damaged_base_qty) / grl.pack_multiplier_snapshot) *
      pol.unit_pack_cost_paisa
FROM public.purchase_order_lines pol
WHERE grl.org_id = pol.org_id
  AND grl.po_line_id = pol.id
  AND (grl.unit_pack_cost_paisa IS NULL OR grl.line_total_paisa IS NULL);

ALTER TABLE public.goods_receipt_lines
  ALTER COLUMN unit_pack_cost_paisa SET DEFAULT 0,
  ALTER COLUMN unit_pack_cost_paisa SET NOT NULL,
  ALTER COLUMN line_total_paisa SET DEFAULT 0,
  ALTER COLUMN line_total_paisa SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'goods_receipt_lines_unit_cost_nonneg'
  ) THEN
    ALTER TABLE public.goods_receipt_lines
      ADD CONSTRAINT goods_receipt_lines_unit_cost_nonneg CHECK (unit_pack_cost_paisa >= 0);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'goods_receipt_lines_line_total_nonneg'
  ) THEN
    ALTER TABLE public.goods_receipt_lines
      ADD CONSTRAINT goods_receipt_lines_line_total_nonneg CHECK (line_total_paisa >= 0);
  END IF;
END
$$;

-- Least-privilege column-level UPDATE: runtime may only revise financial fields on receipt lines,
-- never physical accepted/damaged/expired quantities or lot references.
GRANT UPDATE (unit_pack_cost_paisa, line_total_paisa) ON TABLE public.goods_receipt_lines
  TO stockroom_connector;

-- 2. Separate spent vs committed deltas + receipt-line link + over-budget flag on supplier_price_revisions
ALTER TABLE public.supplier_price_revisions
  ADD COLUMN IF NOT EXISTS receipt_line_id TEXT,
  ADD COLUMN IF NOT EXISTS spent_delta_paisa BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS committed_delta_paisa BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS over_budget_approved BOOLEAN NOT NULL DEFAULT false;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'supplier_price_revisions_receipt_line_fkey'
  ) THEN
    ALTER TABLE public.supplier_price_revisions
      ADD CONSTRAINT supplier_price_revisions_receipt_line_fkey
      FOREIGN KEY (org_id, receipt_line_id)
      REFERENCES public.goods_receipt_lines (org_id, id);
  END IF;
END
$$;

-- 3. Explicit over-budget authorization snapshot on purchase_orders
ALTER TABLE public.purchase_orders
  ADD COLUMN IF NOT EXISTS over_budget_authorized_paisa BIGINT NOT NULL DEFAULT 0
  CHECK (over_budget_authorized_paisa >= 0);

-- 4. Separate input-row occurrence PK (org_id, batch_id, row_number) from applied business-row deduplication
ALTER TABLE public.opening_import_rows
  DROP CONSTRAINT IF EXISTS opening_import_rows_pkey;

ALTER TABLE public.opening_import_rows
  ADD PRIMARY KEY (org_id, batch_id, row_number);
