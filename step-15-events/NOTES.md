Live server: https://learn-mcp-step-15.ahmedbilalyt20-2.workers.dev/mcp

Done when: One deployed Step 15 server emits `order.created` and `sales.threshold_reached` events through a transactional outbox and Queue, stores subscriptions safely per company with deduplication and webhook SSRF checks, keeps `list_recent_events` working for clients without Events support, passes all tests and CI, and is verified live in Claude and ChatGPT.

By the end I want to understand: How the MCP Events extension lets a server notify clients about business changes safely across tenants, without slowing down writes or leaking data.

## Key Choices

- **Used a dedicated `step-15` Neon branch inside `learn-mcp-2` and a separate Worker:** Branched `step-15` off `step-14` in `learn-mcp-2` with its own auth database, KV namespace, Hyperdrive configs, Step 15 order-import and events queues, and Durable Objects on my second Cloudflare account (`ahmedbilalyt20-2.workers.dev`), keeping Steps 01 through 14 live and untouched.
- **Used a transactional outbox and dedicated Queue for delivery:** Each new order and monthly threshold crossing is written to the outbox table inside the same Postgres transaction under forced row-level security, so rolled-back orders never emit events and duplicate retries are ignored by partial unique indexes before publishing through a separate events Queue.
- **Stored subscriptions in a per-company Durable Object and threshold state in Postgres:** Rather than keeping company-wide subscriptions inside each member's personal `UserState` object (which cannot be listed across users for fan-out and can drift on monthly totals), subscriptions and delivered event IDs live in one `TenantEvents` Durable Object per company while the once-per-month threshold guard lives in a Postgres unique index.
- **Supported poll and webhook delivery plus `list_recent_events` fallback:** According to the MCP client support matrix, Claude does not support the Events extension yet and ChatGPT lists webhook support only, so the server advertises poll and webhook delivery with strict HTTPS, DNS, and private-IP SSRF checks while keeping `list_recent_events` available so every client can read recent events today.
- **Hardened TTL expiry, rate limits, header checks, and retries from review:** Fixed the second-AI review findings so expired subscriptions are pruned before delivery, `events/subscribe` enforces write rate limits and the 100-subscription cap before sending verification requests, `Mcp-Name` headers are validated, and transient webhook or DNS failures retry cleanly with bounded backoff.

## What Was Built and Verified

Built and deployed `learn-mcp-step-15` with the MCP Events extension handlers (`events/list`, `events/poll`, `events/subscribe`, `events/unsubscribe`), `order.created` and `sales.threshold_reached` events with small non-PII payloads, the transactional outbox migration under forced row-level security, the `TenantEvents` Durable Object and Queue consumer with live membership re-checks, webhook verification and SSRF protection, and the `list_recent_events` fallback tool connected to reports and widgets. Verified all 25 Vitest suites (197 tests), retrieval evals, and zero dev-dependency vulnerabilities, and tested the live flow end-to-end in Claude (`claude.png`) and ChatGPT (`chatgpt.png`), where both clients created confirmed December 2026 orders and displayed `order.created` and `sales.threshold_reached` (fired once for the month) through `list_recent_events`.

## Reflection

- **What I learned:** Writing events in the same database transaction as the order and sending them through a Queue keeps writes fast and stops failed orders from firing fake alerts.
- **What was hard and how I got past it:** When local database checks looked stuck and the first model stalled, I switched models to pinpoint the real issues, ran a second AI security review to catch edge cases, and tested live in Claude and ChatGPT using the fallback tool since clients are still rolling out Events support.
- **What I will learn next on my own:** How Step 16 hardens the full MCP server against security edge cases and production threats.
