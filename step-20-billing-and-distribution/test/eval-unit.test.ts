/// <reference types="vite/client" />
import { afterEach, describe, expect, it, vi } from "vitest";
import prompts from "../evals/prompts.json?raw";
import resultsTemplate from "../evals/results.md?raw";
import {
  checkChoice, connectorServerName, connectorToolset, evalCaseCount, loadMcpUrl, matchesArguments,
  parseEvalCases, publicHttpSmoke, runEndpointSmoke, updateResults, validateReadOnlyToken, verifyWidgetResources,
} from "../scripts/run-evals";

const url = new URL("https://learn-mcp-step-20-staging.bilalsaeedwork4.workers.dev/mcp");
function unsignedFixture(scope: string, aud = url.href, cnf?: object, exp?: number): string {
  const payload = Buffer.from(JSON.stringify({ scope, aud, cnf, exp })).toString("base64url");
  return "eyJhbGciOiJub25lIn0." + payload + ".";
}

function inventory() {
  return parseEvalCases(JSON.parse(prompts));
}

function exampleCase() {
  const widget = "ui://stockroom/dashboard.html";
  const expectedCalls = [
    { tool: "view_draft", args: {}, widget },
    { tool: "get_import_status", args: { pendingOnly: true }, widget },
  ];
  return { id: 1, intent: "draft" as const, prompt: "Show my draft and pending import", expectedCalls, manualCheck: "Check both panes." };
}

function toolMap(item = exampleCase()) {
  return new Map(item.expectedCalls.map(({ tool: name, widget }) => [
    name, { name, description: name, inputSchema: {}, annotations: { readOnlyHint: true },
      _meta: { ui: { resourceUri: widget } } },
  ]));
}

describe("Step 20 HTTP smoke", () => {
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
      await expect(runEndpointSmoke(url, token)).resolves.toBeUndefined();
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
    await expect(runEndpointSmoke(url, fresh)).rejects.toThrow("HTTP 401 for an unexpired EVAL_MCP_TOKEN");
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
    await expect(runEndpointSmoke(url, fresh)).resolves.toBeUndefined();
    expect(new Headers(request.mock.calls[4][1]?.headers).get("mcp-name")).toBe("who_am_i");
    expect(request).toHaveBeenCalledTimes(5);
  });
});

