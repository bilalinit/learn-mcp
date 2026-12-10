# Step 17 model and client evaluation

Use a staging Worker and a disposable company with synthetic data. See [the prompts](prompts.json) for each case and the exact expected tool, arguments, widget, and confirmation or citation checks.

## Automated runs

Set `ANTHROPIC_API_KEY`, `EVAL_MODEL`, `EVAL_MCP_URL` and `EVAL_MCP_TOKEN` in the git-ignored `.dev.vars`. Use a short-lived staging bearer token with `tools:read` and the server's `mcp:tools` access scope. Use `EVAL_CUSTOMER_ID`, `EVAL_PRODUCT_ID`, `EVAL_ORDER_CURSOR`, `EVAL_IMPORT_ID`, and `EVAL_REPORT_RUN_ID` for synthetic records. Get the order cursor from the first five rows of the product filter used in cases 4 and 5. Set the active company and obtain the import and report IDs as the same synthetic user.

Run `npm run evals`. It updates only the two automated columns. Choice-only calls the model with tool definitions and never dispatches its selected tools. Connector execution runs cases 1, 6, 18, 24, and 30. Those cases use an explicit read-only allowlist.

## Manual runs

Run all 30 cases separately in Claude web, Claude Desktop, and ChatGPT. Insert the fixture values in the prompt. Seed a fresh draft before cases that require one and keep the fixture independent for each client. For confirmation cases, verify that the first call pauses before the write. For widget cases, record the widget actually shown and test the plain MCP result when the client falls back. Write Pass or Fail in the client column and capture the actual tool, argument mismatch, widget, or fallback in Notes. Record model/version, staging version, date, and synthetic tenant in Notes when starting a run. Leave the automated columns marked Skipped if no Anthropic key is configured.

After the run, group repeated tool confusions and review them before changing descriptions. Keep client responses, credentials, and real customer data out of this file.

| Case | Expected tool | Automated choice | Connector execution | Claude web | Claude Desktop | ChatGPT | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `list_orders` | Skipped | Skipped | — | Pass | Pass | Orders table widget shown; 5 newest orders |
| 2 | `list_orders` | Skipped | — | — | Pass | Pass | Orders table widget shown; Nov 2026 pending |
| 3 | `list_orders` | Skipped | — | — | Pass | Pass | Orders table; Karachi Foods (`cust_karachi_foods`) |
| 4 | `list_orders` | Skipped | — | — | Pass | Pass | Orders table; `prod_sku_104` (5 orders total) |
| 5 | `list_orders` | Skipped | — | — | Skipped | Skipped | Only 5 matching rows existed for `limit: 5`, so no `nextCursor` was returned |
| 6 | `get_sales_summary` | Skipped | Skipped | — | Pass | Pass | Sales chart widget; Jan–Nov 2026 monthly |
| 7 | `get_sales_summary` | Skipped | — | — | Pass | Pass | Sales chart widget; Oct 2026 top products |
| 8 | `get_sales_summary` | Skipped | — | — | Pass | Pass | Sales chart widget; top customers incl. cancelled |
| 9 | `open_order_form` | Skipped | — | — | Pass | Pass | Order form widget; blank |
| 10 | `open_order_form` | Skipped | — | — | Pass | Pass | Order form widget; prefilled customer/date/status |
| 11 | `view_draft` | Skipped | — | — | Pass | Pass | Current draft returned |
| 12 | `add_to_draft` | Skipped | — | — | Pass | Pass | Added 2 units of `prod_sku_104` |
| 13 | `submit_draft` | Skipped | — | — | Pass (tool) | Pass (tool) | Correct tool picked; refused cleanly because draft had no `customerId` |
| 14 | `clear_draft` | Skipped | — | — | Pass | Pass | Confirmation prompt shown before clearing |
| 15 | `find_products` | Skipped | — | — | Pass | Pass | Exact SKU-104 match (`prod_sku_104`) |
| 16 | `search_sales_policy` | Skipped | — | — | Pass (tool) | Pass (tool) | Correct tool picked; abstained because no policy docs were embedded in this org |
| 17 | `search_sales_policy` | Skipped | — | — | Pass | Pass | Correctly abstained on international customs duties |
| 18 | `describe_schema` | Skipped | Skipped | — | Pass | Pass | `public.orders` columns and keys |
| 19 | `answer_business_question` | Skipped | — | — | Pass | Pass | `revenue_by_city` ranked breakdown |
| 20 | `compare_designs` | Skipped | — | — | Pass | Pass | Both clients passed (`customer_city_conflicts`, 1 conflict) |
| 21 | `who_am_i` | Skipped | — | — | Pass | Pass | Admin in `bilal's Workspace` |
| 22 | `list_my_companies` | Skipped | — | — | Pass | Pass | Both clients passed (1 company) |
| 23 | `get_company_settings` | Skipped | — | — | Pass | Pass | Both clients passed (default settings) |
| 24 | `list_recent_events` | Skipped | Skipped | — | Pass | Pass | Both clients passed (`sales.threshold_reached`, 0 events) |
| 25 | `list_recent_events` | Skipped | — | — | Pass | Pass | Both clients passed (`order.created`, 0 events) |
| 26 | `get_import_status` | Skipped | — | — | Pass (tool) | Pass (tool) | Correct tool picked; sample ID rejected as not found |
| 27 | `bulk_import_orders` | Skipped | — | — | Pass | Pass | Confirmation prompt shown before queuing |
| 28 | `generate_sales_report` | Skipped | — | — | Pass | Pass | Workflow fallback `runId` + TaskStatus widget |
| 29 | `generate_sales_report` | Skipped | — | — | Pass | Pass | Workflow fallback `runId` + TaskStatus widget |
| 30 | `get_report_status` | Skipped | Skipped | — | Pass | Pass | Both clients passed (Claude: waiting_for_approval; ChatGPT: 15% running) |

## Manual reruns

The table above preserves the first-pass results.

| Case | Claude Desktop | ChatGPT | Result |
| --- | --- | --- | --- |
| 5 | Pass | Pass | For `prod_sku_101`, `list_orders` returned five orders on page one and two on page two. Both clients used the returned `nextCursor`, kept the same product filter and limit, and found no duplicate orders. |
| 13 | Pass | Pass | Both clients checked a non-empty draft and called `submit_draft` with the customer ID. The server required confirmation. Both stopped at the prompt and created no order from the draft. ChatGPT used the text fallback. |
| 16 | Pass | Pass | Claude Desktop indexed the test policy. Both clients retrieved and cited `step17-eval-returns.md`, line 1, for the damaged-goods return rule. |
| 26 | Pass | Pass | Claude Desktop started the test import. Both clients checked the same import with `get_import_status` and verified it completed with one row processed and zero failures. |
