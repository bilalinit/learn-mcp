import { describe, expect, it, vi } from "vitest";
import { logOperationError } from "../src/db/redact";
import { observeToolRequest, parseToolCallAudit } from "../src/security/audit";
import {
  declaredMcpBodyTooLarge, MCP_POST_BODY_LIMIT, mcpBodyTooLargeResponse, withBoundedMcpBody,
} from "../src/security/mcp-body";

const requestId = "5dadf9c8-b8bb-47c5-9dc8-f13308421493";
const url = "https://stockroom.example/mcp";

function streamedRequest(read: (controller: ReadableStreamDefaultController<Uint8Array>) => void) {
  const body = new ReadableStream<Uint8Array>({ pull: read }, { highWaterMark: 0 });
  return new Request(url, { method: "POST", body, duplex: "half" } as RequestInit);
}

describe("Step 19 MCP body and audit hardening", () => {
  it("rejects oversized declared and streamed bodies with 413 without dispatching", async () => {
    const inspect = vi.fn();
    const dispatch = vi.fn(async () => new Response());
    const read = vi.fn();
    const declared = streamedRequest(read);
    declared.headers.set("content-length", String(MCP_POST_BODY_LIMIT + 1));
    expect(declaredMcpBodyTooLarge(declared)).toBe(true);
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const response = await observeToolRequest(declared, requestId, () => "test-secret",
        (audit) => declaredMcpBodyTooLarge(declared)
          ? Promise.resolve(mcpBodyTooLargeResponse())
          : withBoundedMcpBody(declared, audit.inspectBody, dispatch));
      expect(response.status).toBe(413);
      expect(read).not.toHaveBeenCalled();
      expect(logs).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        tool: "unknown_tool", result: "refused", errorType: "payload_too_large",
        orgId: null, userId: null,
      }));

      let remaining = MCP_POST_BODY_LIMIT + 1;
      const streamed = streamedRequest((controller) => {
        const size = Math.min(8192, remaining);
        remaining -= size;
        controller.enqueue(new Uint8Array(size));
        if (remaining === 0) controller.close();
      });
      const oversized = await withBoundedMcpBody(streamed, inspect, dispatch);
      expect(oversized.status).toBe(413);
      expect(inspect).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      logs.mockRestore();
    }
  });

  it("accepts exactly 256 KiB and forwards the same bytes", async () => {
    const bytes = new Uint8Array(MCP_POST_BODY_LIMIT).fill(97);
    const request = new Request(url, { method: "POST", body: bytes });
    const inspect = vi.fn();
    const response = await withBoundedMcpBody(request, inspect, async (bounded) => {
      expect(new Uint8Array(await bounded.arrayBuffer())).toEqual(bytes);
      return new Response(null, { status: 204 });
    });
    expect(inspect).toHaveBeenCalledExactlyOnceWith(bytes);
    expect(response.status).toBe(204);
  });

  it.each([[401, "unauthenticated"], [403, "forbidden"], [429, "rate_limited"]] as const)(
    "returns %i for an open body without reading it and audits an unknown tool",
    async (status, errorType) => {
      const read = vi.fn();
      const request = streamedRequest(read);
      const logs = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        const response = await observeToolRequest(request, requestId, () => "test-secret",
          async () => new Response(null, { status }));
        expect(response.status).toBe(status);
        expect(read).not.toHaveBeenCalled();
        expect(request.bodyUsed).toBe(false);
        expect(logs).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          tool: "unknown_tool", result: "refused", errorType, requestId,
        }));
      } finally {
        logs.mockRestore();
      }
    }
  );

  it("audits unclassifiable JSON but skips a valid non-tool call", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    const invoke = (body: string) => {
      const request = new Request(url, { method: "POST", body });
      return observeToolRequest(request, requestId, () => "test-secret", (audit) =>
        withBoundedMcpBody(request, audit.inspectBody, async () => Response.json({ result: {} })));
    };
    try {
      await invoke('{"method":');
      await invoke('{"method":"tools/list"}');
      expect(logs).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ tool: "unknown_tool" }));
    } finally {
      logs.mockRestore();
    }
  });

  it("groups different users in one company without logging either raw identity", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    const invoke = (orgId: string, userId: string) => observeToolRequest(
      new Request(url, { method: "POST" }), requestId, () => "test-secret",
      async (audit) => {
        audit.setActor({ orgId, userId });
        return new Response(null, { status: 403 });
      },
    );
    try {
      await invoke("private-org", "private-user");
      await invoke("private-org", "different-user");
      await invoke("another-org", "private-user");
      const [first, second, third] = logs.mock.calls.map(([entry]) =>
        entry as { orgId: string; userId: string });
      expect(first.orgId).toMatch(/^[a-f0-9]{32}$/);
      expect(first.orgId).toBe(second.orgId);
      expect(first.orgId).not.toBe(third.orgId);
      expect(first.userId).not.toBe(second.userId);
      expect(first.userId).not.toBe(third.userId);
      expect(JSON.stringify(logs.mock.calls)).not.toMatch(/private-org|private-user|different-user|another-org/);
    } finally {
      logs.mockRestore();
    }
  });

  it("classifies only allowlisted tool error types from structured content", () => {
    const request = { method: "tools/call", params: { name: "list_company_members" } };
    for (const errorType of ["forbidden", "rate_limited"] as const) {
      expect(parseToolCallAudit(request, { result: { isError: true, structuredContent: { errorType } } }))
        .toMatchObject({ result: "refused", errorType });
    }
    expect(parseToolCallAudit(request, { result: { isError: true, structuredContent: { errorType: "secret@example.test" } } }))
      .toMatchObject({ result: "error", errorType: "tool_error" });
  });

  it("records a bounded scope and SQLSTATE or known error class without logging messages", () => {
    const logs = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const secret = "customer@example.test SELECT secret_token";
      logOperationError("reading orders", Object.assign(new Error(secret), { code: "23505" }), requestId);
      logOperationError("Worker request", new TypeError(secret), requestId);
      logOperationError(secret, { name: secret, code: secret }, requestId);
      expect(logs.mock.calls).toEqual([
        [{ event: "operation_error", requestId, scope: "reading orders", errorClass: "23505" }],
        [{ event: "operation_error", requestId, scope: "Worker request", errorClass: "TypeError" }],
        [{ event: "operation_error", requestId, scope: "operation", errorClass: "UnknownError" }],
      ]);
      expect(JSON.stringify(logs.mock.calls)).not.toContain(secret);
    } finally {
      logs.mockRestore();
    }
  });
});
