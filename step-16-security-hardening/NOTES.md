Live server: https://learn-mcp-step-16.ahmedbilalyt20-3.workers.dev/mcp

Done when: One deployed Step 16 server has a complete threat model and proof tests in `SECURITY.md`, locks down tokens, permissions, confirmations, inputs, and background jobs, passes all tests and CI, and is verified live in Claude and ChatGPT.

By the end I want to understand: How to review and harden an entire MCP server so tokens, confirmations, background jobs, and database text cannot be abused.

## Key Choices

- **Used a third Cloudflare account and reused `step-15-test` in Neon:** My second Cloudflare account was full on Hyperdrive, so I deployed `learn-mcp-step-16` on a third Cloudflare account (`ahmedbilalyt20-3.workers.dev`) and created `step-16` off `step-15` in Neon while reusing `step-15-test` for tests. Earlier steps stayed live and untouched.
- **Checked both token scopes and live database roles:** Every tool and widget checks what the token is allowed to do alongside live user membership and role checks in the database, and refuses tokens meant for another server.
- **Required sealed confirmations for destructive actions:** Actions that delete, clear, import, or invite someone now ask for confirmation first using a signed, single-use token bound to the user, company, tool, and arguments, with a two-call fallback for clients without confirmation forms.
- **Closed gaps caught by review and live testing:** After a second-AI security review and testing live in Claude, we made declined confirmations burn their token so they cannot be replayed, fixed a version race on clearing drafts, put the confirmation token directly in the fallback text, and cleaned up a garbled separator in `list_orders`.
- **Added rate limits, untrusted-data notes, and clean audit logs:** Added edge rate limits, a separate limit for AI search tools, reminders on record summaries so text from the database is treated as data, and structured logs without secrets or personal details.

## What Was Built and Verified

Hardened the Step 16 server and wrote the full threat model, fixes, and proof tests in `SECURITY.md`. All 28 test files (232 tests), retrieval checks, and dependency audits passed, and live testing in Claude (`claude.png`) and ChatGPT (`chatgpt.png`, `chatgpt-2.png`) showed `list_orders` working cleanly while `clear_draft` refused missing or wrong confirmations and kept the draft safe.

## How to Run

- **Live:** Connect `https://learn-mcp-step-16.ahmedbilalyt20-3.workers.dev/mcp` as a custom connector in Claude or ChatGPT and sign in with OAuth.
- **Locally:** Copy `.dev.vars.example` to `.dev.vars` (plus `.env.example` to `.env`), then run `npm install`, `npm run typecheck`, and `npm test` inside `step-16-security-hardening/`.

## Reflection

- **What I learned:** Security cannot rely on what the AI model promises to do; the server itself has to check tokens, permissions, and confirmations on every call.
- **What was hard and how I got past it:** Managing free-tier limits across Cloudflare and Neon took some planning, and live testing in Claude caught two real issues (a missing confirmation token in the fallback text and garbled characters in `list_orders`) that we fixed right away.
- **What I will learn next on my own:** How Step 17 sets up systematic testing, evals, and observability for the server.
