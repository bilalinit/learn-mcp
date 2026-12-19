/**
 * Authoritative Step 21 runtime connector policy.
 * Used by provisioning, migration ceiling checks, and verification scripts.
 */
export const RUNTIME_CONNECTOR_ROLE = "stockroom_connector";
export const MIGRATION_OWNER_ROLE = "neondb_owner";
export const INFRA_MIGRATION_CEILING = "0002";

export const EXPECTED_CONNECTOR_FLAGS = {
  rolsuper: false,
  rolinherit: false,
  rolcreatedb: false,
  rolcreaterole: false,
  rolbypassrls: false,
} as const;

export const FORBIDDEN_RUNTIME_TABLES = ["schema_migrations"] as const;

export const REQUIRED_FOUNDATION_RLS_TABLES = [
  "company_settings",
  "event_outbox",
] as const;

export const EXPECTED_FOUNDATION_TABLE_PRIVS: Record<string, readonly string[]> = {
  company_settings: ["INSERT", "SELECT", "UPDATE"],
  event_outbox: ["INSERT", "SELECT", "UPDATE"],
};
