# Security Architecture & Threat Model — Stockroom Inventory (Step 21)

## 1. Trust Boundaries & Identity
- **Authentication vs Business Authorization:** Better Auth (D1) handles OAuth 2.1, sessions, and org roles (`owner`, `admin`, `member`). Application business roles (`owner`, `warehouse_supervisor`, `warehouse_staff`, `purchasing_officer`, `administrator`) are stored separately in D1 (`company_member_roles`, `invitation_business_roles`) and re-verified live on every MCP tool call via `resolveLiveTenantForTool`.
- **No Privilege Escalation:** Administrators may only invite or manage `warehouse_staff`. Only the `owner` can invite/promote privileged roles, approve exceptions/over-budget purchases/adjustments/price revisions, establish suppliers, or change purchasing policy.
- **PostgreSQL Tenant Isolation:** Every business request executes inside `forSharedTenant` (`BEGIN` + `SELECT set_config('app.tenant_id', $1, true)` + `COMMIT`) as non-owner `stockroom_connector` (`NOINHERIT`, `NOSUPERUSER`, `NOBYPASSRLS`) with `ENABLE` and `FORCE ROW LEVEL SECURITY` on all 29 tenant tables.

## 2. Confirmation, Idempotency & Financial Integrity
- **Confirmations (`src/security/confirmations.ts`):** Financially consequential and destructive MCP tools require native form elicitation or a two-call sealed `confirmationToken` + typed `confirmText`, bound to `(orgId, userId, tool, canonicalArgsHash, single-use DO nonce, 300s TTL)`.
- **Actor-Isolated Idempotency (`src/db/governance.ts`):** `executeIdempotentOperation` acquires `pg_advisory_xact_lock(hashtext(orgId), hashtext(key))`, rejects cross-actor replay, rejects expired keys, and re-checks live authorization before returning stored results.
- **Stale Revision & Over-Budget Protection (`src/services/purchasing-service.ts`):** Price revisions capture `po_version_snapshot`, `effective_unit_cost_snapshot`, `received_packs_snapshot`, `remaining_packs_snapshot`, and `receipt_line_cost_snapshot`, rejecting stale proposals. Over-budget approvals require explicit `approveOverBudget: true` and `approvedOverrunPaisa === overrunPaisa`.

## 3. Data Redaction, CSV & Event Security
- **Role-Based Redaction:** Supplier prices, PO totals, and budgets are omitted for `warehouse_supervisor`, `warehouse_staff`, and `administrator` across read tools, `list_audit_and_events`, exports, and webhook projections. Customer PII is omitted for `warehouse_staff`.
- **CSV Safety:** `sanitizeCsvCell` prefixes leading `=`, `+`, `-`, `@`, `\t`, `\r` with `'` in exports. Opening CSV imports cap at 100 rows / 64 KiB and reject conflicting quantity edits against already-applied opening records.
- **Webhook Delivery:** Per-subscriber live membership/role revalidation before initial delivery and every retry, SSRF/private-IP blocking, and HMAC-SHA256 signing over the exact projected body.

## 4. Hosted verification
Staging deployment, bindings, public discovery and anonymous rejection were checked. Configuration alone cannot demonstrate a hosted approval, Queue delivery or scheduled execution. Keep these unverified until observed. Production was released on 19 December 2026. Public OAuth discovery and anonymous rejection passed. The signed-in owner saw one company, no products, no purchase orders, no reorder suggestions and the full PKR 3,000,000 budget. Looking up PO-OTHER returned “not found”. That order exists on staging, so this checks a missing record in production. The two-company isolation evidence comes from staging and the isolated database tests.

## Stage 2B.1 authorization

Business reads require tools:read and mutations require tools:write. Supplier establishment, policy changes, adjustment and price decisions, and PO approval or rejection additionally require tools:admin. Reservation cancellation, PO cancellation and disposal additionally require tools:destructive. The member list adds admin to read, invitations and role updates add admin to write, and removal adds both admin and destructive to write. Events list and poll require read. Subscribe and unsubscribe require write. Each business handler separately enforces its live capability.

