Live server: https://learn-mcp-step-13.ahmedbilalyt20-2.workers.dev/mcp

Done when: One deployed Step 13 server runs durable year-end sales report jobs with Cloudflare Workflows, starts runs right away, reports progress and summaries, pauses for manager approval before publishing, refuses publishing if company access changes, passes all tests and CI, and is verified live in Claude and ChatGPT.

By the end I want to understand: How Cloudflare Workflows lets an MCP server run long, multi-stage jobs that survive restarts, wait for human approval without burning CPU, and stay safe across retries and company boundaries.

## Key Choices

- **Used a dedicated `step-13` Neon branch inside `learn-mcp-2` and a separate Worker:** Branched `step-13` off `step-12` in `learn-mcp-2` with its own auth database, KV namespace, Hyperdrive configs, and Step 13 queues on my second Cloudflare account (`ahmedbilalyt20-2.workers.dev`), keeping Steps 01 through 12 live and untouched.
- **Read orders with keyset paging and saved results idempotently:** Instead of offset paging, the Workflow reads year-end orders using a keyset cursor so new orders inserted mid-run never shift pages, trims saved product and customer rankings to the top 5 to stay well under step size limits, and writes every status update idempotently per run.
- **Re-checked live company role and membership right before publishing:** Approving a report checks that the caller is currently an admin and the run is waiting for approval, and the final publish step re-checks that both the approver is still an admin and the starter is still a member, refusing the run if either lost access.
- **Kept the failing step name and returned plain error messages:** After the second-AI review caught that failures overwrote the current step and exposed raw database errors, I kept the last active step name, mapped errors to plain messages with clear next steps, and marked stuck runs as failed instead of leaving them stuck in running.

## What Was Built and Verified

Built and deployed `learn-mcp-step-13` with the sales report Workflow and Step 13's own queues bound to the Worker. Added the sales reports table with forced row-level security, the durable report Workflow with paged reads, summary calculation, a two-day approval wait, and runtime authority re-checks, plus `start_sales_report`, `get_report_status`, and `approve_report`. Verified all 20 Vitest suites locally, simulated CI without local secrets, and tested the full report flow live in Claude (`claude.png`) and ChatGPT (`chatgpt.png`).

## Reflection

- **What I learned:** Cloudflare Workflows pairs naturally with MCP because a tool can start a multi-step job and return a run ID right away, while saved steps and event waits handle retries and human approvals cleanly.
- **What was hard and how I got past it:** Keeping the copied test suites and security audits green alongside the new Workflow required moving the page queries into the database layer, mapping raw engine errors safely, and handling runs that error before writing their status row.
- **What I will learn next on my own:** How Step 14 layers the standard MCP Tasks extension on top of Workflows so clients can track long-running work through the protocol directly.
