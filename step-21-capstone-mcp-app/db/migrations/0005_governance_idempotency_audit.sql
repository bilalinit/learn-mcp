-- Step 21 Phase C/D/G/H/I: Governance, Append-Only Audit & Approvals, Idempotency, Workflow Prep, CSV Imports, and Outbox Dedupe
-- Applied ONLY to step-21-test (never staging/production during Stage 2A).

CREATE TABLE IF NOT EXISTS public.approval_history (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  entity_version INTEGER NOT NULL CHECK (entity_version >= 1),
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
  actor_user_id TEXT NOT NULL,
  self_approved BOOLEAN NOT NULL DEFAULT false,
  reason TEXT NOT NULL,
  snapshot_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id)
);

CREATE TABLE IF NOT EXISTS public.business_audit_log (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  actor_user_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  reason TEXT,
  before_json JSONB,
  after_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id)
);

CREATE TABLE IF NOT EXISTS public.operation_idempotency (
  org_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  operation_id TEXT NOT NULL UNIQUE,
  actor_user_id TEXT NOT NULL,
  operation_type TEXT NOT NULL,
  args_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('committed')),
  result_json JSONB NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS public.workflow_dispatch_state (
  org_id TEXT NOT NULL,
  workflow_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  workflow_instance_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending_start', 'started', 'completed', 'failed')),
  last_error TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, workflow_type, entity_id)
);

CREATE TABLE IF NOT EXISTS public.opening_import_batches (
  org_id TEXT NOT NULL,
  id TEXT NOT NULL,
  file_sha256 TEXT NOT NULL,
  total_rows INTEGER NOT NULL CHECK (total_rows >= 0),
  succeeded_rows INTEGER NOT NULL CHECK (succeeded_rows >= 0),
  failed_rows INTEGER NOT NULL CHECK (failed_rows >= 0),
  actor_user_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id)
);

CREATE TABLE IF NOT EXISTS public.opening_import_rows (
  org_id TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  row_identity TEXT NOT NULL,
  row_number INTEGER NOT NULL CHECK (row_number >= 1),
  sku TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('applied', 'duplicate_skipped', 'failed')),
  error_reason TEXT,
  PRIMARY KEY (org_id, batch_id, row_identity),
  FOREIGN KEY (org_id, batch_id) REFERENCES public.opening_import_batches (org_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS opening_import_rows_applied_uidx
  ON public.opening_import_rows (org_id, row_identity)
  WHERE status = 'applied';

ALTER TABLE public.event_outbox
  ADD COLUMN IF NOT EXISTS dedupe_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS event_outbox_org_dedupe_uidx
  ON public.event_outbox (org_id, event_type, dedupe_key)
  WHERE dedupe_key IS NOT NULL;

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'approval_history', 'business_audit_log', 'operation_idempotency',
    'workflow_dispatch_state', 'opening_import_batches', 'opening_import_rows'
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

-- Append-only history tables receive SELECT, INSERT only
GRANT SELECT, INSERT ON TABLE
  public.approval_history,
  public.business_audit_log,
  public.opening_import_batches,
  public.opening_import_rows
TO stockroom_connector;

GRANT SELECT, INSERT, UPDATE ON TABLE
  public.operation_idempotency,
  public.workflow_dispatch_state
TO stockroom_connector;
