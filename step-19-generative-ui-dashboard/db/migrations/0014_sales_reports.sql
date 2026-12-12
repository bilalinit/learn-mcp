-- Step 13: Durable year-end sales report runs driven by Cloudflare Workflows.
-- One row per Workflow run, keyed by (org_id, run_id), so a retried step always
-- upserts the same row instead of duplicating work or corrupting totals.
-- Forced row-level security and least-privilege grants match 0001-0013. The
-- tenant context GUC is app.tenant_id, set per transaction by forTenantOnClient.

CREATE TABLE IF NOT EXISTS public.sales_reports (
  org_id TEXT NOT NULL,
  run_id TEXT NOT NULL CHECK (length(trim(run_id)) > 0),
  starter_user_id TEXT NOT NULL CHECK (length(trim(starter_user_id)) > 0),
  report_year INTEGER NOT NULL CHECK (report_year BETWEEN 2000 AND 2100),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN (
    'queued',
    'running',
    'waiting_for_approval',
    'published',
    'refused',
    'failed',
    'timed_out'
  )),
  current_step TEXT NOT NULL DEFAULT 'queued' CHECK (length(trim(current_step)) > 0),
  summary_json JSONB CHECK (
    summary_json IS NULL OR jsonb_typeof(summary_json) = 'object'
  ),
  approved_by_user_id TEXT,
  approved_at TIMESTAMPTZ,
  published_at TIMESTAMPTZ,
  error_message TEXT,
  refusal_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, run_id),
  CHECK ((approved_by_user_id IS NULL) = (approved_at IS NULL)),
  CHECK (status <> 'published' OR published_at IS NOT NULL),
  CHECK (
    status <> 'refused'
    OR (refusal_reason IS NOT NULL AND length(trim(refusal_reason)) > 0)
  )
);

CREATE INDEX IF NOT EXISTS sales_reports_org_starter_created_idx
  ON public.sales_reports (org_id, starter_user_id, created_at DESC, run_id DESC);

ALTER TABLE public.sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_reports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON public.sales_reports;
CREATE POLICY tenant_isolation_policy ON public.sales_reports
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

GRANT SELECT, INSERT ON public.sales_reports TO stockroom_connector;
-- Only the mutable run columns may be updated; keys, starter and report year stay fixed.
GRANT UPDATE (
  status,
  current_step,
  summary_json,
  approved_by_user_id,
  approved_at,
  published_at,
  error_message,
  refusal_reason,
  updated_at
) ON public.sales_reports TO stockroom_connector;

REVOKE TRUNCATE ON public.sales_reports
  FROM PUBLIC, stockroom_connector, neondb_owner;
