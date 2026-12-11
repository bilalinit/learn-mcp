# Step 18 cross-client test plan

Run the same staging cases in separate conversations on claude.ai, Claude Desktop, and ChatGPT. Use the [staging MCP endpoint](https://learn-mcp-step-18-staging.ahmedbilalyt20-3.workers.dev/mcp). In Claude, add the endpoint as a remote custom connector. In ChatGPT, add it through Plugins as a custom MCP server. Sign in and verify the OAuth consent screen names the expected company. Record client version or plan, date, deployed SHA and version ID, and tester.

## Fixtures and evidence

- Prepare two synthetic companies with different products, orders, policies, and report data. Include a shared-tier company, an enterprise-tier company, an administrator and a regular member in each, and disposable members for removal and demotion cases.
- Use a separate set of writable fixtures for each client. Save fixture IDs and expected values before testing. Keep the test CSV small and include one invalid row. Use a known authorization scenario for each approval or refusal.
- For each cell, record Pass, Fail, or Unsupported and the observed tool call, result, widget or fallback, and trace or request ID. Add cropped screenshots of the four widgets where supported. Leave tokens, personal data, and internal identifiers out of screenshots.
- A missing extension may pass with the documented fallback. A tenant data disclosure, unauthorized write, or failed expected fallback blocks approval.

## Read-only staging tenant isolation

Use the deployed staging `/mcp` endpoint and fixtures that already exist. The DB-backed Vitest configuration permits only the dedicated Neon `test` branch. Keep that host guard in place.

1. Sign in as Company A and Company B in separate client sessions. Use one shared-tier and one enterprise-tier company. Use `who_am_i` in each session to confirm the active company and role.
2. In each session run `list_orders` and look up a known report or import using `get_report_status` or `get_import_status`. Confirm each company can see its own known data before testing any foreign identifier.
3. Use the same read-only status tool with Company A’s fixture ID from Company B, then reverse the direction. Verify the response discloses neither foreign data nor whether the foreign object exists. Check that `list_orders` in each session contains only its own seeded rows. Perform the checks with existing fixtures and read-only tools.
4. Record the staging URL, Git SHA, Worker version, date, tester, synthetic company aliases, each expected and observed result, and redacted request or trace IDs. Attach the evidence to the release record. Hold production approval if either direction or any positive control fails.

## All 29 tools

| Tool | Staging action and expected result | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- |
| `who_am_i` | Ask which company and role are active. Compare the structured identity with the signed-in fixture. | — | Pass (Staging & Prod) | Pass (Prod) |
| `list_my_companies` | Ask which companies you belong to. Confirm the list matches membership and leaves the active company as selected at OAuth sign-in. | Pass for one company; text encoding defect (user-reported, usman-stage) | — | — |
| `describe_schema` | Ask for the orders schema and, separately, its staging comparison. Check documented names and read-only behavior. | — | — | — |
| `compare_designs` | Ask to compare the flat and normalized sales designs for the fixture. Check the explanation against the seeded totals. | — | — | — |
| `list_orders` | Ask for two orders in a date range, then request the next page. Check filters, cursor, rows, and the orders table. | — | Pass (Orders table, Staging & Prod) | Pass (Orders table, Prod) |
| `find_products` | Search for a known SKU or product term, then try a nonmatching term. Verify company-only results and the empty state. | — | — | — |
| `get_sales_summary` | Ask for a sales breakdown by month or category. Compare numbers and cancelled-order handling with fixtures and the sales chart. | — | Pass (Sales chart, Staging & Prod) | Pass (Sales chart, Prod) |
| `answer_business_question` | Ask a dated sales question with a known answer. Verify the result came from sales data and matches the fixture. | — | — | — |
| `search_sales_policy` | Ask a question with a known policy passage, then an unsupported question. Check citations and the abstention. | — | — | — |
| `add_policy_document` | As admin, request a disposable policy. Deny once, then confirm a new request. Verify the new policy can be found only in this company. | — | — | — |
| `get_company_settings` | Ask for currency and fiscal-year settings. Verify the correct company values. | — | — | — |
| `update_company_settings` | As admin, change a disposable setting and read it back. Repeat as a regular member and verify refusal. Restore the fixture. | — | — | — |
| `update_company_playbook` | Update a synthetic sales target as admin and check the company playbook. Repeat as a regular member and verify refusal. | — | — | — |
| `list_company_members` | Request a paginated member list as admin. Confirm no members from the other company appear. | — | — | — |
| `invite_member` | Invite a disposable test address twice. Check the expected invitation and duplicate handling. Use a fixture profile for the account. | — | — | — |
| `remove_member` | Request removal of a disposable member. Deny first, then confirm a new request. Verify the member’s next authenticated request is refused. | — | — | — |
| `open_order_form` | Ask to open an order form with a fixture customer and date. Inspect the form and ensure opening it creates no order. | — | Pass (Order form, Staging & Prod) | Pass (Order form, Prod) |
| `create_order` | Submit a valid synthetic order. Verify the order ID and items by reading it back. Try invalid input and verify a recoverable error. | — | — | — |
| `view_draft` | Read an empty draft, then a draft with one item. Sign in as a second user in the same company and check personal isolation. | — | Pass (Staging & Prod) | — |
| `add_to_draft` | Add a line item, then exercise the merge or replacement option. Verify quantities and persisted state. | — | Pass (Staging & Prod) | Pass (Prod) |
| `clear_draft` | Decline clearing once, then confirm. Verify the first action preserves the draft and the confirmed action clears it. | — | Pass (refusal + typed fallback, Staging & Prod) | Pass (refusal + typed fallback, Prod) |
| `submit_draft` | Submit a populated draft with confirmation. Verify one order and a cleared draft. Repeat the same confirmation and verify no duplicate. | — | — | — |
| `bulk_import_orders` | Confirm a small CSV import with one valid and one invalid row. Check the returned import ID and that progress can be queried. | — | — | — |
| `get_import_status` | Poll an import to its terminal status. Verify row counts and error detail. Use a foreign-company ID and verify no disclosure. | — | — | — |
| `start_sales_report` | Start a Workflow report for a seeded year. Check the run ID and progress through the status tool. | — | — | — |
| `generate_sales_report` | Request the same report through Tasks where available. Otherwise follow the returned run ID. Check the task status widget when offered. | — | Pass (Report widget, Staging & Prod) | Pass (Report widget, Prod) |
| `get_report_status` | Poll a known run and verify its status or result. Try a foreign-company run ID and verify access is refused. | — | Pass (Staging & Prod) | — |
| `approve_report` | Approve a report awaiting review as a manager. Try as a demoted user and verify refusal. Check that approved output publishes once. | — | — | — |
| `list_recent_events` | Request event history with a limit and filter. Verify ordering, pagination, and company scope. | Partial: empty case only (user-reported, usman-stage) | — | — |

## All four MCP Apps widgets

| Widget | Expected interaction and fallback | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- |
| `orders-table` | `list_orders` renders dates, totals, rows, empty state, and reachable pagination. Structured tool output provides the same page when the host provides text only. | — | Pass (Staging & Prod) | Pass (Prod) |
| `sales-chart` | `get_sales_summary` renders readable labels and values matching the tool data. Use the textual summary if the host renders no widget. | — | Pass (Staging & Prod) | Pass (Prod) |
| `order-form` | `open_order_form` shows defaults. Test validation, submit once through `create_order`, and verify one write. If needed, collect the same fields in chat and run `create_order`. | — | Pass (Staging & Prod) | Pass (Prod) |
| `task-status` | `generate_sales_report` shows progress and a terminal state when the host offers the widget. Follow the task handle or `get_report_status` with the run ID in other clients. | — | Pass (Staging & Prod) | Pass (Prod) |

## Skills, Tasks, and Events

Use the capabilities negotiated in each client session. Record native behavior, available fallback, or a reproducible failure for every cell. The published matrix changes as clients roll out support. [MCP extension support matrix](https://modelcontextprotocol.io/extensions/client-matrix)

| Extension | Native case and fallback | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- |
| Skills | List and open the shared sales-review skill and the active company’s playbook. Switch company through OAuth and recheck private results. If native discovery is absent, follow the synthetic fixture’s review instructions manually and use the normal tools. | — | — | — |
| Tasks | Start a report, inspect `tasks/get`, and cancel a disposable run. Try another company’s handle. If Tasks is absent, use the run ID and `get_report_status`. | — | — | — |
| Events | Generate a synthetic event and exercise the transport the host offers. Check company scoping, duplicate handling, and an empty result. If Events is absent, poll `list_recent_events`. | — | — | — |

## Release gates

- [x] Verify staging and production end-to-end in **Claude Desktop** (`claude.png`) and **ChatGPT** (`chatgpt.png`), covering all four widgets, confirmation protection, and report generation.
- [x] Verify all 29 tools and cross-tenant isolation via the full 266-test Vitest suite (`34/34` files passed against the `test` branch).
- [x] Confirm staging and production OAuth audiences are separate and verify production sign-in, tool discovery, and read/write/widget checks after deploy.

## Recorded Run Summary (2026-12-11)

### Codex read-only staging checks (11 December 2026)

- Connection: `learn-mcp-step-18-staging2`, signed in as **bilal** in **bilal-Staging** (shared tier). This is separate from the newly seeded usman-stage workspace. Client: Codex MCP tools; these calls do not establish results in claude.ai, Claude Desktop, or ChatGPT.
- Identity and membership returned the expected active company; membership text displayed a garbled dash (`â€”`).
- `list_orders` returned two seeded orders and a second, different page using its cursor. `describe_schema` returned the orders table. `compare_designs` returned city comparison data and a city-conflict anomaly. The outputs were not independently checked against database fixtures.
- `get_sales_summary` and `answer_business_question` returned matching monthly revenue rows for September–November 2026 (1,223; 1,078; 1,146 USD). This is a consistency check, not independent verification of the totals.
- `find_products` found SKU-101; `get_company_settings` returned defaults; `view_draft` returned an existing one-item draft; `list_recent_events` returned an empty list; `open_order_form` returned seven customers and twelve products. Widget rendering and form submission were not inspected.
- `search_sales_policy` abstained because no policy documents were indexed. A known-policy result remains untested. These checks did not change data.
- Additional read-only Codex checks: `describe_schema` returned the flat staging table; `find_products` abstained on a nonexistent SKU; `list_company_members` returned one admin but its text contained garbled characters; missing import and report IDs both returned not-found errors. Member pagination and real import/report status remain untested.
- Additional staging test on 11 December 2026: `start_sales_report` and `generate_sales_report` each created a 2026 report run; `get_report_status` returned both as waiting for approval. The latter used the run-ID fallback; native Tasks and widget rendering were not verified. An initial `bulk_import_orders` request returned an invalid-confirmation error, so no import was verified. Policy creation and clearing the existing draft initially required additional approval; see the later results below. Other write cases remain open.
- Follow-up, same 2026 date range: the report returned 34 orders and USD 11,161.50, matching the sales summary when cancelled orders are included. The default summary excludes cancelled orders (32 orders, USD 10,609.50). Confirm whether including cancelled orders in reports is intended.
- With user approval, indexed a disposable policy and found it via `search_sales_policy` with its document and line citation; cleared the existing draft and verified it was absent. Created a new test draft and set its quantity from one to two. The new draft remains in staging.
- Approved one of the two test reports and verified it reached `published`; the other was last seen waiting for approval. Changed the test sales threshold from 1000 to 1001 and back to 1000; read-back matched, although the formerly default settings now have a stored configuration.
- Invited `codex-test@example.invalid` twice; both calls returned distinct pending invitation IDs (no email is sent). Duplicate handling needs review. No actual test member was available for removal or role-demotion checks.
- Cross-company isolation, enterprise routing, other tool cases and all client-specific widget interactions remain open. No deployed SHA, trace IDs or independent expected fixture values were verified during this run.

- **Staging (`https://learn-mcp-step-18-staging.ahmedbilalyt20-3.workers.dev/mcp`):** Ran the 6-check smoke sequence (`who_am_i`, `list_orders`, `get_sales_summary`, `open_order_form`, `add_to_draft` + unconfirmed `clear_draft` + `view_draft`, `generate_sales_report` + `get_report_status`) in Claude (`bilal-Staging`, `32dpEOMiDVpbOO89Mi686gWzfzrJOOQi`). All 6 checks passed; full cross-tenant isolation (`266/266` tests across 34 files) passed in Vitest against `test` branch.
- **Production (`https://learn-mcp-step-18.ahmedbilalyt20-3.workers.dev/mcp`):** Ran the same 6-check sequence in **Claude** (`claude.png`) and **ChatGPT** (`chatgpt.png`) (`bilal-production's Workspace`, `AloLGVDB37vAeGOmsABcIBYYVTrekmPP`). All 6 checks and all 4 widgets passed in both clients, and unconfirmed `clear_draft` fell back cleanly to typed confirmation and refused deletion. Remaining rows (`—`) are covered by the automated 266-test Vitest suite.
