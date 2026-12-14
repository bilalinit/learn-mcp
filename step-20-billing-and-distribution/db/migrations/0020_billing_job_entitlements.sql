-- Serialize subscription changes with job admission and effect transactions
-- without granting the connector UPDATE on company_subscriptions.
CREATE FUNCTION public.lock_billing_change() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(OLD.org_id, 202002));
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF NEW.org_id <> OLD.org_id OR NEW.revision <= OLD.revision
     OR NEW.entitlement_version < OLD.entitlement_version THEN
    RAISE EXCEPTION 'Invalid subscription revision';
  END IF;
  IF OLD.plan_code <> 'free' AND
     (NEW.plan_code = 'free' OR NEW.stripe_subscription_id IS DISTINCT FROM OLD.stripe_subscription_id
      OR OLD.paid_through <= clock_timestamp()
      OR (OLD.next_plan = 'free' AND OLD.change_at <= clock_timestamp()))
     AND NEW.entitlement_version <= OLD.entitlement_version THEN
    RAISE EXCEPTION 'Revocation requires a new entitlement version';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.lock_billing_change() FROM PUBLIC, stockroom_connector;
CREATE TRIGGER serialize_billing_changes BEFORE UPDATE OR DELETE ON public.company_subscriptions
  FOR EACH ROW EXECUTE FUNCTION public.lock_billing_change();

CREATE TABLE public.billing_job_entitlements (
  org_id text NOT NULL REFERENCES public.company_subscriptions(org_id),
  operation_id uuid NOT NULL,
  requester text NOT NULL CHECK (length(requester) BETWEEN 1 AND 128),
  operation_digest text NOT NULL CHECK (operation_digest ~ '^[0-9a-f]{64}$'),
  issued_ms bigint NOT NULL CHECK (issued_ms > 0),
  kind text NOT NULL CHECK (kind IN ('report','import')),
  report_id text,
  import_id text,
  period date NOT NULL CHECK (extract(day FROM period) = 1),
  entitlement_version integer NOT NULL CHECK (entitlement_version > 0),
  paid boolean NOT NULL,
  accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  dispatch text NOT NULL DEFAULT 'pending' CHECK (dispatch IN ('pending','sent','uncertain')),
  state text NOT NULL DEFAULT 'accepted' CHECK (state IN ('accepted','running','completed','stopped')),
  reason text CHECK (length(reason) BETWEEN 1 AND 256),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (org_id, operation_id),
  UNIQUE (org_id, report_id),
  UNIQUE (org_id, import_id),
  FOREIGN KEY (org_id, report_id) REFERENCES public.sales_reports(org_id,run_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, import_id) REFERENCES public.order_imports(org_id,import_id) ON DELETE CASCADE,
  CHECK ((kind='report')=(report_id IS NOT NULL) AND (kind='import')=(import_id IS NOT NULL)),
  CHECK ((state='stopped')=(reason IS NOT NULL))
);
ALTER TABLE public.billing_job_entitlements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_job_entitlements FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON public.billing_job_entitlements FOR ALL
  USING (org_id = nullif(current_setting('app.tenant_id',true),''))
  WITH CHECK (org_id = nullif(current_setting('app.tenant_id',true),''));
REVOKE ALL ON public.billing_job_entitlements FROM PUBLIC, stockroom_connector;
GRANT SELECT, INSERT (org_id, operation_id, requester, operation_digest, issued_ms,
  kind, report_id, import_id, period, entitlement_version, paid),
  UPDATE (dispatch, state, reason, updated_at)
  ON public.billing_job_entitlements TO stockroom_connector;
REVOKE TRUNCATE ON public.billing_job_entitlements FROM CURRENT_USER, neondb_owner, PUBLIC, stockroom_connector;
