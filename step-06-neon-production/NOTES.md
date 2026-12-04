# Step 06: Production Data Tools on Neon (Hyperdrive, Writes, and Row-Level Security)

- **Live MCP URL:** `https://learn-mcp-step-06.ahmedbilalyt20.workers.dev/mcp`

**Done when:** My Step 6 server runs through Cloudflare Hyperdrive (with query caching turned off) against its own `step-06` Neon branch using a least-privilege database role, row-level security is forced on every business table, `list_orders`, `get_sales_summary`, and `create_order` work in Claude and ChatGPT, and both the data matrix and query check catch all three planted bugs.

**By the end I want to understand:** Why Workers need Hyperdrive connection pooling without query caching, why the Worker database role cannot be created in the Neon Console, how forced row-level security protects every query inside a transaction, and why we need a separate query check in addition to a data matrix.

---

## What I Built

I upgraded the Step 5 sales server into `learn-mcp-step-06` so it is safe and fast for real users, while keeping Steps 01 to 05 live and untouched:

- **Hyperdrive & Branches:** Connected the Worker through Cloudflare Hyperdrive (`learn-mcp-step-06-db`) to a dedicated `step-06` Neon production branch, with `dev` and `test` branches for local development and testing.
- **Two Database Roles:** Kept `neondb_owner` only for running migrations and seed scripts, and created a separate connector role (`stockroom_connector`) in SQL with `NOBYPASSRLS` so the live server can read and write business rows without changing tables or bypassing row-level security.
- **Three Production Tools:**
  - `list_orders`: filters by date range, customer, product, and status using cursor pagination so responses stay small.
  - `get_sales_summary`: totals by month, product, or customer, including full-period totals even when results are cut off by a limit.
  - `create_order`: validates inputs and inserts an order and its line items in one transaction, copying the product's current price into the order line on the server.
- **Forced Row-Level Security:** Enabled and forced row-level security on every business and staging table, wrapped every tool query in a single transaction that sets the active company ID from the signed-in token, and blocked non-RLS leaks (like `TRUNCATE`, extra schemas, secret/row logging, and different "not found" error messages).

---

## Hyperdrive & Caching

Workers handle many short requests, and opening a fresh database connection each time is slow and can run Neon out of connections. Putting Cloudflare Hyperdrive in front of Neon pools and reuses connections across requests.

We turned **Hyperdrive query caching OFF** for this database because the cache only looks at the SQL query and parameters, not the transaction's active company setting. If caching were on, Hyperdrive could cache Company A's rows and hand them to Company B.

We confirmed live requests go through Hyperdrive by checking that the production Worker has no `DATABASE_URL` secret at all (only `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL`), verifying on Cloudflare that the Hyperdrive config has caching disabled and connects as `stockroom_connector` to `step-06`, and running live tool calls through Claude and ChatGPT.

---

## Key Choices

- **Creating the connector role in SQL instead of the Neon Console:** Any role created in the Neon Console automatically joins `neon_superuser` and gets `BYPASSRLS`, which would skip every row-level security policy. Writing the role in a SQL migration kept `NOBYPASSRLS` enforced, and passing its password during migration kept real passwords out of Git.
- **Keeping owner database credentials out of `.dev.vars`:** Putting `DATABASE_URL` in `.dev.vars` exposed it in local Worker environment types, so I moved CLI-only owner credentials into a separate git-ignored `.dev.vars.db` file.
- **Full-period totals on `get_sales_summary`:** Added overall group counts and full-period revenue/unit totals to product and customer summaries too (not just monthly ones), so the AI does not treat a top-10 page as the whole total.
- **Counting full order totals when filtering by product:** Used an `EXISTS` filter in `list_orders` when filtering by product so returned order totals still reflect every item on the order, not just the filtered item.

---

## Planted Bugs & What Caught Each One

To prove our tests actually work, we temporarily planted three bugs on the `test` branch, confirmed the tests caught them, and removed them:

1. **Changed a table policy to `WITH CHECK (true)`:** Caught by the **data matrix** test because it allowed inserting a row for another company. (Leaving `WITH CHECK` out altogether would not leak because Postgres reuses `USING`.)
2. **Ran a tool query outside the tenant transaction wrapper:** Caught by the **data matrix** test because no company ID was set, so forced row-level security returned zero rows.
3. **Removed `WHERE org_id` from a tool query:** The **data matrix still passed** because Postgres row-level security hid the other company's rows anyway. Only our **query check** caught it by running the queries with a role that bypasses RLS and checking the SQL for `org_id` filters.

---

## Testing & Results

- **Pre-deploy reviews:** Passed Dr. Gilsdorf self-polish and an independent read-only review by GLM (`8 / 8.5 / 8.5` before fixes), then fixed truncated summary totals, `.dev.vars` credential separation, colliding-ID join checks in the query audit, and error log redaction.
- **Automated checks:** `npm audit --omit=dev` (0 vulnerabilities), `npm run typecheck` (0 errors), and `32/32` Vitest tests passed across 6 test files against the real Neon `test` branch.
- **Live testing:** Verified Steps 01 to 05 stay online, seeded `bilal's Workspace` on `step-06`, and tested paging orders, summaries, and creating an order live in both Claude (`claude.png`, `claude-2.png`, `claude-3.png`) and ChatGPT (`chatgpt.png`, `chatgpt-2.png`).

---

## Reflection

- **Learned:** I learned why Hyperdrive connection pooling helps Workers stay fast while query caching has to stay off for multi-tenant data, and why database roles and row-level security need both a data matrix and a separate query check.
- **Hard:** Explaining why the data matrix still passed when we removed `WHERE org_id` from a query, and why the connector role could not be created in the Neon Console, was tricky at first until I walked through how RLS still hides rows underneath and why Neon Console roles inherit `BYPASSRLS`.
- **Next on my own:** Before Step 7, I want to read more about Postgres query plans and multi-tenant database routing so enterprise isolation makes sense right away.
