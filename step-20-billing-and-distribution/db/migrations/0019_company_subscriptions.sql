CREATE TABLE public.company_subscriptions (
  org_id text NOT NULL CHECK (length(org_id) BETWEEN 1 AND 128 AND org_id !~ '[[:space:]:/]'),
  PRIMARY KEY (org_id),
  plan_code text NOT NULL DEFAULT 'free',
  plan_version integer NOT NULL DEFAULT 1,
  status text NOT NULL DEFAULT 'free' CHECK (status IN ('free','active','scheduled','cancelled')),
  effective_from timestamptz NOT NULL DEFAULT transaction_timestamp(),
  paid_through timestamptz,
  next_plan text,
  next_version integer,
  change_at timestamptz,
  cancelled_at timestamptz,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  entitlement_version integer NOT NULL DEFAULT 1 CHECK (entitlement_version BETWEEN 1 AND revision),
  stripe_customer_id text UNIQUE CHECK (length(btrim(stripe_customer_id)) BETWEEN 1 AND 255),
  stripe_subscription_id text UNIQUE CHECK (length(btrim(stripe_subscription_id)) BETWEEN 1 AND 255),
  last_event_at timestamptz,
  last_event_id text,
  FOREIGN KEY (org_id, plan_code, plan_version)
    REFERENCES public.billing_plans (org_id, plan_code, plan_version),
  FOREIGN KEY (org_id, next_plan, next_version)
    REFERENCES public.billing_plans (org_id, plan_code, plan_version),
  CHECK ((last_event_at IS NULL) = (last_event_id IS NULL)),
  CHECK (last_event_id IS NULL OR length(btrim(last_event_id)) BETWEEN 1 AND 255),
  CHECK (isfinite(effective_from) AND (paid_through IS NULL OR isfinite(paid_through))),
  CHECK ((status IN ('free','cancelled') AND plan_code = 'free' AND paid_through IS NULL
          AND stripe_customer_id IS NULL AND stripe_subscription_id IS NULL)
      OR (status IN ('active','scheduled') AND plan_code <> 'free' AND paid_through IS NOT NULL
          AND paid_through > effective_from AND stripe_customer_id IS NOT NULL AND stripe_subscription_id IS NOT NULL)),
  CHECK ((status = 'cancelled' AND cancelled_at IS NOT NULL AND cancelled_at = effective_from)
      OR (status <> 'cancelled' AND cancelled_at IS NULL)),
  CHECK ((status = 'scheduled' AND next_plan IS NOT NULL AND next_version IS NOT NULL
          AND change_at IS NOT NULL AND change_at > effective_from AND change_at <= paid_through
          AND (next_plan = 'free' OR (plan_code = 'business' AND next_plan = 'pro')))
      OR (status <> 'scheduled' AND next_plan IS NULL AND next_version IS NULL AND change_at IS NULL))
);

ALTER TABLE public.company_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_subscriptions FORCE ROW LEVEL SECURITY;
CREATE POLICY company_subscriptions_tenant ON public.company_subscriptions FOR ALL
  USING (org_id = nullif(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = nullif(current_setting('app.tenant_id', true), ''));

REVOKE ALL ON public.company_subscriptions FROM PUBLIC, stockroom_connector;
GRANT SELECT, INSERT (org_id) ON public.company_subscriptions TO stockroom_connector;
REVOKE TRUNCATE ON public.company_subscriptions FROM CURRENT_USER, neondb_owner, stockroom_connector, PUBLIC;
