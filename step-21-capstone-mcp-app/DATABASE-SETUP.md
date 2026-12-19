# Stockroom Inventory — Database & Infrastructure Setup (Step 21)

Stage 5B verified PostgreSQL through 0007 on production with matching SHA-256 values and D1 through 0007 by name and schema. Test and staging also use PostgreSQL through 0007. Production began with no identities or business data and remained empty. The restricted connector read all 29 forced-RLS application tables and lacked migration history and schema creation privileges. Never use owner queries as evidence of runtime isolation. See RELEASE.md before publication.

## 1. Overview
- **Auth & Business-Role Database (Cloudflare D1):**
  - Staging: `learn-mcp-step-21-staging-auth` (`202fcb13-f501-4ad9-86b3-8aef1066b2cd`)
  - Production: `learn-mcp-step-21-auth` (`4f7c6baf-dd62-41a8-9b05-6ca2b2a36182`)
  - Local development/testing: Miniflare D1 simulation from `migrations/*.sql`.
- **Business Database (Neon PostgreSQL 17, `aws-us-east-1`, project `learn-mcp-step-21` / `little-breeze-48534060`):**
  - `main` (`br-raspy-sky-avbkxcir`) — clean schema root, no traffic or test data.
  - `step-21-test` (`br-bitter-sun-avr3102h`) — isolated automated integration testing.
  - `step-21-staging` (`br-hidden-darkness-av75rmiv`) — staging database behind `learn-mcp-step-21-staging-db` (`cb51fb5661984e51b2e958eef750ffa5`, caching disabled).
  - `step-21` (`br-steep-waterfall-avgvllyz`) — production database behind `learn-mcp-step-21-db` (`40d829169c74464d8ca342006914673d`, caching disabled).

## 2. Runtime Connector & Least-Privilege Roles
- **Migration Owner:** `neondb_owner` (used only by `scripts/migrate.ts` and `scripts/provision-connector.ts` from `.dev.vars.db` / `.dev.vars.test`, never in Worker runtime).
- **Runtime Connector:** `stockroom_connector` (independent password per branch):
  - Non-owner, `NOSUPERUSER`, `NOCREATEDB`, `NOCREATEROLE`, `NOBYPASSRLS`.
  - Migration 0002 revokes broad default privileges. Use explicit table and column grants, no schema creation or migration history access.
  - All tenant-owned tables enforce `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` bound to transaction-local `NULLIF(current_setting('app.tenant_id', true), '')`.

## 3. Required Local Files (Git-Ignored)
- `.dev.vars`: `BETTER_AUTH_SECRET`, `REQUEST_STATE_SECRET` (local dev only).
- `.dev.vars.db`: `DATABASE_URL` (local `step21_dev`), `STAGING_DATABASE_URL`, `STEP21_DATABASE_URL`.
- `.dev.vars.test`: `TEST_DATABASE_URL` (`neondb_owner` on `step-21-test`), `TEST_HYPERDRIVE_DATABASE_URL` (`stockroom_connector` on `step-21-test`).
- `.env`: `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` (local `step21_dev`).

See `.dev.vars.example` and `.env.example` for sanitized templates.

## 4. Commands & Verification
- Apply D1 migrations locally: automatic in `vitest.do-unit.config.ts` / `cf dev`.
- Apply D1 migrations remotely: `node node_modules/cf/bin/cf d1 migrations apply <d1-uuid> --dir ./migrations`.
- Apply Neon infrastructure migration: `npm run db:migrate -- --target test` (or `staging`, `STEP21`).
- Provision/rotate connector password: `STEP21_NEW_CONNECTOR_PASSWORD=<secret> npm run db:connector -- --target <target>`.
- Verify `step-21-test` connector privileges & fail-closed RLS: `npm run db:verify-test`.

## 5. Troubleshooting Fresh Databases
- On Neon, `neondb_owner` cannot execute `ALTER ROLE ... NOSUPERUSER NOBYPASSRLS NOREPLICATION` because it is not a PostgreSQL superuser. Create/alter `stockroom_connector` with `LOGIN PASSWORD` only (PostgreSQL defaults new roles to `NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`), then verify privileges via `scripts/verify-db-foundation.ts`.
- Hosted Worker secrets (`BETTER_AUTH_SECRET`, `REQUEST_STATE_SECRET`) are installed independently on staging and production. Keep them out of Actions.

## Stage 2A Database Hardening & Migration State

1. **Runtime Privilege Hardening (`db/migrations/0002_runtime_privilege_hardening.sql`):**
   - Applied to `step-21-test`, `step-21-staging`, and `step-21` (while `0001_infra_foundation.sql` remains untouched with SHA-256 `a13654fdef35b4307e4f7e578b5a5d76a960b6b6f62b4c7a759239db793f746a`).
   - Sets `ALTER ROLE stockroom_connector WITH NOINHERIT`, revokes `neondb_owner` default ACLs (`ALTER DEFAULT PRIVILEGES`), revokes all grants on `public.schema_migrations` from `PUBLIC` and `stockroom_connector`, revokes broad table/sequence grants, and grants explicit least-privilege permissions per table.
   - Enforced by `scripts/connector-policy.ts`, `scripts/provision-connector.ts`, and `scripts/verify-db-foundation.ts` (`42501` `insufficient_privilege` probes inside rolled-back transactions on `test`; read-only `information_schema`/`pg_class` inspection on `staging` and `STEP21`).

2. **Migration Ceiling (`scripts/migrate.ts`):**
   - `INFRA_MIGRATION_CEILING = "0002"` prevents `0003+` business migrations from running against `staging` or `STEP21` unless `--allow-business-migrations` is explicitly passed in a later authorized stage.
   - `0003_inventory_core.sql`, `0004_purchasing_and_budgets.sql`, `0005_governance_idempotency_audit.sql`, `0006_stage2a1_financial_and_import_integrity.sql`, and `0007_stage2b_revisions_and_opening_identity.sql` are applied **to `step-21-test`, `step-21-staging` and `step-21`** (23 new tenant tables + `event_outbox.dedupe_key`, all with `ENABLE` and `FORCE ROW LEVEL SECURITY`; `goods_receipt_lines` grants column-level `UPDATE (unit_pack_cost_paisa, line_total_paisa)` only; `opening_import_rows` uses `PRIMARY KEY (org_id, batch_id, row_number)` and `opening_import_rows_applied_biz_uidx` on `(org_id, business_identity)`).

3. **Local D1 Invitation Concurrency (`migrations/0005_invitation_pending_unique.sql`):**
   - Applied to local Miniflare D1 during tests (`test/durable-objects-unit.test.ts`); not applied to remote D1 in Stage 2A.
   - Enforces at most one pending invitation per `("organizationId", LOWER("email"))`.
## Stage 2B.1 membership receipts

Local D1 migration 0006_membership_receipts.sql adds the company-scoped receipt table and a batch assertion table with a self-clearing trigger. Apply through the local Workers test harness. Production completed 0005 through 0007 in Stage 5B. PostgreSQL uses the existing 0005 dispatch and idempotency tables. No new Neon migration is required.

## Stage 2B.2

Local D1 migration 0007_receipt_privacy.sql follows 0006. It invalidates legacy replay bodies, preserves tombstones and indexes expiration. D1 migrations through 0007 are complete on staging and production. The Durable Object initializes its delivery claim table locally on construction. This stage adds no PostgreSQL migration.
