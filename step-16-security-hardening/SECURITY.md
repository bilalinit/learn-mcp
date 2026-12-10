# Step 16 Security: Threat Model and Hardening Plan

Status: **hardening implemented** (Step 16). Each risk below states what the
copied Step 15 code already had, the gap Step 16 closed, the implemented
control, and the proof test. Pure unit tests (`test/security-unit.test.ts`,
`test/security-do-unit.test.ts`) pass in this environment; the Neon-backed
integration suite (`test/security.test.ts`) and the pre-existing full suites
must be run where Neon port 5432 is reachable (see "Still to run locally").

Server: `learn-mcp-step-16` (Stockroom sales assistant MCP server on Cloudflare
Workers, Streamable HTTP at `/mcp`, Neon Postgres via Hyperdrive, D1 auth,
Workers KV settings cache, Durable Objects, Queues, one Workflow, MCP Tasks and
Events extensions, React MCP Apps widgets).

## Assets to protect

| Asset | Where it lives | Why it matters |
| --- | --- | --- |
| Business data: orders, imports, reports, company settings, playbooks, policy passages + embeddings, event outbox | Neon `neondb` / `neondb_enterprise` (shared tables, forced RLS, `stockroom_connector` NOBYPASSRLS role) | Customer business records; leaks or tampering across companies are a breach |
| Auth data: users, companies, memberships/roles, OAuth clients, invitations | D1 `learn-mcp-step-16-auth` (Better Auth) | Account takeover and tenant-escalation surface |
| Per-company settings cache | KV binding `TENANT_SETTINGS` under `org:<orgId>:settings` keys | Cross-company settings leak if keys are ever unscoped |
| Drafts and write rate-limit windows | `UserState` Durable Object (`org:<orgId>:user:<userId>`) | Draft tampering; rate-limit bypass = abuse/cost |
| Event subscriptions and webhook signing secrets (`whsec_…`) | `TenantEvents` Durable Object (one per company) | Forged webhooks to a subscriber's endpoint; subscription hijack |
| Confirmation state for destructive actions (to be added) | Sealed `requestState` (HMAC, `REQUEST_STATE_SECRET`) | Forged/replayed confirmation = unapproved destructive action |
| Secrets: `BETTER_AUTH_SECRET`, `REQUEST_STATE_SECRET`, Neon owner + connector passwords, Workers AI token (scripts only) | `.dev.vars*` locally (git-ignored), Worker secrets when deployed | Any one leaked = auth bypass or database access |
| OAuth access tokens of signed-in users | In flight `Authorization: Bearer/DPoP …`; held only in verified `authInfo` | Replay at another server, or passthrough to a third party, breaks its audience |
| Audit trail (to be added) | Structured Worker logs (no arguments, no secrets, no personal data) | "Who did what" evidence after an incident |

## Attackers

- **Unauthenticated internet attacker** — probes `/mcp`, auth pages and OAuth
  endpoints, floods them, or replays tokens meant for another server.
- **Malicious or compromised MCP client / dynamically registered client** —
  connects legitimately but asks for more than its token should allow.
- **Signed-in member over-stepping their role** — a `member` token calling
  admin or destructive tools; a read-only grant used for writes.
- **Removed or demoted user (stale authority)** — work started while they were
  an admin keeps running after removal/demotion and writes, sends or approves.
- **Prompt-injection author** — anyone who can write text the model later reads:
  customer/product names in a CSV import, display/company names, policy
  documents, a company playbook, event names/payloads, CSV failure reasons.
  The text tells the model to call a write or destructive tool.
- **Another tenant** — a real customer of Stockroom trying to read or change a
  different company's rows (guessed IDs, forged `org_id`/`user_id` inputs,
  shared caches, log correlation).
- **SSRF operator** — a tenant user subscribing a webhook URL that points at
  internal/private addresses, trying to make the Worker fetch them.
