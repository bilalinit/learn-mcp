# Step 21 release gates

## Stage 5B production maintenance handover

The business application has not been published to production. Account 4 serves only maintenance version eb1f5fcb-ebe4-4b09-aca6-ae9f478d2f5e at 100% on learn-mcp-step-21. The verified module always returns HTTP 503 with no-store. Workers.dev is enabled and previews are disabled. Its only bindings are WORKER_NAME, BETTER_AUTH_URL and the two independent runtime secrets BETTER_AUTH_SECRET and REQUEST_STATE_SECRET. Preserve these secrets. Do not repeat bootstrap or migrations.

D1 and PostgreSQL both reached 0007. The private pre-change bookmark and Neon timestamp and WAL are time-limited and no restore drill was performed. Capture fresh recovery references before publication. The production queues were empty without consumers. The maintenance Worker has no data access, schedule, Workflow or Durable Objects. Application publication activates the typed bindings and triggers. Query redaction, logs and traces are enabled, invocation logs are disabled. Keep nested observability settings without adding a global switch.

For this solo release, bilalinit reviews the candidate before dispatch and approves production manually in GitHub Actions. All three environments accept only the main branch. This restricts deployment targets without changing branch protection. Verify the two deployment tokens, the reviewed commit SHA and successful staging run before production approval. Use the full SHA for each target preflight only after checking the associated evidence. Verify the active maintenance version again, then require a different single version after application publication. Verify all bindings and smoke checks before allowing business use.

If the first release fails, keep traffic contained. Recheck schema and Durable Object migration compatibility before any version rollback. Restoring a fetch handler alone cannot stop queue consumers, Workflows or schedules. Pause those independently under incident authority, preserve receipts and reconcile external effects before resuming. Prefer a reviewed forward repair if the old version is incompatible.

## Historical Stage 5A release candidate

Staging version 137c3d6f-eaae-4d4c-8451-e735c90c3e34 served 100% at inspection. Both demonstration companies are populated. Preserve their data. Earlier setup and deployment instructions below are historical. The local workflow has no hosted run evidence yet.

1. Review application and workflow changes before pushing to main. Keep all three environments restricted to main and keep secrets environment-scoped. Test and staging run without a separate reviewer. Production requires manual approval by bilalinit, who can also start the run. Administrator bypass is disabled for production.
2. At Account 4 verify resource ownership, quotas, workers.dev identity, queues and consumers, Hyperdrive origin and cache, and protected runtime secret names. Issue separate tokens for Workers Scripts Write and Hyperdrive Read. Workers Scripts Write covers Workflow updates and queue consumer management. Use existing queues only. Confirm the CLI can access existing resources without granting provisioning rights. Verify binding access and CLI permissions before approval. Keep owner URLs and runtime secrets out of Actions.
3. After independent acceptance and separate production authorization, confirm learn-mcp-step-21 branch step-21 (br-steep-waterfall-avgvllyz) against scripts/neon-targets.ts. Pause writes and capture fresh D1 bookmark, Neon time and WAL, retention, traffic, active version, triggers and backlog privately. Stop on unexpected peers, schema or ledger drift. Follow the migration table below for production only. Validate D1 locally first with cf d1 migrations apply <database-id> --dir migrations --local. Review the exact pending set before separately approved remote application. Advance PostgreSQL with npm run db:migrate -- --target STEP21 --allow-business-migrations --max-migration 0003 then advance the ceiling one file at a time to 0007. Verify forced RLS and restricted connector grants after each file.
4. The gate requires a pre-existing single 100% version. If absent, obtain separate bootstrap approval for an inert maintenance Worker without business handlers or triggers. Install independent BETTER_AUTH_SECRET and REQUEST_STATE_SECRET through the release operator and preserve them. Use typed mode configuration only. Keep nested logs and traces without a conflicting global enabled switch.
5. Record reviewed migration, recovery and binding evidence against the full main SHA. Set PREFLIGHT_SHA independently per target only when ready. Dispatch staging, inspect all four jobs and active traffic, then dispatch production at the same revision with the successful staging run ID. Clear preflight variables after use. Inspect bindings, public smoke, logs and traces, then perform separately approved authenticated tenant, role and widget checks. Verify scheduled and queued work without sending real external effects.
6. On failure freeze promotion, inspect actual traffic and pause affected consumers, schedules and writes under incident authorization. Restore only a compatible prior version and verify bindings again. For a first release contain traffic and repair forward. Reconcile operation receipts, outbox and commitments before resumption. Never automatically reverse migrations or replay deliveries.

