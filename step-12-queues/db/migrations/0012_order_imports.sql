-- Step 12: Background bulk order imports (idempotent batch processing + per-row outcomes)
-- with forced row-level security, composite org_id keys, and least-privilege grants.

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS import_id TEXT,
  ADD COLUMN IF NOT EXISTS import_row_number INTEGER,
  ADD CONSTRAINT orders_import_row_check CHECK (
    (import_id IS NULL AND import_row_number IS NULL)
    OR (
      import_id IS NOT NULL
      AND length(trim(import_id)) > 0
      AND import_row_number IS NOT NULL
      AND import_row_number >= 1
    )
  );

CREATE UNIQUE INDEX IF NOT EXISTS orders_org_import_row_uidx
  ON public.orders (org_id, import_id, import_row_number)
  WHERE import_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.order_imports (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL CHECK (length(trim(import_id)) > 0),
  user_id TEXT NOT NULL CHECK (length(trim(user_id)) > 0),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'processing', 'completed', 'completed_with_errors', 'refused', 'failed')),
  total_rows INTEGER NOT NULL CHECK (total_rows >= 1),
  rows_done INTEGER NOT NULL DEFAULT 0 CHECK (rows_done >= 0),
  rows_failed INTEGER NOT NULL DEFAULT 0 CHECK (rows_failed >= 0),
  refusal_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, import_id)
);

CREATE INDEX IF NOT EXISTS order_imports_org_user_created_idx
  ON public.order_imports (org_id, user_id, created_at DESC, import_id DESC);

CREATE TABLE IF NOT EXISTS public.order_import_rows (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  row_number INTEGER NOT NULL CHECK (row_number >= 1),
  outcome TEXT NOT NULL CHECK (outcome IN ('done', 'failed')),
  order_id TEXT,
  error_reason TEXT,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id)
    REFERENCES public.order_imports (org_id, import_id)
    ON DELETE CASCADE,
  CHECK (
    (outcome = 'done' AND order_id IS NOT NULL AND error_reason IS NULL)
    OR (outcome = 'failed' AND error_reason IS NOT NULL AND length(trim(error_reason)) > 0)
  )
);

CREATE INDEX IF NOT EXISTS order_import_rows_failed_idx
  ON public.order_import_rows (org_id, import_id, row_number ASC)
  WHERE outcome = 'failed';

ALTER TABLE public.order_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_imports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON public.order_imports;
CREATE POLICY tenant_isolation_policy ON public.order_imports
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE public.order_import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_import_rows FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON public.order_import_rows;
CREATE POLICY tenant_isolation_policy ON public.order_import_rows
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

GRANT SELECT, INSERT, UPDATE
  ON public.order_imports,
     public.order_import_rows
  TO stockroom_connector;

REVOKE TRUNCATE ON
  public.order_imports,
  public.order_import_rows
FROM PUBLIC, stockroom_connector, neondb_owner;
