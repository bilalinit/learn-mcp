# Step 00: Readiness Check Notes

- **Fork:** `https://github.com/bilalinit/learn-mcp`
- **Setup:** Free plans only (working in local folder `learn-mcp` with AI coding help, without committing or pushing from the assistant).

## Tool Versions

Checked on this computer in `learn-mcp`:

- **Node.js (`node --version`):** `v24.18.1` (meets the version 24 or newer requirement)
- **npm (`npm --version`):** `11.16.0`
- **Git (`git --version`):** `git version 2.55.0.windows.3`
- **Wrangler (`npx wrangler --version`):** `4.169.0`

## Seven Checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Yes (forked and cloned; finishing diff review, commit, tag `step-00-done`, and push in GitHub Desktop) | Skipped extra reading (already forked and cloned `bilalinit/learn-mcp`; finishing commit, tag, and push in GitHub Desktop) |
| 2. The terminal | Yes | Skipped extra reading (verified all four tool versions and explained why temporary settings do not carry over to a new terminal window) |
| 3. Reading TypeScript | Yes | Skipped extra reading (explained inputs/outputs, decimal input error, `await` on `fetch`, `404` return object, and happy-path `{ ok: true, message: "5 on hand" }`) |
| 4. HTTP, JSON and APIs | Yes | Skipped extra reading (checked `200 OK`, `application/json; charset=utf-8`, `"default_branch": "main"`, `404` for a missing repo, the 5 request/reply parts, and `Authorization: Bearer`) |
| 5. SQL basics | Yes (after refreshing from book) | Read *The AI Agent Factory* sections 19.2 and 19.3 to refresh my memory, then passed (`Karachi Foods \| 500` query plus primary key vs. foreign key) |
| 6. Keeping secrets safe | Yes | Skipped extra reading (checked `.gitignore` lines 11–13 for `.dev.vars`, `wrangler secret put NEON_URL` for live secrets, and rotating leaked keys first) |
| 7. Working with Claude in a Claude project (free-plan local setup) | Yes | Checked free-plan guides (`docs/affordable-agentic-ai.md`, `docs/costs-and-cleanup.md`), reviewed the three skills in `.claude/skills/`, verified permissions, and kept commits/pushes manual in GitHub Desktop |