## Release history and operating requirements

## Stage 4B–4D technical checkpoint • 16 December 2026

This checkpoint records the initial staging rollout. The earlier sections remain the baseline. Only staging was released. Production remains gated.

### Hosted evidence

* Account 4 and bilalsaeedwork4.workers.dev matched. Staging MCP is https://learn-mcp-step-21-staging.bilalsaeedwork4.workers.dev/mcp. Version 9d119e70-a6eb-432b-bf0f-93fe7eaf9926 served 100%. Workers.dev enabled, previews disabled. The uploaded Worker contained all four widget contract markers and no Step 19/20 Worker name. No connector rendering is inferred.
* Captured a D1 Time Travel bookmark and Neon clock timestamp and WAL position privately before applying D5–D7 and P3–P7. The Neon project reported 21,600 seconds of retention. Recheck restore availability before relying on a past reference. The preflight showed zero identity counts, no active client workload and empty business tables. There was no restore drill.
* D1 recorded all seven names. Verified invitation index, assertion table and trigger, receipt expiry index, replay column and zero existing receipts, users, memberships, invitations and companies immediately after migration. All seven PostgreSQL hashes matched. All 29 application tables were owner-held, protected by forced RLS with policies and readable by the restricted connector. Runtime cannot read migration history. Catalog checks found 82 validated checks, 36 FKs, 30 PKs, 11 unique constraints and 50 valid indexes. No operational rows observed. These checks do not substitute for populated hosted tenant verification.
* Both runtime secrets were generated independently and installed on first publication through a current-user-only memory pipe to the CLI secrets-file option. Verify names only. No maintenance Worker was necessary. The hosted configuration matched the staging DB, KV, uncached Hyperdrive, Worker and auth URL, rate limits 30/300 per minute (21021/21022), both SQLite classes and purchase-order Workflow. The Workflow reported zero instances in error or running.
* Exactly one 03:00 UTC staging trigger, one across the account, leaving four Free slots before production. Both staging queues had one matching Worker consumer and zero backlog. Primary retry limit three, concurrency five and matching DLQ. DLQ retry limit one. Batches one, wait five seconds. Four pre-existing Worker and 18 other queue modification times predate the release. No new D1, KV, queue or Hyperdrive appeared.
* Sign-in 200 with CSP, nosniff and no-store. Anonymous session returned null with no-store. Both public discovery endpoints returned 200 with expected issuer, MCP resource and scope vocabulary. Unauthenticated POST and malformed unauthenticated body returned 401 with challenge and no-store. Malformed authenticated parsing was not exercised remotely. Hosted logs and traces individually enabled and persisted, invocation logs off, query redaction on. The umbrella enabled field returned false. Aggregate telemetry showed five requests and zero errors in the initial smoke window. A subsequent service-filtered telemetry query returned 32 events and six traces. A pattern scan found no smoke query string or matching credential markers. Targeted environment, migration, auth and role tests passed 30/30.
* First sign-up accepts an explicit company name and creates the initial owner and shared tenant. Existing members reuse their organization. Direct organization creation and renaming endpoints are disabled. Use distinct new owner registrations for Faisal Traders and Decoy Distributors. Require verified identity pairs, both roles owner, shared tier, HYPERDRIVE mapping and separate seed approval. The fixture apply path remains unexecuted.

### Production and release controls

