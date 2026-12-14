-- Step 12 hardening (L1, L7, L9):
-- 1) Persist submission-time UTC default_order_date on public.order_imports.
-- 2) Enforce rows_done + rows_failed <= total_rows at the database level.
-- 3) Restrict stockroom_connector UPDATE grants on public.order_imports to mutable
--    progress/status columns only, and revoke unnecessary UPDATE on public.order_import_rows.

ALTER TABLE public.order_imports
  ADD COLUMN IF NOT EXISTS default_order_date DATE NOT NULL DEFAULT (now() AT TIME ZONE 'UTC')::date;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conname = 'order_imports_row_counts_check'
      AND conrelid = 'public.order_imports'::regclass
  ) THEN
    ALTER TABLE public.order_imports
      ADD CONSTRAINT order_imports_row_counts_check
      CHECK (rows_done + rows_failed <= total_rows);
  END IF;
END
$$;

REVOKE UPDATE ON public.order_imports FROM stockroom_connector;
GRANT UPDATE (
  status,
  rows_done,
  rows_failed,
  refusal_reason,
  updated_at,
  completed_at
) ON public.order_imports TO stockroom_connector;

REVOKE UPDATE ON public.order_import_rows FROM stockroom_connector;
