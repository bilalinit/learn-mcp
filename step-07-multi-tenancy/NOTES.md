Live server: https://learn-mcp-step-07.ahmedbilalyt20.workers.dev/mcp

Done when: One deployed learn-mcp-step-07 server safely isolates multiple companies across both a shared RLS database and a dedicated enterprise database, re-checks membership and role on every call, caches per-company settings in KV under company-scoped keys, passes the cross-tenant test suite, and works in Claude and ChatGPT with two separate users and a refused cross-company attempt.

By the end I want to understand: How the server knows which company a request belongs to without trusting tool input, how one router sends standard and enterprise companies to different databases, and why every key, cache entry, and future background job has to carry the company ID.

## Key Choices

- **Hybrid isolation (shared RLS + dedicated enterprise database):** Standard companies share tables with forced row-level security, while enterprise companies route to a separate Postgres database. We rejected schema-per-tenant because it still shares one catalog and noisy-neighbour pool while adding per-schema migration overhead.
- **Dedicated database inside the `step-07` Neon branch:** To stay within Neon's 10-branch free limit while keeping earlier steps untouched, we created the enterprise database inside the `step-07` branch with its own Hyperdrive config (caching off) instead of consuming an extra branch.
- **Live membership and role re-check on every request:** Instead of trusting OAuth token claims until they expire, every request checks the current membership, role, and tier in D1 so a removed member or demoted admin loses access on their next call.
- **Skipped optional per-company OIDC SSO:** Deferred single sign-on provider linking so Step 7 stays focused on core multi-tenant isolation, routing, KV scoping, and member lifecycle.

## What Was Built and Verified

- Written `TENANCY.md` with the three-way isolation comparison, the hybrid decision, and the no-email invitation limitation (invitations are shared out-of-band and only accepted when a signed-in user has a verified matching email).
- Added one tenant context and shared helpers for KV keys, Durable Object names, and background-job envelopes, plus a tenant router and a single migration command covering both the shared and enterprise databases.
- Added company listing, KV-cached company settings (cleared on admin update), and admin-only invite and remove tools.
- Fixed an independent Second-AI security review finding where Better Auth's built-in invitation endpoint could skip email verification, and expanded the tests to cover both shared and enterprise databases.
- Verified with `npm audit --omit=dev` (0 vulnerabilities), typecheck, and `47/47` passing tests across 8 files, plus live testing in Claude and ChatGPT across a shared company (`bilal's Workspace`) and an enterprise company (`usman's Workspace`), including cross-company order refusal, company switching on reconnect, and member 403 refusal.

## Reflection

- **Learned:** A verified token alone is not enough for multi-tenancy because roles and memberships can change after a token is issued, and every cache key, database connection, and future background job needs the company ID baked in.
- **Hard:** Keeping track of two separate company setups across remote D1, the shared and enterprise Neon databases, and reconnecting two different accounts in Claude and ChatGPT to test isolation without mixing up which company was active. Getting the step-by-step commands and IDs verified before testing helped keep everything straight.
- **Next on my own:** Explore how pgvector semantic search in Step 8 stays tenant-isolated when embeddings and passages live inside the same shared and dedicated databases.
