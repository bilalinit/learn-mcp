# Step 04: Adding Authorization with Better Auth and D1

- **Live MCP URL:** `https://learn-mcp-step-04.ahmedbilalyt20.workers.dev/mcp`
- **Project Defence Video:** https://drive.google.com/drive/folders/1RiQmuT36vtDS3ZDvEkHRaTCuMzhYqJVh?usp=sharing

**Done when:** Users must sign in through Claude and ChatGPT to use my deployed Step 4 server, each user can only access their own notes inside their company, admins can list company members while regular members are blocked, and my tests, security check, screenshots, notes, and five-minute defence video are all finished and pushed.

---

## What I Built

I rebuilt the Step 03 notes server as a separate Worker (`learn-mcp-step-04`) behind real OAuth sign-in and company isolation, while keeping Steps 01 to 03 live and untouched:

- **Sign-in & Companies (`learn-mcp-step-04-auth` D1 database):** Uses Better Auth with Cloudflare D1 to handle accounts, sessions, company workspaces, roles (`admin` and `member`), and OAuth approvals. When a new user signs up for the first time, it automatically creates a personal company for them as `admin`.
- **Login & Consent Screens:** Serves clean `/sign-in` (Sign In and Sign Up, with an optional Company Name box), company selection, and `/consent` approval pages, along with the standard `.well-known` discovery endpoints so Claude and ChatGPT know how to connect.
- **Protected `/mcp` Endpoint:** Blocks unauthenticated or invalid requests with a `401` sign-in prompt, reads who the user and company are from the verified sign-in token, and checks the user's current role in D1 on every call.
- **Private Notes & Team Tools:** Keeps notes in a separate Workers KV (`NOTES_STEP_04`) where every note key is scoped to the company and user (`org:<orgId>:user:<userId>:note:<noteId>`). Added `who_am_i` for checking your active account/company/role, and an admin-only `list_company_members` tool that blocks regular members with a `403`-style error.

---

## How to Run

1. **Local dev & tests (`step-04-auth/`):**
   - Run `npm install`, copy `.dev.vars.example` to `.dev.vars`, and fill in `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL=http://localhost:8787`.
   - Apply local D1 migrations (`npx wrangler d1 migrations apply learn-mcp-step-04-auth --local`), then run `npm run typecheck`, `npm test`, or `npm run dev` (testing in MCP Inspector at `http://localhost:8787/mcp`).
2. **Deploy:**
   - Apply remote D1 migrations (`--remote`), set `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL` with `npx wrangler secret put`, and run `npm run deploy`.

---

## Key Choices

- **Keeping login data in D1 and notes in a separate KV:** D1 (`learn-mcp-step-04-auth`) only stores auth records (users, companies, roles, OAuth clients/tokens), while notes stay in a brand-new KV (`NOTES_STEP_04`) so earlier steps keep working safely on their own storage.
- **Trusting the token for identity, and D1 for current role:** Tools never let the user or model pass a `userId` or `orgId` argument. The server takes identity from the signed OAuth token and checks D1 on every request for the caller's live role, so removing or demoting a member blocks them right away without waiting for their token to expire.
- **Improvements I added while reviewing the agent's plan:**
  - Added a read-only `who_am_i` tool so any signed-in user (including regular members who cannot run `list_company_members`) can check which account, company, and role they are using before acting.
  - Caught that two users with the same name would get identical company slugs and fail sign-up in D1, so we added a unique suffix to every generated company slug plus an optional Company Name box at Sign Up.
  - Made missing and cross-user note errors return the exact same "not found" message (so users cannot probe note IDs), kept browser caching turned off on auth and `/mcp` routes, and turned off shared live notifications so one company's note updates never trigger events for another company.
  - Split the codebase out of a single large `index.ts` into clean domain folders (`auth/`, `notes/`, `prompts/`, `resources/`, and one file per tool under `tools/`) so each part is easy to inspect and build Step 05 on.
- **Skipping optional company SSO for now:** I focused on getting the core Better Auth + D1 + Organization setup rock solid before attempting optional Okta/Entra SSO (`@better-auth/sso`). Also noted for later steps that open sign-up works for this demo, while inviting real company teams in Step 05+ will need email verification and dashboard rate limiting. In short, company SSO lets employees sign in with their company login during our consent flow, whereas enterprise-managed authorization lets a company's identity provider issue an approved pass directly so each employee does not have to click consent themselves.

---

## Key Takeaways

- **Both Claude and ChatGPT used CIMD:** When connecting to the live server, both Claude ("Use Claude's published identity") and ChatGPT (`https://chatgpt.com/oauth/client.json`) automatically picked Client ID Metadata Documents (CIMD) from the discovery metadata instead of falling back to Dynamic Client Registration.
- **Your browser holds the login session, not the AI app:** After signing up through Claude's popup, connecting ChatGPT in the same browser skipped `/sign-in` and went straight to the `/consent` screen because my browser still had the Better Auth session cookie, while ChatGPT still had zero access until I clicked Approve.
- **A second-AI review caught real test blind spots:** Asking GLM 5.4 for a read-only review before deploying caught that our audience test was signing with a throwaway key instead of the real server key, and pushed us to test the actual sign-up HTML form flow too.
- **MCP Inspector warning check:** Inspector showed `0 errors, 1 warning` on `list_notes` and `list_company_members` because of how Zod formats nullable `nextCursor` types, which is valid JSON Schema and worked cleanly in both Claude and ChatGPT.

---

## Testing & Results

- **Pre-deploy reviews:** Passed the security review, two Dr. Gilsdorf polish rounds (`7.4` -> `8.9` -> `9.6 / 10`), and read-only second reviews by GLM 5.4 (`7.5 / 10` before fixes -> `8.5 / 10` after clean folder organization, followed by fixing its final 3 low-severity items on error page CSP, one-way layering, and stricter test assertions).
- **Automated tests (`npm run typecheck` and `npm test`):** Typecheck passed with 0 errors and all `9/9` Vitest tests passed (covering `401` rejections, discovery metadata, CIMD safety checks, CSP error pages, full sign-up/consent OAuth flows, duplicate-name signups, `who_am_i`, cross-user and cross-company isolation, `member` `403` blocks, duplicate membership prevention, and live role changes in D1).
- **Live checks & clients:** Verified Steps 01 to 03 stay online (`200 OK`) and Step 04 `/mcp` blocks unauthenticated callers (`401`). Tested end-to-end in **Claude** (`claude.png`, `sign-in.png`, `claude-connected.png`) and **ChatGPT** (`chatgpt.png`, `oauth-consent.png`), seeing the same demo account (`bilal-demo@stockroom.example`) create a Karachi Foods note in Claude and read it back in ChatGPT.