Production target https://learn-mcp-step-21.bilalsaeedwork4.workers.dev/mcp was not deployed. Its D1 migration history remained 0001–0004 with zero users, members, invitations and companies. Bookmark lookup was available. Neon production stayed at 0001–0002 with matching checksums, two forced-RLS tables, no business records observed and zero active client peers at recheck. Production queues remain unattached. Existing resource IDs, endpoint and connector role matched, caching off. Both approved environments fit existing allocations. Production schedule, DOs, Workflow, rate limits and observability are declarations until a protected release.

Before any production preparation obtain acceptance confirmation and separate authorization. Capture fresh recovery references immediately before the production migration gates below. Use independent production secrets. If preinstallation needs a script, obtain approval for an inert maintenance bootstrap with no business code or active triggers. Publish application code only through the protected workflow after exact-SHA staging evidence. Do not reuse the local staging deployment as evidence of a published commit. First-release recovery is containment and forward repair if no compatible prior version exists. Do not restore data, replay external effects or remove resources without separate review.

### Stage 5A required environment configuration

|Protected environment|Secrets and source|Variables and minimum access|Rules|
|---|---|---|---|
|step-21-test|TEST_DATABASE_URL from isolated Neon test owner, TEST_HYPERDRIVE_DATABASE_URL from its restricted connector|No Cloudflare deployment credential. Test owner only for scoped test setup and cleanup, runtime role for RLS operations. Both direct URLs require verify-full.|Main only, isolated credentials, no manual approval.|
|step-21-staging|CLOUDFLARE_API_TOKEN from a dedicated Account 4 staging deploy credential|CLOUDFLARE_ACCOUNT_ID from approved account, PREFLIGHT_SHA from operator after reviewed gates. Worker script/version, secret-name/settings and trigger access, Workflow and consumer management, read access for existing resource bindings.|Main only, separate token, no manual approval.|
|step-21-production|Separate CLOUDFLARE_API_TOKEN from production release operator|Same two variable names populated independently. Same limited deployment operations. No database owner or runtime secret values in Actions.|Main only, manual approval by bilalinit, self-review allowed and administrator bypass disabled. Release only after verified staging job.|

Use repository contents read and Actions read for the automatic workflow token. No repository write permission. Check effective Cloudflare scopes on issuance, especially permissions that can only be limited by account. Keep credentials isolated even where resource-level scoping is unavailable. Production owner access remains local to the authorized migration operator.

The local .github/workflows/step-21-ci.yml validates relevant pushes to main and pull requests without deployment credentials. Protected manual dispatch on main uses gate, quality, integration and publish-staging or publish-production. The test target stops after integration. Production checks repository, workflow path and ID, dispatch event, branch, exact SHA, all four first-attempt staging jobs and the named preflight, publication, binding and smoke steps. Use a fresh dispatch after failure. Reruns cannot qualify. Local staging history cannot substitute for Actions evidence.

## Historical Stage 4A baseline

Stage 4A permits inspection, local builds, dry runs and isolated tests only. All remote writes below require subsequent authorization. No release has occurred. Recheck inventory immediately before a release.

## Account 4

Authenticated CLI account matched cloudflare.config.ts. workers list and scripts search returned four Workers and no Step 21 script. CLI list counts below are snapshots. Linked limits are Free plan ceilings, not measurements of traffic or billing entitlement. Remaining means before adding the two environments.

