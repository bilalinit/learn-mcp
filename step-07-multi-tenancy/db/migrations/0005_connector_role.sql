-- Step 06: Create least-privilege runtime connector role without BYPASSRLS.
-- Password is applied via parameterized set_config() inside scripts/migrate.ts
-- so zero secrets or credentials ever appear in committed SQL migrations.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'stockroom_connector'
  ) THEN
    CREATE ROLE stockroom_connector
      WITH LOGIN
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOINHERIT
      NOREPLICATION
      NOBYPASSRLS;
  ELSE
    ALTER ROLE stockroom_connector
      WITH LOGIN
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOINHERIT
      NOREPLICATION
      NOBYPASSRLS;
  END IF;
END
$$;

REVOKE ALL ON SCHEMA public, staging FROM stockroom_connector;
GRANT USAGE ON SCHEMA public, staging TO stockroom_connector;

REVOKE ALL ON ALL TABLES IN SCHEMA public, staging FROM stockroom_connector;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public, staging FROM stockroom_connector;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public, staging FROM stockroom_connector;

GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.categories,
     public.customers,
     public.products,
     public.orders,
     public.order_items
  TO stockroom_connector;

GRANT SELECT
  ON staging.flat_sales
  TO stockroom_connector;
