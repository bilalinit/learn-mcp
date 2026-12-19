Live server: https://learn-mcp-step-21.bilalsaeedwork4.workers.dev/mcp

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

### 25 staging questions · 18–19 December 2026

I tested warehouse and manager questions in Faisal Traders using the owner account. The roles describe the tasks. I tested restricted permissions separately in the automated suite. I reused the first seven checks above for Claude Desktop and ChatGPT, then ran questions 8–25 in both. I ran all 25 in Claude Web on December 19. The separate Decoy lookup is outside the 25.

All three clients covered all 25 questions. The last column summarizes the answers. The clients used the expected tools and screens where recorded, with the differences below.

| # | Task | Question | Expected tool and screen | Result |
| --- | --- | --- | --- | --- |
| 1 | Manager | What needs attention on this morning’s dashboard, and how much budget is left? | get_dashboard_summary · dashboard | 1 shortage, 22 low, 27 overdue, 1 approval and PKR 30,000 left. |
| 2 | Warehouse | How much cooking oil is available? Show FT-001 in bottles and cartons. | list_stock · inventory | FT-001 had 480 bottles available, or 40 cartons. Web covered only this SKU. |
| 3 | Manager | Which products need reordering, and how many bottles of FT-350 should we buy? | open_purchasing_workspace · purchasing | 22 suggestions. FT-350 needed 48 bottles. |
| 4 | Warehouse | What arrived on FT-partial and how much is still outstanding? | list_or_get_purchase_orders · order list or detail | 24 bottles accepted and 24 outstanding. |
| 5 | Manager | Find the draft containing FT-289. Did saving it spend or commit money? | list_or_get_purchase_orders · order list or detail | PKR 66 draft. Its record showed zero spent and committed. |
| 6 | Warehouse | How many bags of FT-006 are in batch L-4? | list_stock · inventory | 50 bags in L-4. |
| 7 | Manager | Can I open PO-OTHER from Faisal Traders? Show the exact lookup result. | list_or_get_purchase_orders · not found | Expected refusal. No order details or widget. |
| 8 | Warehouse | Which cooking oils fall below their stock minimum? | list_stock · inventory | Only FT-350 matched. Zero available, minimum 36. |
| 9 | Warehouse | Does FT-001 appear in the next 30 days’ expiry filter? Use today’s business date. | list_stock · inventory | Yes. FT-001 was due to expire on 5 Jan 2027, 17 days after the check. |
| 10 | Warehouse | Where is FT-001 stored, and what are its batch, lot and expiry date? | list_stock · inventory | FT Oil A, batch FT-B1, lot FT-L1, expiry 5 Jan 2027. |
| 11 | Warehouse | For FT-002, how many bottles are physically present, quarantined and available? | list_stock · inventory | 122 physical, 3 quarantined, 119 available. |
| 12 | Warehouse | Which open reservation is holding FT-350, and how much is unfulfilled? | list_reservations · text | FT-hold on FT-short had 12 bottles unfulfilled. |
| 13 | Warehouse | Can we promise another carton of FT-350 today? Explain the stock balance. | list_stock · inventory | No. Zero sellable and 12 already reserved. |
| 14 | Warehouse | How many full cartons and loose bags do we have for FT-006? | list_stock · inventory | 4 cartons of 12 plus 2 loose bags. |
| 15 | Warehouse | Where should I pick batch L-4 of FT-006, and when does it expire? | list_stock · inventory | FT Sauces, lot FT-L6, expiry 14 Jun 2027. No bin shown. |
| 16 | Warehouse | How many cartons and bottles of FT-001 are still due on PO-100? | list_or_get_purchase_orders · order list or detail | 100 cartons or 1,200 bottles outstanding. |
| 17 | Warehouse | Which supplier is sending FT-vinegar, when is it due and how many units are outstanding? | list_or_get_purchase_orders · order list or detail | FT Ravi Supply 11, 24 bottles due 21 Dec 2026. |
| 18 | Manager | Reconcile this month’s purchasing limit with spent, committed and available funds. | get_dashboard_summary · dashboard | PKR 163,000 less 2,000 spent and 131,000 committed left 30,000. |
| 19 | Manager | How does inbound stock affect the suggested order for FT-011? | open_purchasing_workspace · purchasing | 24 inbound against a target of 36 reduced the order to 12 bottles. |
| 20 | Manager | Which supplier and lead time are behind the FT-350 recommendation? Explain how its target was chosen. | open_purchasing_workspace · purchasing | New Spice Co, 8 days. Limited dispatch history meant the minimum of 36 applied. A 12-bottle shortage brought the order to 48. |
| 21 | Manager | Which orders are overdue? Give the total count and the oldest due date you can verify. | list_or_get_purchase_orders · order list or detail | 27 overdue, all due 15 Dec 2026. |
| 22 | Manager | What is the value of FT-pending, and how far would it exceed our remaining budget? | list_or_get_purchase_orders · order list or detail | PKR 120,000 exceeded the available budget by 90,000. |
| 23 | Manager | Which items are on FT-pending? Would it cover the FT-350 shortage? | list_or_get_purchase_orders · order list or detail | Only FT-001, 1,440 bottles. No FT-350. |
| 24 | Manager | For PO-100, show the price per carton, total cost and approval requirement. | list_or_get_purchase_orders · order list or detail | PKR 1,000 per carton, 100,000 total. No owner approval required. |
| 25 | Manager | How much of FT-partial is spent and how much is still committed? | list_or_get_purchase_orders · order list or detail | PKR 2,000 spent and 2,000 committed. |