|Resource and official limit source|Observed / Free|Step 21 present|Still needed staging + production|Remaining now|Read evidence|
|---|---|---|---|---|---|
|[Hyperdrive](https://developers.cloudflare.com/hyperdrive/platform/limits/)|10 / 10|2|0|0|hyperdrive list, both origins matched, caching disabled|
|[D1](https://developers.cloudflare.com/d1/platform/limits/)|6 / 10|2|0|4|d1 list, 1,998,848 bytes reported across account of 5 GB, 500 MB per DB|
|[KV](https://developers.cloudflare.com/kv/platform/limits/)|6 / 1,000|2|0|994|kv namespaces list|
|[Queues](https://developers.cloudflare.com/queues/platform/limits/)|20 / 10,000|4 including DLQs|0 queues, four consumer attachments|9,980|queues list, no attached Step 21 consumers observed, Free retention 24h|
|[Workers](https://developers.cloudflare.com/workers/platform/limits/)|4 / 100|0|2|96 before shared usage|workers list|
|[Workflows](https://developers.cloudflare.com/workflows/reference/limits/)|4 definitions / shared 100 scripts|0|2 definitions|shared, no independent allowance|workflows list, avoid double counting bound classes|
|[SQLite DO](https://developers.cloudflare.com/durable-objects/platform/limits/)|10 namespaces / 100 classes|0|4 classes|about 90 if one per class|durable-objects namespaces list, class count inferred|
|[Cron](https://developers.cloudflare.com/workers/platform/limits/)|unknown / 5|0|2|unknown|script inventory lacks schedules, no read subcommand found|
|Rate limits, logs and traces|usage unknown|no script|4 rate bindings, 2 observability configs|unknown|local config and build only|

**Hold activation** until Account 4 schedules are counted. At usage U the shortfall for both is max(0,U+2−5). Four in use would leave staging room and a production shortage of one. Five would block staging by one and both by two. Require an independent capacity decision if short. Do not reclaim earlier resources or suppress triggers. No new Hyperdrive is needed. Verify real CPU, subrequest, queue backlog, daily and storage headroom with staging telemetry before production. Deployment dry runs do not test these.

### Environment map

Project learn-mcp-step-21 (little-breeze-48534060) matched Neon CLI and SQL project/branch settings. All three branches reported ready. Endpoint comparison used exact host, neondb and stockroom_connector for both remote Hyperdrives. Local target guards require verify-full. No inspection or change of main data.

|Mode|Worker stem|Neon branch and ID|Logical bytes|D1 / KV / Hyperdrive|Auth and MCP rate namespace|
|---|---|---|---:|---|---|
|test|learn-mcp-step-21-dev|step-21-test br-bitter-sun-avr3102h|35,119,104|local simulated IDs, explicit test URLs only in DB tests|21011 / 21012|
|staging|learn-mcp-step-21-staging|step-21-staging br-hidden-darkness-av75rmiv|31,531,008|all three remote IDs matched|21021 / 21022|
|production|learn-mcp-step-21|step-21 br-steep-waterfall-avgvllyz|31,531,008|all three remote IDs matched|21001 / 21002|

For each hosted stem the verified names end in -auth, -settings, -db, -events and -events-dlq. No earlier step or mixed endpoint detected. Only shared tenancy is supported. PostgreSQL 17.12, plpgsql only, no additional migration extension required. Compute scaling and remaining Neon quota were unavailable from CLI. Owner neondb_owner owns the tables. Runtime login has no inheritance, superuser, RLS bypass, role/DB creation, public schema creation or history read. Forced RLS and connector SELECT covered 29/29 test tables and 2/2 hosted tables excluding history. Staging owner cannot SET ROLE to connector. Keep credentials separate.

**Declarations awaiting deployment** in cloudflare.config.ts and src/deployment.ts include UserState and TenantEvents as SQLite exports (review inferred class migrations before each publish), PurchaseOrderWorkflow as stem-purchase-orders, scheduled 03:00 UTC daily, events batch one, five-second wait, concurrency five and three retries to matching DLQ, DLQ batch one, five-second wait and one retry. Rate ceilings are 30 auth and 300 MCP per 60 seconds. Logs and traces enabled, invocation logs disabled, query redaction on, preview URLs off. No Worker secrets, origin, rate namespaces, schedule, consumers or telemetry were confirmed live. Do not assume a dry run installed secrets.

## Migration gates (historical sequence completed through 0007)

* **Staging** — quiesce traffic and consumers, record restorable D1 bookmark/export and Neon recovery timestamp with retention verified. Select staging DB ID from cloudflare.config.ts. Run D5 → D6 → D7, then P3 → P4 → P5 → P6 → P7, verify each chain before publishing. Later commands from Step 21 are `npx --no-install cf d1 migrations apply <staging-D1-ID> --dir migrations` and `npm run db:migrate -- --target staging --allow-business-migrations`. Review the exact pending lists first.
* **Production** — separately approved only after same-SHA staging evidence and live acceptance. Repeat inventory, data conflict checks and fresh backups on production. Select production D1 ID for the same D1 command. Use D5 → D6 → D7, then `npm run db:migrate -- --target STEP21 --allow-business-migrations` for P3 → P7. Never pass staging credentials or seed production. Chains are internally ordered and independent across engines. Block application traffic until both finish.

Both D1 histories end at 0004_business_roles.sql. SELECT counts showed zero organizations, tenants, members and invitations, so no pending email duplicates at review. D1 history establishes names only, not byte checksums. Both Neon histories end at 0002_runtime_privilege_hardening.sql. All applied SHA-256 values matched local files including test 0001–0007. Hosted settings and outboxes had zero rows. No hosted PO, workflow, import, idempotency, receipt or revision tables existed to conflict. Recheck immediately before applying. D1 requires authorized migration write access and PostgreSQL requires the corresponding owner URL in local private configuration. Runtime credentials are insufficient.

|Completed production sequence|Dependency, effect and preservation|Verification and forward recovery|
|---|---|---|
|D5 0005_invitation_pending_unique|D4. Unique pending organization and lowercase email. Group pending rows by those keys and stop on duplicates.|Inspect partial index. Resolve collisions only by approved business action before retry.|
|D6 0006_membership_receipts|D5. Adds keyed receipt and transient CHECK assertion table with clearing trigger. No replacement of members.|Inspect key, trigger and empty assertions. Validate failed conditional writes locally. Keep tables through rollback.|
|D7 0007_receipt_privacy|D6. Adds replay_until and expiry index. Existing result bodies irreversibly become empty JSON.|Check column/index, tombstones and no old bodies. Never rehydrate expired personal data. Reconcile membership before retry.|
|P3 0003_inventory_core|P2 hardened runtime. Creates catalogue, packs, suppliers, customers, areas, lots, movements, reservations, dispatch, quarantine and adjustment relations.|Verify compound FKs, stock checks, grants and forced RLS. Keep additive tables.|
|P4 0004_purchasing_and_budgets|P3 products and suppliers. Adds periods, orders, lines, receipts and price revisions.|Check PKR integer columns, line checks and parent links. Preserve commitments and reconcile balances before traffic.|
|P5 0005_governance_idempotency_audit|P4. Adds approvals, audit, operation records, Workflow dispatch, opening imports and outbox dedupe.|Check unique indexes, runtime grants and unprocessed counts. Keep operation keys, replay only unresolved work.|
|P6 0006_stage2a1_financial_and_import_integrity|P5. Backfills receipt amounts, adds revision allocations, overrun authorization and changes import key.|Check unmatched receipt lines, nonnegative reconciled totals and duplicate import identities before/after. Recover incorrect allocations from snapshot via reviewed correction.|
|P7 0007_stage2b_revisions_and_opening_identity|P6. Adds revision snapshots and opening identity/quantity, status constraint and partial uniqueness.|Check duplicate applied identities, stale open proposals and status counts. Re-review stale proposals. Never reset dedupe history.|

Serialize migration runners. PostgreSQL commits per file. On any failure keep writes paused, compare actual schema and history, stop on drift, repair through a reviewed forward migration or restore to a separate approved recovery target. Never forge history, disable checks, edit applied files or drop data. Reconfirm 29 protected tables, grants, checksums, D1 history and no unexpected outbox/dispatch rows. A database restore needs independent authorization and reconciliation of both stores and external effects.

## Delivery path

The Stage 4A proposal was superseded by the Stage 5A workflow. Use the current gates above.

|Environment|Name and type|Source → destination|
|---|---|---|
|step-21-test|TEST_DATABASE_URL, TEST_HYPERDRIVE_DATABASE_URL secrets|Neon test owner and connector respectively → integration step only, direct test endpoint, neondb, verify-full|
|step-21-staging and step-21-production separately|CLOUDFLARE_ACCOUNT_ID variable|approved Account 4 ID → CLI, checked against config|
|same two protected environments|CLOUDFLARE_API_TOKEN secret per environment|user-issued narrowly scoped deploy credential → publish step only. Review account-wide rights where scope cannot be narrowed.|
|same two|PREFLIGHT_SHA variable|operator-reviewed full candidate SHA → publish gate after migration, secrets, capacity and rollback checks. Clear after release.|
|all runs|github.token automatic|Actions read and contents read → checkout and evidence lookup only|

Limit environments to main. Only production requires manual approval. The operator can approve their own run after reviewing the staging evidence. Keep production administrator bypass disabled. Reruns require fresh dispatch and reapproval after checking for partial publication. Inputs are target, release_sha and production staging_run_id. No Neon hosted owner secrets in Actions. Authorized tooling may later configure nonsecret variables, rules and existing secure references. Account owners provide any missing credentials, consent and approvals privately. Generate independent BETTER_AUTH_SECRET and REQUEST_STATE_SECRET per Worker. User installs via interactive `cf workers secrets update <NAME> --mode <mode>` only after confirming CLI target and first-release bootstrap support. If no script exists and secret setup would create one, explicitly include that action in release approval or stop. Verify names only and preservation after publish. BETTER_AUTH_URL and WORKER_NAME come from config. No Stripe or model keys.

### Staging checklist for later authorization

1. Recheck account, quotas, empty demo companies plan, queue backlogs, IDs and origin. Record current version or first-release state. Complete staging migration gates, secrets and recovery review.
2. Safe now with installed dependencies — run typecheck, architecture, pure, baseline, local Workers tests, isolated test:db only after verifying test URLs, then `npm run build:staging` and `npx --no-install cf deploy --prebuilt --dry-run --mode staging`. Inspect output before rebuilding another mode because the output directory is shared. Confirm observability and bindings against the one typed config.
3. Only after explicit approval for publication **and** consumers, DO classes, Workflow and schedule use `npm run deploy:staging:prebuilt` on that verified build. The local path has no push prerequisite. CI evidence requires an approved workflow and exact revision later. Do not manually create duplicates. Keep real subscriptions disabled.
4. At https://learn-mcp-step-21-staging.bilalsaeedwork4.workers.dev verify /.well-known/oauth-protected-resource/mcp names the same /mcp and issuer /api/auth, /.well-known/oauth-authorization-server returns matching issuer and endpoints, unauthenticated POST /mcp returns 401 with WWW-Authenticate and no data. Check OAuth, consent, reconnect, who_am_i, roles and revocation privately. Follow [the rehearsal](evals/STAGING.md). Verify all screens, text fallback, denials, two-way isolation and redacted logs.
5. Inspect a new order through pending, approved, partial and terminal, compare authoritative rows, signal and dispatch receipts, observe the next scheduled page, queue acknowledgements, outbox and DLQ. Use controlled sinks only with separate permission. Capture evidence and halt before production.

### Production and incident decisions

After independent acceptance and separate authorization, repeat production gates with the approved SHA, production-specific build and dry run, then protected production publish. Use the same smoke paths at https://learn-mcp-step-21.bilalsaeedwork4.workers.dev with designated real operator identity and read-only checks. No synthetic production writes. Monitor auth errors, paid usage risk, saturation, retries and duplicate effects.

Stop on wrong issuer/binding, unexpected permissions, leakage, wrong totals, unredacted logs, failed smoke, schema mismatch or excessive retries. Freeze traffic and consumers under incident authority. Inspect actual active version and bindings before retrying any interrupted publish. Revert only to a recorded compatible Worker version with matching secrets, DO migrations, queue formats and database semantics. On first release there may be no previous version. Keep the endpoint and triggers disabled under authorization and forward-fix. Preserve queues within retention and reconcile operation keys, in-flight Workflow instances, receipt balances and unsent outbox IDs before resuming. Repeat discovery, 401, live identity, cross-company denial, read totals, queue and log checks. Record version, timestamps, reviewer and recovery evidence.
