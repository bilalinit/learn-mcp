# Step 02: Designing Good Tools - Notes

- **Live MCP URL:** `https://learn-mcp-step-02.ahmedbilalyt20.workers.dev/mcp`
- **Done when:** `learn-mcp-step-02` builds and passes its tests, keeps notes in Cloudflare Workers KV across all four tools (`list_notes`, `get_note`, `create_note`, `delete_note`), includes the bad tool comparison, and works in both Claude and ChatGPT.

## What I Built

A remote MCP server (`learn-mcp-step-02`) for Stockroom customer account notes, stored in Cloudflare Workers KV (`NOTES` binding):

- **`list_notes`**: Lists saved note summaries and can filter by tag or account name.
- **`get_note`**: Reads one full note by its ID.
- **`create_note`**: Saves a new note (account, title, content, and tag) and returns the new note ID so the AI can use it in follow-up calls.
- **`delete_note`**: Deletes a note by ID.
- **Bad vs. good comparison**: `src/bad-tool-example.ts` shows one deliberately messy `handle_notes` tool (kept offline and not deployed), and `TOOL-COMPARISON.md` explains why splitting it into four clear tools works better.

## Key Choices & Takeaways

- **Split into four tools instead of one**: The AI only reads tool names, descriptions, and schemas. Separating read, create, and delete into dedicated tools helped Claude and ChatGPT pick the right tool on the first try.
- **Annotations and helpful errors**: Read tools are marked read-only while `delete_note` is marked destructive so clients ask before deleting. Missing IDs return a clear message telling the AI to check `list_notes` instead of crashing.
- **Workers KV instead of memory**: Data kept inside server memory can vanish when Cloudflare restarts or switches server copies. Storing notes in KV keeps them available across requests and clients.

## How to Run

Run inside `step-02-tool-design/`:

- Install dependencies: `npm install`
- Check types and run tests: `npm run typecheck` and `npm test`
- Run locally: `npm run dev` (connect MCP Inspector to `http://localhost:8787/mcp`)
- Create KV namespace once (if setting up fresh): `npx wrangler kv namespace create NOTES` (then bind its ID in `wrangler.jsonc`)
- Deploy to Cloudflare Workers: `npm run deploy`

## Testing & Results

- Passed `npm run typecheck` and `npm test` (7/7 tests) before deploying.
- Deployed as `learn-mcp-step-02` alongside Step 01 (keeping Step 01 live).
- Tested in **ChatGPT** (`chatgpt.png`): created notes, listed them, recovered from a missing note ID (`note_missing12345`), and deleted the duplicate note.
- Tested in **Claude** (`claude.png`): verified Claude picked `Get Account Note` (`get_note`) and read the notes saved earlier from ChatGPT.
- **Workflow takeaway**: Running the grade-and-improve check before deploying avoided having to fix and re-deploy multiple times.
