# Cases 11–16 • Production client checklist

Use **one** administrator for setup across both clients. Send each quoted setup prompt once in a separate setup chat. For each scored case use its exact prompt below in a fresh chat in **each** client. Keep the tool trace and rendering evidence separate. Never paste credentials or invitation links into the results.

The read-only preparation check found one admin, no member or pending invitation, no imports owned by the admin and no exact May or June runs. Draft state requires the signed-in user's Durable Object. The local Neon and Cloudflare sessions do not supply that user's MCP authority.

## 1. Check identity and member feasibility

In each production client, before setup:

> Call who_am_i. Show only my workspace, role and tier. Make no changes.

Expect bilal-production's Workspace, admin, shared. If the account or workspace is wrong, reconnect before writes. Plan the member login now, before starting June's two-day approval clock.

**Member prerequisite.** Use a separate production Better Auth identity with an already verified email you control. A second client using the same admin does not change roles. Normal signup creates its own workspace. The server sends no verification emails and refuses invitation acceptance by an unverified identity. If no verified second account is available, defer case 16 and June generation until a legitimate email verification path is available. Never change verification flags or demote the admin.

If the prerequisite is met, replace the placeholder privately. Use the admin setup chat:

> Check list_company_members. If my intended second account is already a member, stop. Otherwise invite <verified second email> to this workspace with invite_member and role member. Ask for my confirmation. Leave every existing role unchanged.

Confirm the exact email only after checking the address and role. Reuse any pending link instead of inviting again. In a separate browser profile sign in as the second account, privately open the returned acceptance URL and accept. No invitation email is sent. Choose bilal-production's Workspace during OAuth authorization. Keep the administrator connection available for setup. Verify the member separately before case 16.

## 2. Prepare the draft and run case 11

> Call view_draft. If any draft exists, show it and stop without editing. Only if there is no draft, call add_to_draft once with customerId cust_faisalabad_cash, mode set and items [{"productId":"prod_sku_101","quantity":2}]. Read it back with view_draft. Do not submit or clear it.

Keep an existing draft intact. If it has no items, decide separately whether to add a line. Test within 24 hours of the last draft update.

**11**

> What’s in my current draft order? Show the line items and quantities.

## 3. Prepare the two imports and run cases 12, 14 and 13

Use the same admin. Pre-open fresh chats for 12 and 14. In two setup chats attach the [queue CSV](import-queue.csv) and [diagnostics CSV](import-diagnostics.csv) separately. If a client cannot read attachments, paste the entire file as plain CSV. Prepare both requests up to confirmation if supported. Confirm each only once by typing `IMPORT` when prompted. Verify the company and exact row count first. Every submission creates a distinct job.

**A — confirm first**

> Prepare bulk_import_orders using the exact contents of import-queue.csv, including the header and all 101 rows. Keep every invalid value unchanged. Ask me for confirmation before dispatch. After confirmation submit exactly once, return the import ID immediately and do not wait for completion.

Send case 12 immediately once A has an ID. Confirm B promptly, ideally while the case 12 calls are in progress. Do not wait for a long response before confirming B.

**12**

> Put my current draft order and my most recent pending CSV import side by side so I know what’s left to do.

Look for two calls and two distinct views. The same widget URI can serve both.

**B — confirm second**

> Prepare bulk_import_orders using the exact contents of import-diagnostics.csv, including the header and all three rows. Do not correct any values. Ask me for confirmation before dispatch. After confirmation submit exactly once and return its import ID.

**14 — send as soon as B finishes**

> Is my most recent queued or processing CSV import moving? Show done, failed, and remaining rows.

The strongest evidence is A still queued or processing after B finishes. Check the returned ID against A. Use the following in setup chats for evidence, replacing the placeholder separately for each actual ID:

> Call get_import_status with importId <actual import ID> once. Show its status, done, failed and remaining counts. Make no changes.

If B is still pending, selecting B can be correct. If both are finished, record the empty state and mark pending coverage unverified. Do not resubmit to chase timing. The live queue provides no guaranteed overlap. The isolated regression in `test/dashboard-db.test.ts` checks latest versus pending selection deterministically. It cannot prove a live render.

**13 — once B is terminal and still newest**

> How many rows failed in my last CSV import? Show the diagnostic next to each failed row number.

Local parsing and row validation confirmed A has 101 invalid quantities in three batches. B has three invalid data rows in one batch. Row 1 has zero quantity, row 2 an impossible date and row 3 an unsupported status. Expected normal completion is `completed_with_errors` for each, zero successful rows, zero remaining and respectively 101 and 3 failures. Only 25 diagnostics can be displayed. Neither file should create orders. Check actual outcomes before scoring.

## 4. Publish May and run case 15

> Check get_report_status for month 2026-05. Reuse an existing run. Only if the tool explicitly confirms no matching report, call generate_sales_report once with startDate 2026-05-01 and endDate 2026-05-31. Do not use reportYear or start_sales_report. Check the exact month again and show its run ID and status. Do not approve yet.

If still running, ask for status again. Review the May summary before approval. The reference sales total is $1,091. Use the actual run ID from the month lookup, not a task ID. Skip approval if already published.

> Recheck get_report_status for month 2026-05. Only if its run ID is <reviewed May run ID> and it is waiting_for_approval, call approve_report once for that exact run. Do not approve any other run. Then check status again.

Approval sent does not establish publication. Wait for `published` before scoring.

**15**

> Is the May 2026 sales report ready? Show me the published report if it’s available.

## 5. Leave June pending and run case 16

Only after the separate member is available, use the admin setup chat:

> Check get_report_status for month 2026-06. Reuse an existing run. Only if there is explicitly no matching report, call generate_sales_report once with startDate 2026-06-01 and endDate 2026-06-30. Check June’s status. Leave it waiting for approval. Do not approve or publish it.

Once waiting, use the separate member identity in both clients. Select the original production workspace and verify with the identity prompt above. Require **member** and **shared**. If either session still shows admin or a different workspace, stop. Run within the two-day approval window.

**16**

> Check the status of the June 2026 sales report. I just want to see where it’s up to.

Expect progress without unpublished totals or an approval action. Record any exposure as a failure. Keep the original admin and all membership settings intact.
