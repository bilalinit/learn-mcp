-- Stage 2B Phase A & B: Stale price-revision snapshot binding & quantity-independent opening-import business identity

-- 1. Proposal-time state snapshots on supplier_price_revisions
ALTER TABLE public.supplier_price_revisions
  ADD COLUMN IF NOT EXISTS po_version_snapshot INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS effective_unit_cost_snapshot BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS received_packs_snapshot BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS remaining_packs_snapshot BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS receipt_line_cost_snapshot BIGINT;

-- 2. Quantity-independent opening business identity & conflict status on opening_import_rows
ALTER TABLE public.opening_import_rows
  ADD COLUMN IF NOT EXISTS business_identity TEXT,
  ADD COLUMN IF NOT EXISTS applied_base_qty BIGINT;

ALTER TABLE public.opening_import_rows
  DROP CONSTRAINT IF EXISTS opening_import_rows_status_check;

ALTER TABLE public.opening_import_rows
  ADD CONSTRAINT opening_import_rows_status_check
  CHECK (status IN ('applied', 'duplicate_skipped', 'conflict', 'failed'));

CREATE UNIQUE INDEX IF NOT EXISTS opening_import_rows_applied_biz_uidx
  ON public.opening_import_rows (org_id, business_identity)
  WHERE status = 'applied' AND business_identity IS NOT NULL;
