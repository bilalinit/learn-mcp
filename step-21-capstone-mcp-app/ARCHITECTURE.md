# Stockroom Inventory — Step 21 Architecture

**Status** — Stage 5A local release candidate. Staging serves four MCP Apps, inventory and purchasing, with five roles, Workflow and Events. Production remains gated. See RELEASE.md for deployment history.

**Product:** Stockroom Inventory (standalone multi-company wholesale inventory and purchasing MCP application).  
**Client Discovery Basis:** Simulated AI role-play with *Faisal Traders* (Lahore, Pakistan). All business figures and acceptance scenarios remain simulated planning baselines until human validation.

---

## 1. System Architecture

```mermaid
flowchart LR
  Clients["MCP Clients (Claude / ChatGPT)"] -->|OAuth 2.1 + Streamable HTTP /mcp| Worker["Cloudflare Worker (learn-mcp-step-21)"]
  Worker -->|"Auth + 5-Role Membership (D1)"| D1["Cloudflare D1 (DB)"]
  Worker -->|"Rate Limit + Single-Use Confirmation Nonces"| UserDO["Durable Object: UserState"]
  Worker -->|"Webhook Subscriptions + Delivery Ledger"| EventsDO["Durable Object: TenantEvents"]
  Worker -->|"Non-Authoritative Policy Cache (60s TTL)"| KV["Cloudflare KV (TENANT_SETTINGS)"]
  Worker -->|"Shared-DB Hyperdrive (caching disabled)"| HD["Cloudflare Hyperdrive (HYPERDRIVE)"]
  HD -->|"stockroom_connector (NOBYPASSRLS, forced RLS)"| Neon["Neon Postgres (learn-mcp-step-21)"]
  Worker -->|"Outbox Hint"| Queue["Cloudflare Queue + DLQ (EVENTS_QUEUE)"]
  Queue -->|"Per-Subscriber Auth + Projection + Signed Webhook"| EventsDO
  Worker -.->|"Stage 2: PO Lifecycle"| WF["Cloudflare Workflows (PurchaseOrderWorkflow)"]
```

### Design Principles
- **Stateless MCP Handler:** `createMcpHandler` (`agents/mcp/server`) with MCP SDK v2 (`@modelcontextprotocol/server`) at `/mcp`.
- **Single Shared Neon Database:** One Neon project (`learn-mcp-step-21`) with isolated branches (`main`, `step-21-test`, `step-21-staging`, `step-21`), forced PostgreSQL RLS (`app.tenant_id`), and non-owner `stockroom_connector` (`NOBYPASSRLS`). No enterprise dedicated databases, Stripe billing, or pgvector/Workers AI.
- **Two Justified Bootcamp Extras:**
  1. **Cloudflare Workflows (Stage 2):** Durable purchase-order approval/delivery lifecycle (PostgreSQL remains authoritative).
  2. **MCP Events (Foundation Ready):** Transactional outbox + `TenantEvents` DO + `EVENTS_QUEUE` + `list_recent_events` fallback tool.

---

## 2. Authentication, Onboarding Recovery & 5-Role Authorization

Authentication administration (Better Auth `owner` / `admin` / `member`) and business authorization are strictly separated in D1:

| Business Role | Better Auth Role | Key Capabilities & Restrictions |
| :--- | :--- | :--- |
| `owner` | `owner` | Full operational + financial policy, exceptional PO approvals, stock adjustment approvals, supplier establishment, privileged role assignment, approved/partial PO cancellation. |
| `administrator` | `admin` | Product/pack setup, opening inventory CSV import, correction requests, **read-only** customer summary, company data export, `warehouse_staff` member management only. No supplier prices, budgets, or privileged role grants. |
| `purchasing_officer` | `member` | Supplier maintenance, supplier prices & budgets, routine POs (<= PKR 100,000, established supplier, within PKR 3,000,000 monthly budget), routine unreceived PO cancellation, price revision proposals. |
| `warehouse_supervisor` | `member` | Operational stock, customer summary/writes, reservation create/cancel, receipts (without financial price fields), dispatches, quarantine, adjustment requests. No supplier prices or self-approval. |
| `warehouse_staff` | `member` | Operational stock, minimal order references, receipts (no prices), dispatches, damage flagging. Reservation reads exclude customer identity. No reservation changes, supplier prices or budgets. |

