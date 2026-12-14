Live server: https://learn-mcp-step-20.bilalsaeedwork4.workers.dev/mcp
Staging server: https://learn-mcp-step-20-staging.bilalsaeedwork4.workers.dev/mcp

**Done when** I can see how much my company has used, hit a limit in one chat and see the same limit in the other. After upgrading, I can run the report that was blocked.

**By the end I want to understand** how to keep track of usage when people in the same company use Claude and ChatGPT at the same time.

## Key Choices

- I added billing to the Stockroom dashboard from Step 19. Free includes 100 tool calls, 2 reports and 1 CSV import a month. Pro costs $19 a month and Business costs $49. I used Stripe in test mode throughout.
- I wanted companies to get the full allowance as soon as they upgrade from Free. If a company has already used all 100 Free calls, it still starts Pro with all 2,000 calls, 25 reports and 20 CSV imports. The next reset follows its paid billing cycle.
- I gave each company its own usage counter in a Cloudflare Durable Object. The server checks the allowance before starting a job, so two people can't both use the last report.
- I kept the connector private so I could test upgrades from chat. Claude gave me a link to Stripe Checkout. The server waited for a signed Stripe webhook and checked which company started Checkout before changing the plan. I put the directory checklists, policies and reviewer instructions in [DISTRIBUTION.md](DISTRIBUTION.md).

## What Was Built and Verified

I used two workspaces on staging. In **bilal-free-test**, I confirmed the January and February reports. When I asked for April, the server refused the request. Claude and ChatGPT both showed **2 of 2 reports used** and the same January 1 reset date.

In **bilal-staging**, I upgraded to Pro. At the time of the screenshots, I had **1,994 tool calls, 25 reports and 20 imports left**. I then tried the March report that Free had blocked. It started, waited for approval and left me with 24 reports.

| Client | Free limit reached | Pro after test upgrade |
| --- | --- | --- |
| Claude | [Free dashboard](claude-limit.png) | [Pro dashboard](claude.png) |
| ChatGPT | [Free dashboard](chatgpt-limit.png) | [Pro dashboard](chatgpt.png) |

The automated tests also covered non-admin upgrades, company isolation, duplicate and late Stripe events, simultaneous requests and what happens to queued work when a subscription ends.

## How to Run

- **In Claude or ChatGPT**, add the live server URL above as a custom MCP connector and sign in. Ask “Show me my plan and how many reports I have left.” A new workspace starts on Free.
- **Locally**, use Node 24 and run `npm ci` in `step-20-billing-and-distribution/`. Copy `.dev.vars.example` to `.dev.vars` and `.env.example` to `.env`. Follow [DATABASE-SETUP.md](DATABASE-SETUP.md) to set up both local databases and the test credentials. Run `npm run dev` and connect to `http://localhost:8787/mcp`.
- **For local checks**, run `npm run typecheck`, `npm run check:architecture` and `npm run test:pure`.

## Reflection

- **What I learned** was that a report started in Claude has to count against the same allowance I see in ChatGPT.
- **What was hard** was seeing my 16 Free calls count against a brand-new Pro plan. I kept the Free history separate and started the paid allowance on the day I upgraded.
- **What I want to learn next** is how to charge for actual usage and handle refunds or failed payments.