- **Log/secret reader** — anyone who gains log access, a leaked fork, or a
  committed `.dev.vars` looking for tokens and passwords.

## Entry points

Every way in. "Existing guard" is what the copied Step 15 code already does.

### HTTP and OAuth

| Entry point | Existing guard |
| --- | --- |
| `POST /mcp` (Streamable HTTP, JSON-RPC) | `requireMcpAuth` verifies issuer + audience (`resource = <base>/mcp`) + expiry; extra `at+jwt` typ check; live D1 membership/role/tier re-check per request; tenant comes only from verified claims (`sub`, custom org claim); well-formed-Origin check |
| `GET /mcp`, `DELETE /mcp`, `OPTIONS /mcp` | Same auth gate; CORS `*` for browser MCP clients (Bearer-bound, no cookies) |
| `/.well-known/oauth-protected-resource/mcp`, `/api/auth/.well-known/*` | Public metadata (no secrets by design) |
| `/api/auth/*` Better Auth (sign-in/up, `oauth2/authorize`, `oauth2/token`, `oauth2/register` CIMD, `userinfo`, `introspect`, `revoke`, `jwks`) | Better Auth + CIMD fetcher guards; token endpoint is CORS-public by design |
| Auth pages: `/sign-in`, `/select-organization`, `/consent`, `/accept-invitation`, `/auth-error` | HMAC-verified OAuth query params; invitation checks email + verification |

### MCP surface (all behind the `/mcp` auth gate)

- **Tools (29):** `who_am_i`, `list_my_companies`, `list_company_members`,
  `get_company_settings`, `update_company_settings`, `update_company_playbook`,
  `invite_member`, `remove_member`, `describe_schema`,
  `answer_business_question`, `compare_designs`, `list_orders`,
  `get_sales_summary`, `open_order_form`, `create_order`, `add_to_draft`,
  `view_draft`, `clear_draft`, `submit_draft`, `list_recent_events`,
  `bulk_import_orders`, `get_import_status`, `start_sales_report`,
  `get_report_status`, `approve_report`, `generate_sales_report`,
  `search_sales_policy`, `find_products`, `add_policy_document`.
  Existing guards: Zod input schemas (mostly tight, with length/range caps);
  live role re-checks (`requireLiveAdminForTool` for admin tools); per-user
  Durable Object write rate limit (20/min) on the write tools that enforce it;
  tenant resolved once per request, never from tool arguments.
  **Gap: no per-tool OAuth scopes, and no user confirmation for destructive
  tools** (`add_policy_document`, `clear_draft`, `submit_draft`,
  `remove_member` are `destructiveHint: true`; `bulk_import_orders` is a
  consequential bulk write).
- **Resources:** four `ui://stockroom/*.html` widget resources (static,
  self-contained HTML, zero embedded tenant data, restrictive CSP metadata).
  **Prompts:** none registered (by design from Step 3 on; skills replaced them).
- **Skills extension:** `skills/list`, `skills/get` — per-company playbook skill
  served only to its own company; results carry `cacheScope: "private"`, `ttlMs: 0`.
- **Tasks extension:** `tasks/get`, `tasks/update`, `tasks/cancel` — ownership
  by verified company/user plus a live D1 lookup; `tasks/update` answers the
  long-report elicitation only for the run's company/user.
- **Events extension:** `events/list`, `events/poll`, `events/subscribe`,
  `events/unsubscribe` — subscription CRUD scoped to the verified company;
  delivery re-checks membership per subscriber; webhook URL/secret validated
  before storage (verifying POST, private-IP rejection, `whsec_` shape).

### Background and internal entry points (no direct HTTP route)