### Storage & Transaction Boundaries
- **Direct Better Auth Routes Disabled:** `DISABLED_AUTH_PATHS` disables `/organization/create`, `/organization/invite-member`, `/organization/update-member-role`, `/organization/remove-member`, `/organization/accept-invitation`, `/organization/leave`, `/token`, and role/team endpoints so callers cannot bypass `canManageMemberRole`.
- **Fail-Closed Membership Lookup:** `lookupCompanyMemberStatus` joins `member` and `company_member_roles` and verifies `isConsistentRolePair(authRole, businessRole)`. Missing or mismatched rows fail closed.
- **Initial Owner Recovery (`src/auth/auth.ts`):** Better Auth organization creation and D1 `company_member_roles` insertion are not a single cross-adapter transaction. `recoverInitialOwnerRoleInDb` uses an atomic conditional D1 `batch` (only succeeding when `company_member_roles` has 0 rows for the org and `member` has exactly 1 row belonging to the caller with `role = 'owner'`). `recoverIncompleteInitialOwnerOrgsForUser` is invoked before `listUserOrganizationsFromDb` in `ensurePersonalOrganizationForUser`, `session.create.before`, `postLogin.shouldRedirect`, and `/select-organization`, preventing stranded owners and duplicate personal organizations.
- **Atomic Invitation Acceptance (`src/auth/members.ts`):** `acceptInvitationForSignedInUser` executes `member` insertion, `company_member_roles` insertion, and conditional `invitation` status update (`WHERE status = 'pending'`) in a single D1 `batch`. Existing memberships fail closed if role rows are inconsistent and are never overwritten by stale invitations. Session `activeOrganizationId` is only updated after membership succeeds.

---

## 3. Event Authorization & Confidential Data Projection

- **Per-Subscriber Webhook Delivery (`src/events/delivery.ts`):** `fanOutEvent` never serializes or reuses a single shared payload across subscribers. For each subscription, it re-verifies live D1 membership (`lookupCompanyMemberStatus`), checks event-type authorization (`canReceiveEvent`), builds a role-specific allowlisted projection (`projectEventForTenant`), serializes per subscriber, and signs that exact body with `postSignedWebhook`. Removed members are pruned; demoted or unauthorized roles are refused and audited (`role_demoted`).
- **Consistent Filtering Across All Event Paths:** `events/list`, `events/poll`, `events/subscribe`, webhook `fanOutEvent`, and `list_recent_events` all enforce `canReceiveEvent` and `projectEventForTenant`.
- **Recursive Price Redaction (`src/auth/permissions.ts`):** `redactConfidentialPricing` recursively strips confidential pricing/budget fields across nested objects and arrays for roles without `supplier_prices:read`.

---

## 4. Registered tools

Six identity and membership tools serve the verified company. The 27 business tools cover the dashboard, catalog, reservations, warehouse, orders, adjustments, policy, import, export and audit history. See the registration assertion in test/stage2b-mcp-contracts-unit.test.ts for the complete inventory. Clients without Events use list_audit_and_events.

---

## 5. Infrastructure Inventory & Free-Tier Limits (Stage 1C Target)

| Resource | Purpose | Staging / Production Isolation | Key Free-Tier Constraint |
| :--- | :--- | :--- | :--- |
| **Workers** | `learn-mcp-step-21-staging` & `learn-mcp-step-21` | Separate Workers, `observability.redactQueryString: true` | 100,000 req/day, 10 ms CPU/invocation |
| **D1** | Auth, sessions, OAuth, `company_member_roles`, `invitation_business_roles` | Staging: `202fcb13-f501-4ad9-86b3-8aef1066b2cd`; Prod: `4f7c6baf-dd62-41a8-9b05-6ca2b2a36182` | 5 GB storage, 5M reads/day |
| **Hyperdrive** | Shared Neon Postgres pooling (caching disabled) | Staging: `cb51fb5661984e51b2e958eef750ffa5`; Prod: `40d829169c74464d8ca342006914673d` | Account #4 at 10/10 slots (8 prior + 2 Step 21) |
| **KV** | Non-authoritative settings cache (`TENANT_SETTINGS`) | Staging: `81fc10e6167a4f05af8f64aceaee2872`; Prod: `5427d5f3e02e46c48d24fb6a02aa434c` | 100k reads/day, 1k writes/day |
| **Durable Objects** | `UserState` (20/min write rate limit, single-use confirmation nonces), `TenantEvents` | Bound per Worker (registered on deploy) | SQLite storage, 100k req/day shared |
| **Queues** | `learn-mcp-step-21[-staging]-events` + DLQ | Provisioned on Account #4 (consumers attach on deploy) | 10,000 ops/day on Free |
| **Workflows (Stage 2)** | `PurchaseOrderWorkflow` | Deferred to Stage 2/4 deployment | **1,024 steps per instance** (`step.sleep` excluded), 100 concurrent active instances, 3-day retention for completed/errored instances |
| **Neon (`learn-mcp-step-21`)** | Authoritative inventory & purchasing Postgres (`little-breeze-48534060`, PG 17, `aws-us-east-1`) | `main`, `step-21-test`, `step-21-staging`, `step-21` | 9/20 projects used; 4/10 branches used in project |

