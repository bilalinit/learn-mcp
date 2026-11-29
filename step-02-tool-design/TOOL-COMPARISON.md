# Tool Design Comparison: Good vs. Bad Notes Tools

This note compares the four Stockroom account-notes tools registered on `/mcp` ([`src/index.ts`](src/index.ts)) against the unregistered anti-pattern example in [`src/bad-tool-example.ts`](src/bad-tool-example.ts).

## Side-by-Side Comparison

| Dimension | Deliberately Bad Tool (`handle_notes`) | Well-Designed Toolset (`list_notes`, `get_note`, `create_note`, `delete_note`) | Why Models Call the Good Version Accurately |
| --- | --- | --- | --- |
| **Tool granularity & naming** | One vague `handle_notes` tool handles list, get, create, and delete. | Four focused verbs (`list_notes`, `get_note`, `create_note`, `delete_note`), each under 64 chars. | The model picks the exact operation directly from the tool name without guessing an `action` string or risking an accidental write/delete. |
| **Descriptions** | `"Manage notes."` — gives zero signal about parameters, return data, or side effects. | Manpage-style descriptions state what each tool does, what it returns, what it does **not** do, and which sibling tool to use instead—with no prompt-injection imperatives. | Models only read tool names, descriptions, and schemas. Disambiguating `list_notes` (summaries) vs. `get_note` (full content) prevents wrong-tool calls and retry loops. |
| **Input schemas** | Unconstrained `action: z.string()`, optional `id: z.string()`, and `data: z.any()` with no bounds or `.describe()`. | Tight Zod schemas with `z.enum(...)`, regex ID format (`/^note_[a-z0-9]{12}$/`), `.trim().min().max()`, defaults (`limit: 20`, `tag: "general"`), and `.describe()` on every parameter. | Constraints stop invalid calls (blank titles, oversized notes, bad tags, malformed IDs) before hitting KV and teach the model exact formats and defaults. |
| **Outputs & follow-up IDs** | Returns `"ok"` on create (no ID), raw key names on list, and no `outputSchema`. | Declares `outputSchema`, returns typed `structuredContent` plus concise human-readable `content[].text`, includes the generated `note_...` ID on `create_note`, and paginates `list_notes`. | Returning the created ID lets the model inspect or delete the note in the next turn; pagination keeps context usage small; dual `structuredContent` + `text` works across clients. |
| **Annotations & safety** | No `annotations`. Host assumes worst-case side effects and cannot separate read vs. delete permissions. | Sets `title`, `readOnlyHint`, `destructiveHint`, `idempotentHint`, and `openWorldHint` on every tool; separates read (`list_notes`, `get_note`) from write (`create_note`) and destructive (`delete_note`). | Claude and ChatGPT can auto-approve safe read-only lookups (`readOnlyHint: true`) while prompting the user before permanent deletion (`destructiveHint: true`), satisfying Anthropic Directory criteria. |
| **Error handling** | Throws opaque `Error("Not found")` / `Error("Bad action")` exceptions. | Returns `{ isError: true, content: [{ type: "text", text }] }` with concrete next steps (e.g., *"Use list_notes to find valid note IDs"* or *"Omit cursor to start from page 1"*). | Instead of hitting a dead-end error, the model gets a clear recovery instruction and corrects its next tool call automatically. |

## Key Takeaway for Stockroom

For Stockroom's sales reps, tool descriptions and schemas *are* the UI and prompt contract. Splitting read, write, and delete operations into dedicated, tightly typed tools with explicit annotations and actionable `isError: true` hints makes Claude and ChatGPT choose the right tool on the first try while preventing unsafe unconfirmed deletions.

## Concrete Example: Saving and Inspecting a Rep's Note

Suppose a rep asks: *"Save a pricing note for Karachi Foods saying Ali wants the updated price list Friday, then read it back."*

1. **With `handle_notes` (bad design):**
   - The model has to guess `"create"` vs. `"add"` vs. `"new"` for `action: z.string()` and guess the object keys inside `data: z.any()`.
   - Even if the call writes something to KV, the response is `"ok"` — so the model has no note ID to read back, and if it guesses `"get"` with `id: "Karachi Foods"`, the server throws `Error("Not found")` instead of telling it how to recover.
2. **With the Stockroom toolset (good design):**
   - `create_note` tells the model the exact required fields (`account`, `title`, `content`, `tag` enum) and returns `note_a1b2c3d4e5f6` in `structuredContent.id` and `content[0].text`.
   - `get_note` uses `note_a1b2c3d4e5f6` directly (auto-approved via `readOnlyHint: true`), and if an invalid or missing ID is ever passed, `isError: true` guides the model straight to `list_notes`.
