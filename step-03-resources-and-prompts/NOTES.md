# Step 03: Resources and Prompts - Notes

- **Live MCP URL:** `https://learn-mcp-step-03.ahmedbilalyt20.workers.dev/mcp`
- **Done when:** `learn-mcp-step-03` builds and passes its tests on its own Cloudflare Worker and `NOTES` KV namespace, keeps all four Step 2 notes tools working, exposes saved notes as `note://{id}` resources with update notifications on changes, offers a working `summarize_notes` prompt with an optional `tag` filter, and is verified across Claude, ChatGPT, and the MCP Inspector.

## What I Built

I copied the clean Step 2 codebase into `step-03-resources-and-prompts/`, renamed the package and Cloudflare Worker to `learn-mcp-step-03`, and bound a separate Workers KV namespace (`NOTES`, ID `0f494a4b07ce4a1b9b1debf6137a1b0d`) so Steps 01 and 02 stay live.

On top of the four Step 2 tools, the server now exposes all three MCP primitives:

- **Tools (kept from Step 2):** `list_notes`, `get_note`, `create_note`, and `delete_note`.
- **Resources (`note://{id}`):** Every saved note appears in `resources/list` (newest first) through a `note://{id}` template and can be read as plain text with `resources/read`. Missing or invalid IDs return a clear "not found" error.
- **Update notifications:** Whenever `create_note` saves a note or `delete_note` removes one, the server sends a `resources/list_changed` notice through the handler so listening apps know to refresh their list.
- **Prompt (`summarize_notes`):** A ready-made starter request with an optional `tag` filter (`follow-up`, `pricing`, `order`, `issue`, or `general`) that tells the AI to check any attached `note://{id}` resources and call `list_notes` and `get_note` to write a clean account summary for managers.

## Key Choices

### Tool, Resource, or Prompt? Feature Audit

Every server feature was checked against who should control it and whether anything should move:

| Feature | Primitive | Controlled By | Why It Fits & Should Anything Move? |
| --- | --- | --- | --- |
| `list_notes` | Tool | AI model | The model needs search filters (`tag`, `account`) and page cursors (`limit`, `cursor`). Resources cannot filter by parameters like that. **Keep as a tool.** |
| `get_note` | Tool | AI model | The model calls this when it finds a note ID on its own during chat and needs the full text, or when a client app does not show a resource picker yet. **Keep alongside `note://{id}`.** |
| `create_note` | Tool | AI model | Saves a new note to KV and sends a list-changed notice. Actions that save or change data belong in tools. **Keep as a tool.** |
| `delete_note` | Tool | AI model | Permanently removes a note from KV and asks the user to confirm before deleting. Side effects never belong in resources or prompts. **Keep as a tool.** |
| `note://{id}` (`account_note`) | Resource template | Host app / user | Gives every note a clean, fixed address (`note://note_...`) so a sales rep can browse notes and attach one directly to a chat. **Keep as a resource.** |
| `summarize_notes` | Prompt | User | Gives managers a one-click starter request with an optional `tag` filter. Kept small here for Step 3; in Step 10, repeatable instructions like this move to **skills over MCP** so the AI can load them automatically across any client. |

### Why Update Notifications Only Reach Open Connections on the Same Handler

When `create_note` saves a note or `delete_note` removes one, the server sends a `resources/list_changed` notice through the active handler. That notice lives only in memory inside that single running Worker copy, so it only reaches apps that already have an open listening stream (`subscriptions/listen`) connected to that same copy. On Cloudflare Workers, separate requests are isolated and can hit different server copies, and apps like Claude do not keep a constant listen stream open anyway. I saw this myself when Claude kept showing an empty resource list until I refreshed the plugin after saving my first notes.

That is fine for Step 3 because whenever an app refreshes and calls `resources/list`, the server reads straight from Workers KV. Shared live state across requests comes later in Steps 11 and 15.

### Why `summarize_notes` Uses an Optional Text `tag`

MCP prompt inputs always arrive as plain text, and chat apps sometimes pass an empty string (`""`) when an optional field is left blank. Treating blank `tag` values as "summarize all notes" keeps the prompt easy to run without filling anything in, while any typed tag is checked against the five allowed categories (`follow-up`, `pricing`, `order`, `issue`, `general`) so typos like `"urgent"` get a clear error message.

