# Step 20 database setup

Run from the Step 20 folder with Node 24 and the step dependencies installed. Use direct database sessions for migrations. The shared and enterprise databases on a Neon branch share one login and password. Their objects, grants, advisory locks and migration histories are independent.

## Prepare an isolated environment

- For fresh development use a dedicated PostgreSQL 17 or 18 cluster on loopback. Have the local administrator prepare empty `step20_dev` and `step20_dev_enterprise` databases owned by the non-superuser login `neondb_owner`, with the standard public schema owned by the database owner. Preinstall the vector extension in each as administrator if the owner cannot install it. Use an authorized role creator for initial provisioning. Database migrations need only database and object ownership, schema creation and access to vector. The SQL references `neondb_owner` by name.
- Set `DATABASE_URL` and `ENTERPRISE_DATABASE_URL` as in [.dev.vars.example](.dev.vars.example). On Windows keep private database files under `%LOCALAPPDATA%/Stockroom/learn-mcp-step-20` on access-restricted NTFS. Keep owner credentials out of Worker bindings.
- For Neon use only the pinned Step 20 targets in [neon-targets.ts](scripts/neon-targets.ts). Use `staging` or `STEP20` with the corresponding owner URLs in `.dev.vars.db`. For `test`, the database owner is `step20_test_owner`. Only the separate administration command uses `STEP20_TEST_BRANCH_OWNER_URL`, a process-only direct URL for `neondb_owner` on the pinned test endpoint, database `step20_test_shared`, with `?sslmode=verify-full`. Never give the test migration owner role administration rights.

## Provision once per branch or local cluster

Substitute the intended target for `dev` in each command. Use the authorized `neondb_owner` connection to the shared database. Local creation requires CREATEROLE and password changes require authority over the connector. Do not expand migration permissions to resolve errors.

1. For an existing connector run `npm run db:connector -- --target dev --verify`. This is read-only. A missing role requires initial creation. Investigate any other failure before continuing.
2. **Only for a missing role**, privately supply a new cryptographically random 32–64 byte hex value as `STEP20_NEW_CONNECTOR_PASSWORD` for one process. Run `npm run db:connector -- --target dev --create`. Creation fails if the login already exists. Store the credential securely for both runtime connections. Remove provisioning inputs from the environment and verify the role.
3. For test, configure all four URLs in `.dev.vars.test` using the example, two owners and two connector logins. Run `npm run db:verify-test` to check the identities. Role inspection alone does not authenticate a connector password.

Rotation is a separate maintenance action. Only an intentional `--rotate` in place of `--create` with a new private value changes an existing password. Coordinate both runtime connections first. Never rotate to add a database. Neither migration command uses a connector password to administer a role.

## Migrate each database

```sh
npm run db:migrate:all -- --target dev --dry-run
npm run db:migrate:all -- --target dev
npm run db:migrate:all -- --target dev --dry-run
```

Use `db:migrate` for shared only. A fresh dry run lists 21 pending files without creating history. It checks identity, branch, connector policy, source integrity for 0005 and recorded checksums. It cannot prove future grants. The final run should skip all 21 per database. Keep runtime traffic off until all migrations complete, including forced row security and subsequent hardening.

The runner serializes each database and commits each migration separately. For 0005 it checks the immutable file digest, verifies LOGIN and NOINHERIT, rejects elevated attributes, role settings, database CREATE and memberships, and allows only an optional reverse admin-only membership for the branch owner without SET or INHERIT. It runs the original schema, table, sequence and function permission statements. It checks ownership, effective access including PUBLIC and column grants, and role safety before recording the **whole original file** checksum in the same transaction. It never executes the legacy role administration block.

A failure rolls back that migration. Correct the reported prerequisite and retry without editing history. Already applied files retain their checksums. Later migrations change the grants intentionally, so reruns check role safety and history without imposing the intermediate 0005 grant set again. A failure in enterprise does not undo a completed shared migration.

## Isolated verification and Stage 4

Use the same ordered inventory on both routes. Migration 0020 creates the job receipts and revocation guard. Migration 0021 supplies Checkout and event routing. No provider credentials are needed for these tests.

For Stage 4, use only the isolated Step 20 test configuration and run from this directory with Node 24.

```sh
npm run db:verify-test
npm run db:migrate:all -- --target test --dry-run
npm run test:billing-db
```

