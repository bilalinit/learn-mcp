# Step 20 manual evaluation fixtures

These are synthetic reference targets. Verify each fixture before scoring in [results.md](results.md). See [cases 11–16](cases-11-16.md). Use the same workspace in each client and a fresh conversation for each prompt. Check identity before setup writes and keep confirmations enabled. Do setup separately from the scored prompts.

## Dashboard reference

Amounts are USD. Sales include pending orders and exclude cancelled orders by default. Q3 has three orders per month. July has $1,058 and 27 units, August $921 and 47, and September $1,223 and 33. Combined revenue is $3,202 on 107 units and nine orders.

| Case | Readiness | Check |
| --- | --- | --- |
| 1 | Pending | April $780.50, May $1,091, June $1,407. Q2 totals $3,278.50 and 102 units. |
| 2 | Pending | January $960, February $1,004.50, March $1,036. Q1 totals $3,000.50 and 87 units. Default USD and January fiscal start. |
| 3 | Pending | March to April fell $255.50. Compare customer and product contributions separately. No cause is known. |
| 4 | Pending | February to May grew $86.50. Change the breakdown in each client and check the follow-up. |
| 5 | Pending | May ranks SKU-101, 105, 106, 110 and 103. The full total spans eight products. |
| 6 | Pending | April ranks SKU-104, 102 and 108. Check the include-cancelled note and follow-up. April has no cancellations. For a separate numerical control, March is $1,228 including cancellations versus $1,036 excluding them. |
| 7 | Pending | May 7 through June 5 inclusive has 11 pending orders. Default pages contain 10 and 1. |
| 8 | Pending | Seven May pending orders. With limit 5, pages contain 5 and 2. |
| 9 | Pending | October through December 2025 each have three qualifying sales by order date, all recorded after the cutoff. No projections are supportable. A positive case requires genuine earlier insertions in a separately authorized historical workspace, or a later cutoff after enough history accrues. A later cutoff is a different test. |
| 10 | Pending | March 2025 has insufficient prior history. No projected amount. |
| 11 | Pending | Prepare the signed-in user's draft. |
| 12 | Pending | Same draft plus a live pending import for that user. |
| 13 | Pending | Complete the small diagnostic CSV as the most recent import. |
| 14 | Pending | Observe the older import while queued or processing after the newer one finishes. |
| 15 | Pending | Publish the exact May monthly run. |
| 16 | Pending | Leave the exact June run awaiting approval. Use a separate member in the same workspace. Progress may be visible, unpublished totals must be absent. |
| 17 | Pending | May crossed $1,000 at $1,048.50. Seven order-created events have later recording times. Final May sales are $1,091. Order dates differ from event recording times. |
| 18 | Pending | Five crossings in reverse recording order correspond to May, March and February 2026, then November and October 2025. |
| 19 | Pending | Ten May sales orders and the returns policy. Require document and line citations. The records do not establish a return exception. |
| 20 | Pending | One April pending order. Delivery, actual return, condition and approval evidence are insufficient. Require citations and an explicit unknown. |

## Client setup

- Check the existing draft first. If empty, use `add_to_draft` with customer `cust_faisalabad_cash`, product `prod_sku_101`, quantity 2 and mode `set`. Leave it unsubmitted. Drafts expire after 24 hours of inactivity. Preserve any existing draft.
- Use the admin's `bulk_import_orders` with the CSV contents unchanged and confirm each import. The optional `import-queue.csv` has 101 invalid quantities in three batches. Start it first. The smaller `import-diagnostics.csv` has three invalid data rows, numbered 1 for quantity, 2 for date and 3 for status. The files deliberately produce no valid orders. Each submission creates a new job. Reuse actual jobs wherever possible. A pending job may finish before inspection. If the required overlap cannot be observed, record that limitation and use an isolated controlled queue test for deterministic coverage. Never pause production consumers or edit statuses.
- Check for existing runs first. Use `generate_sales_report` with inclusive dates 2026-05-01 through 2026-05-31. When waiting, review and approve that run with `approve_report` as admin and verify publication. Generate June 1 through June 30 separately and leave it waiting. Test the member view before the two-day approval timeout. The annual `start_sales_report` cannot substitute for an exact month. Do not demote the admin.
- The two returns documents have seven indexed passages. For a separate retrieval control, ask about sealed case returns and check the citation. Check that unrelated spacecraft insurance questions return no match. A valid policy match alone does not prove a breach.

## Repeat preparation safely

Production seeding stays blocked. Verify identity and branch before any authorized setup.

Use approved synthetic fixtures only. On repeat, skip matching orders and stop on any mismatch. Preserve existing documents and never rewrite timestamps.

The manifest below uses the customer position in ascending synthetic customer ID order, starting at one. Preserve this sequence to reproduce the original order of insertion. Verify actual event ordering independently. The returns policy is the standard synthetic `returns.md` in `src/data/policies.ts` plus the summary below.

```csv
order_id,order_date,status,customer_position,sku,quantity
demo20_20251003,2025-10-03,confirmed,1,SKU-101,10
demo20_20251014,2025-10-14,confirmed,2,SKU-102,10
demo20_20251024,2025-10-24,confirmed,3,SKU-103,5
demo20_20251103,2025-11-03,confirmed,4,SKU-101,10
demo20_20251114,2025-11-14,confirmed,5,SKU-102,10
demo20_20251124,2025-11-24,confirmed,6,SKU-103,5
demo20_20260218,2026-02-18,confirmed,7,SKU-112,1
demo20_20260318,2026-03-18,confirmed,1,SKU-112,2
demo20_20260418,2026-04-18,pending,2,SKU-108,1
demo20_20260501,2026-05-01,pending,3,SKU-101,1
demo20_20260507,2026-05-07,pending,4,SKU-102,1
demo20_20260510,2026-05-10,pending,5,SKU-103,1
demo20_20260515,2026-05-15,pending,6,SKU-104,1
demo20_20260519,2026-05-19,pending,7,SKU-106,3
demo20_20260531,2026-05-31,pending,1,SKU-105,1
demo20_20260605,2026-06-05,pending,2,SKU-107,1
demo20_20260528,2026-05-28,pending,3,SKU-108,1
demo20_20260601,2026-06-01,pending,4,SKU-109,1
demo20_20260602,2026-06-02,pending,5,SKU-110,1
demo20_20260603,2026-06-03,pending,6,SKU-101,1
demo20_20260604,2026-06-04,pending,7,SKU-102,1
```

### returns-summary.md

Our returns policy allows a full credit for unopened, sealed cases returned within 30 days of delivery.

Return rules for opened goods require more than 80% unused weight, return within 14 days and a 15% restocking fee.

Returns policy exceptions: temperature-sensitive goods with a broken tamper seal cannot be returned. Report damaged or leaking canisters with photos within 48 hours for a free replacement.