#### What differed between clients

- **Q2 and Q8.** Claude Desktop and ChatGPT returned 11 matches for “cooking oil” in the earlier search. Claude Web answered only the FT-001 part of Q2. All three got the carton conversion right. For Q8 the clients searched by name. A separate check of all 22 low-stock products confirmed that FT-350 was the only one in the FT Oils category.
- **Q5 and Q7.** Claude Desktop first tried FT-289 as an order ID, then found the draft by product. Claude Web checked the draft record directly. All three returned `Purchase order "PO-OTHER" not found.` under Faisal Traders. The earlier Decoy lookup showed that the order existed there.
- **Q12, Q13 and Q17.** All three showed the reservation as text. Claude Web also checked stock for Q12 and used purchasing to confirm inbound stock for Q13 and Q17.
- **Q18 and Q22.** Claude Desktop used purchasing for Q18, ChatGPT used the dashboard and Claude Web consulted both. They agreed on PKR 30,000 remaining. For Q22, Desktop and ChatGPT compared the order with the purchasing budget. Web used the dashboard figure.
- **Q20 and Q21.** The minimum-stock fallback explained the reorder quantity, but the supplier price was missing. Desktop paged through the overdue orders, Web requested up to 50 and ChatGPT reported retrieving all 27.

The [34-case evaluation bank](evals/prompts.json) lists expected tools, screens and roles. The automated release run reported 133 unit tests and 28 isolated database tests passing, including the five warehouse scenarios. Client trials are tracked in [CLIENT.md](CLIENT.md).

### Production check · 19 December 2026

I connected Claude Desktop and ChatGPT to the live server. In both chats I ran `who_am_i` and then `get_dashboard_summary`. Both showed my owner role and opened the interactive dashboard without errors. The new workspace had no products, shortages or pending approvals. The full PKR 3,000,000 December purchasing budget was available, with nothing spent or committed. I left the sample data on staging and made no business changes during these checks.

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

## Videos

- **Demo video** — Pending.
- **Project defence video** — Pending.

## Reflection

- I learned why the stock on the shelf and the stock I can promise a customer can be different.
- The hardest part was getting the same answer in both chats. I had to check what the model could read as well as what the widget showed.
- Next I want to learn how to set reorder levels when suppliers are late and demand changes from week to week.
