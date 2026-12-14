# Stockroom sales assistant • distribution review

Stockroom helps small retailers and distributors inspect sales, compare months, forecast revenue, draft orders, import CSVs and prepare manager-approved reports. The remote MCP server returns accessible text alongside interactive views. This directory draft covers a private staging deployment with Stripe sandbox activation. Public listing and reviewer access remain pending.

## Distribution boundaries

Private integrations expose 32 tools, including company usage and an admin-only test handoff. Public ChatGPT mode exposes 31 tools. It keeps server quotas, neutral usage and reset details while omitting purchase actions, plan branding, prices, the private resource and external payment links. Never submit the private profile for public review. OpenAI's [commerce rules](https://developers.openai.com/plugins/plugin-guidelines) prohibit digital subscription sales through a plugin, including external upsells. Confirm the eligibility of this product and its public profile with the platform before submission.

## Local evidence and outstanding publication work

- [x] Authenticated private discovery, annotations, input descriptions and scopes are checked by test/index.test.ts, test/sales-tools.test.ts and test/step-20.test.ts. Six private HTML resources and restrictive CSP are checked in test/widgets.test.ts.
- [x] Public discovery advertises 31 tools and five widgets. Direct private tool and resource requests are refused in test/step-20.test.ts. A separate public package and client review are still required.
- [x] Local billing UI handoff tests exercise host capabilities and refusal. Payment data entry remains external. Provider delivery is simulated.
- [ ] Publish a connector documentation URL with setup, scope explanations, disconnect, support and deletion steps. Obtain support contact, ownership verification, public privacy and terms URLs and publication approval.
- [ ] Check each annotation title, inline height up to 500 px, no nested scrolling, 44-point targets, host theming and contrast. Review the exact Worker and Checkout origins for the private Claude link allowlist.
- [ ] Prepare directory-sales.png, directory-orders.png and directory-report.png with separate prompts for monthly comparison, order filtering and report progress. Keep public media free of prices, offers and payment links. Include the MCP configuration in the first ChatGPT ZIP and verify reviewer sign-in with isolated short-lived accounts.

## Claude checklist

Follow [submission](https://claude.com/docs/connectors/building/submission) and [review criteria](https://claude.com/docs/connectors/building/review-criteria).

- [ ] Verify publisher identity, domain ownership, public HTTPS endpoint, support and policy URLs.
- [ ] Test OAuth discovery, redirect allowlist, PKCE, refresh, revocation, reconnect and company choice with Claude web and Desktop.
- [ ] Exercise every advertised tool, annotations, rejection paths, injected record text, confirmations, widget and text fallbacks. Check that a removed member immediately loses access.
- [ ] Prepare the name, short description, logo, support contact, example prompts and three to five PNGs at least 1,000 pixels wide. Crop to the app response and supply each prompt separately.
- [ ] Run portal validation and review access before seeking permission to submit.

## ChatGPT checklist

Follow [plugin submission](https://developers.openai.com/plugins/deploy/submission) and the [directory guidelines](https://developers.openai.com/plugins/plugin-guidelines).

- [ ] Verify developer and organization identity, domain, availability regions, OAuth configuration, HTTPS MCP endpoint, CSP and allowed domains.
- [ ] Build the public profile separately. Inspect discovery, direct invocation, resources, errors and rendered content in ChatGPT. Confirm private actions remain unavailable even with modified arguments.
- [ ] Prepare the current plugin ZIP and manifest, icon, category, descriptions, policy links, release notes, accurate commerce declaration, examples, positive and negative tests and a reviewer-accessible walkthrough video. Supply credentials only through secure review fields.
- [ ] Check keyboard focus, screen reader progress labels, narrow layouts, zoom, contrast and light and dark themes. Verify all views have usable text alternatives.
- [ ] Recheck platform rules and obtain explicit publication approval.

## Review fixtures and evidence

Prepare separate member and admin accounts in a synthetic company with example products, orders and policy documents. Include a second isolated company. Provide login instructions, access duration, reset procedure and a contact privately. Verify sign-in without requiring a personal device. Rotate or retire review access after review under separate authorization.

Try “Compare the last two complete sales months” and check contributions against fixture totals. Ask “How many reports can we still run?” and verify company-wide counters. Attempt cross-company report access and expect the same refusal as a missing run. Test member upgrade denial privately. Verify no public commerce path.

The private demonstration shows the exhausted Free report allowance in [Claude](claude-limit.png) and [ChatGPT](chatgpt-limit.png), and active Pro usage after a sandbox upgrade in [Claude](claude.png) and [ChatGPT](chatgpt.png). The [staging notes](NOTES.md) identify the separate companies. Capture separate public-safe directory assets. Remove personal data, tokens, provider references and checkout URLs.

## Privacy policy draft

The service uses verified identity, company membership, role, business records, submitted files, report results and usage counters to operate the requested features and enforce access. Cloudflare runs application services, Neon holds business and subscription data, and Stripe processes private sandbox Checkout. Do not submit payment details in chat. Provider references and event outcomes support reconciliation. The application does not retain full webhook bodies. The host platform processes conversations under its own terms.

Company isolation uses authenticated membership, tenant transactions, forced row security and dedicated routing where applicable. Operational auditing uses pseudonymous identifiers. Restrict access to authorized operators. Settled operation receipts become eligible for cleanup after 93 days. Unresolved receipts remain pending investigation. Failed delivery markers identify a requester, job and batch without storing the CSV. They become eligible for cleanup after 93 days. Disconnecting OAuth does not erase company records. Before launch, approve retention periods for business data, billing evidence, logs and backups. Publish a verified access, correction, export and deletion channel, identify the operator, explain subprocessors and international transfers, and test deletion including backup expiry.

## Terms draft

Use only with authorization from your company. Protect account access, review generated results and obtain the required approvals before operational changes. Forecasts are estimates. Abuse, unauthorized access and attempts to bypass company controls are prohibited. The company shares allowances across clients. Free usage resets at midnight UTC on the first day of each month. Paid usage follows verified subscription periods.

Private demonstration pricing is Free, Pro at USD 19 monthly and Business at USD 49 monthly. All external transactions are sandbox-only. No real subscription is sold. Verified state controls access. Scheduled cancellation retains paid coverage until its effective boundary. Loss of verified paid coverage returns capacity to Free and stops affected jobs at their next check. Returning to Free restores that calendar month’s Free balance. Earlier paid usage stays recorded against its purchased period. Existing paid accounts require administrator assistance for changes. Before any commercial use, approve cancellation channels, refunds, taxes, support, governing terms, liability, effective date and privacy language with qualified counsel.
