Live server (planned, production verification pending): https://learn-mcp-step-21.bilalsaeedwork4.workers.dev/mcp

Staging server: https://learn-mcp-step-21-staging.bilalsaeedwork4.workers.dev/mcp

**Done when** the warehouse can tell sales how many cartons are free to promise, purchasing can see what to reorder and the owner can check what happened to the stock and the money.

**By the end I want to understand** how to keep those answers consistent when two people work on the same order from different chats.

## Key Choices

I built Stockroom Inventory around a problem from the [Faisal Traders case](CLIENT.md). The spreadsheet showed 40 cartons, but the warehouse could only pick 28. I wanted the first answer to a stock question to include what was already promised.

- I count stock in individual units and keep the pack size used on each order. A carton of 12 stays a carton of 12 in the receipt history even if the supplier changes the pack later.
- I exclude damaged and expired goods from sellable stock. If 12 bottles are reserved and none are on hand, I show zero available and a shortage of 12. That shortage still counts when I calculate the reorder.
- Saving a draft commits no money. Placing an order commits the cost. As goods arrive, the received amount moves from committed to spent. I store money in paisa and check the budget again inside the transaction.
- The model chooses the screen from the question. The server checks the company, role, permitted actions and confirmations. A warehouse employee can check quantities without seeing supplier prices.

## How It Works

```mermaid
flowchart TD
  Chat["Claude or ChatGPT"] -->|OAuth and MCP| Worker["Cloudflare Worker"]
  Worker --> Auth["Better Auth and D1 - users, companies and roles"]
  Worker --> State["Durable Objects - rate limits and confirmations"]
  Worker -->|Hyperdrive| DB["Neon Postgres - stock, orders, budgets and history"]
  Worker -->|Order decisions and receipts| PO["Purchase order Workflow"]
  DB --> Outbox["Saved business events"]
  Outbox --> Queue["Cloudflare Queue"]
  Queue --> Delivery["Authorized event delivery"]
  Worker -->|Text and interactive screens| Chat
```

Companies share tables. Each transaction sets the company from the signed-in membership. PostgreSQL enforces row-level security even if a query misses a company filter. I checked the same order from two accounts. Decoy Distributors could open PO-OTHER. Faisal Traders got “not found.”

Products, packs, lots and movements have separate records. Orders link to their lines and receipts, so I can trace a count without rewriting its history. A retry uses the original operation reference to avoid recording the same change twice. See [architecture](ARCHITECTURE.md), [security](SECURITY.md) and [release and rollback](RELEASE.md).

## Extras and Fallbacks

| Extra | Why I used it | Cost and fallback |
| --- | --- | --- |
| Workflows | Approval and delivery can happen on different shifts. A chat can close before either happens. | Runs, steps and saved state use Cloudflare capacity. Reopen the order to see the current decision and outstanding quantity. Purchasing still contacts the supplier. |
| Events | A shortage or damaged delivery can happen just after the morning check. | Each delivery or retry uses queue operations and storage. If the client cannot receive events, ask for recent incidents through `list_audit_and_events`. |

I use KV for settings, Durable Objects for request controls and queues for event delivery. Final budget decisions use the database. A company draft is visible to authorized teammates. The opening CSV import reports row outcomes directly.

| Other option | Why I left it out of the pilot |
| --- | --- |
| Catalog resources and starter prompts | Staff already look up products and suppliers by name or SKU. |
| Company SSO | The team has no shared identity provider in the brief. |
| Dedicated database | Neither sample company asked for separate infrastructure. |
| Document search | The app answers from stock and order records. It has no document collection to search. |
| Supplier catalog cache | A current supplier lookup matters more here than a faster stale price. |
| Weekly reorder skill | The purchasing view already explains each suggestion. |
| Personal draft across chats | Purchasing needs a shared order record that another shift can review. |
| Background price imports | The pilot starts with a bounded opening count. Regular supplier file imports can wait. |
| Tasks | The client did not request a long-running valuation report. |
| Self-service billing | I would invoice the first warehouse directly. |
| Directory listing | I would onboard the pilot team privately. |

## How to Run

1. For this review, add the staging URL above as a custom MCP connector. Sign in, select the company and ask “Who am I?” Check the company and role before working with stock.
2. For a new customer, create a separate company with its owner. Invite each teammate to the right role. The owner shares the invitation link privately. Acceptance requires a matching verified email and this app does not send verification emails.
3. Agree on units, pack sizes, storage areas, suppliers, minimum quantities and the monthly budget. Load the opening count once, review conflicts and compare a physical sample before recording new movements.
4. Ask “What needs attention this morning?” A client without widgets can use the text results. Ask for a specific SKU or order for details and follow the cursor on longer lists.

For local development use Node 24 and `npm ci` in this folder. Copy `.dev.vars.example` to `.dev.vars` and `.env.example` to `.env`, then follow [database setup](DATABASE-SETUP.md) for D1, PostgreSQL and the restricted connector. Run `npm run dev` and use `http://localhost:8787/mcp`. Run `npm run check:architecture`, `npm run typecheck` and `npm run test:pure`. Verify the isolated test target with `npm run db:verify-test` before `npm run test:db`.