---

## 6. Stage 2A Business Schema, Domain Engine & Verified Isolation

Stage 2A implemented the normalized 3NF PostgreSQL business schema (`0003_inventory_core.sql`, `0004_purchasing_and_budgets.sql`, `0005_governance_idempotency_audit.sql` — test and staging now through 0007, production last recorded at 0002), domain calculations, service-layer RBAC, idempotency, and live integration verification:

- **Runtime Privilege Hardening (`0002_runtime_privilege_hardening.sql`):** `stockroom_connector` is `NOINHERIT`, non-owner, `NOSUPERUSER`, `NOBYPASSRLS`, denied access to `public.schema_migrations` and `CREATE` on `public`, with `neondb_owner` default ACLs revoked and explicit least-privilege `SELECT`/`INSERT`/`UPDATE` grants per table (`SELECT`/`INSERT` only on append-only ledgers `stock_movements`, `goods_receipts`, `goods_receipt_lines`, `approval_history`, `business_audit_log`).
- **Invitation Concurrency (`migrations/0005_invitation_pending_unique.sql`):** Local D1 partial unique index `invitation_one_pending_per_org_email_idx` on `("organizationId", LOWER("email")) WHERE "status" = 'pending'` paired with atomic `db.batch` cancellation + replacement in `src/auth/members.ts`.
- **Service-Layer 5-Role Enforcement (`src/services/authz.ts`):** Every service function validates `TenantContext` capabilities (`owner`, `warehouse_supervisor`, `warehouse_staff`, `purchasing_officer`, `administrator`), redacts confidential supplier pricing (`totalPaisa`, `unitPackCostPaisa`, budget amounts) for non-purchasing roles, and restricts customer identity fields (`phone`, `area`) for `warehouse_staff`.
- **Concurrency & Stale-State Protection:** Row-level `FOR UPDATE` locking on `inventory_lots`, `reservations`, `purchase_orders`, `purchasing_budget_periods`, and `stock_adjustments`; optimistic `version` checks (including `50 -> 40 -> 50` ABA stale-version detection); integer paisa money math and `Asia/Karachi` monthly budget allocation (`src/domain/money-and-time.ts`); and `operation_idempotency` canonical-args replay/conflict detection (`src/db/governance.ts`).
- **Opening Inventory CSV Import (`src/services/opening-import-service.ts`):** Processes up to 100 rows in 4 bulk PostgreSQL round-trips (measured at ~5.7s on `step-21-test`) with row-level error reporting, partial valid-row success, and SHA-256 row-hash deduplication on retry.
- **Verified `step-21-test` Integration Suite (`test/tenancy/isolation.test.ts`):** Verifies forced RLS across all 23 tenant tables, runtime `42501` privilege denials, cross-company CRUD/FK isolation, all 5 client acceptance scenarios, concurrent reservation/PO races, stale-version protection, idempotency, and the 100-row CSV benchmark.