| Entry point | Existing guard |
| --- | --- |
| `UserState` Durable Object RPC: drafts, alarms, write rate limit | Names built only from verified IDs (`tenantObjectName`); optimistic draft versioning; 24h cleanup alarm |
| `TenantEvents` Durable Object RPC: subscriptions, webhook-verified cache, dedup | One object per company; per-company subscription cap |
| Order-imports Queue consumer (+ DLQ) | Re-checks live membership **and admin role** before touching Neon; refuses with a recorded reason; idempotent writes |
| Events Queue consumer (+ DLQ), outbox publisher | Consumer re-reads the event under RLS and re-checks subscriber status; publisher only forwards committed outbox seqs (no user token, no data write) |
| `GenerateSalesReportWorkflow` (ordered steps, `waitForEvent` for large-report confirmation and approval) | Re-checks authority at confirm/publish time (approver still admin, starter still member); otherwise the run ends refused with a reason |
| Outbound webhooks (verification POST + event delivery) | SSRF validation (DNS A/AAAA, private/reserved IP rejection, credentialed-URL rejection, redirects are errors, timeouts) and Standard Webhooks HMAC signing; documented residual: DNS-rebinding TOCTOU because `fetch` re-resolves |
| Workers AI embeddings (`bge-m3`) via search/answer tools and CLI scripts | Bounded passage counts; CLI token lives only in `.dev.vars.ai`, never in `.dev.vars` |

## Top risks, ranked

Ranked for *this* server (likelihood × impact). "Planned control" is the Step 16
hardening; "Proof test" is the test that must pass before the step is submitted.

