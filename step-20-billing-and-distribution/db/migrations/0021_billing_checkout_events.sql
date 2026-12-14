ALTER TABLE public.company_subscriptions ADD CONSTRAINT reserved_billing_scope CHECK (org_id <> '__billing_route_v1__');
CREATE TABLE public.billing_checkout_sessions(
 org_id text NOT NULL REFERENCES public.company_subscriptions(org_id),
 environment text NOT NULL CHECK(environment IN ('staging','production')),
 operation uuid NOT NULL, intended text NOT NULL CHECK(intended IN ('pro','business')),
 created_at timestamptz NOT NULL DEFAULT now(), session_id text, expires_at timestamptz,
 PRIMARY KEY(org_id,environment,operation), UNIQUE(environment,session_id),
 CHECK ((session_id IS NULL)=(expires_at IS NULL))
);
CREATE TABLE public.billing_events(
 org_id text NOT NULL, environment text NOT NULL, operation uuid NOT NULL,
 event_id text NOT NULL, recorded_at timestamptz NOT NULL DEFAULT now(),
 revision integer NOT NULL CHECK(revision>1), document text NOT NULL, proof text NOT NULL,
 PRIMARY KEY(org_id,environment,event_id), UNIQUE(org_id,revision),
 FOREIGN KEY(org_id,environment,operation) REFERENCES public.billing_checkout_sessions(org_id,environment,operation)
);
CREATE TABLE public.billing_routes(
 org_id text NOT NULL CHECK(org_id='__billing_route_v1__'),
 locator text NOT NULL, sealed text NOT NULL, PRIMARY KEY(org_id,locator)
);
ALTER TABLE public.billing_checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_checkout_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_access ON public.billing_checkout_sessions FOR ALL
 USING(org_id=nullif(current_setting('app.tenant_id',true),''))
 WITH CHECK(org_id=nullif(current_setting('app.tenant_id',true),''));
REVOKE ALL ON public.billing_checkout_sessions FROM PUBLIC,stockroom_connector;
REVOKE TRUNCATE ON public.billing_checkout_sessions FROM CURRENT_USER,neondb_owner;
GRANT SELECT,INSERT ON public.billing_checkout_sessions TO stockroom_connector;
ALTER TABLE public.billing_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_access ON public.billing_events FOR ALL
 USING(org_id=nullif(current_setting('app.tenant_id',true),''))
 WITH CHECK(org_id=nullif(current_setting('app.tenant_id',true),''));
REVOKE ALL ON public.billing_events FROM PUBLIC,stockroom_connector;
REVOKE TRUNCATE ON public.billing_events FROM CURRENT_USER,neondb_owner;
GRANT SELECT,INSERT ON public.billing_events TO stockroom_connector;
ALTER TABLE public.billing_routes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_routes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_access ON public.billing_routes FOR ALL
 USING(org_id=nullif(current_setting('app.tenant_id',true),''))
 WITH CHECK(org_id=nullif(current_setting('app.tenant_id',true),''));
REVOKE ALL ON public.billing_routes FROM PUBLIC,stockroom_connector;
REVOKE TRUNCATE ON public.billing_routes FROM CURRENT_USER,neondb_owner;
GRANT SELECT,INSERT ON public.billing_routes TO stockroom_connector;
GRANT UPDATE(session_id,expires_at) ON public.billing_checkout_sessions TO stockroom_connector;
