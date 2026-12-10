# Tenancy Architecture & Decision Record (Step 11 Baseline)

**Status:** Step 11 Per-User State with Durable Objects  
**Product:** Stockroom Sales MCP Server (`learn-mcp-step-11`)  
**Scope:** Multi-tenant isolation, per-request tenant context, shared vs. dedicated database routing, per-company settings & member lifecycle, and per-user `UserState` Durable Object (`org:<orgId>:user:<userId>`). See [RETRIEVAL.md](./RETRIEVAL.md) for pgvector retrieval isolation.

---

## 1. Isolation Models Comparison

Following the [Neon Multitenancy Guide](https://neon.com/docs/guides/multitenancy) and *The AI Agent Factory* (Lessons 18.9–18.14 and 19.7–19.12), there are three primary ways to isolate tenant data in Postgres on Neon:

| Dimension | 1. Shared Schema + Row-Level Security (Pool) | 2. Schema per Tenant (Bridge) | 3. Database / Neon Project per Tenant (Silo) |
| :--- | :--- | :--- | :--- |
| **How it works** | All tenants share `public.*` and `staging.*` tables keyed by `org_id`. Every transaction sets `set_config('app.tenant_id', $1, true)` and Postgres enforces `FORCE ROW LEVEL SECURITY` under a `NOBYPASSRLS` role (`stockroom_connector`). | One Postgres database holds a separate schema (`tenant_<id>.*`) per company; queries set `search_path` per transaction or qualify schema names. | Each enterprise tenant has its own Postgres database (on a shared branch/cluster or its own Neon project) accessed through its own Cloudflare Hyperdrive config. |
| **Isolation** | **Logical isolation.** Strong when enforced by composite `(org_id, ...)` PKs/FKs, `FORCE ROW LEVEL SECURITY`, `NOBYPASSRLS`, and `REVOKE TRUNCATE`, but shares the same tables, catalog, and compute. A missing RLS policy on a new table or a `BYPASSRLS` leak exposes rows. | **Namespace isolation.** Tables are separate per tenant, but all schemas share the same database catalog, connection pool, and Postgres instance. Bugs in `search_path` resetting on pooled connections can leak across schemas. | **Physical / database-level isolation.** Separate catalogs, separate tables, separate Hyperdrive configs, and (with a Neon project per tenant) separate compute, storage, and endpoints. Zero risk of an unguarded `WHERE` clause reading another tenant's rows. |
| **Cost** | **Lowest.** One Neon database and one Hyperdrive config serve hundreds or thousands of small companies on the free/pooled tier. | **Medium-low storage, high catalog overhead.** One database and compute, but thousands of schemas bloat `pg_catalog` (`pg_class`, `pg_attribute`) and slow planning/pooling. | **Highest.** Dedicated Hyperdrive configs (and dedicated Neon projects/computes at scale). Neon's scale-to-zero mitigates idle compute cost, though branch/project counts still matter on free plans. |
| **Migrations** | **Single migration target.** Applying `db/migrations/*.sql` updates every shared-tier tenant atomically in one run. | **Fan-out across N schemas.** Every migration must loop over every tenant schema; partial failures leave schemas out of sync and bloat lock/catalog contention. | **Fan-out across dedicated DBs + shared DB.** One script must apply numbered migrations to the shared DB and every dedicated tenant DB in order so tools never see schema drift. |
| **Noisy neighbours** | **Shared contention.** One tenant's heavy import or unindexed query shares I/O, CPU, and Hyperdrive connections with all shared tenants unless rate-limited. | **Shared contention.** Separate tables do not isolate CPU, memory, WAL, or connection pool capacity inside one database. | **Isolated (strongest with project-per-tenant).** Dedicated connection pool (Hyperdrive config) and, when placed in its own Neon project, dedicated compute/I/O. |
| **Backups & restore** | **Coarse.** Point-in-time recovery (PITR) restores the whole shared database; restoring one company requires selective export/import into a branch. | **Medium.** Can `pg_dump --schema` one tenant, but PITR still operates at the branch/database level. | **Granular.** Database-level dump/restore—and with project-per-tenant, independent Neon PITR, branching, and retention schedules per customer. |
| **Compliance** | Suitable for standard B2B SaaS; does not satisfy enterprise contracts requiring physical database separation, customer-specific encryption/retention, or regional pinning. | Rarely satisfies strict compliance audits because all tenants still share one Postgres database and WAL stream. | Meets strict enterprise/regulatory isolation requirements (separate DB/project, independent offboarding/deletion, regional residency when using separate Neon projects). |

---

## 2. Architecture Decision

We adopt a **hybrid two-tier isolation model** behind one uniform data layer:

1. **`shared` tier (default for small distributors & standard customers): Shared schema with forced Row-Level Security.**
   - Tenants share the primary `neondb` database on the `step-11` Neon branch through the shared `HYPERDRIVE` binding (`learn-mcp-step-11-db`, query caching disabled).
   - Every business table carries `org_id` in its primary key and composite foreign keys, has `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY`, and is queried strictly via `stockroom_connector` (`NOBYPASSRLS`) inside `forTenant()` (`BEGIN` + `SELECT set_config('app.tenant_id', $1, true)` + `COMMIT`/`ROLLBACK`).
2. **`enterprise` tier (large retailers requiring database isolation): Dedicated Neon Postgres database.**
   - Enterprise tenants are routed to their own Postgres database through a dedicated Hyperdrive config (`HYPERDRIVE_ENTERPRISE` / `learn-mcp-step-11-enterprise-db`, query caching disabled).
   - **Neon 10-branch free-tier constraint:** To stay within Neon's 10-branch free cap while keeping earlier step branches untouched, Step 11 uses the dedicated enterprise database (`neondb_enterprise`) **inside the `step-11` Neon branch** (branched from `step-10`) rather than consuming an extra branch. In production, the exact same `tenants` + Hyperdrive binding architecture allows promoting an enterprise tenant to its own Neon project/region without changing any MCP tool code.
   - Even on a dedicated database, we apply the **exact same numbered migrations** (`db/migrations/*.sql`), `org_id` columns, `stockroom_connector` (`NOBYPASSRLS`), and forced RLS inside `forTenant()`, eliminating schema drift and giving defense-in-depth.
3. **Per-user strongly consistent state (`UserState` Durable Object):**
   - Each signed-in user gets an isolated SQLite-backed `UserState` Durable Object named strictly from the verified token & D1 context via `tenantObjectName(tenant, "user")` (`org:<orgId>:user:<userId>`), never from tool inputs.
   - Even if the exact same `userId` belongs to two companies, each company gets its own `UserState` instance holding that user's draft order (`add_to_draft`, `view_draft`, `clear_draft`, `submit_draft`), 24-hour cleanup alarm, and exact 20/min write-tool rate limit.

### Why we reject Schema-per-Tenant
Schema-per-tenant combines the migration fan-out pain of database-per-tenant with the noisy-neighbour and catalog-bloat problems of a shared database, without giving enterprise customers true database-level separation or independent Hyperdrive pools.

---

## 3. Known Limitation: No-Email Invitation Flow

In Step 07, the server **does not send outbound email** (no SMTP, Resend, or transactional email provider is configured):

- **`invite_member` is out-of-band link delivery:** An admin calling `invite_member` creates a `pending` Better Auth `invitation` row in D1 (`learn-mcp-step-09-auth`) and returns the `invitationId` and `/accept-invitation?id=<invitationId>` link directly in the tool output. The admin shares that link with the invitee manually.
- **Strict verification on `/accept-invitation`:** Because invitation links could be forwarded or intercepted, `/accept-invitation` must **never** accept an invitation solely from the link ID. It requires:
  1. An active signed-in Better Auth browser session (`getSession()`).
  2. A verified user email (`session.user.emailVerified === true`).
  3. An exact, case-insensitive match between `session.user.email` and `invitation.email`, plus `invitation.status === "pending"` and `invitation.expiresAt > now`.
- **Dev/test implication:** Better Auth's `emailAndPassword` sign-up creates users with `emailVerified = false` unless verified. Until an email verification provider is wired in a later step, production/runtime refuses unverified accounts on `/accept-invitation`, and automated tests or local dev fixtures explicitly mark test invitees as `emailVerified = 1` in D1 to test acceptance while also testing that unverified or mismatched-email users are rejected.

---

## 4. Audit: Every Place the Server Touches Company Data

| Surface | Current State (copied from Step 06) | Company-Data Risk / Gap | Step 07 Plan |
| :--- | :--- | :--- | :--- |
| **Auth & Guard** (`src/auth/guard.ts`, `src/auth/auth.ts`, `src/auth/tenant.ts`) | `extractVerifiedTenantClaims` reads `sub` and `https://stockroom.example/org_id` from verified `at+jwt`. `lookupCompanyMemberContext` checks live D1 `member` + `user` + `organization` on every `/mcp` request. | `TenantContext` only has `{ orgId, userId, role, userName, companyName }`; lacks `tier`, `dbBindingName`, KV/DO helpers, and `TenantEnvelope` for background steps. | Extend `TenantContext` with `tier` (`"shared" \| "enterprise"`) and `dbBindingName` resolved from D1 `tenants` in `lookupCompanyMemberContext`; add `tenantKey`, `tenantObjectName`, and `TenantEnvelope`. |
| **MCP Tools** (`src/server.ts`, `src/tools/*`) | 8 tools (`who_am_i`, `list_company_members`, `describe_schema`, `answer_business_question`, `compare_designs`, `list_orders`, `get_sales_summary`, `create_order`), created per request in `createServer(reqCtx)` with `listChanged: false`. None accept `org_id` or `user_id`. | All Postgres tools hardcode `env.HYPERDRIVE` directly via `executeForLiveTenantInPostgres`. No company settings, company listing, or member invite/remove tools yet. | Route Postgres tools through the tenant router (`resolveTenantHyperdrive(env, liveTenant)`); add 5 company tools (`list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member`, `remove_member`). |
| **MCP Resources** (`src/server.ts`) | None registered (`capabilities.resources` omitted). | Any future resource (e.g., Step 9+ `ui://` or company resource) could leak if URI templates accept an `orgId` or skip live checks. | Keep resources closed unless bound to per-request `tenant`; never accept `orgId` in resource URIs; verify cross-tenant resource URI isolation in `test/tenancy/`. |
| **MCP Prompts** (`src/server.ts`) | None registered (`capabilities.prompts` omitted; prompts kept to Step 3 per repo convention). | Any future prompt handler must not accept `orgId`/`userId` args or read unscoped caches. | Keep prompts unset; document rule that prompt handlers inherit per-request `tenant` only. |
| **Workers KV** (`wrangler.jsonc` -> `TENANT_SETTINGS`) | Provisioned in Step 11 (`TENANT_SETTINGS_STEP_11` / `529f0a2fca694ab1a2746e680d20bc35`); stores cached settings. | Unscoped keys (e.g. `"settings"`) would leak settings across companies. | All KV reads/writes must build keys exclusively via `tenantKey(ctx, "settings")` (`org:<orgId>:settings`). Clear key on `update_company_settings`. |
| **Durable Objects** (`wrangler.jsonc` -> `USER_STATE`) | SQLite-backed `UserState` class (`new_sqlite_classes: ["UserState"]`). | Naming from tool input (`userId`) or `userId` alone leaks drafts/limits across users or companies. | Always resolve stub via `tenantObjectName(ctx, "user")` (`org:<orgId>:user:<userId>`) from verified `TenantContext`. |
| **D1 (`env.DB`)** (`migrations/0001_auth.sql`, `0002_member_unique.sql`) | Stores Better Auth users, sessions, organizations, members, invitations, OAuth clients/tokens/consents. | No `tenants` mapping table yet; `remove_member` needs to revoke existing OAuth access/refresh tokens and clear `session.activeOrganizationId`. | Add `migrations/0003_tenants.sql` (`tenants` table in D1); on `remove_member`, delete `member` via Better Auth adapter and revoke that user+org's `oauthAccessToken`/`oauthRefreshToken` + `activeOrganizationId`. |
| **Neon Postgres** (`src/db/client.ts`, `db/migrations/*`) | `forTenant` binds `app.tenant_id` per transaction via `stockroom_connector` (`NOBYPASSRLS`) on 7 RLS-forced tables. | Only supports one `HYPERDRIVE` binding; no `public.company_settings` table; `scripts/migrate.ts` only migrates one `DATABASE_URL`. | Add `db/migrations/0007_company_settings.sql` (with forced RLS + `GRANT` + `REVOKE TRUNCATE`); add tenant router (`src/db/router.ts`); add `npm run db:migrate:all` to migrate shared + enterprise DBs together. |
| **Browser Auth Pages** (`src/auth/pages.ts`) | `/sign-in`, `/select-organization`, `/consent`, `/auth-error` with CSP nonces, `no-store`, and HMAC-verified OAuth params. | No `/accept-invitation` route for invited users to join an organization. | Add signed-in `GET/POST /accept-invitation` page enforcing `session`, `emailVerified === true`, and `user.email === invitation.email`. |
| **Logs & Error Redaction** (`src/db/redact.ts`, `src/tools/errors.ts`, `src/index.ts`) | `redactConnectionStrings` strips `postgres(ql)://` and `https://user:pass@` URLs; `databaseToolError` redacts SQL `DETAIL:` and `Key (...)`. | Logs lack structured `{ orgId, userId, requestId, tier }` correlation fields; Bearer/DPoP tokens or secrets in thrown objects aren't explicitly scrubbed. | Add `redactSecrets` / tenant-scoped log helper stamping `orgId` and `requestId` (never logging tokens, secrets, connection strings, or business row payloads). |

---

## 5. Implementation Summary

1. **Tenant module & helpers (`src/auth/tenant.ts`, `src/auth/guard.ts`, `src/auth/auth.ts`, `src/index.ts`):**
   - Extend `TenantContext` with `tier: "shared" | "enterprise"`, `dbBindingName: "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE"`, and per-request `requestId`.
   - Export `tenantKey(ctx, ...parts)` -> `org:<orgId>:<part1>:<part2>...` (validating every segment so delimiters/colons cannot escape the prefix).
   - Export `tenantObjectName(ctx, scope?: "user" | "company")` -> `org:<orgId>:user:<userId>` or `org:<orgId>` (for Step 11 Durable Objects).
   - Export `TenantEnvelope` (`{ orgId: string; userId: string; requestId: string }`) and `createTenantEnvelope(ctx)` (for Steps 12–15 Queues, Workflows, Tasks, Events).
   - Update `lookupCompanyMemberContext` in `src/auth/auth.ts` to left-join D1 `tenants` (defaulting to `tier = "shared"`, `dbBindingName = "HYPERDRIVE"`) on every request, and update signup/org-creation hooks to insert a default `tenants` row.
   - Verify negative cases: removed member token (`403`), demoted admin calling admin tool (`403`), and forged `org_id` / `user_id` args rejected by `z.strictObject(...)`.

2. **Tenants table, dedicated Neon database, tenant router & multi-DB migrations:**
   - Add `migrations/0003_tenants.sql` creating D1 `"tenants"` (`org_id` TEXT PK referencing `"organization"("id")` ON DELETE CASCADE, `tier` TEXT CHECK (`tier IN ('shared', 'enterprise')`), `db_binding_name` TEXT CHECK (`db_binding_name IN ('HYPERDRIVE', 'HYPERDRIVE_ENTERPRISE')`), `created_at`, `updated_at`).
   - Provision dedicated Neon database `neondb_enterprise` inside the `step-09` Neon branch (plus test-branch `neondb_enterprise` for Vitest) and create `HYPERDRIVE_ENTERPRISE` Hyperdrive config (`learn-mcp-step-09-enterprise-db`, query caching disabled).
   - Add `HYPERDRIVE_ENTERPRISE` binding to `wrangler.jsonc` and `AuthEnv` (and `.env` / `.dev.vars.db` / `.dev.vars.test` templates).
   - Add `src/db/router.ts` mapping `liveTenant.dbBindingName` (strictly whitelisted) to `env.HYPERDRIVE` or `env.HYPERDRIVE_ENTERPRISE`, and update `executeForLiveTenantInPostgres` in `src/tools/errors.ts` to use the router transparently so **no tool code knows which tier it uses**.
   - Add `db/migrations/0007_company_settings.sql` creating `public.company_settings` (`org_id` PK, `currency`, `fiscal_year_start`, `sales_threshold`, `updated_at`, `updated_by`) with forced RLS, `stockroom_connector` grants, and `REVOKE TRUNCATE`.
   - Update `scripts/migrate.ts` + add `scripts/migrate-all.ts` (`npm run db:migrate:all`) so all numbered migrations (`0001`–`0007`) run across every configured tenant database (`DATABASE_URL` + `ENTERPRISE_DATABASE_URL`, or `--target test`).

3. **Company tools, KV settings cache & `/accept-invitation`:**
   - Update `who_am_i` output schema to include `tier` (while preserving zero input params and no email leakage).
   - Add `list_my_companies`: lists organizations the caller belongs to from D1, explicitly stating that tokens speak for one company for their lifetime and instructing the user to reconnect to switch companies (no `switch_company` tool).
   - Add `get_company_settings` (read-only, any active member): reads `TENANT_SETTINGS` KV under `tenantKey(ctx, "settings")`; on cache miss, queries `public.company_settings` via tenant router + `forTenant`, returning defaults (`USD`, fiscal month `1`, threshold `1000`) if unconfigured and populating KV with short TTL (`expirationTtl: 60`).
   - Add `update_company_settings` (admin-only via `requireLiveAdminForTool`): validates `currency` (3-letter ISO), `fiscalYearStart` (1–12), and `salesThreshold` (>= 0), upserts `public.company_settings` via tenant router + `forTenant`, and **deletes** `tenantKey(ctx, "settings")` from `TENANT_SETTINGS` KV.
   - Add `invite_member` (admin-only): writes a `pending` invitation to Better Auth's D1 `"invitation"` table via `getOrgAdapter` inside the live admin check, returning `invitationId` and `/accept-invitation?id=<id>` (documenting the no-email flow). `requireEmailVerificationOnInvitation: true` is also enabled on Better Auth's `organization` plugin so stock `/api/auth/organization/accept-invitation` calls also reject unverified users (`403`).
   - Add `remove_member` (admin-only): prevents removing self or the last admin; revokes that user's OAuth tokens, consents, and `"session"."activeOrganizationId"` in D1 **before** deleting the `"member"` row via `getOrgAdapter`, and wires Better Auth's `afterRemoveMember` hook to `revokeMemberAccessInDb` so stock organization removals also revoke access immediately.
   - Add `/accept-invitation` (`GET` form + `POST` acceptance) in `src/auth/pages.ts` requiring signed-in session + `user.emailVerified === true` + exact case-insensitive email match.

4. **Cross-tenant test suite (`test/tenancy/`):**
   - Place tests in `test/tenancy/` (covered automatically by `vitest.config.ts`) testing two companies: Company A (`shared` tier on `HYPERDRIVE`) and Company B (`enterprise` tier on `HYPERDRIVE_ENTERPRISE`).
   - Verify isolation across: guessed order/customer/product IDs, forged `org_id` / `user_id` inputs, KV `TENANT_SETTINGS` keys (`org:<A>:settings` vs `org:<B>:settings`), a deliberate query without `WHERE org_id = ...` blocked by RLS on both shared and enterprise DBs, switching/connecting to a company the user does not belong to, access immediately after `remove_member` or admin demotion, `/accept-invitation` email-mismatch & unverified-email rejection, and unauthenticated/future resource URI boundary checks.
   - Record test execution results in Section 6 below once implemented.

---

## 6. Cross-Tenant Test Results

Implemented in [test/tenancy/isolation.test.ts](test/tenancy/isolation.test.ts), alongside parameterized shared + enterprise database suites in [test/rls-and-roles.test.ts](test/rls-and-roles.test.ts), [test/tenant-matrix.test.ts](test/tenant-matrix.test.ts), and [test/tenant-unit.test.ts](test/tenant-unit.test.ts):

- **Guessed IDs (`shared` ↔ `enterprise` and same-DB decoys):** Probed cross-tier (`ORG_A_SHARED` ↔ `ORG_B_ENT`) and same-database (`ORG_A_SHARED` → `ORG_C_SHARED` in `neondb`; `ORG_B_ENT` → `ORG_D_ENT_OTHER` in `neondb_enterprise`) customer and product IDs via `list_orders` and `create_order`. Every probe returned 0 rows or oracle-free not-found errors matching nonexistent IDs.
- **Forged tenant inputs & closed boundaries:** Verified all 13 tools reject forged `org_id`, `orgId`, `user_id`, and `userId` arguments via `z.strictObject(...)`; `tools/list` exposes no `switch_company` tool; `resources/read` and `prompts/get` return JSON-RPC errors without leaking company details.
- **KV isolation & cache invalidation:** Verified `TENANT_SETTINGS` stores settings strictly under `org:<orgId>:settings` (`tenantKey`), never under unscoped `"settings"`, and `update_company_settings` clears only the updating company's KV key (returning real `cacheCleared` status).
- **Un-`WHERE`'d queries, RLS, & connector role across both DBs:** Verified `SELECT` queries with no `WHERE org_id = ...` clause executed via `forRoutedTenant` return only the active company's rows on both `neondb` and `neondb_enterprise`; unset `app.tenant_id` returns 0 rows on both Hyperdrive configs. Parameterized RLS/role and data-matrix suites verify `stockroom_connector` (`NOBYPASSRLS`, `current_user = 'stockroom_connector'`), `FORCE ROW LEVEL SECURITY` on all 8 tables, `TRUNCATE`/DDL denial (`42501`), and `USING`/`WITH CHECK`/rollback isolation on both `TEST_DATABASE_URL` and `TEST_ENTERPRISE_DATABASE_URL`.
- **Non-member switch, demotion, removal & invitations:** Verified `POST /api/auth/organization/set-active` refuses switching to a non-member company; demoted admins immediately get 403-style `isError: true` denials on admin tools; removed members (via both `remove_member` and stock `POST /api/auth/organization/remove-member` triggering `afterRemoveMember`) immediately receive HTTP `403` on MCP calls and fail refresh-token exchange; both `/accept-invitation` and Better Auth's `POST /api/auth/organization/accept-invitation` return `403` for unverified (`emailVerified: false`) users, and `/accept-invitation` returns `403` for mismatched emails.
