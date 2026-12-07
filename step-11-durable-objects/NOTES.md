Live server: https://learn-mcp-step-11.ahmedbilalyt20-2.workers.dev/mcp

Done when: One deployed Step 11 server keeps `/mcp` stateless while giving each signed-in user their own `UserState` Durable Object for multi-message draft orders saved to Neon, an exact 20-calls-per-minute write rate limit, and a 24-hour draft cleanup alarm, passes all tests and CI, and is verified live in Claude and ChatGPT.

By the end I want to understand: How a stateless MCP server uses Durable Objects for strongly consistent per-user state without turning into a per-session server.

## Key Choices

- **Moved Step 11 to a second free Cloudflare account:** After hitting the 10-Hyperdrive free limit on my first Cloudflare account, I created a second free account (`ahmedbilalyt20-2.workers.dev`) and pinned its account ID in the Wrangler config so Steps 01 through 10 stay live and untouched.
- **Versioned the draft submission idempotency key:** Keyed submitted Neon orders on both the draft ID and draft version so a bare retry after a post-commit error deduplicates cleanly, while any newer edit to a surviving draft creates a separate order instead of silently dropping lines.
- **Split pure Durable Object helpers out of the Worker class file:** Moved object-naming and ID helpers into a separate helper module so Node-only CI unit tests can run without pulling in Cloudflare Worker runtime imports, alongside a dedicated Miniflare Durable Object test suite in CI.
- **Guarded alarm cleanup with the stored expiry timestamp:** Checked the draft's stored expiry timestamp inside the alarm handler and re-armed if the expiry was still in the future, and scheduled the alarm before committing draft writes so partial failures do not double-add quantities on retry.

## What Was Built and Verified

Built and deployed `learn-mcp-step-11` with a SQLite-backed `UserState` Durable Object keyed strictly from the verified company and user ID, leaving the `/mcp` handler stateless. Added `add_to_draft`, `view_draft`, `clear_draft`, and `submit_draft`, wired an exact 20 writes per minute rate limit into all 9 mutating tools while keeping read-only tools unblocked, and added a 24-hour cleanup alarm. Verified all 16 Vitest suites (86 tests) locally, simulated CI without local secrets, and tested live multi-turn draft submission plus the 21st-call rate-limit error in both Claude and ChatGPT (`claude.png` through `claude-4.png`, `chatgpt.png` through `chatgpt-4.png`).

## Reflection

- **What I learned:** Durable Objects give each user strongly consistent state and exact rate limits right next to a stateless Worker, while Neon stays the source of truth for permanent business records.
- **What was hard and how I got past it:** Hitting Cloudflare's 10-Hyperdrive free limit blocked the second Hyperdrive config, and I got past it by setting up a second free Cloudflare account with its own subdomain and pinning the account ID so earlier steps stayed untouched.
- **What I will learn next on my own:** How to offload slower background work cleanly with Cloudflare Queues in Step 12.