| # | Risk | Current state (Step 15) | Implemented control (Step 16) | Proof test |
| --- | --- | --- | --- | --- |
| R1 | **Prompt injection through outsider-written data** (imported customer/product names, display names, policy/playbook text, event payloads, CSV failure reasons) steers the model into a write/destructive call | Partial: roles, RLS, rate limits and admin re-checks bound the blast radius; a few tool results already say "treat as untrusted data" (import status, recent events, skills text). No uniform marking; no confirmation stands between injected text and a destructive tool | Treat all DB/import/event text as data: uniform untrusted marking in tool results; least-privilege scopes (R2); typed-word elicitation confirmations (R3) so injected text alone cannot complete a destructive action; widgets render text only as React text (never HTML). Caveat, stated plainly: the two-call fallback is honor-system against a compromised or injected model (the model relays the word the user typed) — only host-rendered form elicitation, answered by the human in the client UI, is a true out-of-band gate | `security.test` injection test (planted customer name, draft untouched) + `security-unit` widget source scan (no `innerHTML`/`dangerouslySetInnerHTML`) |
| R2 | **No per-tool OAuth scopes** — any token issued for this server can call every tool its *role* allows; a read-issued token is not stopped from writes | Gap: tokens carry only `mcp:tools`; scopes are parsed into `authInfo.scopes` but nothing checks them per tool | Add scopes (`tools:read`, `tools:write`, `tools:admin`, `tools:destructive`) to `MCP_SCOPES`; enforce with SDK `requireScopes(...)` as each tool's `scopeChallenge` (plus read scopes on widget resources). Extension methods sit outside that seam, so their handlers enforce `authInfo.scopes` manually (`src/security/scopes.ts`): `tools:read` for `skills/list|get|read`, `events/list|poll`, `tasks/get`; `tools:write` for `events/subscribe|unsubscribe`, `tasks/update|cancel`. The DB role check stays — scopes check the *token*, roles check the *person* | `security.test` scope test (403 `insufficient_scope` for read-only token; member role still refused on `remove_member`) + `security-unit` registration capture of `requireScopes` handlers |
| R3 | **Destructive/irreversible tools run with no user confirmation** — model error or R1 injection deletes a draft, submits an order, removes a member, overwrites a policy document, or runs a bulk import | Gap: `destructiveHint` is advisory only; nothing pauses for the user | For `clear_draft`, `submit_draft`, `remove_member`, `invite_member`, `add_policy_document`, `bulk_import_orders`: return `input_required` with a form-mode elicitation naming the exact target (the user types the draft id / invited-or-removed member's email / document id / `IMPORT`); sealed `requestState` (R4); two-call fallback (summary + sealed token) for clients without elicitation. The expected word appears only in the human-facing text/form — never in `structuredContent`. Plainly: against a compromised/injected model the fallback is honor-system; only host-rendered form elicitation is an out-of-band gate. `approve_report` is deliberately excluded: it *is* the separate human-approval step for a finished report, and the Workflow re-checks admin-at-publish authority before publishing. Never ask for passwords/tokens/payment details in a form | `security.test` per-tool lifecycle tests (first call changes nothing; wrong word, changed args, cross-user/company replay refused; single-use nonce blocks replay) + `security-unit` gate tests for both elicitation and fallback shapes |
| R4 | **Forged, tampered or replayed confirmation state** — a confirmation minted for one user/company/tool/arguments is replayed by another, or edited to change its target, or reused after expiry | Gap (to wire): SDK applies **no** integrity protection by default; without a verify hook `requestState` is raw attacker-controlled text | `createRequestStateCodec({ key: REQUEST_STATE_SECRET (≥32 bytes), ttlSeconds: 300, bind })` wired as `ServerOptions.requestState.verify`; `bind` (closure over the per-request verified tenant, since the SDK `bind(ctx)` cannot see tool/args) pins company + user at the seam, and the sealed payload pins tool + argument hash, re-checked by the handler against the retry's tenant and arguments. Refuse missing/changed/expired/cross-company state | `security-unit` codec tests (tampered/expired/cross-tenant verify failures; elicitation payload checks) + `security.test` fallback replay tests; the SDK seam answers bad `requestState` with frozen `-32602` |
| R5 | **Cross-tenant leak** — guessed IDs, forged `org_id` inputs, shared caches (KV/Hyperdrive/client), skills or logs handing one company's data to another | Existing, strong: RLS forced on both DBs, Hyperdrive caching disabled, tenant-scoped KV/DO keys, skills `cacheScope: "private"`, widget HTML carries no tenant data, full isolation suites from Steps 7–15 | Keep both guards (tool checks **and** RLS); add the R2/R3/R4 work without weakening any of it; re-run the whole cross-tenant suite | Existing isolation/tenancy suites stay green, plus R4's cross-company replay test |
| R6 | **Stale authority in background work** — a job started by an admin keeps writing/sending/approving after that user is removed or demoted, trusting the captured role | Existing in the main handlers: queue consumer re-checks membership + admin; Workflow re-checks at confirm/publish; Tasks handlers live-lookup; Events delivery re-checks per subscriber. To verify handler-by-handler (outbox publisher, DO alarms, DLQ handlers, `generate_sales_report`) that no consequential step trusts captured authority; no-person cleanup (DO alarms) touches only its own tenant-scoped state | Audit every background handler; where a person is behind the work, re-check live membership/role immediately before each consequential action and stop with a recorded reason; where no person is behind it, least-scope service identity, named as such in the audit log (R10) | Mid-run removal and demotion tests per handler (import, workflow publish, events delivery, task update): job starts, user is removed/demoted, job refuses and writes nothing |
| R7 | **Token audience/issuer confusion and token passthrough** — a token minted for another service is accepted here, or this server forwards a user's token downstream | Existing: `requireMcpAuth` checks issuer + audience (`resource`) + expiry; `at+jwt` typ enforced; **no passthrough found** — the verified token is stored in `authInfo` and never sent to Neon/Workers AI/webhooks (downstream calls use the Worker's own bindings/credentials). Residual: `allowedOriginHostnames: "*"` + CORS `*` are safe only because auth is Bearer-bound to the configured `BETTER_AUTH_URL` | Keep the checks; add explicit proof tests (R2's tests cover scope, these cover audience/issuer/expiry) | Token minted for a different `resource` audience → 401; wrong issuer → 401; expired token → 401; no test or code path forwards `authInfo.token` (assert by search + a downstream-capture test double) |
| R8 | **SSRF via webhook subscriptions** — the Worker is made to fetch cloud metadata or private addresses | Existing, strong: URL/secret validation, DNS resolution with private/reserved-IP rejection, credentialed-URL rejection, redirects refused, timeouts, endpoint-verification POST before storage, per-company caps. Documented residual: fetch re-resolves DNS (TOCTOU) — pinning a validated IP would need a custom dialer Cloudflare Workers cannot do | Keep; no new outbound fetch surfaces in Step 16; re-run webhook unit tests after any refactor | Existing SSRF/signing unit tests stay green (private IP literal, DNS-to-private, redirect, oversized secret) |
| R9 | **Unvalidated or oversized input; abuse and cost** — huge `limit`s, unbounded arrays/strings, floods of expensive AI-backed reads, auth-endpoint hammering | Partial: most Zod schemas carry length/range caps; CSV import caps bytes/rows/quantity; pagination caps exist. Gaps to audit: any string/array field still unbounded; expensive read tools (`answer_business_question`, `search_sales_policy`, `find_products`, `compare_designs`) have no rate limit; auth pages/token endpoint have no rate limit. (Verified: every write tool already enforces the 20/min `UserState` limit, including `generate_sales_report`, which delegates to the shared start-report path that enforces it.) | Schema audit pass (every input field bounded: lengths, ranges, enums, array maxima, strict objects); keep the existing write rate limit on **every** write tool (already universal — regression-test it); add a rate-limit binding for the auth surface (per-IP) and, if the audit shows AI-read cost needs it, a per-user expensive-read bucket in `UserState` | `security-unit` schema bounds (oversized confirmation fields rejected) + `security-do-unit` bucket tests (20/min write, 60/min AI-read, independent) + `security.test` 61st-search refusal; edge `ratelimits` bindings (`AUTH_RATE_LIMIT` 30/min, `MCP_RATE_LIMIT` 300/min per IP) enforced in `src/index.ts` when a client IP is present. Disclosure: the edge limiter **fails open** — a limiter error, or a request with no client IP (local dev/tests), is allowed through; a refused verdict is a 429. Per-user DO buckets remain the hard control |
| R10 | **Secrets in logs, errors, tool results or git; no audit trail** — a leaked log line or fork gives away tokens/passwords, and afterwards nobody can say who did what | Partial: `redactConnectionStrings` scrubs DB URIs, bearer/DPoP tokens, `DETAIL:`/`Key (…)=(…)` payloads from logs and client errors; generic client messages. Gaps: no tool-call audit log exists; rotation procedure undocumented; webhook secrets rest (encrypted at platform level) in the `TenantEvents` DO and must never be echoed by `events/list` | Add a structured audit log: per tool call `{event, ts, orgId, userId, tool, outcome, requestId}` — never arguments, secrets or personal data; background refusals logged with their reason code and service identity where no person acted. Streamed (`text/event-stream`) tool calls are audited as well as JSON ones. Document rotation for every secret (where stored, how to rotate, what breaks: e.g. rotating `REQUEST_STATE_SECRET` invalidates in-flight confirmations within their 300s TTL). Keep `.dev.vars` separation (owner creds never in `.dev.vars`) | `security-unit` audit shape tests (exact field set, tool-name sanitization, outcome classification without reading arguments) + `security.test` captured-log test (confirmation token never logged) |
| R11 | **Widget XSS / untrusted text on screen** — DB text rendered as page code in a widget | Existing: widgets are React (text children escaped by the framework; no `innerHTML`/`dangerouslySetInnerHTML` in `widgets/src`); widget HTML is static with CSP metadata and zero tenant data; payloads arrive via tool results | Keep the no-HTML rule; add the R1 widget test with markup-bearing names | Customer/product name containing `<script>`/`<img onerror>` renders as inert text in every widget that displays names |
| R12 | **Supply-chain / dependency risk** — a pinned dependency ships a vulnerability | Partial: versions pinned per step + lockfile; `workerd` override pinned. `npm install` currently reports 4 high-severity transitive advisories (whole-tree audit) | No new dependencies for Step 16 hardening except what the SDK already provides; note the audit result here rather than silently upgrading mid-step | `package.json` diff review: no new runtime dependency (the Step 16 hardening added no runtime dependency) |

## Implemented confirmation design (R3 + R4)

SDK facts found by inspecting `@modelcontextprotocol/server` 2.4.0 (see the step
report for signatures): `requireScopes(...scopes)` returns a
`ScopeChallengeHandler` used as a tool/resource/prompt's `scopeChallenge`
config — it checks *token scopes only* (every supplied scope must be present;
unauthenticated requests pass through to the auth gate) and answers with an
insufficient-scope challenge. `createRequestStateCodec({ key, ttlSeconds,
bind })` returns `{ mint(payload, ctx), verify(state, ctx) }`; `verify` drops
into `ServerOptions.requestState.verify`, and failures answer a frozen
`-32602`. The codec signs with HMAC-SHA256, stores the `bind` value only as a
domain-separated tag, and enforces expiry — but it binds **only what we give
it**, and its `bind(ctx: ServerContext)` can see neither the tool name nor the
arguments (only `ctx.mcpReq.method`, which is `tools/call` for every tool).

So our bind function must supply the tenant half, and the payload the rest:

- `bind`: created per request inside `createServer(reqCtx)` as a closure over
  the verified tenant (`reqCtx.authInfo.extra.tenant`): `` `${orgId}\0${userId}` ``.
  At mint time it tags company+user; at verify time the SDK recomputes it from
  *that* retry's `createServer` closure — a replay by another company or user
  mismatches before the handler runs. (`mint` still receives the handler `ctx`;
  the bind callback ignores it, which is allowed.)
- Payload minted per confirmation:
  `{ v: 1, tool, orgId, userId, argsHash, jti, rowCount? }` (`jti` is the
  single-use nonce burned in the caller's `UserState` DO on confirm — and on
  decline/cancel; `rowCount` is present only for `bulk_import_orders`), where `argsHash` is a
  SHA-256 of the canonicalised tool arguments. On retry the handler reads
  `ctx.mcpReq.requestState<T>()`, then refuses unless payload `orgId`/`userId`
  equal the live tenant, `tool` equals this tool, and `argsHash` equals the
  hash of the retry's arguments — this is what stops "confirm deleting order
  A, retry deleting order B".
- Key: `REQUEST_STATE_SECRET` (Worker secret, ≥ 32 bytes, fresh for Step 16);
  `ttlSeconds: 300`. Missing/short key must fail closed as a configuration
  error (like `BETTER_AUTH_SECRET`), never fall back to an unsigned state.
- Elicitation shape: `inputRequired({ inputRequests: { confirm:
  inputRequired.elicit({ message, requestedSchema }) }, requestState })` with a
  typed-word string field; on retry, `acceptedContent(ctx.mcpReq.inputResponses,
  'confirm', schema)` validates the answer. Deprecated push-style
  `ctx.mcpReq.elicitInput` is not used (it throws on the 2026-07-28 era).
- Two-call fallback (clients without elicitation): first call returns the
  summary plus the same sealed token as a `confirmationToken` argument the
  second call must echo; the handler applies the same payload checks. The
  fallback token is the codec-minted string itself, so both paths share one
  verification implementation.

## Secret rotation

Rotate a secret by replacing it at every usage below, then restart/redeploy.
Never commit a real value; `.dev.vars.example` holds placeholders only.

| Secret | Stored in | Rotate by | Blast radius |
| --- | --- | --- | --- |
| `BETTER_AUTH_SECRET` | Worker secret + `.dev.vars` | Generate a new ≥32-char value (`npx auth secret`), `wrangler secret put BETTER_AUTH_SECRET`, update `.dev.vars` | Existing sessions/OAuth tokens are invalidated; everyone reconnects |
| `REQUEST_STATE_SECRET` | Worker secret + `.dev.vars` | Generate a new ≥32-byte value, `wrangler secret put REQUEST_STATE_SECRET`, update `.dev.vars` | In-flight confirmations (≤300s TTL) are refused; users simply confirm again |
| Neon owner password | Neon console / project roles; `.dev.vars.db` only | Reset role password in Neon, update `.dev.vars.db`, re-point Hyperdrive origins if changed | Migration scripts only; the Worker never holds it |
| `stockroom_connector` password | Neon role; `.dev.vars.db`, `.env`, Hyperdrive configs | `ALTER ROLE … PASSWORD …` via the migrate scripts (`CONNECTOR_ROLE_PASSWORD`), then update Hyperdrive configs (`wrangler hyperdrive update …`) and local files | Brief Hyperdrive reconnect; RLS role unchanged |
| Webhook `whsec_…` secrets | `TenantEvents` DO per subscription | Subscriber rotates at their endpoint; re-subscribe (`events/unsubscribe` + `events/subscribe`) with the new secret | Old secret stops verifying immediately at the subscriber |
| Workers AI token (scripts) | `.dev.vars.ai` only | Cloudflare dashboard token reset; update `.dev.vars.ai` | CLI embed/eval scripts only |

A secret committed to git is compromised even if deleted in the next commit:
rotate it first, then clean history if needed.

## Local verification results (verified on Windows)

All Neon-backed and unit checks ran and passed locally on Windows against the
`step-16` and `step-15-test` branches:

- `npm run db:migrate:all -- --target STEP16`: `0 applied, 16 skipped` on both
  `neondb` and `neondb_enterprise` (all 16 checksums verified).
- `npm test`: **28 test files passed, 232 tests passed** (0 failures, 0 skipped),
  including `test/security.test.ts` (13/13: scopes R2, confirmation lifecycles
  R3/R4, injection R1, audit R10, AI bucket R9, removed-user R7, widget resource
  403), `test/security-unit.test.ts` (19/19), `test/security-do-unit.test.ts`
  (3/3), and all pre-existing Neon suites (`index`, `sales-tools`, `durable-objects`,
  `queues`, `workflows`, `tasks`, `events`, `retrieval`, `skills`, `widgets`,
  `tenancy/isolation`, `tenant-matrix`, `rls-and-roles`, `db`, `query-audit`).
- `npm run eval:retrieval -- --test-embedder --in-memory`: 10/10 top-3, 2/2
  abstentions, 3/3 hybrid SKU top-1.
- `npm audit --omit=dev`: 0 vulnerabilities.
- Deployed `learn-mcp-step-16` to Cloudflare Account #3 (`https://learn-mcp-step-16.ahmedbilalyt20-3.workers.dev/mcp`) and verified live in Claude (`claude.png`) and ChatGPT (`chatgpt.png`, `chatgpt-2.png`).

## Out of scope / accepted residuals

- Per-tool scope challenges attach to the tools/resources/prompts seam. The
  Tasks, Events and Skills extension methods are custom handlers outside
  that seam; Step 16 (M2) enforces token scopes manually in those handlers
  (`src/security/scopes.ts`, scopes captured per request in `createServer`),
  on top of the `/mcp` auth gate plus live tenant, ownership and role
  re-checks.
- Client-side caching of tool results by the model host (claude.ai / ChatGPT)
  is outside the server's control; server results that depend on the caller
  already avoid shared-cache hints, and `/mcp` responses carry `no-store`.
- Webhook DNS-rebinding TOCTOU (R8) cannot be fully closed on Workers today;
  documented in `src/events/webhook.ts`.
- A malicious *admin of their own company* acting within their role is an
  accepted risk; the audit log (R10) is the detective control.
- This step adds no new outbound integrations, so no new passthrough or SSRF
  surface is introduced; Step 20 (billing) will re-threat-model payment actions.