describe("Step 20 eval safeguards", () => {
  it("requires an explicit target and a read-only token for its exact audience", () => {
    expect(() => loadMcpUrl({ EVAL_MCP_URL: url.href.replace("-staging", "") }, false)).toThrow();
    expect(() => loadMcpUrl({}, false)).toThrow("EVAL_MCP_URL");
    expect(() => loadMcpUrl({}, true)).toThrow("PRODUCTION_MCP_URL");
    expect(loadMcpUrl({ EVAL_MCP_URL: url.href }, false).href).toBe(url.href);
    expect(() => loadMcpUrl({ EVAL_MCP_URL: url.href + "?query=test" }, false)).toThrow();
    expect(() => validateReadOnlyToken(unsignedFixture("mcp:tools tools:read"), url)).not.toThrow();
    expect(() => validateReadOnlyToken(unsignedFixture("tools:read tools:write"), url)).toThrow();
    expect(() => validateReadOnlyToken(unsignedFixture("tools:read", "https://elsewhere.example/mcp"), url)).toThrow();
    expect(() => validateReadOnlyToken(unsignedFixture("tools:read", url.href, { jkt: "proof-bound" }), url)).toThrow();
  });

  it("disables connector defaults and rejects a missing read-only annotation", () => {
    const tools = toolMap();
    const names = new Set(tools.keys());
    const choice = connectorToolset(tools, names);
    expect(choice.default_config.enabled).toBe(false);
    expect(Object.keys(choice.configs)).toEqual([...names]);
    tools.get("view_draft")!.annotations.readOnlyHint = false;
    expect(() => connectorToolset(tools, names)).toThrow();
  });

  it("accepts omitted schema defaults and fails on extra non-default inputs", () => {
    const schema = { properties: { limit: { default: 10 } } };
    expect(matchesArguments({}, { limit: 10 }, schema)).toBe(true);
    expect(matchesArguments({ limit: 10 }, {}, schema)).toBe(true);
    expect(matchesArguments({ limit: 5 }, {}, schema)).toBe(false);
    expect(matchesArguments({}, { orgId: "foreign" }, schema)).toBe(false);
  });

  it("matches all calls, including repeated tools with different arguments, in either order", () => {
    const item = exampleCase();
    item.expectedCalls.push({ tool: "get_import_status", args: {}, widget: "ui://stockroom/dashboard.html" });
    const tools = toolMap(item);
    const draft = { type: "tool_use", name: "view_draft", input: {} };
    const latest = { type: "tool_use", name: "get_import_status", input: {} };
    const pending = { ...latest, input: { pendingOnly: true } };
    expect(checkChoice([pending, draft, latest], item, tools, false)).toBe(true);
    expect(checkChoice([pending, draft], item, tools, false)).toBe(false);
    expect(checkChoice([pending, draft, pending], item, tools, false)).toBe(false);
    expect(checkChoice([pending, draft, latest, draft], item, tools, false)).toBe(false);
  });

  it("requires a distinct successful result for every connector call", () => {
    const item = exampleCase();
    const tools = toolMap(item);
    const calls = item.expectedCalls.map(({ tool: name, args: input }, i) => ({
      type: "mcp_tool_use", name, input, id: "use_" + i, server_name: connectorServerName,
    }));
    const results = calls.map(({ id }) => ({ type: "mcp_tool_result", tool_use_id: id, is_error: false }));
    expect(checkChoice([...calls, ...results], item, tools, true)).toBe(true);
    expect(checkChoice([...calls, results[0]], item, tools, true)).toBe(false);
    expect(checkChoice([...calls, results[0], results[0]], item, tools, true)).toBe(false);
    expect(checkChoice([...calls, results[0], { ...results[1], is_error: true }], item, tools, true)).toBe(false);
    expect(checkChoice([{ ...calls[0], server_name: "other-mcp" }, calls[1], ...results], item, tools, true)).toBe(false);
  });

  it("verifies links, deduplicates shared resources, and rejects an incorrect MIME type", async () => {
    const item = exampleCase();
    const tools = toolMap(item);
    const reader = vi.fn(async (id: number, uri: string) => ({
      id, result: { contents: [{ uri, mimeType: "text/html;profile=mcp-app", text: "<!doctype html>" }] },
    }));
    await expect(verifyWidgetResources([item], tools, reader)).resolves.toBe(1);
    expect(reader).toHaveBeenCalledOnce();
    await expect(verifyWidgetResources([item], tools, async (id, uri) => ({
      id, result: { contents: [{ uri, mimeType: "text/html", text: "<!doctype html>" }] },
    }))).rejects.toThrow("wrong media type");

    tools.get("get_import_status")!._meta.ui.resourceUri = "ui://stockroom/orders-table.html";
    reader.mockClear();
    await expect(verifyWidgetResources([item], tools, reader)).rejects.toThrow("get_import_status");
    expect(reader).not.toHaveBeenCalled();
  });

  it("keeps twenty prompts, two per intent, and agrees with the manual matrix", () => {
    const cases = inventory();
    expect(cases).toHaveLength(evalCaseCount);
    expect(cases.some((item) => new Set(item.expectedCalls.map(({ widget }) => widget)).size >= 3)).toBe(true);
    const rows = resultsTemplate.split(/\r?\n/);
    for (const { id, expectedCalls } of cases) {
      const row = rows.find((line) => line.startsWith("| " + id + " |"));
      for (const { tool, widget } of expectedCalls) {
        expect(row).toContain("`" + tool + "`");
        if (widget) expect(row).toContain("`" + widget + "`");
      }
    }
  });

  it("keeps all manual cells intact, including escaped pipes and CRLF", () => {
    const cases = inventory();
    const rows = cases.map(({ id }) =>
      "| " + id + " | tool and widget | Pending | Pending | Pass | Fail | note \\| detail |"
    ).join("\r\n");
    const choice = new Map(cases.map(({ id }) => [id, "Pass"] as const));
    const updated = updateResults(rows, choice, new Map([[1, "Fail"]]));
    expect(updated).toContain("| 1 | tool and widget | Pass | Fail | Pass | Fail | note \\| detail |");
    expect(updated).toContain("| 20 | tool and widget | Pass | — | Pass | Fail | note \\| detail |");
    expect(() => updateResults(rows, new Map(), new Map())).toThrow();
  });
});
