-- Step 10: Per-company playbook data table (sales targets, product terms, sign-off steps)
-- with forced row-level security (app.tenant_id), least-privilege connector grants,
-- and Lesson 19.10 TRUNCATE revocation.

CREATE TABLE IF NOT EXISTS public.company_playbooks (
  org_id TEXT PRIMARY KEY,
  sales_targets TEXT NOT NULL DEFAULT '' CHECK (char_length(sales_targets) <= 500),
  product_terms TEXT NOT NULL DEFAULT '' CHECK (char_length(product_terms) <= 500),
  sign_off_steps TEXT NOT NULL DEFAULT '' CHECK (char_length(sign_off_steps) <= 500),
  updated_by TEXT NOT NULL DEFAULT 'system' CHECK (char_length(updated_by) <= 128),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_playbooks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON public.company_playbooks;
CREATE POLICY tenant_isolation_policy ON public.company_playbooks
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.company_playbooks
  TO stockroom_connector;

REVOKE TRUNCATE ON public.company_playbooks
  FROM PUBLIC, stockroom_connector, neondb_owner;