```mermaid
erDiagram
  product_categories ||--o{ products : categorizes
  products ||--o{ product_packs : "has packs"
  products ||--o{ product_suppliers : "sourced via"
  suppliers ||--o{ product_suppliers : supplies
  suppliers ||--o{ inventory_lots : originates
  storage_areas ||--o{ inventory_lots : stores
  products ||--o{ inventory_lots : "stocked in"
  inventory_lots ||--o{ stock_movements : "audited by"
  customers ||--o{ reservations : reserves
  products ||--o{ reservations : "allocated by"
  reservations ||--o{ dispatches : "fulfilled by"
  dispatches ||--o{ dispatch_lines : contains
  inventory_lots ||--o{ dispatch_lines : "FEFO depleted"
  inventory_lots ||--o{ quarantine_records : quarantined
  quarantine_records ||--o{ quarantine_disposals : "disposed via"
  inventory_lots ||--o{ stock_adjustments : adjusts
  suppliers ||--o{ purchase_orders : "ordered from"
  purchase_orders ||--o{ purchase_order_lines : contains
  purchase_orders ||--o{ goods_receipts : "received via"
  goods_receipts ||--o{ goods_receipt_lines : records
  purchase_order_lines ||--o{ goods_receipt_lines : "receives against"
  purchase_orders ||--o{ supplier_price_revisions : "price revised"
  opening_import_batches ||--o{ opening_import_rows : "logs rows"
```

### Stage 2A.1 Corrections

- **Separated Price-Revision Accounting (`0006_stage2a1_financial_and_import_integrity.sql`, `src/services/purchasing-service.ts`):** `goods_receipt_lines` stores `unit_pack_cost_paisa` and `line_total_paisa` with column-level `UPDATE` only for `stockroom_connector` (physical quantities remain immutable). `specific_receipt` targets the validated receipt and PO line, requiring receiptLineId when several batches match without altering `purchase_order_lines.unit_pack_cost_paisa`; `remaining_quantity` adjusts only undelivered commitments; `entire_line` computes `spent_delta_paisa` and `committed_delta_paisa` separately; and negative-balance clamping (`GREATEST(0, ...)`) was replaced with explicit invariant rejection (`DomainConflictError`).
- **Explicit Over-Budget Authorization (`OverBudgetApprovalRequiredError`):** Both `reviewPurchaseOrder` and `reviewSupplierPriceRevision` require `approveOverBudget: true` and `approvedOverrunPaisa === overrunPaisa` under locked budget rows whenever a purchase or revision exceeds remaining monthly budget.
- **Actor-Isolated Idempotency (`src/db/governance.ts`):** `executeIdempotentOperation` acquires `pg_advisory_xact_lock(hashtext(orgId), hashtext(key))`, rejects cross-actor replay, rejects expired-key reuse, and runs `authorizeReplay` checks before returning stored results.
- **CSV Row-Occurrence PK & Sequential Queries (`src/services/opening-import-service.ts`):** `opening_import_rows` uses `PRIMARY KEY (org_id, batch_id, row_number)` while keeping `opening_import_rows_applied_uidx` for cross-batch deduplication, and bulk pre-loads run sequentially under `pg_advisory_xact_lock` (eliminating `pg@9.0` concurrent `client.query()` warnings).

### Stage 2B — MCP Tools, Workflows, Events & Widget Contracts

- **33 Canonical MCP Tools:** 6 identity/membership tools (`who_am_i`, `list_my_companies`, `list_company_members`, `invite_member`, `update_member_role`, `remove_member`) + 27 business tools across `src/tools/inventory-tools.ts`, `warehouse-tools.ts`, `purchasing-tools.ts`, `adjustment-tools.ts`, and `company-ops-tools.ts` (`list_recent_events` transitioned to `list_audit_and_events`).
- **Stale Revision & Opening Import Fixes (`0007_stage2b_revisions_and_opening_identity.sql`):** `supplier_price_revisions` stores proposal-time PO/line/receipt snapshots and rejects stale approvals; `opening_import_rows` uses quantity-independent `business_identity` + `applied_base_qty` and rejects conflicting quantity edits with `status = 'conflict'`.
- **Workflow & Scheduled Reconciler (`src/workflows/purchase-order-workflow.ts`, `src/scheduled/daily-reconciler.ts`):** `PurchaseOrderWorkflow` coordinates long-running PO waits with PostgreSQL remaining authoritative; `runDailyWarehouseReconciliation` (planned `08:00 Asia/Karachi` / `03:00 UTC`) detects overdue POs, shortages, and unpublished outbox rows using semantic `dedupe_key`s.
- **Stage 3 Contracts & Evals (`src/widgets/contracts.ts`, `evals/prompts.json`):** Stable Zod 4 output contracts for the 4 React MCP Apps screens and 34 synthetic evaluation prompts.
## Stage 2B.1 dispatch and retry contract

