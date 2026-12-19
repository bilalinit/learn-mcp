-- Step 21 Phase A: Runtime Privilege Hardening (Stage 2A)
-- Preserves 0001_infra_foundation.sql unchanged while revoking excessive table,
-- sequence, and default-privilege grants from stockroom_connector.

ALTER ROLE stockroom_connector WITH NOINHERIT;

-- Remove broad default privileges on future tables/sequences created by neondb_owner.
ALTER DEFAULT PRIVILEGES FOR ROLE neondb_owner IN SCHEMA public
  REVOKE ALL ON TABLES FROM stockroom_connector;
ALTER DEFAULT PRIVILEGES FOR ROLE neondb_owner IN SCHEMA public
  REVOKE ALL ON SEQUENCES FROM stockroom_connector;

-- Revoke all runtime access to internal migration tracking and broad objects.
REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC, stockroom_connector;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM stockroom_connector;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM stockroom_connector;

-- Ensure schema usage only (no CREATE in public).
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO stockroom_connector;

-- Explicit least-privilege grants for Stage 1C foundation tables only.
GRANT SELECT, INSERT, UPDATE ON TABLE public.company_settings TO stockroom_connector;
GRANT SELECT, INSERT, UPDATE ON TABLE public.event_outbox TO stockroom_connector;
GRANT USAGE, SELECT ON SEQUENCE public.event_outbox_seq_seq TO stockroom_connector;
