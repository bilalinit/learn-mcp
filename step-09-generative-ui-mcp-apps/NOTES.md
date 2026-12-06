Live server: https://learn-mcp-step-09.ahmedbilalyt20.workers.dev/mcp

Done when: One deployed Step 9 server serves three self-contained React widgets (an orders table, a sales chart, and an order entry form) over standard MCP Apps APIs, keeps every widget and callback isolated to the signed-in company under forced row-level security, includes plain-text fallbacks, passes all tests and CI, and renders in both Claude and ChatGPT.

By the end I want to understand: How a tool links to an interactive screen without breaking text-only clients, why widgets run in a strict sandbox without trusting client inputs, and how a widget sends actions back to the server safely.

## Key Choices

- **Bundled each widget into one self-contained HTML file:** Compiled each React screen into a single inline HTML bundle with no external scripts, fonts, or network calls, so the Cloudflare Worker serves them directly without runtime filesystem access or loosening the empty-domain content security policy.
- **Checked host capabilities before calling tools from widgets:** Detected whether the host supports direct widget-to-server tool calls and either disabled those controls or fell back to a chat message for order creation, instead of letting buttons hang until timeout.
- **Blocked accidental double-submits on unknown timeouts:** When submitting an order fails with an ambiguous network or timeout error, the form locks resubmission behind a reset prompt asking the user to check existing orders first, avoiding duplicate orders without adding an extra database migration.
- **Kept form dropdowns bounded with a direct preselect lookup:** Capped customer and product lists at 100 entries with truncation flags to keep payloads small, while looking up any preselected customer directly by ID so valid customers past row 100 are never falsely reported missing.

## What Was Built and Verified

- Built three fixed React widgets (an orders table with status filters and pagination, a sales chart with grouping controls and a collapsible breakdown table, and an order entry form that submits back to the server) served as `ui://` resources with a strict sandbox policy and plain-text React rendering.
- Kept concise plain-text summaries and structured data on every tool alongside its widget metadata, while re-checking company membership, server-side product pricing, and Postgres row-level security on every read and order creation call.
- Passed all 12 test suites (64 tests) including bundle, security, and integration checks, updated GitHub Actions CI, and verified all three widgets live in both Claude (`claude.png`, `claude-2.png`, `claude-3.png`) and ChatGPT (`chatgpt.png`, `chatgpt-2.png`, `chatgpt-3.png`).

## Reflection

- **Learned:** Building the screen is only half the job. Every widget still needs a plain-text fallback behind it, strict server-side company checks on callbacks, and safe handling for host limits and timeouts.
- **Hard:** When I first opened the orders table live in Claude, the widget rendered right away, but my new workspace showed zero orders because it had not been seeded on the Step 9 database branch yet. Seeding that workspace and clicking Refresh in the widget brought all the orders in cleanly.
- **Next on my own:** Move on to Step 10 to see how skills work over MCP.