Each mutating tool requires a stable, nonblank idempotencyKey of up to 128 characters. Persist the reference with the originating user operation before calling MCP. Keep it for confirmation and retries after timeouts. Allocate another reference for an intentional repeat. Reconfirm a retry after nonce consumption. Clients using the former optional-key contract must update.

PostgreSQL stores the tool result under a hashed reference within the business transaction. The actor, role, tool and parsed payload must match on replay. Service receipts have a separate prefix. Existing service-only receipts from before this contract cannot establish the original MCP reference. Reconcile outstanding operations before switching clients.

Placement, review, cancellation and receipt calls insert a po_change row in workflow_dispatch_state within the mutation transaction. Its entity_id holds the operation ID and workflow_instance_id holds the PO ID for recovery. Dispatch derives the Cloudflare ID from SHA-256 of the company and PO pair. Each pass leases up to three intents with SKIP LOCKED. A five-minute lease allows recovery after interruption. Repeated po-changed signals wake a PostgreSQL reread. A completed instance leaves monitoring to the scheduler. The Workflow stops after twelve waits. It cannot approve orders or alter inventory.

## Stage 2B.2 daily reconciliation

At 03:00 UTC (08:00 Karachi) the Worker enqueues company pages on the existing events queue. Each directory page reads 25 companies and batches its tenant jobs. Each tenant job carries the original scheduled time and last processed IDs. It checks D1 organization existence, runs the tenant transaction and enqueues the next page before acknowledgment. Duplicate jobs use the same business date and semantic outbox keys. Queue retries resume interrupted pages. A dead letter emits a diagnostic and the following daily scan starts from the beginning.

A tenant page checks up to 50 active products and five overdue orders. Seven full pages and a final empty check cover 350 active products. The page also leases ten event hints and three Workflow intents. Processing stops after page 128 (zero based). Large backlogs may extend beyond the daily window. The consumer batch size is one. Each hint has a ten-minute lease. Only accepted IDs move to started. The consumer marks fan-out settled after all recipients succeed or reach a permanent disposition. The inbox remains available.

The free plan allows 50 subrequests per Worker invocation and 10 ms CPU. Batching directory messages and limiting dispatch work reduces calls per invocation. The Workflow free CPU allowance is 10 ms per step. Free queue retention is 24 hours. Local mocks do not measure production CPU, Hyperdrive cost, queue congestion or total daily operations. Verify under representative load before release.

