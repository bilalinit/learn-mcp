Live server: https://learn-mcp-step-10.ahmedbilalyt20.workers.dev/mcp
Defence video: TODO

Done when: One deployed Step 10 server serves both a shared sales-review skill and a per-company playbook skill over the MCP Skills extension, keeps every playbook isolated to the signed-in company under private caching and forced row-level security, protects the model by keeping admin-edited text strictly as quoted data, keeps all tools clear enough to work on clients without the Skills extension, passes all tests and CI, and is verified in Claude, ChatGPT, and MCP Inspector.

By the end I want to understand: How a server shares skills alongside tools and how each company gets its own safe playbook.

## Key Choices

- **Bundled versioned skills as in-memory modules:** Kept the skill markdown definitions in a versioned folder next to the tools and bundled them directly into the Cloudflare Worker, since Workers has no runtime filesystem to read markdown files from disk.
- **Kept company playbook fields strictly as quoted data without user IDs or timestamps:** Rendered company targets, product terms, and sign-off steps inside an escaped JSON block under a data-only heading, and omitted editor user IDs and save timestamps so non-admin members never see another user's ID and saving unchanged settings does not churn the skill digest or trigger unnecessary re-approval.
- **Separated cross-tool workflows from per-call tool rules:** Moved the step-by-step monthly review sequence into the shared sales-review skill while tightening page limits, units, date formats, and confirmation rules inside each tool description, so clients without the Skills extension still run the tools safely.
- **Kept the shared skill available if database reads fail:** If loading a company's custom playbook fails during a skill listing request, the server logs the tenant-correlated error and still returns the shared sales-review skill rather than breaking skill discovery completely.
- **Merged partial playbook updates atomically and stripped invisible Unicode:** Updated only the fields provided on each admin edit inside Postgres instead of overwriting concurrent changes in memory, and filtered invisible formatting and bidirectional Unicode characters out of saved playbook text.

## What Was Built and Verified

- Built two server-hosted skills using the MCP SDK's Skills extension: a shared monthly sales review skill with zero company data, and a dynamic per-company playbook skill built from the caller's verified company context with private caching (`cacheScope: "private"`), `no-store` HTTP headers, and SHA-256 file digests that change whenever settings change.
- Added an admin-only playbook update tool with strict 500-character limits, live database admin verification, forced row-level security, and least-privilege database grants with no delete permission for the connector role.
- Client support status (from the MCP extensions client support matrix as of December 2026): the Skills over MCP extension is still in beta, and neither our Claude (`claude.png`) nor ChatGPT (`chatgpt.png`) connector exposed the server's skills directly yet. Both clients still completed the full identity, playbook update, sales review, widget rendering, and prompt-injection safety checks cleanly using the standalone tools, and MCP Inspector (`mcp-inspector.png`) verified the live Skills extension end to end (`skills/list`, `skills/get`, and `resources/read` with 0 errors and 0 warnings).
- Passed all 14 test suites (76 tests covering tenant isolation, private caching, admin authorization, digest updates, and sanitization) and updated GitHub Actions CI.

## Reflection

- **Learned:** Tools tell the model what it can do, while skills teach how to combine those tools consistently for a real workflow. Because skill text steers the model, any company-editable text has to stay clearly framed as data, use private caching, and update its digest on change so clients can re-verify trust.
- **Hard:** When I tested the live server in both Claude and ChatGPT, all the tools and widgets worked right away, but neither client exposed the two MCP skills yet because client support for the extension is still rolling out. Checking the server with MCP Inspector let me confirm the live skill listing, frontmatter, digests, and resource reads directly.
- **Next on my own:** Move on to Step 11 to learn how Durable Objects add per-user state.
