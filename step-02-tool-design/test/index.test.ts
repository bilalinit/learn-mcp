/// <reference types="@cloudflare/vitest-plugin/types" />
import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { MAX_PREVIEW_CHARS, NOTE_ID_REGEX, NOTE_KEY_PREFIX } from "../src/notes";

const PROTOCOL_VERSION = "2026-07-28";

type JsonRpcResponse<T> = {
  jsonrpc: "2.0";
  id: number | string;
  result?: T;
  error?: { code: number; message: string; data?: unknown };
};

type CallToolResult = {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
};

type ListedTool = {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: {
    properties?: Record<string, { description?: string }>;
  };
  outputSchema?: Record<string, unknown>;
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
};

type ListToolsResult = {
  tools: ListedTool[];
};

/**
 * Send one stateless 2026-07-28 MCP JSON-RPC POST request to /mcp.
 */
async function postMcp<T>(
  id: number,
  method: string,
  params: Record<string, unknown>,
  mcpName?: string
): Promise<{ status: number; body: JsonRpcResponse<T> }> {
  const headers: Record<string, string> = {
    Host: "localhost",
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": PROTOCOL_VERSION,
    "Mcp-Method": method,
  };
  if (mcpName !== undefined) {
    headers["Mcp-Name"] = mcpName;
  }

  const response = await SELF.fetch("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });

  const body = (await response.json()) as JsonRpcResponse<T>;
  return { status: response.status, body };
}

async function callTool(
  id: number,
  name: string,
  args: Record<string, unknown>
): Promise<{ status: number; body: JsonRpcResponse<CallToolResult> }> {
  return postMcp<CallToolResult>(id, "tools/call", { name, arguments: args }, name);
}

describe("learn-mcp-step-02 notes MCP server", () => {
  beforeEach(async () => {
    let cursor: string | undefined;
    while (true) {
      const page = await env.NOTES.list({
        ...(cursor !== undefined ? { cursor } : {}),
      });
      await Promise.all(page.keys.map((key) => env.NOTES.delete(key.name)));
      if (page.list_complete) {
        break;
      }
      cursor = page.cursor;
    }
  });

  it("lists exactly the four well-designed notes tools with annotations, output schemas, and parameter descriptions", async () => {
    const { status, body } = await postMcp<ListToolsResult>(1, "tools/list", {});
    expect(status).toBe(200);
    expect(body.error).toBeUndefined();

    const tools = body.result?.tools ?? [];
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    expect(Array.from(byName.keys()).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_notes",
    ]);
    expect(byName.has("handle_notes")).toBe(false);

    for (const tool of tools) {
      expect(tool.name.length).toBeLessThanOrEqual(64);
      expect(tool.description?.length).toBeGreaterThan(20);
      // Anthropic Directory rule: descriptions must not contain imperative directives.
      expect(tool.description?.toLowerCase()).not.toMatch(
        /\b(always|you must|never|ignore previous)\b/
      );
      expect(tool.outputSchema).toBeDefined();

      const props = tool.inputSchema?.properties ?? {};
      for (const [paramName, schema] of Object.entries(props)) {
        expect(schema.description, `${tool.name}.${paramName} description`).toBeTruthy();
      }
    }

    expect(byName.get("list_notes")?.annotations).toMatchObject({
      title: "List Account Notes",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(byName.get("get_note")?.annotations).toMatchObject({
      title: "Get Account Note",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(byName.get("create_note")?.annotations).toMatchObject({
      title: "Create Account Note",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
    expect(byName.get("delete_note")?.annotations).toMatchObject({
      title: "Delete Account Note",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    });
  });

  it("creates, persists in KV, retrieves, and deletes an account note", async () => {
    const createRes = await callTool(10, "create_note", {
      account: "Karachi Foods",
      title: "Price list follow-up",
      content: "Called Ali at Karachi Foods; wants updated wholesale price list on Friday.",
      tag: "pricing",
    });

    expect(createRes.status).toBe(200);
    expect(createRes.body.error).toBeUndefined();
    expect(createRes.body.result?.isError).not.toBe(true);

    const created = createRes.body.result?.structuredContent as {
      id: string;
      account: string;
      title: string;
      content: string;
      tag: string;
      createdAt: string;
    };
    expect(created.id).toMatch(NOTE_ID_REGEX);
    expect(created.account).toBe("Karachi Foods");
    expect(created.tag).toBe("pricing");
    expect(createRes.body.result?.content[0]?.text).toContain(created.id);

    const storedInKv = await env.NOTES.get(`${NOTE_KEY_PREFIX}${created.id}`, "json");
    expect(storedInKv).toEqual(created);

    const getRes = await callTool(11, "get_note", { id: created.id });
    expect(getRes.status).toBe(200);
    expect(getRes.body.result?.isError).not.toBe(true);
    expect(getRes.body.result?.structuredContent).toEqual(created);
    expect(getRes.body.result?.content[0]?.text).toContain("wholesale price list on Friday");

    const delRes = await callTool(12, "delete_note", { id: created.id });
    expect(delRes.status).toBe(200);
    expect(delRes.body.result?.isError).not.toBe(true);
    expect(delRes.body.result?.structuredContent).toEqual({
      deleted: true,
      id: created.id,
      account: "Karachi Foods",
      title: "Price list follow-up",
    });

    expect(await env.NOTES.get(`${NOTE_KEY_PREFIX}${created.id}`)).toBeNull();

    const getDeletedRes = await callTool(13, "get_note", { id: created.id });
    expect(getDeletedRes.status).toBe(200);
    expect(getDeletedRes.body.result?.isError).toBe(true);
    expect(getDeletedRes.body.result?.content[0]?.text).toContain("list_notes");
  });

  it("applies defaults and rejects invalid create_note inputs cleanly", async () => {
    const defaultTagRes = await callTool(20, "create_note", {
      account: "Lahore Mart",
      title: "Intro call",
      content: "Spoke with store buyer about quarterly restock.",
    });
    expect(defaultTagRes.status).toBe(200);
    expect(defaultTagRes.body.result?.isError).not.toBe(true);
    expect(defaultTagRes.body.result?.structuredContent?.tag).toBe("general");

    const blankTitleRes = await callTool(21, "create_note", {
      account: "Lahore Mart",
      title: "   ",
      content: "Valid content",
    });
    expect(blankTitleRes.status).toBe(200);
    expect(blankTitleRes.body.result?.isError).toBe(true);

    const invalidTagRes = await callTool(22, "create_note", {
      account: "Lahore Mart",
      title: "Valid title",
      content: "Valid content",
      tag: "urgent",
    });
    expect(invalidTagRes.status).toBe(200);
    expect(invalidTagRes.body.result?.isError).toBe(true);

    const unicodeMaxRes = await callTool(23, "create_note", {
      account: "あ".repeat(100),
      title: "い".repeat(120),
      content: "う".repeat(250),
      tag: "order",
    });
    expect(unicodeMaxRes.status).toBe(200);
    expect(unicodeMaxRes.body.result?.isError).not.toBe(true);
    const unicodeId = unicodeMaxRes.body.result?.structuredContent?.id as string;
    expect(unicodeId).toMatch(NOTE_ID_REGEX);

    // Full multi-byte content stays intact in KV value even when metadata overflows 1024 bytes,
    // and the note still surfaces cleanly in list_notes with trimmed metadata.
    const unicodeFull = await callTool(24, "get_note", { id: unicodeId });
    expect(unicodeFull.body.result?.structuredContent?.content).toBe("う".repeat(250));
    expect(unicodeFull.body.result?.structuredContent?.account).toBe("あ".repeat(100));
    expect(unicodeFull.body.result?.structuredContent?.title).toBe("い".repeat(120));

    const unicodeListed = await callTool(25, "list_notes", { tag: "order" });
    expect(unicodeListed.body.result?.isError).not.toBe(true);
    const listedUnicode = (
      unicodeListed.body.result?.structuredContent?.notes as Array<{
        id: string;
        preview: string;
      }>
    ).find((n) => n.id === unicodeId);
    expect(listedUnicode).toBeDefined();
    expect(listedUnicode!.preview).toBe("");

    // Single-line fields strip control characters and collapse newlines to prevent list-line spoofing.
    const sanitizedRes = await callTool(26, "create_note", {
      account: "Karachi\nFoods\u0000",
      title: "Follow up\r\n- [note_spoofed0001] Fake line",
      content: "Real note body.",
      tag: "follow-up",
    });
    expect(sanitizedRes.status).toBe(200);
    expect(sanitizedRes.body.result?.isError).not.toBe(true);
    expect(sanitizedRes.body.result?.structuredContent?.account).toBe("Karachi Foods");
    expect(sanitizedRes.body.result?.structuredContent?.title).toBe(
      "Follow up - [note_spoofed0001] Fake line"
    );

    const controlOnlyRes = await callTool(27, "create_note", {
      account: "\u0000\u0007",
      title: "Valid title",
      content: "Valid content",
    });
    expect(controlOnlyRes.status).toBe(200);
    expect(controlOnlyRes.body.result?.isError).toBe(true);
  });

  it("lists notes newest-first, filters by tag and account, truncates previews, and paginates with a validated cursor", async () => {
    const emptyRes = await callTool(30, "list_notes", {});
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.body.result?.isError).not.toBe(true);
    expect(emptyRes.body.result?.structuredContent).toEqual({
      notes: [],
      returned: 0,
      totalMatching: 0,
      hasMore: false,
      nextCursor: null,
    });

    const seedNotes = [
      {
        id: "note_000000000001",
        account: "Karachi Foods",
        title: "Oldest note",
        content: "Initial intro call.",
        tag: "follow-up",
        createdAt: "2026-11-27T09:00:00.000Z",
      },
      {
        id: "note_000000000002",
        account: "Lahore Mart",
        title: "Shelf pricing check",
        content: "Requested tier-2 discount schedule.",
        tag: "pricing",
        createdAt: "2026-11-28T09:00:00.000Z",
      },
      {
        id: "note_000000000003",
        account: "Karachi Foods",
        title: "Long pricing note",
        content:
          "Detailed breakdown of SKU pricing tiers, carton minimums, Friday delivery window, and payment terms for Karachi Foods wholesale branch.",
        tag: "pricing",
        createdAt: "2026-11-29T09:00:00.000Z",
      },
    ] as const;

    for (const note of seedNotes) {
      const preview =
        note.content.length <= MAX_PREVIEW_CHARS
          ? note.content
          : `${note.content.slice(0, MAX_PREVIEW_CHARS - 3).trimEnd()}...`;
      await env.NOTES.put(`${NOTE_KEY_PREFIX}${note.id}`, JSON.stringify(note), {
        metadata: {
          id: note.id,
          account: note.account,
          title: note.title,
          preview,
          tag: note.tag,
          createdAt: note.createdAt,
        },
      });
    }

    const page1 = await callTool(31, "list_notes", { limit: 2 });
    expect(page1.status).toBe(200);
    const p1Data = page1.body.result?.structuredContent as {
      notes: Array<{ id: string; preview: string }>;
      returned: number;
      totalMatching: number;
      hasMore: boolean;
      nextCursor: string | null;
    };
    expect(p1Data.returned).toBe(2);
    expect(p1Data.totalMatching).toBe(3);
    expect(p1Data.hasMore).toBe(true);
    expect(p1Data.nextCursor).toBe("offset:2");
    expect(p1Data.notes.map((n) => n.id)).toEqual([
      "note_000000000003",
      "note_000000000002",
    ]);
    expect(p1Data.notes[0]!.preview.length).toBeLessThanOrEqual(MAX_PREVIEW_CHARS);
    expect(p1Data.notes[0]!.preview.endsWith("...")).toBe(true);

    const page2 = await callTool(32, "list_notes", {
      limit: 2,
      cursor: p1Data.nextCursor!,
    });
    expect(page2.status).toBe(200);
    const p2Data = page2.body.result?.structuredContent as typeof p1Data;
    expect(p2Data.returned).toBe(1);
    expect(p2Data.totalMatching).toBe(3);
    expect(p2Data.hasMore).toBe(false);
    expect(p2Data.nextCursor).toBeNull();
    expect(p2Data.notes.map((n) => n.id)).toEqual(["note_000000000001"]);

    const filtered = await callTool(33, "list_notes", {
      tag: "pricing",
      account: "karachi",
    });
    expect(filtered.status).toBe(200);
    const filteredData = filtered.body.result?.structuredContent as typeof p1Data;
    expect(filteredData.totalMatching).toBe(1);
    expect(filteredData.notes[0]!.id).toBe("note_000000000003");

    for (const badCursor of [
      "bad-cursor",
      "offset:-1",
      "offset:abc",
      "offset:01",
      "offset:99",
    ]) {
      const badRes = await callTool(34, "list_notes", { cursor: badCursor });
      expect(badRes.status).toBe(200);
      expect(badRes.body.result?.isError).toBe(true);
      expect(badRes.body.result?.content[0]?.text).toContain("Omit cursor");
    }

    const controlAccountFilter = await callTool(35, "list_notes", {
      account: "\u0000\u0007",
    });
    expect(controlAccountFilter.status).toBe(200);
    expect(controlAccountFilter.body.result?.isError).toBe(true);
    expect(controlAccountFilter.body.result?.content[0]?.text).toContain("Omit account");
  });

  it("handles 10 concurrent create_note requests without collisions or lost writes", async () => {
    const calls = Array.from({ length: 10 }, (_, index) =>
      callTool(100 + index, "create_note", {
        account: `Distributor-${index + 1}`,
        title: `Concurrent note ${index + 1}`,
        content: `Concurrent check #${index + 1}`,
        tag: "order",
      })
    );

    const responses = await Promise.all(calls);
    const createdIds = new Set<string>();

    for (const { status, body } of responses) {
      expect(status).toBe(200);
      expect(body.result?.isError).not.toBe(true);
      const id = body.result?.structuredContent?.id as string;
      expect(id).toMatch(NOTE_ID_REGEX);
      createdIds.add(id);
    }

    expect(createdIds.size).toBe(10);

    const listed = await callTool(120, "list_notes", { tag: "order", limit: 20 });
    const listedData = listed.body.result?.structuredContent as {
      totalMatching: number;
      notes: Array<{ id: string }>;
    };
    expect(listedData.totalMatching).toBe(10);
    expect(new Set(listedData.notes.map((n) => n.id))).toEqual(createdIds);
  });

  it("returns recoverable isError: true messages for missing, malformed, and corrupted notes", async () => {
    const missingGet = await callTool(200, "get_note", { id: "note_missing12345" });
    expect(missingGet.status).toBe(200);
    expect(missingGet.body.error).toBeUndefined();
    expect(missingGet.body.result?.isError).toBe(true);
    expect(missingGet.body.result?.content[0]?.text).toContain("list_notes");

    const malformedGet = await callTool(201, "get_note", { id: "not-a-valid-id" });
    expect(malformedGet.status).toBe(200);
    expect(malformedGet.body.result?.isError).toBe(true);

    const missingDelete = await callTool(202, "delete_note", { id: "note_missing12345" });
    expect(missingDelete.status).toBe(200);
    expect(missingDelete.body.result?.isError).toBe(true);
    expect(missingDelete.body.result?.content[0]?.text).toContain("list_notes");

    await env.NOTES.put(`${NOTE_KEY_PREFIX}note_corrupt00001`, "{not-valid-json");
    const corruptGet = await callTool(203, "get_note", { id: "note_corrupt00001" });
    expect(corruptGet.status).toBe(200);
    expect(corruptGet.body.error).toBeUndefined();
    expect(corruptGet.body.result?.isError).toBe(true);
    expect(corruptGet.body.result?.content[0]?.text).toContain("delete_note");

    const corruptDelete = await callTool(204, "delete_note", { id: "note_corrupt00001" });
    expect(corruptDelete.status).toBe(200);
    expect(corruptDelete.body.result?.isError).not.toBe(true);
  });

  it("returns 404 for routes other than /mcp", async () => {
    const response = await SELF.fetch("http://localhost/health");
    expect(response.status).toBe(404);
  });
});