- [Workers limits](https://developers.cloudflare.com/workers/platform/limits/)
- [Queues limits](https://developers.cloudflare.com/queues/platform/limits/)
- [Workflow limits](https://developers.cloudflare.com/workflows/reference/limits/)

### Event continuation

The ten-row lease transaction claims every selected row or rolls back. A full claim page schedules another pass regardless of send failures. A final full page can produce one empty check. Only successful sequence IDs count as queued. Failed sends remain leased for ten minutes, then become eligible for a later write or scheduled scan. A failed continuation send requests Queue retry. At the page cap the Worker emits reconciliation_limit and leaves durable work for later scans. No immediate retry loop runs inside the Worker.

## Stage 3B · Stockroom MCP Apps

All four read tools keep their read-only annotations and text responses. Each advertises
`_meta.ui.resourceUri`. The server registers four discoverable resources, each requiring
`tools:read`, using the ext-apps HTML MIME type and empty external resource and connect lists.
The shared entry point lets users drill into a second view inside the original frame.
No new tools or separate HTTP application are required.

| Intent | Tool | Resource | Interaction |
| --- | --- | --- | --- |
| Morning exceptions | get_dashboard_summary | ui://stockroom/dashboard.html | Follow a shortage, late PO or approval queue |
| Explore inventory | list_stock | ui://stockroom/stock.html | Search, filter, page, inspect lots and recent movements |
| Plan replenishment | open_purchasing_workspace | ui://stockroom/buy.html | Browse recommendations or catalog, choose supplier and packs, save a draft |
| Track orders | list_or_get_purchase_orders | ui://stockroom/orders.html | Review lines, edit, place, decide, cancel, receive or decide a price revision |

Run `npm run build:widgets` before importing the server from a fresh checkout.
Vite and vite-plugin-singlefile produce one self-contained React entry point.
The build checks bundle size and external references before generating the Worker module.
The host bridge uses ext-apps useApp with automatic resizing, host theme changes and
safe-area padding. See the [MCP Apps overview](https://modelcontextprotocol.io/extensions/apps/overview)
and [App API](https://modelcontextprotocol.github.io/ext-apps/api/classes/app.App.html).

### Data and state

The read service stays independent of React. The presenter validates the result with
the same Zod discriminated union the iframe uses. Each screen carries company display
name, business role, financial visibility, scoped action names, filters, business date,
ready or empty state and an opaque context digest. Error responses use the existing MCP
error envelope. The frame manages loading, retry, confirmation and stale states.
Text summaries identify context, totals, selected exceptions, filters and next steps.
Hosts without serverTools get a read-only view. Hosts without Apps can use the same tools
in conversation. When advertised, updateModelContext carries only screen and filter
selection. Drafts, navigation history and retry arguments live only in the current frame.
A host reload can discard unsaved changes. Check current orders before resuming a lost call.

Company-scoped queries group positive physical lots by product and sum open reservations.
Expired stock excludes held quantities. Availability and shortage are clamped separately.
Low stock includes shortages. Quarantine and expiry can overlap at product level.
The dashboard counts every active product and counts overdue orders before limiting the
preview. The service previews five shortages and ten overdue orders, with five overdue rows
shown initially. Filters apply before pagination. Stock and purchasing use stable name and ID
ordering and offset cursors, with up to 50 products per page. Supplier pages contain 20
active suppliers. A focused product can return 15 lots per page and five latest movements.
Order histories show the latest 50 entries per type. Offset pages can shift after concurrent
updates. Refresh or return to the first page if the result set changes.

The purchasing workspace includes confirmed outstanding inbound stock. Product-specific
supplier links supply lead times when available. The default lead time belongs to the
supplier. The calculation adds no forecast buffer without demand history. Costs are entered
per pack and converted to integer paisa. Saving a draft reserves no funds. Placement checks
supplier eligibility, daily cumulative purchases, routine limit and remaining monthly budget.
The server decides whether approval is required. Editing invalidates previous approval.
Delivery progress is per line and base unit. The order view never adds unlike units.

### Interaction verification

Run `npm run test:pure` for MCP discovery, role projections and static React rendering.
Run the isolated database suite only against the verified test branch per DATABASE-SETUP.md.
The scale fixture uses a transaction savepoint inside a unique synthetic company.
Keyboard-accessible native controls, visible focus, text status labels, live error messages,
reduced motion and compact inventory rows support embedded widths. The local simulated host
is synthetic evidence only. Real connector rendering, elicitation and client-specific
sandbox behavior still require separate verification.

### Purchasing and inventory projections

Submission records time, local date and financial context. Pending orders reserve nothing. Approval locks the order, supplier, same-day orders in ID order and placement budget. The review shows submission context, proposed local date, cumulative amount and current budget. Changes invalidate confirmation. Approval history preserves both dates. Receipts, cancellation and revisions retain the placement period. Reduced or obsolete overrun authorizations fail.

Edit clients may supply poLineId. Product and pack must match the tenant and order. Unidentified lines match exact terms first and then unique product-pack pairs. Ambiguous edits require IDs. Replacements get new IDs.

Replenishment sums negative dispatch movements across lots over 28 completed local days. With dispatches on three or more dates, add the ceiling of dispatched units times lead days divided by 28 to the minimum. Choose active linked suppliers by established status first, then shortest product lead time and stable ID. Missing links or sparse history use only the minimum. Subtract sellable units plus outstanding placed inbound less open reservations. Round positive shortages up to whole packs using the largest active pack, with ID as tie-breaker. Review supplier and pack before ordering. Different suppliers can have different lead times.

Opening CSV accepts 100 logical data rows and 64 KiB. Diagnostics use starting physical lines. Invalid quoting rejects the file before import. Independent data errors remain row-specific. Exports use one ordered window up to 500 plus a lookahead. A 1 MiB serialized row estimate can shorten output. Check truncated and rowCount.
