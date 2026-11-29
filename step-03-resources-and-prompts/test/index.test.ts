/// <reference types="@cloudflare/vitest-plugin/types" />
import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { handler } from "../src/index";
import {
  MAX_PREVIEW_CHARS,
  NOTE_ID_REGEX,
  NOTE_KEY_PREFIX,
  NOTE_TAGS,
  NOTE_URI_PREFIX,
  formatNoteText,
  noteUri,
} from "../src/notes";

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

type DiscoverResult = {
  supportedVersions: string[];
  capabilities: {
    tools?: { listChanged?: boolean };
    resources?: { listChanged?: boolean; subscribe?: boolean };
    prompts?: { listChanged?: boolean };
  };
};

type ListedResource = {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
};

type ListResourcesResult = {
  resources: ListedResource[];
};

type ListedResourceTemplate = {
  uriTemplate: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
};

type ListResourceTemplatesResult = {
  resourceTemplates: ListedResourceTemplate[];
};

type ReadResourceResult = {
  contents: Array<{
    uri: string;
    mimeType?: string;
    text?: string;
  }>;
};

type ListedPrompt = {
  name: string;
  title?: string;
  description?: string;
  arguments?: Array<{
    name: string;
    description?: string;
    required?: boolean;
  }>;
};

type ListPromptsResult = {
  prompts: ListedPrompt[];
};

type GetPromptResult = {
  description?: string;
  messages: Array<{
    role: string;
    content: { type: string; text?: string };
  }>;
};

type SseNotification = {
  jsonrpc: "2.0";
  method: string;
  params?: Record<string, unknown>;
};

function deriveMcpName(
  method: string,
  params: Record<string, unknown>,
  explicitName?: string
): string | undefined {
  if (explicitName !== undefined) {
    return explicitName;
  }
  if (method === "prompts/get" && typeof params.name === "string") {
    return params.name;
  }
  if (method === "resources/read" && typeof params.uri === "string") {
    return params.uri;
  }
  return undefined;
}