Stop on any identity, TLS, ownership, checksum or unexpected pending migration. The dedicated Node suite checks both ledgers against disk, tests real connector restrictions and cleans up synthetic data. The manual Step 20 integration job runs it after identity verification and before Worker integration tests. Include it alongside the full regression suite at Stage 4. Keep the readiness flag, manual dispatch, successful staging evidence, exact release SHA and production approval gates in force. Do not use staging or production as test fixtures.

## Sandbox release preparation

Migration 0021 follows the job migration on both routes. Verify both against the full inventory before traffic. Use separate staging and production test credentials. Keep local secrets only in the access-restricted NTFS directory described above. Never put secrets on the project drive or in browser configuration. CLI authentication only provisions the sandbox.

For each Worker supply STRIPE_TEST_KEY (restricted sandbox key with Checkout Sessions read/write, Subscriptions and Invoices read, plus product and price reads where required), STRIPE_WEBHOOK_SECRET (unique endpoint signing secret), BILLING_ROUTE_SECRET and BILLING_LEDGER_SECRET (independent random secrets of at least 32 bytes each). Use the Worker secret prompt privately. Keep the existing REQUEST_STATE_SECRET. Restrict access to backup copies and plan a versioned migration before any key rotation.

During separately authorized bootstrap, register one sandbox endpoint per environment at POST /webhooks/stripe. Subscribe to checkout.session.completed, checkout.session.async_payment_succeeded, invoice.paid, invoice.payment_succeeded, invoice.payment_failed, customer.subscription.updated and customer.subscription.deleted. Use the adapter API version 2025-06-30.basil and verify the event format, allowlists and signing secrets independently. Verify retries, a failed invoice, cancellation and test upgrades with approved synthetic companies before release. No endpoints are registered by setup scripts.

## Release and recovery runbook

### First production release

Keep STEP20_READY and STEP20_USAGE_V2_READY unset during preparation. Recheck the inventory immediately before any approved change. On 14 December 2026 both production databases matched 0001–0017. D1 already had its three migrations. The four production queues had no consumers or backlog. No production Worker, CompanyUsage namespace or D1 tenant existed. If still empty, document the empty accounting inventory. There is no existing object to export or split. Never import staging receipts. If any objects appear, follow the restricted operator procedure below before attesting readiness.

1. Obtain explicit production authorization. Recheck the pinned branch and both databases with `npm run db:migrate:all -- --target STEP20 --dry-run`. Apply only the reviewed pending files (0018–0021 at preflight) using the same command without `--dry-run`. Repeat the dry run and require 21 matching entries on each route.
2. Resolve legacy work before enabling consumers. The snapshot showed six shared reports waiting for approval across two companies and no existing entitlement table. Require separate approval for the exact rows. Under the company lock use an RLS-enforced connector transaction, explicit company and run predicates and the existing cancelSalesReport helper. The Neon owner bypasses RLS even with a tenant setting. Stop on any status or receipt mismatch. Recheck terminal records and both routes. Leave inherited event history alone. An unpublished outbox row alone does not authorize replay.
3. Bootstrap only the absent learn-mcp-step-20 Worker with an inert maintenance response, no application routes or consumers. Use https://learn-mcp-step-20.bilalsaeedwork4.workers.dev as the OAuth origin. Register the separate production-profile sandbox endpoint described above. Do not reuse staging secrets or the CLI credential.
4. Install six production-only Worker secrets privately before the first application deployment. Verify BETTER_AUTH_SECRET and REQUEST_STATE_SECRET alongside STRIPE_TEST_KEY, STRIPE_WEBHOOK_SECRET, BILLING_ROUTE_SECRET and BILLING_LEDGER_SECRET. The [CI inventory check](scripts/check-billing-secrets.ts) checks only the four billing names. Independently verify all six names before and after rollout. Inventory cannot establish value correctness.
5. Confirm protected environment approval, branch restrictions, scoped CLOUDFLARE_API_TOKEN and Account #4 CLOUDFLARE_ACCOUNT_ID. After review set STEP20_READY to step-20-production and STEP20_USAGE_V2_READY to step-20-production:verified-v2 in the production environment only. Production has no staging admission switch. Treat the application rollout as opening the endpoint. Check OAuth, both database routes, consumers, namespaces, Workflow and signed sandbox delivery before inviting users.

