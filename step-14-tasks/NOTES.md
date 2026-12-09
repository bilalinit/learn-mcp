Live server: https://learn-mcp-step-14.ahmedbilalyt20-2.workers.dev/mcp

Done when: One deployed Step 14 server exposes the durable sales report Workflow through the MCP Tasks extension, returns task handles right away, maps status and progress from the Workflow run, terminates the Workflow on cancel, pauses reports over a year for user confirmation with a runtime membership check, keeps Step 13 fallback tools working, shows live progress in a TaskStatus widget, passes all tests and CI, and is verified live in Claude and ChatGPT.

By the end I want to understand: How the MCP Tasks extension gives long-running Cloudflare Workflows a standard protocol interface while keeping tenant isolation, cancellation, user confirmation, and fallback tools safe across clients.

## Key Choices

- **Used a dedicated `step-14` Neon branch inside `learn-mcp-2` and a separate Worker:** Branched `step-14` off `step-13` in `learn-mcp-2` with its own auth database, KV namespace, Hyperdrive configs, Step 14 queues, and Workflow on my second Cloudflare account (`ahmedbilalyt20-2.workers.dev`), keeping Steps 01 through 13 live and untouched.
- **Mapped each task handle directly to a durable Workflow run:** Every task ID is the Cloudflare Workflow run ID backed by the sales reports table under forced row-level security, so any Worker copy can answer status checks and foreign task IDs return the exact same not-found error as missing ones.
- **Kept Step 13 fallback tools alongside the Tasks extension:** Because the MCP client support matrix does not yet list Tasks support for ChatGPT or all Claude plans, `generate_sales_report` returns a task handle only when the client advertises Tasks capability and falls back to the Step 13 start flow otherwise, while `start_sales_report`, `get_report_status`, and `approve_report` remain available.
- **Hardened cancel ordering, confirmation races, and widget fallback payloads:** Fixed the second-AI review findings so task cancellation saves the cancelled status before terminating the Workflow run, confirmation answers are claimed atomically for the original starter user only, removed users are cancelled at runtime, and the TaskStatus widget handles both task handles and fallback run IDs.

## What Was Built and Verified

Built and deployed `learn-mcp-step-14` with the MCP Tasks extension handlers (`tasks/get`, `tasks/update`, `tasks/cancel`), `generate_sales_report` wired to the Step 13 sales report Workflow, confirmation pauses for report windows longer than a year with runtime membership re-checks, the Step 13 fallback tools, and the `TaskStatus` widget. Verified all 22 Vitest suites (159 tests), retrieval evals, and zero dev-dependency vulnerabilities, and tested the live report flow end-to-end in Claude (`claude.png`) and ChatGPT (`chatgpt.png`), where both clients ran through the fallback path and displayed the live `TaskStatus` widget reaching 100% published.

## Reflection

- **What I learned:** Layering MCP Tasks on top of Cloudflare Workflows separates protocol tracking from durable execution, while keeping task state in Postgres and the Workflow means any stateless Worker can handle status, confirmation, and cancellation safely.
- **What was hard and how I got past it:** Live testing in Claude revealed that the `TaskStatus` widget rejected fallback start payloads when Tasks was not advertised and that Claude cached the old widget URI; updating the widget to accept both task and run IDs and bumping the widget resource URI fixed both Claude and ChatGPT cleanly.
- **What I will learn next on my own:** How Step 15 introduces events so MCP servers can react to background business changes without polling.