## What I Tested

I used the regular Chat tab in Claude Desktop and the custom connector in ChatGPT. Both showed Faisal Traders as the active company. These are staging screenshots from December 18, 2026.

| Client | Morning operations | Inventory | Purchasing |
| --- | --- | --- | --- |
| Claude Desktop | [Dashboard](claude.png) | [Stock](claude-inventory.png) | [Reorder](claude-purchase.png) |
| ChatGPT | [Dashboard](chatgpt.png) | [Stock](chatgpt-inventory.png) | [Reorder](chatgpt-purchase.png) |

| What I asked | Expected tool and screen | Claude Desktop | ChatGPT |
| --- | --- | --- | --- |
| What needs attention today? | `get_dashboard_summary` · dashboard | 1 shortage, 27 overdue, PKR 30,000 left | Same figures |
| How much cooking oil is available? | `list_stock` · inventory | 11 matches, FT-001 had 480 bottles or 40 cartons | Same count and conversion |
| What should I reorder? | `open_purchasing_workspace` · purchasing | 22 suggestions, FT-350 needed 48 bottles | Same, including 12 for FT-011 after inbound stock |
| What arrived on FT-partial? | `list_or_get_purchase_orders` · order detail | 24 bottles accepted, 24 outstanding | Same, PKR 2,000 spent and 2,000 committed |
| Did saving FT-289 spend anything? | Order lookup · draft detail | Found the PKR 66 draft by its product | Confirmed zero committed and zero spent |
| How much is in batch L-4? | `list_stock` · stock detail | 50 bags of FT-006 | 50 bags |
| Can Faisal open Decoy’s PO-OTHER? | Order lookup · text error | Not found | Not found |
| What did Decoy order for DECOY-001? | Stock and order lookups · order detail | No Decoy run recorded | 78 bottles available, 72 on order for PKR 10,380 on the earlier build |

Claude initially had the bottle count but could not confirm the carton size from the tool text. I added pack sizes, batches and receipt details to the text and repeated the checks. ChatGPT initially missed an upcoming expiry in a general search. With the 30-day filter on December 19, it found FT-B1 expiring January 5, 2027.

The [34-case evaluation bank](evals/prompts.json) lists expected tools, screens and roles. The results above cover owner checks. The formal 25-prompt comparison across claude.ai, Claude Desktop and ChatGPT is still open. I have no separate browser run recorded. The automated release run reported 133 unit tests and 28 isolated database tests passing, including the five warehouse scenarios. Client trials are tracked in [CLIENT.md](CLIENT.md).

## What I Would Sell First

I'd start with a 30-day pilot at one warehouse with up to five users. We'd check whether staff can promise the right quantity before the truck leaves. If the owner wants to continue, the one-time implementation fee covers the full catalog, all seven users and training. Monthly support starts after handover.

I set separate prices for Pakistan and international clients.

| Service | Pakistan (PKR) | International (USD) |
| --- | ---: | ---: |
| 30-day pilot | 45,000 | $499 |
| Full implementation, one time | 200,000 | $2,500 |
| Monthly maintenance and support | 30,000 | $299 |
| Pilot and implementation | 245,000 | $2,999 |
| Pilot, implementation and 12 months of support | 605,000 | $6,587 |

For Faisal Traders, I'd allow PKR 2,000 a month for Cloudflare, 3,000 for Neon and 15,000 for six support hours. The remaining 10,000 covers maintenance, unexpected work and margin. I'd check those estimates during the pilot and track avoided trips and shortages because time savings alone won't cover the fee.

## Three-Minute Demo

| Time | What I would show |
| --- | --- |
| 0:00–0:30 | Ask for the morning dashboard. Pick the one shortage out of 350 products. |
| 0:30–1:10 | Open FT-350 and explain why 12 bottles are missing. Compare FT-001 and show how 480 bottles become 40 cartons. |
| 1:10–1:55 | Open purchasing. Show how 12 missing plus a minimum of 36 gives a suggestion of 48. Compare FT-011, which already has 24 inbound. |
| 1:55–2:35 | Open FT-partial. Show what arrived and how the PKR 4,000 order splits between spending and commitments. |
| 2:35–3:00 | Try PO-OTHER as Faisal Traders. Show the refusal and explain why the company check matters. |

**Demo video** — recording pending (up to three minutes).

**Project defence** — recording pending (up to ten minutes). I'll trace a stock lookup from chat to PostgreSQL, explain the company boundary and show the carton conversion fix.

## Reflection

- I learned why the stock on the shelf and the stock I can promise a customer can be different.
- The hardest part was getting the same answer in both chats. I had to check what the model could read as well as what the widget showed.
- Next I want to learn how to set reorder levels when suppliers are late and demand changes from week to week.