For a manual release select main, the exact staged SHA and its successful staging run ID together. Integration runs automatically in that dispatch. Never infer integration success from a staging marker. Keep human review and branch restrictions enabled. A retry of failed jobs within that run can reuse successful dependencies.

Before rollout stop new submissions and drain the previous consumer and Workflow version. Inspect queued or processing imports and nonterminal sales reports in each tenant transaction. Match requester, company, job ID, kind and receipt in billing_job_entitlements. Cancel or refuse unmatched legacy work using the existing report cancellation or import refusal helper. Preserve completed rows and ask for a fresh authorized submission. Never backfill authorization. Block release until outstanding legacy work is accounted for.

For delivery failures restore D1 routing and the exact binding, then inspect primary and dead-letter retries. If the dead-letter consumer also loses its database binding, check the company delivery_incidents records and the warning on the requester’s get_import_status. After exhaustion, use the durable accepted/running job and business rows as the outstanding work list. Compare dispatch state, row numbers and terminal outcomes. If delivery cannot be established, stop remaining work under the company lock with finishJob and markOrderImportRefusedInDb in one tenant transaction. Use the original requester. Preserve successful rows, verify refusal with get_import_status and request only unprocessed rows in a new confirmed upload. Never replay a whole partially dispatched CSV. See [interrupted write recovery](ARCHITECTURE.md).

## Paid-period transition and release review

This change requires no PostgreSQL DDL. CompanyUsage creates local SQLite transition and provenance tables on first construction. On its first validated grant it checks recent operation fences and reconciles committed calls, imports and reports with calendar totals before changing attribution. Accepted, unresolved and held paid operations retain their identities. A single SQLite transaction journals prior paid periods, moves eligible operations and counts, and records completion. It never subtracts a hard-coded Free baseline.

### Restricted operator procedure

1. Keep the target environment's `STEP20_USAGE_V2_READY` unset until review. Stop old admissions and drain old consumers and Workflows during the authorized maintenance window. Inventory every previously used company object in this environment. Confirm routing and membership in D1 and the matching Neon database. Resolve outstanding imports and nonterminal reports using the tenant-scoped checks above. Never change records as part of preflight.
2. Use an account with existing export rights, a private directory outside the project and an approved object ID from the correct namespace. The object name is `org:<validated orgId>`. Treat the export as sensitive. Do not upload it to CI, paste it into chat or put credentials in command arguments. Example for an authorized staging operator in PowerShell, with `$objectId` and `$private` already set.

```powershell
node_modules/.bin/cf.cmd durable-objects export --mode staging --worker learn-mcp-step-20-staging --class CompanyUsage --id $objectId --output "$private\usage.sqlite"
if ($LASTEXITCODE) { throw "Export failed" }
node scripts/usage-preflight.ts "$private\usage.sqlite" "$private\period.json"
if ($LASTEXITCODE) { throw "Hold release for review" }
```

3. Prepare the local period file **before running the second command** from the same company's independently verified subscription and database observation time. All instants are Unix milliseconds. For example, a paid interval could use `{"revision":3,"observed":1800010000000,"cycle":{"key":1801000000000,"start":1800000000000,"end":1801000000000}}`. Use the signed quota key, or the paid-through end for a legacy paid document. Omit an unproven start. Free uses only revision and observed plus `previousPaidKey` if present in verified evidence. Never guess a value or substitute the cancellation date. This offline simulation accepts operator inputs and cannot validate their provenance. The Worker separately verifies signed authority at runtime. Rerun after any change or period boundary.
4. Compare the aggregate output against the private totals and receipts. Exit 1 blocks attribution. Exit 2 requires individual review of outstanding work. A held row can remain after its lease expires. Inspect deadline, state and purge privately and distinguish an expired unstarted hold from a dispatched operation. A `forward_only` result means migration already ran. Check the marker, original periods, paid totals and remaining operations before proceeding. An inconsistent marker or an older development marker without compatible writer fields needs investigation.
5. After evidence review and explicit release approval, the maintainer sets the staging environment variable `STEP20_USAGE_V2_READY` to `step-20-staging:verified-v2`. Keep it in that environment for later normal automatic releases. Preserve the independent `STEP20_READY` control. Production needs its own review, environment approval, exact tested SHA and staging run, and the separate value `step-20-production:verified-v2`. These variables attest operator review. Use the initial local staging exception below only with separate authorization. All subsequent automated deployments retain both gates.
6. Release one compatible version with no weighted old traffic. Check one approved company through both clients using `get_my_plan` twice. Compare the signed UTC boundary, plan, charged and reserved units against the private record. Export again to verify one marker and conserved totals across all buckets, allowing only independently identified settlements. Reopen traffic after checks succeed.

