-- Step 07: Per-company settings table with forced row-level security,
-- least-privilege connector grants, and Lesson 19.10 TRUNCATE revocation.

CREATE TABLE IF NOT EXISTS public.company_settings (
  org_id TEXT PRIMARY KEY,
  currency CHAR(3) NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start INTEGER NOT NULL DEFAULT 1 CHECK (fiscal_year_start BETWEEN 1 AND 12),
  sales_threshold NUMERIC(12, 2) NOT NULL DEFAULT 1000.00 CHECK (sales_threshold >= 0),
  updated_by TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON public.company_settings;
CREATE POLICY tenant_isolation_policy ON public.company_settings
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.company_settings
  TO stockroom_connector;

REVOKE TRUNCATE ON public.company_settings
  FROM PUBLIC, stockroom_connector, neondb_owner;
