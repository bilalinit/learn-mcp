Live server: https://learn-mcp-step-12.ahmedbilalyt20-2.workers.dev/mcp

Done when: One deployed Step 12 server queues bulk CSV order imports in the background with `bulk_import_orders`, processes batches idempotently with retries and a dead-letter queue, reports progress and per-row errors through `get_import_status`, passes all tests and CI, and is verified live in Claude and ChatGPT.

By the end I want to understand: How an MCP server hands slow bulk work to Cloudflare Queues so tools answer right away while background consumers write safely and idempotently to Neon.

## Key Choices

- **Created a second free Neon project (`learn-mcp-2`):** The first Neon project hit its 10-branch free limit at Step 11, so I created a second free project with its own `main`, `step-12`, `dev`, and `test` branches while keeping Cloudflare on my second free account (`ahmedbilalyt20-2.workers.dev`).
- **Keyed imported orders by import ID and row number:** Queue delivery is at-least-once, so the consumer locks the import row, inserts valid orders in bulk with deterministic IDs and conflict ignores, and recounts completed and failed rows from the import row ledger so retries never create duplicates.
- **Retried unknown errors and handled permanent errors inline:** After the second-AI review caught that a Postgres query read timeout would be dropped silently, I changed the consumer to retry unknown or transient errors (bounded by 3 retries and the dead-letter queue) and record permanent SQL data errors as failed rows right away.
- **Kept a CSV size limit until MCP File Uploads lands:** Because CSV text currently travels inside the tool call, `bulk_import_orders` enforces a 100 KB and 1,000-row limit. Once clients support the experimental MCP File Uploads extension, the tool will return a pre-signed upload target to Cloudflare R2 under an `org:<orgId>:` key so files bypass the model's context.

## What Was Built and Verified

Built and deployed `learn-mcp-step-12` with `learn-mcp-step-12-order-imports` and `learn-mcp-step-12-order-imports-dlq` bound to the Worker. Added `bulk_import_orders` (ignoring any `company` column in the CSV and wrapping 50-row batches in the verified tenant envelope), `get_import_status`, a `queue()` consumer that re-checks live company membership and role before writing to Neon, and a dead-letter queue consumer so exhausted batches still finish. Verified all 18 Vitest suites locally, simulated CI without local secrets, and tested mixed valid/invalid CSV imports live in Claude (`claude.png`, `claude-2.png`) and ChatGPT (`chatgpt.png`, `chatgpt-2.png`).

## Reflection

- **What I learned:** Queues let an MCP tool reply immediately with an import ID while background consumers process batches safely using idempotent keys, runtime role re-checks, and a dead-letter queue.
- **What was hard and how I got past it:** Sequential Neon-backed tests took nearly 20 minutes per run and initial row-by-row inserts timed out, so I switched batch inserts to bulk array inserts and kept fast targeted checks for building while running the full suite once before deploy.
- **What I will learn next on my own:** How to use Cloudflare Workflows in Step 13 when a job needs ordered multi-step execution and waits instead of independent queue batches.