function buildMcpRequest(
  id: number,
  method: string,
  params: Record<string, unknown>,
  mcpName?: string,
  signal?: AbortSignal
): Request {
  const resolvedName = deriveMcpName(method, params, mcpName);
  const headers: Record<string, string> = {
    Host: "localhost",
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": PROTOCOL_VERSION,
    "Mcp-Method": method,
  };
  if (resolvedName !== undefined) {
    headers["Mcp-Name"] = resolvedName;
  }

  return new Request("http://localhost/mcp", {
    method: "POST",
    headers,
    signal,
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
}

async function fetchMcpResponse(
  id: number,
  method: string,
  params: Record<string, unknown>,
  mcpName?: string,
  signal?: AbortSignal
): Promise<Response> {
  return SELF.fetch(buildMcpRequest(id, method, params, mcpName, signal));
}

/**
 * Send one stateless 2026-07-28 MCP JSON-RPC POST request to /mcp.
 */
async function postMcp<T>(
  id: number,
  method: string,
  params: Record<string, unknown>,
  mcpName?: string
): Promise<{ status: number; body: JsonRpcResponse<T> }> {
  const response = await fetchMcpResponse(id, method, params, mcpName);
  const body = (await response.json()) as JsonRpcResponse<T>;
  return { status: response.status, body };
}

function createSseReader(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  async function nextMessage(): Promise<SseNotification> {
    while (true) {
      const separatorIndex = buffer.indexOf("\n\n");
      if (separatorIndex !== -1) {
        const frame = buffer.slice(0, separatorIndex);
        buffer = buffer.slice(separatorIndex + 2);
        const dataLines = frame
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim());
        if (dataLines.length === 0) {
          continue;
        }
        return JSON.parse(dataLines.join("\n")) as SseNotification;
      }

      const { done, value } = await reader.read();
      if (done) {
        throw new Error("SSE stream closed before receiving expected message");
      }
      buffer += decoder.decode(value, { stream: true });
    }
  }

  async function close(): Promise<void> {
    await reader.cancel().catch(() => {});
  }

  return { nextMessage, close };
}

async function callTool(
  id: number,
  name: string,
  args: Record<string, unknown>
): Promise<{ status: number; body: JsonRpcResponse<CallToolResult> }> {
  return postMcp<CallToolResult>(id, "tools/call", { name, arguments: args }, name);
}

describe("learn-mcp-step-03 notes MCP server", () => {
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
    expect(createRes.body.result?.content[0]?.text).toContain(noteUri(created.id));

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

  it("advertises tools, resources with listChanged, and prompts in server/discover", async () => {
    const { status, body } = await postMcp<
      DiscoverResult & { _meta?: { "io.modelcontextprotocol/serverInfo"?: { name?: string } } }
    >(300, "server/discover", {});

    expect(status).toBe(200);
    expect(body.error).toBeUndefined();
    expect(body.result?._meta?.["io.modelcontextprotocol/serverInfo"]?.name).toBe(
      "learn-mcp-step-03"
    );
    expect(body.result?.capabilities).toMatchObject({
      tools: { listChanged: true },
      resources: { listChanged: true },
      prompts: { listChanged: true },
    });
  });

  it("exposes note://{id} template, lists saved notes newest-first, and reads plain text with ResourceNotFoundError on misses", async () => {
    const templatesRes = await postMcp<ListResourceTemplatesResult>(
      310,
      "resources/templates/list",
      {}
    );
    expect(templatesRes.status).toBe(200);
    expect(templatesRes.body.error).toBeUndefined();
    expect(templatesRes.body.result?.resourceTemplates).toEqual([
      expect.objectContaining({
        name: "account_note",
        uriTemplate: `${NOTE_URI_PREFIX}{id}`,
        mimeType: "text/plain",
      }),
    ]);

    const emptyResources = await postMcp<ListResourcesResult>(311, "resources/list", {});
    expect(emptyResources.status).toBe(200);
    expect(emptyResources.body.result?.resources).toEqual([]);

    const older = {
      id: "note_000000000101",
      account: "Karachi Foods",
      title: "Opening call",
      content: "Discussed starter SKU assortment.",
      tag: "follow-up" as const,
      createdAt: "2026-11-28T10:00:00.000Z",
    };
    const newer = {
      id: "note_000000000102",
      account: "Lahore Mart",
      title: "Wholesale quote",
      content: "Needs updated carton price sheet before Friday.",
      tag: "pricing" as const,
      createdAt: "2026-11-29T10:00:00.000Z",
    };

    for (const note of [older, newer]) {
      await env.NOTES.put(`${NOTE_KEY_PREFIX}${note.id}`, JSON.stringify(note), {
        metadata: {
          id: note.id,
          account: note.account,
          title: note.title,
          preview: note.content,
          tag: note.tag,
          createdAt: note.createdAt,
        },
      });
    }

    const listed = await postMcp<
      ListResourcesResult & { ttlMs?: number; cacheScope?: string }
    >(312, "resources/list", {});
    expect(listed.status).toBe(200);
    expect(listed.body.error).toBeUndefined();
    expect(listed.body.result?.cacheScope).toBe("private");
    expect(listed.body.result?.ttlMs).toBe(0);
    expect(listed.body.result?.resources.map((r) => r.uri)).toEqual([
      noteUri(newer.id),
      noteUri(older.id),
    ]);
    expect(listed.body.result?.resources[0]).toMatchObject({
      uri: noteUri(newer.id),
      name: newer.id,
      title: `${newer.account} — ${newer.title}`,
      mimeType: "text/plain",
    });

    const readRes = await postMcp<
      ReadResourceResult & { ttlMs?: number; cacheScope?: string }
    >(313, "resources/read", {
      uri: noteUri(newer.id),
    });
    expect(readRes.status).toBe(200);
    expect(readRes.body.error).toBeUndefined();
    expect(readRes.body.result?.cacheScope).toBe("private");
    expect(readRes.body.result?.ttlMs).toBe(0);
    expect(readRes.body.result?.contents).toEqual([
      {
        uri: noteUri(newer.id),
        mimeType: "text/plain",
        text: formatNoteText(newer),
      },
    ]);

    const missingUri = noteUri("note_missing12345");
    const missingRead = await postMcp<ReadResourceResult>(314, "resources/read", {
      uri: missingUri,
    });
    expect(missingRead.status).toBe(200);
    expect(missingRead.body.error).toMatchObject({
      code: -32602,
      data: { uri: missingUri },
    });
    expect(missingRead.body.error?.message).toContain("not found");

    // End-to-end tool -> resource -> delete -> ResourceNotFoundError flow.
    const createdViaTool = await callTool(318, "create_note", {
      account: "Faisalabad Traders",
      title: "Delivery window check",
      content: "Confirmed Tuesday morning unloading dock slot.",
      tag: "order",
    });
    expect(createdViaTool.body.result?.isError).not.toBe(true);
    const toolNote = createdViaTool.body.result?.structuredContent as {
      id: string;
      account: string;
      title: string;
      content: string;
      tag: "order";
      createdAt: string;
    };

    const readToolNote = await postMcp<ReadResourceResult>(319, "resources/read", {
      uri: noteUri(toolNote.id),
    });
    expect(readToolNote.status).toBe(200);
    expect(readToolNote.body.result?.contents[0]?.text).toBe(formatNoteText(toolNote));

    const deletedViaTool = await callTool(320, "delete_note", { id: toolNote.id });
    expect(deletedViaTool.body.result?.isError).not.toBe(true);

    const readAfterDelete = await postMcp<ReadResourceResult>(321, "resources/read", {
      uri: noteUri(toolNote.id),
    });
    expect(readAfterDelete.status).toBe(200);
    expect(readAfterDelete.body.error).toMatchObject({
      code: -32602,
      data: { uri: noteUri(toolNote.id) },
    });

    const invalidIdUri = `${NOTE_URI_PREFIX}not-a-valid-id`;
    const invalidIdRead = await postMcp<ReadResourceResult>(315, "resources/read", {
      uri: invalidIdUri,
    });
    expect(invalidIdRead.status).toBe(200);
    expect(invalidIdRead.body.error).toMatchObject({
      code: -32602,
      data: { uri: invalidIdUri },
    });

    const malformedUriRead = await postMcp<ReadResourceResult>(316, "resources/read", {
      uri: "not a valid uri",
    });
    expect(malformedUriRead.status).toBe(200);
    expect(malformedUriRead.body.error?.code).toBe(-32602);

    await env.NOTES.put(`${NOTE_KEY_PREFIX}note_corrupt00002`, "{broken-json");
    const corruptRead = await postMcp<ReadResourceResult>(317, "resources/read", {
      uri: noteUri("note_corrupt00002"),
    });
    expect(corruptRead.status).toBe(200);
    expect(corruptRead.body.error?.code).toBe(-32603);
  });

  it("emits notifications/resources/list_changed over subscriptions/listen on create_note and delete_note", async () => {
    // Also verify subscriptions/listen works end-to-end through SELF.fetch and closes cleanly.
    const selfController = new AbortController();
    const selfListenRes = await fetchMcpResponse(
      399,
      "subscriptions/listen",
      { notifications: { resourcesListChanged: true } },
      undefined,
      selfController.signal
    );
    expect(selfListenRes.status).toBe(200);
    expect(selfListenRes.headers.get("content-type")).toContain("text/event-stream");
    const selfSse = createSseReader(selfListenRes.body!);
    try {
      const selfAck = await selfSse.nextMessage();
      expect(selfAck.method).toBe("notifications/subscriptions/acknowledged");
      expect(selfAck.params?.notifications).toEqual({
        resourcesListChanged: true,
      });
    } finally {
      selfController.abort();
      await selfSse.close();
    }

    // Exercise create_note -> notify -> SSE delivery in one request context via handler.fetch,
    // since workerd isolates ReadableStream controllers across separate SELF.fetch boundaries.
    const controller = new AbortController();
    const listenRes = await handler.fetch(
      buildMcpRequest(
        400,
        "subscriptions/listen",
        { notifications: { resourcesListChanged: true } },
        undefined,
        controller.signal
      )
    );

    expect(listenRes.status).toBe(200);
    expect(listenRes.headers.get("content-type")).toContain("text/event-stream");
    expect(listenRes.body).not.toBeNull();

    const sse = createSseReader(listenRes.body!);
    try {
      const ack = await sse.nextMessage();
      expect(ack.method).toBe("notifications/subscriptions/acknowledged");
      expect(ack.params?.notifications).toEqual({
        resourcesListChanged: true,
      });

      const callInContext = async (
        id: number,
        name: string,
        args: Record<string, unknown>
      ) => {
        const res = await handler.fetch(
          buildMcpRequest(id, "tools/call", { name, arguments: args }, name)
        );
        return (await res.json()) as JsonRpcResponse<CallToolResult>;
      };

      // Invalid create_note must not trigger a list-changed notification.
      const badCreate = await callInContext(401, "create_note", {
        account: "   ",
        title: "Empty account",
        content: "Should fail validation",
      });
      expect(badCreate.result?.isError).toBe(true);

      const created = await callInContext(402, "create_note", {
        account: "Multan Grocers",
        title: "Restock inquiry",
        content: "Requested price quote for 40 cases.",
        tag: "pricing",
      });
      expect(created.result?.isError).not.toBe(true);
      const createdId = created.result?.structuredContent?.id as string;

      const createdNotification = await sse.nextMessage();
      expect(createdNotification.method).toBe("notifications/resources/list_changed");

      // Deleting a missing note must not trigger a list-changed notification.
      const missingDelete = await callInContext(403, "delete_note", {
        id: "note_missing12345",
      });
      expect(missingDelete.result?.isError).toBe(true);

      const deleted = await callInContext(404, "delete_note", { id: createdId });
      expect(deleted.result?.isError).not.toBe(true);

      const deletedNotification = await sse.nextMessage();
      expect(deletedNotification.method).toBe("notifications/resources/list_changed");
    } finally {
      controller.abort();
      await sse.close();
    }
  });

  it("lists and renders the summarize_notes prompt with optional string tag filtering", async () => {
    const listed = await postMcp<ListPromptsResult>(500, "prompts/list", {});
    expect(listed.status).toBe(200);
    expect(listed.body.error).toBeUndefined();
    expect(listed.body.result?.prompts).toEqual([
      expect.objectContaining({
        name: "summarize_notes",
        title: "Summarize Account Notes",
        arguments: [
          expect.objectContaining({
            name: "tag",
            required: false,
          }),
        ],
      }),
    ]);
    expect(listed.body.result?.prompts[0]?.arguments?.[0]?.description).toContain(
      NOTE_TAGS.join(", ")
    );

    const allPrompt = await postMcp<GetPromptResult>(501, "prompts/get", {
      name: "summarize_notes",
    });
    expect(allPrompt.status).toBe(200);
    expect(allPrompt.body.error).toBeUndefined();
    expect(allPrompt.body.result?.messages).toHaveLength(1);
    expect(allPrompt.body.result?.messages[0]?.role).toBe("user");
    const allText = allPrompt.body.result?.messages[0]?.content.text ?? "";
    expect(allText).toContain("list_notes");
    expect(allText).toContain("get_note");
    expect(allText).toContain("note://{id}");

    const blankTagPrompt = await postMcp<GetPromptResult>(502, "prompts/get", {
      name: "summarize_notes",
      arguments: { tag: "   " },
    });
    expect(blankTagPrompt.status).toBe(200);
    expect(blankTagPrompt.body.error).toBeUndefined();
    expect(blankTagPrompt.body.result?.messages[0]?.content.text).toBe(allText);

    const filteredPrompt = await postMcp<GetPromptResult>(503, "prompts/get", {
      name: "summarize_notes",
      arguments: { tag: " Pricing " },
    });
    expect(filteredPrompt.status).toBe(200);
    expect(filteredPrompt.body.error).toBeUndefined();
    const filteredText = filteredPrompt.body.result?.messages[0]?.content.text ?? "";
    expect(filteredText).toContain('tag: "pricing"');
    expect(filteredText).toContain("note://{id}");

    const invalidTagPrompt = await postMcp<GetPromptResult>(504, "prompts/get", {
      name: "summarize_notes",
      arguments: { tag: "urgent" },
    });
    expect(invalidTagPrompt.status).toBe(200);
    expect(invalidTagPrompt.body.error?.code).toBe(-32602);
    expect(invalidTagPrompt.body.error?.message).toContain(NOTE_TAGS.join(", "));

    const missingPrompt = await postMcp<GetPromptResult>(505, "prompts/get", {
      name: "unknown_prompt",
    });
    expect(missingPrompt.status).toBe(200);
    expect(missingPrompt.body.error?.code).toBe(-32602);

    const oversizedTagPrompt = await postMcp<GetPromptResult>(506, "prompts/get", {
      name: "summarize_notes",
      arguments: { tag: "a".repeat(51) },
    });
    expect(oversizedTagPrompt.status).toBe(200);
    expect(oversizedTagPrompt.body.error?.code).toBe(-32602);
  });

  it("supports legacy 2025-11-25 initialize and resource/prompt requests", async () => {
    const legacyPost = async <T>(
      id: number,
      method: string,
      params: Record<string, unknown>
    ) => {
      const response = await SELF.fetch("http://localhost/mcp", {
        method: "POST",
        headers: {
          Host: "localhost",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      });
      const text = await response.text();
      const dataLine = text
        .split("\n")
        .find((line) => line.startsWith("data:"))
        ?.slice(5)
        .trim();
      const body = JSON.parse(dataLine ?? text) as JsonRpcResponse<T>;
      return { status: response.status, body };
    };

    const init = await legacyPost<{
      protocolVersion: string;
      serverInfo: { name: string };
      capabilities: {
        resources?: { listChanged?: boolean };
        prompts?: { listChanged?: boolean };
      };
    }>(600, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "legacy-test-client", version: "1.0.0" },
    });
    expect(init.status).toBe(200);
    expect(init.body.result?.serverInfo.name).toBe("learn-mcp-step-03");
    expect(init.body.result?.capabilities.resources?.listChanged).toBe(true);
    expect(init.body.result?.capabilities.prompts?.listChanged).toBe(true);

    const created = await callTool(601, "create_note", {
      account: "Islamabad Distributors",
      title: "Legacy path check",
      content: "Verify 2025-11-25 client can list and read notes as resources.",
      tag: "general",
    });
    const noteId = created.body.result?.structuredContent?.id as string;

    const resList = await legacyPost<ListResourcesResult>(602, "resources/list", {});
    expect(resList.status).toBe(200);
    expect(resList.body.result?.resources.map((r) => r.uri)).toContain(noteUri(noteId));

    const resRead = await legacyPost<ReadResourceResult>(603, "resources/read", {
      uri: noteUri(noteId),
    });
    expect(resRead.status).toBe(200);
    expect(resRead.body.result?.contents[0]?.text).toContain("Legacy path check");

    const promptRes = await legacyPost<GetPromptResult>(604, "prompts/get", {
      name: "summarize_notes",
      arguments: { tag: "general" },
    });
    expect(promptRes.status).toBe(200);
    expect(promptRes.body.result?.messages[0]?.content.text).toContain('tag: "general"');
  });
});
