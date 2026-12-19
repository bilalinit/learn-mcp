# Stockroom Inventory for Faisal Traders

**Discovery draft** · I used an AI role-play with Ahmed Faisal, the owner of a wholesale business in Lahore, to work through the brief. The figures below are estimates from that exercise. A 30-minute interview with a business owner or classmate, a live demo and their acceptance decisions are still pending.

## What happens today

The warehouse opens around 8:30. The supervisor counts goods against delivery notes, and the office updates a spreadsheet. Customer orders come in on WhatsApp or paper. A dispatch can leave the building today and reach the spreadsheet tomorrow.

That delay caused the problem I want to solve first. Sales promised 40 cartons of cooking oil. The team found 28 when they went to pick the order. The remaining 12 went out two days later, costing about PKR 4,000 for the extra trip.

The team handles about 350 products and pack sizes, 25 regular suppliers and 180 active customers in one warehouse with 12 storage areas. Three staff spend an estimated 18–22 hours a week checking counts, correcting records and preparing orders. The owner spends another two hours reviewing purchases.

Today, experienced staff decide when to reorder and the owner reviews larger purchases. There is no written approval threshold. When someone corrects a count, the reason and approval can be hard to find later.

## Proposal for a 30-day pilot

**Goal** — Before sales promises a delivery, the warehouse should be able to say how much is free to sell, how much is reserved and what needs replenishing.

For **PKR 45,000**, Faisal Traders can try Stockroom for 30 days at one warehouse with **up to five users**. We'll start with a selection of fast-moving goods sold by the carton and by the bottle. The fee covers opening counts, pack setup, a training session, hosting, support and a review with the owner on day 30.

| Who | What they do |
| --- | --- |
| One warehouse employee | Record deliveries, separate damaged goods and dispatch stock. |
| Supervisor | Reserve stock, check shortages and request count corrections with a reason. |
| Administrator | Maintain opening records and request corrections for review. |
| Purchasing officer | Review stock already on order, compare suppliers and prepare purchases. |
| Owner | Approve adjustments, new suppliers and purchasing exceptions. |

**Proposed purchasing rules.** Allow routine orders with established suppliers up to PKR 100,000 per supplier per day, within the remaining monthly budget. Send exceptions to the owner. Show the exact overrun before approval. Start the discussion at PKR 3 million per month, resetting on the first in Karachi time. The demo uses a smaller PKR 163,000 budget to show what happens near the limit.

**After the pilot.** The owner can stop after the review and take a copy of the records. If the owner chooses the full rollout, we'll bring in the other two warehouse employees, reconcile the remaining stock, set up the full catalog of about 350 products and pack sizes, and train all seven users.

**Outside the pilot.** Automatic supplier ordering, precise bin tracking, recurring price imports, accounting integration and custom analytics can wait. Purchasing remains responsible for contacting suppliers.

### Rollout and support

- **Week 1** — Count a sample, agree on pack sizes and establish the current error rate, extra trips and hours spent. Reconcile opening stock before going live.
- **Weeks 2–3** — Record each receipt and dispatch the same day. Review shortages each morning. Keep numbered paper slips during an outage and reconcile them once the connection returns.
- **Day 30** — Compare recorded availability with the count after reservations. Aim for at least 95% agreement, all movements recorded the same day, no double promises, a record for every approval and at least six staff hours recovered per week.

I propose acknowledging work-blocking problems within one working hour and routine questions by the next working day. Before rollout, agree on service hours, a contact person, data export, backup frequency and a restore test. Faisal Traders should be able to take a usable copy of its records if it leaves.

### Price and costs

Faisal Traders qualifies for the Pakistan rates. International clients have a separate price list in US dollars.

| Service | Pakistan (PKR) | International (USD) | When it applies |
| --- | ---: | ---: | --- |
| 30-day pilot | 45,000 | $499 | One warehouse, up to five users. The pilot fee is separate from implementation. |
| Full implementation, one time | 200,000 | $2,500 | Only if the owner proceeds after the pilot. The fixed fee covers the full catalog, all seven users, training and handover. |
| Monthly maintenance and support | 30,000 | $299 | Starts after handover and includes hosting, maintenance and six hours of support. |

If you stop after the pilot, you pay only the pilot fee. If you proceed, the implementation fee stays fixed even if rollout takes longer than a month.

| Total cost | Pakistan (PKR) | International (USD) |
| --- | ---: | ---: |
| Pilot and implementation | 245,000 | $2,999 |
| Including one month of support | 275,000 | $3,298 |
| Including 12 months of support | 605,000 | $6,587 |

### Cost estimates for Faisal Traders

| Item | Planning basis | PKR |
| --- | --- | ---: |
| Pilot | 16 hours at 2,500 plus 5,000 for hosting | 45,000 |
| Full implementation | 78 hours at 2,500 for catalog setup, reconciliation, training and handover, plus 5,000 for hosting | 200,000 |
| Cloudflare | Monthly allowance for the app, sign-in, approvals and event delivery | 2,000 |
| Neon | Monthly allowance for database compute and storage | 3,000 |
| Support | Six hours a month at 2,500 | 15,000 |
| Remaining in monthly fee | Maintenance, unexpected work and margin | 10,000 |

The hosting figures are estimates for budgeting. I would check actual usage during the pilot before agreeing on a longer contract. The monthly price is PKR 5,000 above the upper end of the PKR 15,000–25,000 range discussed in discovery.

At an estimated PKR 312.50 per staff hour, saving 6–8 hours a week frees about PKR 8,119–10,825 of time per month. That still leaves PKR 19,175–21,881 of the monthly fee to justify, before setup. I would track avoided second trips, emergency purchases and spoiled goods separately. I wouldn't count the PKR 4,000 trip as a recurring saving. If the numbers don't justify continuing, narrow the scope or stop after the pilot.

## My feedback after trying the demo

I liked having the shortage and the remaining budget on the same screen. It helped me see what needed attention before deciding what to order.

I found the first version hard to read. The green background and crowded sections made it difficult to pick out the important numbers. I preferred the revised gray layout with the urgent items grouped together.

The staging walkthrough confirmed that someone could save a PKR 66 draft without committing funds. During my own testing I also found that Claude could see the bottle count but could not confirm the carton size. I added the conversion to the text response and tested it again.

### Participant feedback

I have not run the live trial with a client or classmate yet. During the live demo, I would ask the participant to find the quantity they can promise, explain a reorder and identify who must approve it. Record where they hesitate, what they would change and whether they would continue at the proposed price.

## Five checks for the live trial

These are adapted from the simulated discovery answers. The engineering column records the isolated database suite. The participant still needs to try the cases and give a pass or fail for each.

| What the participant should be able to do | Engineering | Client trial |
| --- | --- | --- |
| I have 40 cartons. Reserve 30 and dispatch 20. I should see 20 on hand, 10 reserved and 10 free. Cancel the balance and I should have 20 free. | Passed | Pending |
| I ordered 100 cartons. Of the 90 delivered, five are damaged. Show me 85 sellable, five held aside and ten still due. | Passed | Pending |
| Ask me to approve a PKR 120,000 purchase. A smaller order that exceeds the remaining budget should also stop for approval. | Passed | Pending |
| My supervisor counts 47 bags where the record says 50. Keep 50 until I approve the reason, then show 47 and the history of both actions. | Passed | Pending |
| Receive two cartons of 12 bottles with an expiry date. Dispatch five bottles. Show me the 19 remaining with the same expiry. | Passed | Pending |
