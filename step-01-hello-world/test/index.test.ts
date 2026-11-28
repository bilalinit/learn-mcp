/// <reference types="@cloudflare/vitest-plugin/types" />
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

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

type ListToolsResult = {
  tools: Array<{
    name: string;
    title?: string;
    annotations?: {
      title?: string;
      readOnlyHint?: boolean;
      destructiveHint?: boolean;
    };
  }>;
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

describe("learn-mcp-step-01 MCP server", () => {
  it("lists greet and get_time tools with expected annotations", async () => {
    const { status, body } = await postMcp<ListToolsResult>(1, "tools/list", {});
    expect(status).toBe(200);
    expect(body.error).toBeUndefined();

    const tools = body.result?.tools ?? [];
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    expect(byName.get("greet")?.annotations).toMatchObject({
      title: "Greet User",
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(byName.get("get_time")?.annotations).toMatchObject({
      title: "Get Current Time",
      readOnlyHint: true,
      destructiveHint: false,
    });
  });

  it("handles 20 concurrent greet requests without mixing names", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `StockroomUser-${i + 1}`);

    const responses = await Promise.all(
      names.map((name, index) =>
        postMcp<CallToolResult>(
          index + 1,
          "tools/call",
          { name: "greet", arguments: { name } },
          "greet"
        )
      )
    );

    responses.forEach(({ status, body }, index) => {
      const expectedName = names[index]!;
      expect(status).toBe(200);
      expect(body.id).toBe(index + 1);
      expect(body.error).toBeUndefined();
      expect(body.result?.isError).not.toBe(true);
      expect(body.result?.content[0]?.text).toContain(expectedName);
      expect(body.result?.structuredContent).toEqual({
        greeting: `Hello, ${expectedName}! Welcome to Stockroom.`,
        name: expectedName,
      });
    });
  });

  it("formats time for default UTC and valid timezones, and recovers on invalid timezone", async () => {
    const utcRes = await postMcp<CallToolResult>(
      101,
      "tools/call",
      { name: "get_time", arguments: {} },
      "get_time"
    );
    expect(utcRes.status).toBe(200);
    expect(utcRes.body.result?.isError).not.toBe(true);
    expect(utcRes.body.result?.structuredContent?.timezone).toBe("UTC");
    expect(typeof utcRes.body.result?.structuredContent?.iso).toBe("string");

    const karachiRes = await postMcp<CallToolResult>(
      102,
      "tools/call",
      { name: "get_time", arguments: { timezone: "Asia/Karachi" } },
      "get_time"
    );
    expect(karachiRes.status).toBe(200);
    expect(karachiRes.body.result?.isError).not.toBe(true);
    expect(karachiRes.body.result?.structuredContent?.timezone).toBe("Asia/Karachi");
    expect(karachiRes.body.result?.content[0]?.text).toContain("Asia/Karachi");

    const invalidRes = await postMcp<CallToolResult>(
      103,
      "tools/call",
      { name: "get_time", arguments: { timezone: "Mars/Olympus" } },
      "get_time"
    );
    expect(invalidRes.status).toBe(200);
    expect(invalidRes.body.error).toBeUndefined();
    expect(invalidRes.body.result?.isError).toBe(true);
    expect(invalidRes.body.result?.content[0]?.text).toContain("Mars/Olympus");
  });

  it("rejects blank greet names after trimming", async () => {
    const { status, body } = await postMcp<CallToolResult>(
      104,
      "tools/call",
      { name: "greet", arguments: { name: "   " } },
      "greet"
    );
    expect(status).toBe(200);
    expect(body.result?.isError).toBe(true);
  });

  it("returns 404 for routes other than /mcp", async () => {
    const response = await SELF.fetch("http://localhost/health");
    expect(response.status).toBe(404);
  });
});
