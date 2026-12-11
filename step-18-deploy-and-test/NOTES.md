Live server: https://learn-mcp-step-18.ahmedbilalyt20-3.workers.dev/mcp
Staging server: https://learn-mcp-step-18-staging.ahmedbilalyt20-3.workers.dev/mcp
Defence video: Pending (will be added before final hackathon submission)

Done when: Step 18 runs separate staging and production environments on Cloudflare, gates releases through CI/CD with a manual production approval, passes a real rollback rehearsal, and works end to end in Claude and ChatGPT.

By the end I want to understand: How to isolate staging and production safely, gate releases with automated checks, roll back a bad release fast, and verify the same server across different AI clients.

## Key Choices

- **Separate staging and production environments:** Configured `cloudflare.config.ts` with separate `development`, `staging`, and `production` modes. Staging and production each use their own Worker, D1 database, KV namespace, Queues, Workflow, Hyperdrive configs, rate-limit counters, secrets, and Neon database branch.
- **Used `workers.dev` URLs under the zero-cost workflow:** Since I do not own a custom domain on Cloudflare, both staging and production run on `workers.dev` addresses. The release checklist documents how to attach a custom domain later and why clients must reconnect when the OAuth URL changes.
- **Gated CI/CD with token-free smoke checks and manual approval:** Every push runs the full test, type, architecture, and retrieval checks. Merges to `main` build once, deploy to staging, and run token-free live smoke checks (plus automated evals when an Anthropic API key is set, or the zero-cost fallback otherwise), while production waits for manual approval of the verified commit.
- **Rehearsed a real rollback on staging:** Deployed a second version on staging, rolled 100% of traffic back to the previous working version, and verified the live endpoints recovered in about 8 seconds.

## What Was Built and Verified

All 34 test files (266 tests), retrieval checks, type checks, architecture checks, and dependency audits passed locally with zero production vulnerabilities, and the full **GitHub Actions** CI pipeline (`ci.png`, run #30 on commit `4086b1e`) passed all checks, DB/tenant-isolation integration tests, and staging smoke checks. Live checks in **Claude Desktop** (`claude.png`) and **ChatGPT** (`chatgpt.png`) confirmed the production server, all four widgets, draft confirmation protection, and report generation working end to end, with results recorded in `CROSS_CLIENT_TEST_PLAN.md` and `RELEASE_CHECKLIST.md`.

## How to Run

- **Live (Production):** Connect `https://learn-mcp-step-18.ahmedbilalyt20-3.workers.dev/mcp` as a custom connector in Claude or ChatGPT and sign in with OAuth.
- **Live (Staging):** `https://learn-mcp-step-18-staging.ahmedbilalyt20-3.workers.dev/mcp`
- **Locally:** Inside `step-18-deploy-and-test/`, copy `.dev.vars.example` to `.dev.vars` (and `.env.example` to `.env`), then run `npm install`, `npm run typecheck`, `npm run check:architecture`, `npm test`, and `npm run dev` (or `npm run deploy:staging` / `npm run deploy:production` to deploy).

## Reflection

- **What I learned:** Deploying safely means keeping staging and production completely isolated, gating releases through CI, and knowing how to roll back in seconds when something breaks.
- **What was hard and how I got past it:** Keeping CI smoke checks reliable without paid API credits or short-lived tokens; we solved it with token-free live HTTP smoke checks and manual production approval.
- **What I will learn next on my own:** Building Step 19's intent-driven Generative UI sales dashboard on top of this production setup.
