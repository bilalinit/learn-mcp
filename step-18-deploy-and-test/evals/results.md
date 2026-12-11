# Step 18 staging eval results

Use the prompts in [prompts.json](prompts.json). Replace fixture markers with IDs from the synthetic staging company. Record the staging SHA, Worker version, date, and tester alongside the client evidence before production approval.

For paid evals, the first two score columns are written to the ignored .cloudflare/step18-eval-results.md report. On the $0 path, run these prompts in the target clients and enter Pass or Fail and evidence in the manual column. A paid run makes live MCP calls only for cases 1, 6, 18, 24, and 30.

| Case | Expected tool | Choice | Connector | Manual outcome and evidence |
| --- | --- | --- | --- | --- |
| 1 | `list_orders` | — | — | — |
| 2 | `list_orders` | — | — | — |
| 3 | `list_orders` | — | — | — |
| 4 | `list_orders` | — | — | — |
| 5 | `list_orders` | — | — | — |
| 6 | `get_sales_summary` | — | — | — |
| 7 | `get_sales_summary` | — | — | — |
| 8 | `get_sales_summary` | — | — | — |
| 9 | `open_order_form` | — | — | — |
| 10 | `open_order_form` | — | — | — |
| 11 | `view_draft` | — | — | — |
| 12 | `add_to_draft` | — | — | — |
| 13 | `submit_draft` | — | — | — |
| 14 | `clear_draft` | — | — | — |
| 15 | `find_products` | — | — | — |
| 16 | `search_sales_policy` | — | — | — |
| 17 | `search_sales_policy` | — | — | — |
| 18 | `describe_schema` | — | — | — |
| 19 | `answer_business_question` | — | — | — |
| 20 | `compare_designs` | — | — | — |
| 21 | `who_am_i` | — | — | — |
| 22 | `list_my_companies` | — | — | — |
| 23 | `get_company_settings` | — | — | — |
| 24 | `list_recent_events` | — | — | — |
| 25 | `list_recent_events` | — | — | — |
| 26 | `get_import_status` | — | — | — |
| 27 | `bulk_import_orders` | — | — | — |
| 28 | `generate_sales_report` | — | — | — |
| 29 | `generate_sales_report` | — | — | — |
| 30 | `get_report_status` | — | — | — |
