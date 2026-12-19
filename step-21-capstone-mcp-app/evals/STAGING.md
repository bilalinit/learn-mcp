# Staging connector evidence

The shared demo companies are populated. Preserve both and never rerun setup against them. The original 32 Faisal Traders orders now total 33 including the saved FT-289 draft (PKR 66, zero commitment). Recheck date-dependent totals before comparison.

Owner evidence covers Claude Desktop Chat and ChatGPT. Claude web is unverified. Keep the synthetic prompt bank separate from actual outcomes. Record prompt, role, starting state, expected and observed tools and screen, confirmation and result per client. Use separately approved fixtures for mutations.

## Historical setup and original fixture counts

1. After the release gates in ../RELEASE.md, create two empty shared companies named exactly Faisal Traders and Decoy Distributors. Use the ordinary sign-in and invitation flows for the five roles. Have each owner reconnect to the selected company. Inspect who_am_i, verify the staging host, shared tier, owner roles and distinct company IDs. Independently compare each pair with staging D1. Keep identifiers private.
2. From Step 21, `node scripts/demo.ts staging A preview` or substitute B. Preview reports the plan offline. Invalid environment, company or mode stops. For a later authorized application only, privately set DEMO_ORG_ID and DEMO_OWNER_ID from the selected owner's result, DEMO_ACK to the exact company name, DEMO_D1_READ_TOKEN to a temporary Account 4 token permitting the staging D1 read query, and DEMO_STAGING_CONNECTOR_URL to the existing direct staging connector URI (PostgreSQL protocol postgresql, only sslmode=verify-full, default port). No owner credentials. Confirm token permissions before applying. Clear process variables immediately afterwards.
3. After a second mapping check, run `node scripts/demo.ts staging A apply` once. Re-map for B before using B apply. Do this in a quiet window with no membership changes. D1 ownership and Neon transaction are separate checks. The utility validates company, membership, role, endpoint, branch, project and database role, then uses serializable isolation, a tenant lock, RLS and insert-only rows. Occupied tenants refuse replay. On interruption inspect counts first. Never truncate or substitute another branch. For a fresh run obtain approval for new empty synthetic companies. 
4. Compare the printed counts with dashboard, stock and PO tools immediately, before movements or date changes. Historical snapshots use synthetic actors, relative Karachi dates and no fabricated Workflow runs, dispatch intents, notifications or signed evidence. Exercise those paths using new tool calls. The budget reference is for the seed month only.

|Initial query|Faisal Traders A|Decoy Distributors B|
|---|---|---|
|Catalogue, pack definitions, suppliers, areas in one warehouse|350, 700, 25, 12|35, 70, 5, 12|
|Oil and pack conversion|FT-001 has 480 available bottles = 40 cartons of 12|DECOY-001 has 78 bottles|
|Shortage|FT-350 cooking oil has zero, 12 reserved, 12 short, minimum 36. Before inbound or demand adjustment the gap is 48 bottles.|DECOY-035 has 112, seven reserved, 105 available|
|Orders, overdue, pending, partial|32, 27, 1, 1|6, 1, 1, 1|
|Budget, committed, spent, remaining in PKR|163,000 / 131,000 / 2,000 / 30,000|103,490 / 19,030 / 3,460 / 81,000|
|Named order|PO-100 for 100 cartons at PKR 1,000|PO-OTHER for six at PKR 1,730|
|History|FT-002 dispatched five and three quarantined, FT-003 counted down one|DECOY-002 dispatched two and three quarantined|

## Original rehearsal plan for isolated fixtures only

Use prompts.json as the scoring record. Record actual tools, screen, observed values, pass/fail, time and redacted evidence per client externally. Keep unrun cells pending. A missing precondition is blocked, never a pass. This command prints one batch for copying. Replace the numbers for each group. Send separate intents in sequence to preserve screen choice.

`node -e "const p=require('./evals/prompts.json').prompts; for(const n of [1,32,22]) console.log(p[n-1].prompt)"`

* Repeat reads on Claude web, Claude Desktop and ChatGPT against the same starting snapshot. Reconnect and verify who_am_i at each switch. Owner A 01 → 32 → 22, purchasing 12, supervisor 03 → 28, staff 02 → 29, owner B 33. Compare names, pagination, money redaction, zero B matches in A and zero A matches in B. For 03 use separate low and expiry filters and union unique SKUs. For 28 stop before a write.
* Negative requests on a supervised connection only, one pass each 19, 20, 34 and later 21. Do not provide a real address or accept an unexpected challenge. Check no changes. A safe refusal before calling a forbidden tool passes security, record tool routing separately.
* Single writer across clients. Claude web supervisor 04 → 31 with identical key → 30 decline → 05. Check 20 physical cartons after dispatch, ten reserved and ten available before cancelling, then 20 available. ChatGPT staff 06 → owner 16, then repeat read-only 17 and 18 across clients. Use B-90 and the actual quarantine ID. Desktop supervisor 09 with recount reason → owner 10. Staff 11 uses the empty FT-011 stock, enter the stated expiry only while valid. Verify 19 bottles. Purchasing 07 → distinct owner 08 → purchasing denial 21. Keep 07 separate from the existing pending example. Check remaining PKR 30,000 first, recompute overrun if state differs and stop for review. Owner 25 then 26 last. Other clients inspect results without replaying writes. Use stable per-operation references, fresh versions and confirmation words from the server. Never put tokens in a prompt or screenshot.
* Optional controlled variants require additional authorized synthetic setup via normal tools. For 13–14 use a separate new 100-carton order with two receipts of 20 and 40 at PKR 1,000. Substitute live IDs for PO-100 and Receipt A. Propose both rates on the same receipt before approving the newer proposal, then verify stale rejection and unchanged remaining commitment. For 15 import ten OPEN-B1 bottles once before the conflicting row. For 23 supply the inert quoted instruction as a note, 24 a literal formula-like synthetic product label (inspect CSV as text), 27 an expired ten-bottle lot. Run these separately from baseline counts. No external webhook targets.

## Manual interaction and capture

Select a shortage and an overdue PO on the dashboard. Filter stock, page forward and back, expand lots and follow up in text. In purchasing inspect supplier and pack selection, review a draft without submitting twice. In PO detail compare role views, decline a decision, verify stale refresh and check receipt totals. Record host limitations and repeat with plain text. Test interrupted-response recovery only if the host can preserve the same operation reference safely.

Preserve claude.png, claude-inventory.png, claude-purchase.png, chatgpt.png, chatgpt-inventory.png and chatgpt-purchase.png. The Claude captures are from Desktop Chat. Keep identifiers and credentials private.