### Initial local staging release only

Before submission, the maintainer may explicitly authorize the first accounting cutover from the local Step 20 directory. Record that authorization and exclude concurrent releases. This exception cannot qualify a SHA for production. Leave GitHub settings alone. Use the existing Account #4 CLI profile and only learn-mcp-step-20-staging. Check the approved resource inventory, single active version, six secret names, Stripe test coverage and fresh private export against the rehearsal. Run architecture checks, typecheck, widget build, release, billing, security and Durable Object tests plus the offline preflight fixture. Keep exports outside the project under a user-only ACL.

Use the full application for each phase. Set STEP20_STAGING_ADMISSION in the local process to closed, verify and open in that order. For each phase run npm run build:staging, then cf deploy --prebuilt --mode staging --dry-run. Inspect the target, phase, private distribution and resource identities. Recheck active version and all six secrets, then use npm run deploy:staging:prebuilt for a single 100% rollout. Verify the new version, phase, consumer and namespace identities and secrets after every rollout. Never use the old bootstrap stub.

1. Closed blocks authenticated MCP dispatch after authentication and body limits. Leave signed webhook processing and background handlers intact. Drain outstanding tasks, queues and in-flight requests. Re-export, run the offline procedure and rehearse on a copy. Compare hashes again before verification. Reassess any drift, including subscription changes.
2. Verify permits discovery, resource reads and get_my_plan only. Use the authorized connector to trigger the signed grant check and atomic transition. Repeat the snapshot and compare a protected export to the rehearsal, including identities, journal, totals, writer schema and marker. If authentication needs client interaction, keep the restricted phase until verification succeeds. Do not charge an identity smoke call during the freeze.
3. Open only after reconciliation. Recheck discovery, sign-in, unauthenticated rejection, widget availability and unmetered plan readback. Collect visual evidence in both clients separately. On failure retain or redeploy the compatible closed phase and follow forward recovery. Never downgrade a migrated ledger.

### Interrupted rollout and ambiguous work

Stop new traffic and remove the affected readiness attestation. Export again to a new file. On the isolated copy use the following read-only queries privately.

```sql
SELECT period,calls,reports,imports FROM totals ORDER BY period;
SELECT nonce,issued,kind,state,period,deadline,fence FROM operations
 WHERE state IN ('held','dispatched') ORDER BY issued;
SELECT nonce,tool,db,xid,reference FROM mutations WHERE xid IS NOT NULL;
```

For migrated objects also inspect `SELECT * FROM cycle_transition` and `SELECT * FROM original_periods`. Never delete the marker or replay a SQLite export over live work. If verification failed before the marker, all moves roll back. Reproduce the failure on the same private export with the preflight command. Restore missing routing or verified subscription evidence, then retry only the compatible build. If receipts were purged or interval overlap is unresolved, preserve the snapshot and compare each nonce, original fence, settlement and signed invoice interval. Require separate review and authorization of a company-specific forward repair with a conservation test when original evidence cannot be recovered. Do not infer counts from plan limits. For partial fleet rollout keep already migrated objects on the compatible version and resume unmigrated objects only after their own checks pass.

For a disputed job, use the existing routed read-only tenant transaction and parameterized query below with the original company and operation. Verify the current database against recorded evidence before looking up an XID.

```sql
SELECT requester,kind,operation_digest,issued_ms,report_id,import_id,state,dispatch
FROM public.billing_job_entitlements WHERE org_id=$1 AND operation_id=$2;
SELECT pg_xact_status($1::xid8) WHERE current_database()=$2;
```

Match requester, digest, issue time, job reference and kind. Check report confirmation or import row outcomes before retrying anything. A requester can invoke `get_my_plan` after recovery to settle proven outcomes. If receipts conflict, transaction status is unavailable, or a full batch remains quarantined, preserve the evidence and escalate for a scoped forward repair. Never resubmit a write to test whether it succeeded. For a missing deletion event verify the sandbox mapping, current subscription and delivery history, then obtain authorization for redelivery of the original signed event to the same endpoint. Check the new signed state and old usage before allowing another Checkout. Never manufacture a deletion or change an entitlement directly.
