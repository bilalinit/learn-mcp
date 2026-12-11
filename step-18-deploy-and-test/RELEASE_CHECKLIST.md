# Step 18 release and rollback checklist

## Environments

| Mode | MCP endpoint | State |
| --- | --- | --- |
| `development` | `http://localhost:8787/mcp` | Local D1, KV, Queues, Workflows, Durable Objects and rate limits. Both Hyperdrive development connections point to loopback Postgres. Workers AI uses the deterministic embedder. |
| `staging` | `https://learn-mcp-step-18-staging.ahmedbilalyt20-3.workers.dev/mcp` | Cloudflare Account #3 and Neon `learn-mcp-3` branch `step-18-staging`. |
| `production` | `https://learn-mcp-step-18.ahmedbilalyt20-3.workers.dev/mcp` | Cloudflare Account #3 and Neon `learn-mcp-3` branch `step-18-production`. |

For local development, set up `neondb` and `neondb_enterprise` on a local Postgres instance that supports `vector`. Put owner URLs in `.dev.vars.db` and loopback `stockroom_connector` URLs in `.env`, using the examples. If these files point to a remote staging clone from Prompt 1, move the staging values to a separate ignored file before populating the local values. Ask the agent to run `npm run db:migrate:all`, apply D1 with `npx cf d1 migrations apply 00000000-0000-4000-8000-000000000018 --mode development --dir ./migrations --local`, and start `npm run dev`. Confirm the D1 and Postgres seed data belongs to local development.

### CI and Worker secrets