## Key Takeaways

- **Who controls the 3 MCP primitives:** The **AI model** chooses **tools** while answering a question; the **host app or user** chooses **resources** to attach as read-only context; and the **user** chooses **prompts** from a menu or slash list to start a task.
- **Prompts today vs. Skills over MCP (Step 10):** MCP prompts are still in the spec, not removed, but few servers rely on them today:
  - **Who picks it:** A **person** has to remember to pick a prompt manually from a menu, whereas **skills** (`skill://` in Step 10) are discovered and chosen by the **AI model** when a task needs them.
  - **When it loads:** A prompt only runs when a user triggers it at the start; a skill loads **on demand** mid-conversation through `resources/read` whenever the model needs those instructions.
  - **Why skills work better across clients:** Chat apps handle prompt menus very inconsistently (some hide them completely), while `skill://` resources work reliably everywhere through standard MCP resource reads and tool instructions.
- **Resources are the foundation for later steps:** Even where chat apps are still catching up on resource pickers, learning resource templates and `resources/read` now prepares directly for interactive MCP Apps widgets (`ui://` in Step 9) and skills over MCP (`skill://` in Step 10).

## How to Run

Run all commands inside `step-03-resources-and-prompts/`:

1. Install packages: `npm install`
2. Check types and run tests: `npm run typecheck` and `npm test`
3. Run locally: `npm run dev` (serves `http://localhost:8787/mcp`)
4. Inspect locally with MCP Inspector: `npx @modelcontextprotocol/inspector` (connect with **Streamable HTTP** to `http://localhost:8787/mcp` to check Tools, Resources, Resource Templates, and Prompts)
5. KV namespace for this step: `NOTES` binding pointing to dedicated namespace `NOTES_STEP_03` (`0f494a4b07ce4a1b9b1debf6137a1b0d`) in `wrangler.jsonc`
6. Deploy to Cloudflare Workers: `npm run deploy`

## Testing & Results

- **Automated checks:**
  - `npm run typecheck`: Passed (`wrangler types && tsc` with zero errors).
  - `npm test`: Passed (12/12 tests covering all Step 2 tools, `note://{id}` resource listing and reading, not-found error handling, `resources/list_changed` notifications on create/delete, `summarize_notes` prompt filtering, and backward compatibility).
- **Live deployment (`learn-mcp-step-03`):**
  - Deployed to `https://learn-mcp-step-03.ahmedbilalyt20.workers.dev/mcp` with dedicated KV namespace `NOTES_STEP_03` (`0f494a4b07ce4a1b9b1debf6137a1b0d`), keeping `learn-mcp-step-01` and `learn-mcp-step-02` live alongside it.
  - Observed live Cloudflare KV behavior: reading by ID (`get_note` and `resources/read`) reflects writes and deletes immediately, while KV's list index (`list_notes` and `resources/list`) takes a few seconds to update after creating or deleting a note.
- **Claude (`claude.png`):**
  - Connected the live server, created notes for Acme Hardware (`pricing`) and Northside Supply (`issue`), and opened `+` -> **Plugins** -> hovered over **`learn-mcp-step-03`** to open the **Add from learn-mcp-step-03** submenu showing **`Summarize Account Notes`** alongside the saved note resources.
  - Attached a `note://{id}` resource card straight into the chat and confirmed Claude read its contents directly without needing to call `get_note`.
- **ChatGPT (`chatgpt.png`):**
  - Connected the live server and confirmed tools work over the same backend (saved both notes and triggered the permanent-deletion confirmation card for `delete_note`).
  - How ChatGPT displays resources and prompts today: ChatGPT had no `+` -> connector submenu for picking MCP resources or prompts, so only tools were usable from its chat UI.
- **MCP Inspector (`inspector-resources.png`, `inspector-prompts.png`):**
  - Connected directly to the live `/mcp` URL to check all tabs.
  - **Resources tab (`inspector-resources.png`):** Showed listed `note://{id}` URIs and the `Stockroom Account Note` template (`note://{id}`), and read note content as `text/plain` via `resources/read`.
  - **Prompts tab (`inspector-prompts.png`):** Listed **`Summarize Account Notes`** (`summarize_notes`) and rendered the full `user` message via `prompts/get`.
