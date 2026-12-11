import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkChoice, connectorCases, connectorToolset, matchesArguments, publicHttpSmoke,
  runStagingSmoke, updateResults, validateReadOnlyToken,
} from "../scripts/run-evals";

const url = new URL("https://staging.example/mcp");
function unsignedFixture(scope: string, aud = url.href, cnf?: object, exp?: number): string {
  const payload = Buffer.from(JSON.stringify({ scope, aud, cnf, exp })).toString("base64url");
  return "eyJhbGciOiJub25lIn0." + payload + ".";
}

describe("Step 18 HTTP smoke", () => {
  afterEach(() => vi.unstubAllGlobals());

  function publicResponses(cacheControl = "private, no-store") {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("sign-in"))
      .mockResolvedValueOnce(Response.json({
        resource: url.href,
        authorization_servers: [url.origin + "/api/auth"],
      }))
      .mockResolvedValueOnce(new Response(null, { status: 401, headers: { "cache-control": cacheControl } }));
    vi.stubGlobal("fetch", request);
    return request;
  }

  it("runs all three token-free probes with an absent or expired token", async () => {
    for (const token of [undefined, unsignedFixture("tools:read", url.href, undefined, 1)]) {
      const request = publicResponses();
      await expect(runStagingSmoke(url, token)).resolves.toBeUndefined();
      expect(request.mock.calls.map(([target]) => String(target))).toEqual([
        url.origin + "/sign-in", url.origin + "/.well-known/oauth-protected-resource/mcp", url.href,
      ]);
      expect(request.mock.calls[2][1]?.method).toBe("POST");
      for (const [, init] of request.mock.calls) {
        expect(new Headers(init?.headers).has("authorization")).toBe(false);
      }
    }
  });

  it("fails a public HTTP 401 without no-store", async () => {
    publicResponses("no-cache");
    await expect(publicHttpSmoke(url)).rejects.toThrow("HTTP 401 without Cache-Control: no-store");
  });

  it("reports an authenticated HTTP 401 separately from a locally expired token", async () => {
    const request = publicResponses().mockResolvedValueOnce(new Response(null, { status: 401 }));
    const fresh = unsignedFixture("tools:read", url.href, undefined, Date.now() / 1000 + 900);
    await expect(runStagingSmoke(url, fresh)).rejects.toThrow("HTTP 401 for an unexpired EVAL_MCP_TOKEN");
    expect(new Headers(request.mock.calls[3][1]?.headers).has("authorization")).toBe(true);
  });

  it("checks authenticated tool discovery and identity after the public probes", async () => {
    const request = publicResponses()
      .mockResolvedValueOnce(Response.json({
        id: 1, result: { tools: [{
          name: "who_am_i", description: "Identity", inputSchema: {}, annotations: { readOnlyHint: true },
        }] },
      }))
      .mockResolvedValueOnce(Response.json({
        id: 21, result: { structuredContent: { orgId: "fixture-company", userId: "fixture-user" } },
      }));
    const fresh = unsignedFixture("tools:read", url.href, undefined, Date.now() / 1000 + 900);
    await expect(runStagingSmoke(url, fresh)).resolves.toBeUndefined();
    expect(request).toHaveBeenCalledTimes(5);
  });
});

describe("Step 18 eval safeguards", () => {
  it("accepts only read-access claims for the staging audience", () => {
    expect(() => validateReadOnlyToken(unsignedFixture("mcp:tools tools:read"), url)).not.toThrow();
    expect(() => validateReadOnlyToken(unsignedFixture("tools:read tools:write"), url)).toThrow();
    expect(() => validateReadOnlyToken(unsignedFixture("tools:read", "https://elsewhere.example/mcp"), url)).toThrow();
    expect(() => validateReadOnlyToken(unsignedFixture("tools:read", url.href, { jkt: "proof-bound" }), url)).toThrow();
  });

  it("disables the connector defaults and rejects a missing read-only annotation", () => {
    const tools = new Map([...connectorCases.values()].map((name) => [
      name, { name, description: name, inputSchema: {}, annotations: { readOnlyHint: true } },
    ]));
    const choice = connectorToolset(tools);
    expect(choice.default_config.enabled).toBe(false);
    expect(Object.keys(choice.configs)).toEqual([...connectorCases.values()]);
    tools.get("list_orders")!.annotations.readOnlyHint = false;
    expect(() => connectorToolset(tools)).toThrow();
  });

  it("accepts omitted schema defaults and fails on extra non-default inputs", () => {
    const schema = { properties: { limit: { default: 10 } } };
    expect(matchesArguments({}, { limit: 10 }, schema)).toBe(true);
    expect(matchesArguments({ limit: 10 }, {}, schema)).toBe(true);
    expect(matchesArguments({ limit: 5 }, {}, schema)).toBe(false);
    expect(matchesArguments({}, { orgId: "foreign" }, schema)).toBe(false);
  });

  it("requires exactly the expected client tool and normalized args in choice-only mode", () => {
    const item = { id: 1, prompt: "Show orders", tool: "list_orders", args: { limit: 5 }, widget: null };
    const tool = { name: item.tool, description: "List orders", inputSchema: {} };
    const call = { type: "tool_use", name: item.tool, input: { limit: 5 } };
    expect(checkChoice([call], item, tool, false)).toBe(true);
    expect(checkChoice([{ ...call, name: "get_sales_summary" }], item, tool, false)).toBe(false);
    expect(checkChoice([{ ...call, input: { limit: 6 } }], item, tool, false)).toBe(false);
    expect(checkChoice([call, { ...call, type: "mcp_tool_use" }], item, tool, false)).toBe(false);
  });

  it("requires a matching successful result from the configured connector server", () => {
    const item = { id: 1, prompt: "Show orders", tool: "list_orders", args: { limit: 5 }, widget: null };
    const tool = { name: item.tool, description: "List orders", inputSchema: {} };
    const call = {
      type: "mcp_tool_use", name: item.tool, id: "use_1", server_name: "stockroom-staging", input: { limit: 5 },
    };
    const result = { type: "mcp_tool_result", tool_use_id: "use_1", is_error: false };
    expect(checkChoice([call, result], item, tool, true)).toBe(true);
    expect(checkChoice([call], item, tool, true)).toBe(false);
    expect(checkChoice([call, { ...result, tool_use_id: "other" }], item, tool, true)).toBe(false);
    expect(checkChoice([call, { ...result, is_error: true }], item, tool, true)).toBe(false);
    expect(checkChoice([{ ...call, server_name: "other-mcp" }, result], item, tool, true)).toBe(false);
  });

  it("keeps all manual result cells intact, including literal pipes and CRLF", () => {
    const rows = Array.from({ length: 30 }, (_, i) =>
      "| " + (i + 1) + " | tool | Skipped | Skipped | Pass | Fail | Pending | note \\| detail |"
    ).join("\r\n");
    const choice = new Map(Array.from({ length: 30 }, (_, i) => [i + 1, "Pass"] as const));
    const updated = updateResults(rows, choice, new Map([[1, "Fail"]]));
    expect(updated).toContain("| 1 | tool | Pass | Fail | Pass | Fail | Pending | note \\| detail |");
    expect(updated).toContain("| 30 | tool | Pass | — | Pass | Fail | Pending | note \\| detail |");
    expect(() => updateResults(rows, new Map(), new Map())).toThrow();
  });
});