Membership writes bind the actor, company, current role, action and argument digest to a D1 receipt. The batch checks both live roles and rolls back on an unmatched conditional target mutation. Ownership changes remain excluded. New membership receipts hash the operation reference and omit names and email addresses from the saved response. Replays reconstruct display data from the caller input and current account. The seven-day replay period ends even if cleanup is delayed. Daily cleanup clears up to 250 expired result bodies. The company, actor identifier, role, action, reference and payload digests remain as replay tombstones. Legacy receipts retain their old reference but lose their response on migration.

## Stage 2B.2 confirmation and delivery

PO decisions and edits require the reviewed expectedVersion. Placement, cancellation and review compare the locked row before business effects. The confirmation digest includes the operation reference, parsed arguments and the server review text. A changed review invalidates the prior confirmation. Reservation cancellation, disposal, supplier establishment and policy updates also compare current details during execution. Adjustment and revision services enforce their existing stored snapshots.

TenantEvents serializes claims per event and subscription in a company-specific Durable Object. Up to 1,000 live two-minute claims and the latest 1,000 successful records are retained per company. A failed attempt releases its claim. A crash allows a later claim after expiry. Retried webhooks use the same SHA-256 identity derived from company, event and subscription. Consumers must deduplicate by webhook ID because a remote acceptance can precede a lost acknowledgment, claim expiry or ledger eviction. Permanent role loss does not request queue retry. Each transient retry rechecks membership and rebuilds the authorized projection. Never log receipt bodies or confirmation tokens.

## Stage 3B · Embedded screens

All frames use the same public, data-free bundle. No token, session, external script,
remote font or external data origin is needed. Host results are untrusted structured
data. React renders strings as text. Zod rejects conflicting role and finance projections.
Neither HTML nor client-visible actions grant authority.

| Live role | Operational views | Prices and budgets | Widget write capabilities before OAuth restrictions |
| --- | --- | --- | --- |
| Owner | Dashboard, stock, orders | Yes | Draft, place, decide, cancel, receive, decide revisions |
| Purchasing officer | Dashboard, stock, orders | Yes | Draft, place, routine cancellation |
| Warehouse supervisor | Dashboard, stock, orders | No | Receive |
| Warehouse staff | Dashboard, stock, orders | No | Receive |
| Administrator | Dashboard, stock, orders | No | None |

Only owner and purchasing officer can load the purchasing workspace. Order inspection
retains the existing inventory:read policy. Financial fields, commercial reasons,
revision history and receipt notes are excluded from restricted projections. Adjustment
counts require adjustments:request. Every write requires tools:write. Decisions also
require tools:admin and cancellations require tools:destructive. Role or company changes
invalidate the view digest. This comparison supplements live D1 verification, OAuth
and tenant-scoped Neon transactions. The digest never selects a tenant.

The frame locks writes synchronously and uses a random 128-bit operation reference.
A lost response offers an explicit retry with identical arguments. Confirmation is still
enforced by the server through host elicitation or the sealed two-call fallback. The
fallback token stays in the pending call, outside rendered state, logs and model context.
The user must type the requested word. No button supplies it automatically. A stale
version blocks further action until current terms are loaded. A budget exception needs
explicit owner approval for the exact overrun. Receipt writes from the frame check the
reviewed version under a row lock inside the idempotent operation. If an iframe is
discarded, reconcile the current order and any known reference before starting a new write.

## Stage 4A defensive review

The live role check in src/tools/runtime.ts precedes every business call. It repeats inside the write transaction and rejects a role change before replay or mutation. Tenant identity comes from OAuth and current D1 membership. Reconnect to select another company. D1 and Neon have separate commit boundaries. No distributed atomic revocation guarantee is claimed for an already running Neon operation.

|Business role|Additional access beyond stock, dashboard, operational order inspection, adjustment listing and role-filtered audit|Restrictions and exceptions|
|---|---|---|
|warehouse_staff|Reservations read, dispatch, receipt and flag damage|No identifiable customer detail, commercial data, disposal or approvals|
|warehouse_supervisor|Staff operations, customer summary and edits, reserve and cancel, request counts|No disposal, prices, budget or approval|
|purchasing_officer|Commercial workspace, supplier and pack maintenance, routine orders/cancellation, propose revisions|No warehouse movements, reservation detail, establishment or exception decisions|
|administrator|Customer summary, catalogue setup, opening import, adjustment requests, permitted exports, member list and staff administration|No prices, budget, reservation detail, privileged grants or approvals|
|owner|All business capabilities including disposal, policy, exceptional decisions, price approval, member administration|No self-role edits, ownership transfer or owner removal through member tools|

