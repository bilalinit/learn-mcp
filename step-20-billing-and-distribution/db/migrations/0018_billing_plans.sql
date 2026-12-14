CREATE TABLE public.billing_plans (
  org_id text NOT NULL CHECK (length(org_id) BETWEEN 1 AND 128 AND org_id !~ '[[:space:]:/]'),
  plan_code text NOT NULL,
  plan_version integer NOT NULL CHECK (plan_version = 1),
  currency text NOT NULL CHECK (currency = 'USD'),
  monthly_cents integer NOT NULL,
  tool_calls integer NOT NULL,
  reports integer NOT NULL,
  imports integer NOT NULL,
  dashboards boolean NOT NULL DEFAULT true CHECK (dashboards),
  sales_insights boolean NOT NULL DEFAULT true CHECK (sales_insights),
  PRIMARY KEY (org_id, plan_code, plan_version),
  CHECK ((plan_code, monthly_cents, tool_calls, reports, imports) IN
    (('free', 0, 100, 2, 1), ('pro', 1900, 2000, 25, 20), ('business', 4900, 10000, 100, 100)))
);

ALTER TABLE public.billing_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_plans FORCE ROW LEVEL SECURITY;
CREATE POLICY billing_plans_tenant ON public.billing_plans FOR ALL
  USING (org_id = nullif(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = nullif(current_setting('app.tenant_id', true), ''));

REVOKE ALL ON public.billing_plans FROM PUBLIC, stockroom_connector;
GRANT SELECT, INSERT ON public.billing_plans TO stockroom_connector;
REVOKE TRUNCATE ON public.billing_plans FROM CURRENT_USER, neondb_owner, stockroom_connector, PUBLIC;