- Create the GitHub Actions environments `step-18-test`, `step-18-staging`, and `production`. The test environment needs `TEST_DATABASE_URL`, `TEST_ENTERPRISE_DATABASE_URL`, `TEST_HYPERDRIVE_DATABASE_URL`, and `TEST_HYPERDRIVE_ENTERPRISE_DATABASE_URL` for the dedicated `learn-mcp-3` `test` branch. Step 17 and 18 use the same concurrency group because both suites can write to it.
- Put a least-privilege Account #3 `CLOUDFLARE_API_TOKEN` in each deploy environment. Restrict `step-18-staging` and `production` to `main` and enable required production reviewers where the repository plan supports them. A maintainer’s `workflow_dispatch` is the manual gate where required reviewers are unavailable. Protect `main` and give dispatch access only to maintainers responsible for releases.
- Provision separate `BETTER_AUTH_SECRET` and `REQUEST_STATE_SECRET` values for each Worker. For a first release, the maintainer can upload a version with the two secrets from an ignored, environment-specific file using `cf workers versions create --prebuilt --mode <mode> --secrets-file <file>` after building the exact mode. Handle that bootstrap with the maintainer’s direct approval. When updating an existing Worker, enter each secret in your own terminal with `npx cf workers secrets update <NAME> --worker <WORKER_NAME> --type secret_text`. Keep owner URLs and tokens out of terminal output and screenshots. [Cloudflare secrets commands](https://developers.cloudflare.com/cf/wrangler/reference/#secrets)
- CI checks sign-in and OAuth metadata for HTTP 200 and unauthenticated `POST /mcp` for HTTP 401 with `Cache-Control: no-store`. The staging job records deployment, HTTP smoke, and evaluation outcomes in its job summary. If `CLOUDFLARE_API_TOKEN` is missing, the job probes any existing staging endpoint and runs deterministic retrieval. The run is ineligible for production approval.
- Staging OAuth access tokens expire after **900 seconds (15 minutes)**. Supply a fresh `EVAL_MCP_TOKEN` with scope `tools:read` and the staging `/mcp` audience to run authenticated smoke and paid evals. A credential minting step may pass its fresh token to the same variable. With a missing or expired token, CI still runs the public checks and uses the $0 fallback. An authenticated HTTP 401 for a token whose expiry is still in the future fails staging and is reported separately.
- Use a workspace-scoped `ANTHROPIC_API_KEY` for paid staging evals and rotate it. Also set `EVAL_MODEL`, `EVAL_CUSTOMER_ID`, `EVAL_PRODUCT_ID`, `EVAL_ORDER_CURSOR`, `EVAL_IMPORT_ID`, and `EVAL_REPORT_RUN_ID` from the synthetic staging fixtures. The paid gate requires 30/30 tool choices and 5/5 connector cases. The $0 path runs deterministic retrieval. Record the manual results using [the 30-case eval sheet](evals/results.md) before approving production.

### Connector passwords for migrations

Use `npm run db:migrate:all -- --target staging` with `STAGING_DATABASE_URL`, `STAGING_ENTERPRISE_DATABASE_URL`, and `STAGING_CONNECTOR_ROLE_PASSWORD`. Use `--target STEP18` for production with `STEP18_DATABASE_URL`, `STEP18_ENTERPRISE_DATABASE_URL`, and `STEP18_CONNECTOR_ROLE_PASSWORD`. Set the variables in the environment or the ignored `.dev.vars.db`. A one-off run may supply `MIGRATE_CONNECTOR_ROLE_PASSWORD` explicitly. Migration `0005` requires the password for the selected target when it first applies. The unprefixed password is for local development.

## Release

- [ ] Record the candidate SHA, release version, changelog, and previous healthy Worker version IDs. Document additive tool schema and widget changes. Keep existing fields or support a documented transition when changing a public contract.
- [ ] Verify both modes build and dry-run independently. Pair `cf build --mode staging` with `cf deploy --prebuilt --mode staging`. Use `--mode production` in both production commands. CI builds each mode once per deployment and uses the build it checked.
- [ ] Apply backward-compatible schema expansions before deploying code that depends on them. Check D1 and both tenant database routes per environment, including forced RLS and role changes. Delay column removal, queue contract changes, and incompatible binding changes until the rollback window closes.
- [ ] Check the successful `main` staging run for this exact SHA, including `Staging release verified`, the [cross-client matrix](CROSS_CLIENT_TEST_PLAN.md), and the eval results. Complete the read-only staging tenant isolation check below before approving production. Record thresholds for `/mcp` and OAuth error rates, latency, and queue lag against the previous release.
- [ ] For a standard release, select `main` in Actions and dispatch with `release_sha` and `staging_run_id`. Review the evidence before approving the `production` environment. The prebuilt deploy in the workflow sends 100% of traffic to the new version.
- [ ] For a gradual release, use the same approval and evidence in the release record, then use the Cloudflare deployment controls below instead of dispatching the 100% CI rollout. Confirm the candidate is compatible with the live Durable Objects, queue payloads, routes, and database schema before splitting traffic.
- [ ] After promotion, confirm the workflow's token-free production HTTP smoke passed. Sign in with the production smoke user, list tools, and run a read-only call. Save the version ID, deploy timestamp, status, and trace ID.

### Staging tenant-isolation evidence

- [ ] Verify the deployed staging SHA using the [read-only isolation procedure](CROSS_CLIENT_TEST_PLAN.md#read-only-staging-tenant-isolation). The DB-backed Vitest suite is pinned to the dedicated Neon `test` branch. Use the deployed staging `/mcp` endpoint for this check.
- [ ] Attach the staging URL, SHA and Worker version ID, date, tester, both synthetic company aliases, positive and cross-company results in both directions, and redacted request or trace IDs to the release record.
- [ ] The production reviewer checks the evidence and blocks approval if a positive control failed, a foreign record was returned, or the staged version differs from the approved SHA.

### Gradual rollout

With a known-good production version already serving traffic, build the approved SHA for production and have the agent upload a version without switching traffic. A code-only rollout can then start at 10%. Check health for a full observation window before raising traffic. If the release changes triggers or routes, review the separate trigger rollout before using a split deployment. [Cloudflare versions and triggers](https://developers.cloudflare.com/cf/projects/#upload-a-version)

```bash
npm run build:production
npx cf workers versions create --prebuilt --mode production
npx cf workers deployments create --worker learn-mcp-step-18 --strategy percentage --versions '[{"version_id":"<GOOD_VERSION_ID>","percentage":90},{"version_id":"<CANDIDATE_VERSION_ID>","percentage":10}]'
```

Observe Workers Logs and traces by version. Watch `/mcp` and OAuth 4xx/5xx rates, tool error rate and p95 latency, CPU and duration, queue backlog and DLQ growth, Workflow errors and stuck approvals, and Postgres or Hyperdrive connection errors. Correlate one authenticated call from request through DB or background work using its trace ID. Roll back when the measured release thresholds are crossed or any tenant isolation check fails.

## Rollback and staging practice

1. Halt promotion and record the bad version, previous healthy version, start time, and first failed smoke or trace.
2. List deployments for the affected Worker with `npx cf workers deployments list --worker <WORKER_NAME>`. In the Cloudflare dashboard, choose **Workers & Pages → Worker → Deployments**, select the previous healthy version, and choose **Rollback**. The equivalent traffic command is:

   ```bash
   npx cf workers deployments create --worker <WORKER_NAME> --strategy percentage --versions '[{"version_id":"<GOOD_VERSION_ID>","percentage":100}]'
   ```

3. Verify the healthy version now serves 100%. Repeat the authenticated smoke and check metrics, traces, queues, and Workflow state. Restore data or revert external state separately when necessary. A code rollback does not reverse database migrations or undo messages already processed.
4. Rehearse with `learn-mcp-step-18-staging`. Record two staged Worker version IDs and the healthy baseline, switch to the second version, roll back to the first, and measure time until smoke and tenant isolation checks pass. Attach both version IDs, the final traffic split, and the relevant trace IDs to the release record. [Cloudflare rollback behavior](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)

### Stage 4 rollback rehearsal — 11 December 2026

Staging on Cloudflare Account #3 started on known-good version `0dd419e1-8e62-46ce-8572-a33085c25151` (deployment `f8730df9-3559-4ee2-b915-8c827cdd6be0`). A second upload of the same bundle created version `1ee25d0d-3b40-4ad7-9e54-7a1dde0f3dd5` (deployment `42de5d72-7f96-4324-999d-a7c875d59ddc`). Both passed the five public HTTP probes while serving 100% of staging traffic. The matching bundle SHA-256 was `dcd91db5035d5ebe6947dcac4ad2f508438a0783a529f8a1c2187163d70326d8`.

Cloudflare CLI rejected the first file-form `--versions` argument as invalid JSON. This command succeeded in Git Bash:

```bash
npx cf workers deployments create --worker learn-mcp-step-18-staging --strategy percentage --versions '[{"version_id":"0dd419e1-8e62-46ce-8572-a33085c25151","percentage":100}]'
npx cf workers deployments list --worker learn-mcp-step-18-staging
npm run smoke
```

Rollback deployment `a190583c-3e16-4192-a0be-fe8999c44352` restored the original version to 100%. The successful command, traffic verification, and both smoke runs took **8.39 seconds**. The rehearsal version served for **34.12 seconds** from its deployment timestamp to the rollback deployment timestamp. `npm run smoke` and all five public HTTP probes passed after rollback. The unauthenticated `/mcp` probe returned HTTP 401 with the staging OAuth resource metadata challenge and `Cache-Control: no-store` (Cloudflare Ray ID `a6801e02dda2727e-KHI`). Authenticated tenant-isolation evidence remains a separate release check.

## Attach a custom domain later

Add the domain to Cloudflare DNS and attach the hostname to the intended Worker as a Custom Domain. Add the route to that mode’s configuration so later deploys reproduce it. Set that mode’s `BETTER_AUTH_URL` public binding to the new HTTPS origin. Verify `/.well-known/oauth-protected-resource/mcp` advertises the new `/mcp` resource, that authorization-server discovery and issuer use the expected host, and that OAuth client registrations allow any new redirect or endpoint URLs. If staging changes hosts, update `EVAL_MCP_URL` in the `step-18-staging` GitHub environment and replace `EVAL_MCP_TOKEN` with a token for the new audience. Reconnect clients at the new `/mcp` address to obtain tokens for the new audience, then rerun the cross-client checks before retiring the old route. [Cloudflare Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)
