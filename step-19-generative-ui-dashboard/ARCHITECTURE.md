# Step 19 architecture

Step 19 adds intent-driven views to the Step 18 sales server. The MCP host chooses which tools to call and can combine their widgets. The server links each tool to a bundled React resource and also returns a text result. The dashboard uses approved KPI, chart, table, form, and report components. Widget filter changes use the standard MCP Apps model-context update when the host supports it.

Sales insights reads tenant-scoped order totals. Comparisons show recorded product and customer contributions. Forecasts use three complete months and exclude orders recorded after the cutoff. Report status reads the Workflow and Neon. Personal imports read queue outcomes persisted in Neon, and draft orders read the signed-in user's Durable Object. The policy view shows cited passages. An exception assessment also needs records that establish the facts required by the rule.

## Environments

| Environment | Cloudflare | Business data |
| --- | --- | --- |
| Production | `learn-mcp-step-19` in Account #4 | `step-19` in Neon project `learn-mcp-3`, branched from `step-18-production`. |
| Hosted staging | `learn-mcp-step-19-staging` in Account #4 | `step-19-staging`, branched from `step-19`. |
| Local development | `npm run dev` uses port 8787, local bindings, and a test embedder. | Loopback PostgreSQL with pgvector, using `neondb` and `neondb_enterprise`. |
| Integration tests | Vitest uses simulated Cloudflare bindings and a test embedder. | `step-19-test` is a child of `step-19`. The two new databases, `step19_test_shared` and `step19_test_enterprise`, were migrated separately. Synthetic fixtures supply test records independently of inherited data. |

Each hosted Worker has its own HTTPS OAuth origin under `bilalsaeedwork4.workers.dev`, independent auth and confirmation secrets, auth D1, settings KV, two SQLite Durable Objects, two rate-limit namespaces, sales-report Workflow and four queues including dead-letter queues. Each branch routes `neondb` and `neondb_enterprise` through separate uncached Hyperdrives pinned in `cloudflare.config.ts`. Migration scripts verify the branch endpoint, database, owner and TLS mode.

## Tenant boundaries

1. **Tenant transactions.** `src/db/client.ts` sets `app.tenant_id` for each PostgreSQL transaction. `forRoutedTenant` in `src/db/router.ts` selects the shared or enterprise binding from verified tenant context. PostgreSQL enforces row-level security. Queue and event consumers look up live routing in D1 when handling company bookkeeping. `src/db/seed.ts` stays outside the Worker import graph.
2. **Database access.** Worker driver imports and raw connection helpers live in `src/db/`. Tools, resources, tasks, and widgets use the database and routing interfaces. `DatabaseClient` is the database-owned type exposed to tool helpers. Offline scripts and tests use scoped clients.
3. **Storage keys.** `tenantKey` and `tenantObjectName` in `src/auth/tenant.ts` build tenant-scoped keys from trusted context. The settings cache owns KV access. The two Durable Object helpers own namespace lookups.
4. **Tool identity.** Tools accept business IDs such as order IDs. The auth guard gets the company and user from verified OAuth claims and checks current D1 membership. Background handlers re-check authority before consequential work. Tenant details for internal messages and tool results stay outside tool inputs.
5. **Secrets.** The auth module reads `BETTER_AUTH_SECRET`. Server confirmation wiring reads `REQUEST_STATE_SECRET`. The audit code receives a key from the auth resolver and derives a tenant-scoped user pseudonym. Hosted Workers receive database connections through Hyperdrive. Offline scripts and evals use git-ignored credentials.
6. **Queue routing.** `src/deployment.ts` derives each environment’s queue names from its `WORKER_NAME`. Cloudflare configuration and runtime dispatch use the same helper, and dispatch refuses unknown queue names.

## Checks and CI

Run `npm run check:architecture` from the Step 19 folder with Bash, Node.js, and ripgrep available. The static checker reports the rule and file location on a violation and fails if it cannot complete a search. Runtime tenant isolation is covered by the integration suite.

The `step-19-check` job runs the architecture check, widget build, typecheck, `npm run test:pure`, and the Workers-runtime Durable Object unit suite on Step 19 pushes and pull requests. The integration job runs by manual dispatch from `main`, one run at a time. It includes the database regression tests and explicitly runs `test/tenant-unit.test.ts`. The `step-19-test` GitHub environment supplies four connection values, one each for `step19_test_owner` and `stockroom_connector` in both test databases. The runner verifies the dedicated compute endpoint, database names, and roles before Vitest starts the database-backed suite. Local verification of all four connections passed during setup. GitHub environment secrets are pending.

A Step 19 push to main runs `step-19-staging` after checks. It builds, dry-runs, deploys, smokes and runs free evaluations. Each hosted environment needs its own Account #4 `CLOUDFLARE_API_TOKEN`. An optional scoped staging `EVAL_MCP_TOKEN` enables authenticated and widget-link checks.

Production requires manual dispatch on main with its full SHA and a successful staging push run ID for that same SHA. The latest attempt must have completed the staging verification step. Configure reviewer protection on `step-19-production`. The release job builds and deploys that SHA and checks public HTTP behavior. Local `npm run deploy` targets production and bypasses CI approval. Use `npm run deploy:staging` for staging.