Order inspection follows the approved inventory:read exception above, including redacted administrator access. Supplier listing separately requires purchase_orders:read. The reservation detail tool and service now require reservations:read, including when called through export. Stock availability and dashboard counts remain visible. Owner-originated approval decisions can record self_approved. The application does not promise universal two-person control. Use separate actors in acceptance and require independent review for any stricter policy.

|Risk|Control and evidence in test/|
|---|---|
|Wrong issuer, audience, stale or missing authorization|src/auth/guard.ts uses Better Auth resource /mcp, issuer /api/auth, access JWT type and D1 lookup. Access lifetime 900 seconds. stage2b1-unit exercises signed wrong audience, wrong issuer, expired token, missing membership and valid scoped dispatch. auth-roles-unit covers role mapping. Hosted consent, issuer discovery and expiry remain live gates.|
|Overbroad delegation|src/auth/auth.ts offers openid, profile, email, offline_access, mcp:tools and tools:read/write/admin/destructive. mcp:tools alone cannot satisfy a business action. src/security/scopes.ts and the SDK check action-specific requirements. stage2b-mcp-contracts-unit covers missing scopes, disposal description and reservation restrictions.|
|Member removal or role race|src/auth/members.ts batches revocation, conditional writes, changes() assertions and org-bound receipts. durable-objects-unit checks concurrent acceptance, invitation escalation, initial-owner recovery, failed mutations and expiry. No bare success on a zero-row conditional change.|
|Forged confirmation or duplicate financial action|src/security/confirmations.ts and src/db/governance.ts bind actor, tenant, arguments and operation, consume nonce, lock and validate replay. security-unit, security-do-unit and tenancy/stage2a1-regressions cover replay, altered input, expiry and concurrent writes. Reconcile unknown commit status with the original key.|
|Oversized inputs, SQL and text injection|src/security/mcp-body.ts checks declared and streamed bytes at 256 KiB. Zod bounds inputs. Services bind SQL values and use fixed query structure. Common page sizes default to 25 and cap at 50, detail lots page separately. src/widgets/resources.ts declares empty connection and resource allowlists. React text escaping, untrusted-data notes and CSV neutralization are covered by widgets-unit, security-unit and stage2b-mcp-contracts-unit. Model compliance with malicious notes still requires live eval 23.|
|Sensitive logs, retry storms and partial failure|src/db/redact.ts, src/security/audit.ts and src/observability filter diagnostics. audit-unit and trace-unit check structured output. Auth/MCP rate bindings supplement the UserState 20 writes/minute bucket tested in durable-objects-unit. Check actual hosted log samples before accepting.|
|Cross-tenant background delivery|TenantEvents keys, signed destination checks, fresh member projection before retries and per-subscription claims in src/events protect financial data. events-unit and events-do-unit use controlled fetches, including subscriber removal and role change. Publication records fan-out completion, not proof that every remote subscriber accepted. Recipients must deduplicate stable delivery IDs.|

## Confirmation and browser boundaries

Dispatch requires DISPATCH and receipt requires RECEIVE. Both retain tools:write and live warehouse capabilities. The review binds role, stock or order state and operation key. Dispatch includes FEFO allocation and reservation availability. Receipt binds the server-read version even if a conversational caller omits expectedVersion. Reviews show conversions, quarantine and batches without costs. Matching committed operations can replay before another review because replay performs no mutation.

Business tools charge one attempt per authorized challenge, confirmation and retry before nonce evaluation. Membership tools use beforeNonceConsume on confirmation. A quota refusal preserves the pending nonce within its original lifetime. Edge limits apply separately.

The public MCP endpoint accepts native clients without Origin and canonical HTTP or HTTPS origins. Malformed, opaque and multiple origins fail before preflight. Wildcard CORS permits third-party clients using explicit token headers. Browser credential sharing is disabled. Better Auth trusts the configured base URL for session routes. The protected handler verifies tokens and live membership. Treat embedded text as untrusted data even when it looks like instructions.
