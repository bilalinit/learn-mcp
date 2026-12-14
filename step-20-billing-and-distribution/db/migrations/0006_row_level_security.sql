-- Step 06: Production pagination index, forced row-level security on every
-- business table (all roles), and Lesson 19.10 leak closures.

CREATE INDEX IF NOT EXISTS orders_org_date_id_desc_idx
  ON public.orders (org_id, order_date DESC, order_id DESC);

ALTER TABLE public.categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.categories FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON public.categories;
CREATE POLICY tenant_isolation_policy ON public.categories
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE public.customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON public.customers;
CREATE POLICY tenant_isolation_policy ON public.customers
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.products FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON public.products;
CREATE POLICY tenant_isolation_policy ON public.products
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON public.orders;
CREATE POLICY tenant_isolation_policy ON public.orders
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE public.order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_items FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON public.order_items;
CREATE POLICY tenant_isolation_policy ON public.order_items
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE staging.flat_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON staging.flat_sales;
CREATE POLICY tenant_isolation_policy ON staging.flat_sales
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE staging.sales_1nf ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.sales_1nf FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON staging.sales_1nf;
CREATE POLICY tenant_isolation_policy ON staging.sales_1nf
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

-- Lesson 19.10: RLS does not govern TRUNCATE; revoke TRUNCATE from both roles and PUBLIC.
REVOKE TRUNCATE ON
  public.categories,
  public.customers,
  public.products,
  public.orders,
  public.order_items,
  staging.flat_sales,
  staging.sales_1nf
FROM PUBLIC, stockroom_connector, neondb_owner;

REVOKE CREATE ON SCHEMA staging FROM PUBLIC, stockroom_connector;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public, staging FROM PUBLIC, stockroom_connector;

-- Lesson 19.10 guard: verify zero SECURITY DEFINER functions, materialized views,
-- non-security_invoker views, or schema CREATE privileges reachable by connector.
DO $$
DECLARE
  bad_fn_count INTEGER;
  bad_view_count INTEGER;
BEGIN
  IF has_schema_privilege('stockroom_connector', 'public', 'CREATE')
     OR has_schema_privilege('stockroom_connector', 'staging', 'CREATE') THEN
    RAISE EXCEPTION 'stockroom_connector must not hold CREATE on public or staging';
  END IF;

  SELECT COUNT(*)
  INTO bad_fn_count
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname IN ('public', 'staging')
    AND p.prosecdef = true
    AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_depend d
      WHERE d.objid = p.oid AND d.deptype = 'e'
    );

  IF bad_fn_count > 0 THEN
    RAISE EXCEPTION 'Disallowed SECURITY DEFINER function(s) found in public/staging (%).', bad_fn_count;
  END IF;

  SELECT COUNT(*)
  INTO bad_view_count
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname IN ('public', 'staging')
    AND (
      c.relkind = 'm'
      OR (
        c.relkind = 'v'
        AND NOT ('security_invoker=true' = ANY(COALESCE(c.reloptions, ARRAY[]::text[])))
      )
    );

  IF bad_view_count > 0 THEN
    RAISE EXCEPTION 'Disallowed materialized or non-security_invoker view(s) found (%).', bad_view_count;
  END IF;
END
$$;
