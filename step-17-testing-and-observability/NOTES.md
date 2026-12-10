Live server: https://learn-mcp-step-17.ahmedbilalyt20-3.workers.dev/mcp

Done when: Step 17 runs on the new Cloudflare CLI, passes all tests in the Workers runtime and CI, has 30 eval prompts checked in Claude Desktop and ChatGPT, logs and traces every tool call cleanly, blocks architecture rule violations, and is deployed live.

By the end I want to understand: How tests, evals, logs, traces, and automated boundary checks work together so coding agents can update the server safely without breaking tools or leaking company data.

## Key Choices

- **Switched to the new Cloudflare CLI and started a third Neon project:** Moved Step 17 from Wrangler to the new Cloudflare CLI on my third Cloudflare account. Since my second Neon project was full at ten branches, I created a new Neon project for Step 17 while keeping all earlier steps live and untouched.
- **Used the zero-cost manual eval pass instead of paid API credits:** I created the 30-prompt eval set and the automated eval script, which skips cleanly when no Anthropic API key is set. Instead of spending API credits, I ran the full 30-case manual pass in both **Claude Desktop** and **ChatGPT** (plus reruns for pagination, draft confirmation, policy citation, and import status) and saved both first-pass and rerun results in `evals/results.md`. All 30 cases passed in both clients.
- **Added structured logs, traces, and an observability guide:** Every tool call now logs structured data (tool name, masked company and user IDs, duration, outcome, and error type) without leaking secrets, arguments, or personal details. I enabled Cloudflare logs and traces, added custom spans around database transactions, queues, and workflows, and wrote an observability guide for debugging failures.
- **Enforced architecture rules in CI:** Wrote down the server's boundaries in `ARCHITECTURE.md` and added an automated check that runs on every push to block direct database imports or cross-tenant shortcuts. Fixed gaps caught during the second-AI review, including a request body size limit, separate rate-limit counters from Step 16, and an updated example env file.

## What Was Built and Verified

All 32 test files (256 tests), retrieval checks, type checks, architecture checks, and dependency audits passed locally with zero production vulnerabilities. Live checks in **Claude Desktop** (`claude.png`), **ChatGPT** (`chatgpt.png`), the eval results (`eval-results.png`), the **Cloudflare Observability dashboard** (`trace.png`, `trace-2.png`), and **GitHub Actions** (`ci.png`) confirmed the tools, widgets, traces, and CI checks working end to end.

## Architecture Check Failure Drill

I temporarily added a direct database driver import to one tool without committing it. Running the architecture check failed as expected and printed:

```text
[db-driver-import] src\tools\who-am-i.ts:1:"pg"
Architecture check failed.
```

After restoring the file, the same check passed cleanly:

```text
Architecture check passed.
```

## How to Run

- **Live:** Connect `https://learn-mcp-step-17.ahmedbilalyt20-3.workers.dev/mcp` as a custom connector in Claude or ChatGPT and sign in with OAuth.
- **Locally:** Inside `step-17-testing-and-observability/`, copy `.dev.vars.example` to `.dev.vars` (and `.env.example` to `.env`), then run `npm install`, `npm run typecheck`, `npm run check:architecture`, `npm test`, and `npm run dev`.

## Reflection

- **What I learned:** Passing unit tests isn't enough when coding agents write most of the code — you also need evals to check model tool choices, traces to see live failures, and automated boundary checks to stop bad imports.
- **What was hard and how I got past it:** Switching to the new Cloudflare CLI mid-bootcamp, hitting Neon's branch limit, and running out of free Claude messages during manual evals; I got past them by starting a fresh Neon project, committing the clean copy first before migrating, and finishing the last ten Claude Desktop cases on a second account.
- **What I will learn next on my own:** Running full cross-client production checks in Step 18 and practicing for the certification exam.
