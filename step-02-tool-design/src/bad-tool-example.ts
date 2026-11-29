import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

/**
 * Deliberately badly-designed notes tool for Step 02 before/after comparison.
 *
 * NOT imported or registered in src/index.ts so it is never exposed on /mcp.
 * Anti-patterns demonstrated here:
 * 1. Vague name (`handle_notes`) and missing/useless description (`"Manage notes."`).
 * 2. Combines read, create, and delete in one overloaded tool (fails Anthropic
 *    Directory read/write separation criteria and breaks host auto-permissions).
 * 3. Loose schema with no `.describe()`, no length limits, no enum, and `z.any()`.
 * 4. Missing `annotations` (`title`, `readOnlyHint`, `destructiveHint`) and `outputSchema`.
 * 5. Returns bare `"ok"` on create with no ID and throws opaque exceptions on missing items.
 */
export function registerBadNotesTool(server: McpServer): void {
  server.registerTool(
    "handle_notes",
    {
      description: "Manage notes.",
      inputSchema: z.object({
        action: z.string(),
        id: z.string().optional(),
        // Intentional z.any() to demonstrate an unconstrained input schema anti-pattern (never used on live /mcp).
        data: z.any().optional(),
      }),
    },
    async ({ action, id, data }) => {
      if (action === "list") {
        const list = await env.NOTES.list();
        return {
          content: [{ type: "text", text: JSON.stringify(list.keys) }],
        };
      }

      if (action === "get") {
        const value = await env.NOTES.get(id ?? "");
        if (!value) {
          // Anti-pattern: throws an opaque runtime error instead of returning isError: true with a recovery hint.
          throw new Error("Not found");
        }
        return { content: [{ type: "text", text: value }] };
      }

      if (action === "create") {
        // Anti-pattern: Date.now() keys have no namespace prefix and collide under concurrent requests.
        const key = String(Date.now());
        await env.NOTES.put(key, JSON.stringify(data));
        // Anti-pattern: returns bare "ok" without the created note ID so follow-up calls cannot reference it.
        return { content: [{ type: "text", text: "ok" }] };
      }

      if (action === "delete") {
        await env.NOTES.delete(id ?? "");
        return { content: [{ type: "text", text: "done" }] };
      }

      throw new Error("Bad action");
    }
  );
}
