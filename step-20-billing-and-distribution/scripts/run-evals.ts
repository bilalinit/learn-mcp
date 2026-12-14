import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { decodeJwt } from "jose";
import { z } from "zod";
import { parseEnvFile } from "./env.ts";

const protocolVersion = "2026-07-28";
export const connectorServerName = "stockroom-step-20";
export const evalCaseCount = 20;
const readScopes = new Set(["openid", "mcp:tools", "tools:read"]);
const object = z.record(z.string(), z.unknown());
const intents = z.enum(["period-review", "revenue-change", "top-products", "pending-orders", "forecast",
  "draft", "imports", "report-status", "sales-events", "policy-review"]);
const expectedCall = z.strictObject({
  tool: z.string().regex(/^[a-z][a-z_]+$/),
  args: object,
  widget: z.string().startsWith("ui://stockroom/").nullable(),
  argumentContains: z.record(z.string(), z.string().min(1)).optional(),
});
const evalCase = z.strictObject({
  id: z.number().int().min(1).max(evalCaseCount),
  intent: intents,
  prompt: z.string().min(1),
  expectedCalls: z.array(expectedCall).min(1).max(5),
  manualCheck: z.string().min(1),
});
const toolSchema = z.object({
  name: z.string(),
  description: z.string().min(1),
  inputSchema: object,
  annotations: z.object({ readOnlyHint: z.boolean().optional() }).optional(),
  _meta: z.object({
    ui: z.object({ resourceUri: z.string().optional() }).optional(),
    "ui/resourceUri": z.string().optional(),
  }).optional(),
});
const toolsPage = z.object({
  id: z.number(),
  result: z.object({ tools: z.array(toolSchema), nextCursor: z.string().optional() }),
});
const contentBlock = z.object({
  type: z.string(), id: z.string().optional(), name: z.string().optional(),
  input: z.unknown().optional(), server_name: z.string().optional(),
  tool_use_id: z.string().optional(), is_error: z.boolean().optional(),
});
const modelMessage = z.object({ content: z.array(contentBlock) });

type EvalCase = z.infer<typeof evalCase>;
type Tool = z.infer<typeof toolSchema>;
type ContentBlock = z.infer<typeof contentBlock>;
type Score = "Pass" | "Fail" | "Error";
type McpConfig = { url: URL; token: string; expiresAt: number };
type RunConfig = McpConfig & { apiKey: string; model: string };

class EvalSetupError extends Error {}
class ExpiredMcpTokenError extends EvalSetupError {
  constructor() {
    super("The EVAL_MCP_TOKEN has expired.");
  }
}

class EvalHttpError extends EvalSetupError {
  readonly status: number;

  constructor(status: number) {
    super("Evaluation endpoint returned HTTP " + status + ".");
    this.status = status;
  }
}

function required(vars: Record<string, string>, key: string): string {
  const value = vars[key]?.trim();
  if (!value) throw new EvalSetupError("Set " + key + " in the environment or .dev.vars.");
  return value;
}

export function validateReadOnlyToken(token: string, url: URL): number | undefined {
  let claims: ReturnType<typeof decodeJwt>;
  try {
    claims = decodeJwt(token);
  } catch {
    throw new EvalSetupError("EVAL_MCP_TOKEN must be an OAuth bearer JWT for the evaluation endpoint.");
  }
  const scopes = typeof claims.scope === "string" ? claims.scope.split(/\s+/).filter(Boolean) : [];
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!scopes.includes("tools:read") || scopes.some((scope) => !readScopes.has(scope)) ||
      !audiences.includes(url.href) || claims.cnf !== undefined) {
    throw new EvalSetupError("Use a bearer token scoped to tools:read and this /mcp audience.");
  }
  // The target server verifies the signature, expiry and tenant.
  return claims.exp;
}

export function loadMcpUrl(vars: Record<string, string>, production: boolean): URL {
  const name = production ? "PRODUCTION_MCP_URL" : "EVAL_MCP_URL";
  let url: URL;
  try {
    url = new URL(required(vars, name));
  } catch {
    throw new EvalSetupError("Set " + name + " to the HTTPS /mcp endpoint for the target Worker.");
  }
  const worker = production ? "learn-mcp-step-20" : "learn-mcp-step-20-staging";
  if (url.host !== worker + ".bilalsaeedwork4.workers.dev" || url.protocol !== "https:" || url.pathname !== "/mcp" ||
      url.username || url.password || url.search || url.hash) {
    throw new EvalSetupError(name + " must identify the intended HTTPS /mcp endpoint without credentials or parameters.");
  }
  return url;
}

function assertFresh(expiresAt: number): void {
  if (expiresAt <= Date.now() / 1000) throw new ExpiredMcpTokenError();
}

function mcpConfig(url: URL, token: string): McpConfig {
  const expiresAt = validateReadOnlyToken(token, url);
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) {
    throw new EvalSetupError("EVAL_MCP_TOKEN must include its OAuth expiry.");
  }
  assertFresh(expiresAt);
  return { url, token, expiresAt };
}

export function parseEvalCases(raw: unknown): EvalCase[] {
  const cases = z.array(evalCase).length(evalCaseCount).parse(raw);
  if (cases.some(({ id }, index) => id !== index + 1) ||
      intents.options.some((intent) => cases.filter((item) => item.intent === intent).length !== 2)) {
    throw new EvalSetupError("Eval cases must contain IDs 1–20 and two prompts for each dashboard intent.");
  }
  return cases;
}

async function post(url: string | URL, headers: Record<string, string>, body: unknown) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) {
    // Service bodies can contain input, tokens or personal data.
    await response.body?.cancel();
    throw new EvalHttpError(response.status);
  }
  return response;
}

function mcpHeaders(method: string) {
  return {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": protocolVersion,
    "mcp-method": method,
  };
}

async function mcpRequest(config: McpConfig, id: number, method: string, params: Record<string, unknown>) {
  assertFresh(config.expiresAt);
  try {
    const name = method === "resources/read" ? params.uri : params.name;
    const response = await post(config.url, {
      ...mcpHeaders(method),
      ...(typeof name === "string" ? { "mcp-name": name } : {}),
      authorization: "Bearer " + config.token,
    }, { jsonrpc: "2.0", id, method, params });
    return response.json() as Promise<unknown>;
  } catch (error) {
    if (error instanceof EvalHttpError && error.status === 401) {
      assertFresh(config.expiresAt);
      throw new EvalSetupError("Authenticated /mcp returned HTTP 401 for an unexpired EVAL_MCP_TOKEN.");
    }
    throw error;
  }
}

async function discoverTools(config: McpConfig): Promise<Map<string, Tool>> {
  const tools = new Map<string, Tool>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let id = 1; id <= 20; id += 1) {
    const page = toolsPage.parse(
      await mcpRequest(config, id, "tools/list", cursor ? { cursor } : {})
    );
    if (page.id !== id) throw new EvalSetupError("The tools/list response ID did not match.");
    for (const tool of page.result.tools) {
      if (tools.has(tool.name)) throw new EvalSetupError("Duplicate tool name in tools/list.");
      tools.set(tool.name, tool);
    }
    cursor = page.result.nextCursor;
    if (!cursor) return tools;
    if (cursors.has(cursor)) break;
    cursors.add(cursor);
  }
  throw new EvalSetupError("The evaluation endpoint's tools/list pagination did not terminate.");
}

export async function publicHttpSmoke(url: URL): Promise<void> {
  const options = { redirect: "error" as const, signal: AbortSignal.timeout(30_000) };
  const signIn = await fetch(new URL("/sign-in", url), options);
  await signIn.body?.cancel();
  if (signIn.status !== 200) {
    throw new EvalSetupError("GET /sign-in returned HTTP " + signIn.status + ". Expected HTTP 200.");
  }
  console.log("GET /sign-in: HTTP 200.");
  const metadataUrl = new URL("/.well-known/oauth-protected-resource/mcp", url);
  const response = await fetch(metadataUrl, {
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new EvalSetupError("OAuth resource discovery returned HTTP " + response.status + ". Expected HTTP 200.");
  }
  const metadata = z.object({
    resource: z.string(),
    authorization_servers: z.array(z.url()),
  }).safeParse(await response.json().catch(() => null));
  if (!metadata.success || metadata.data.resource !== url.href ||
      !metadata.data.authorization_servers.some((issuer) => new URL(issuer).origin === url.origin)) {
    throw new EvalSetupError("OAuth resource discovery returned an unexpected resource or issuer.");
  }
  console.log("GET /.well-known/oauth-protected-resource/mcp: HTTP 200, resource and issuer verified.");
  const denied = await fetch(url, {
    method: "POST",
    headers: mcpHeaders("tools/list"),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  await denied.body?.cancel();
  if (denied.status !== 401) {
    throw new EvalSetupError("Unauthenticated POST /mcp returned HTTP " + denied.status + ". Expected HTTP 401.");
  }
  if (!denied.headers.get("cache-control")?.split(",").some((value) => value.trim().toLowerCase() === "no-store")) {
    throw new EvalSetupError("Unauthenticated POST /mcp returned HTTP 401 without Cache-Control: no-store.");
  }
  console.log("Unauthenticated POST /mcp: HTTP 401, Cache-Control: no-store.");
}

async function authenticatedSmoke(config: McpConfig): Promise<void> {
  const tools = await discoverTools(config);
  if (tools.get("who_am_i")?.annotations?.readOnlyHint !== true) {
    throw new EvalSetupError("tools/list did not advertise the read-only who_am_i tool.");
  }
  const result = z.object({
    id: z.literal(21),
    result: z.object({
      isError: z.literal(false).optional(),
      structuredContent: z.object({
        userId: z.string().min(1),
        orgId: z.string().min(1),
      }),
    }),
  }).safeParse(await mcpRequest(config, 21, "tools/call", { name: "who_am_i", arguments: {} }));
  if (!result.success) throw new EvalSetupError("The authenticated who_am_i call failed.");
  console.log("Authenticated smoke passed: tools/list and who_am_i.");
}

export async function runEndpointSmoke(url: URL, token?: string): Promise<void> {
  await publicHttpSmoke(url);
  if (!token) {
    console.log("Authenticated smoke skipped. EVAL_MCP_TOKEN is absent.");
    return;
  }
  try {
    await authenticatedSmoke(mcpConfig(url, token));
  } catch (error) {
    if (!(error instanceof ExpiredMcpTokenError)) throw error;
    console.log(error.message + " Authenticated smoke skipped.");
  }
}

export function connectorToolset(tools: ReadonlyMap<string, Tool>, names: ReadonlySet<string>) {
  const entries = [...names].map((name) => {
    if (tools.get(name)?.annotations?.readOnlyHint !== true) {
      throw new EvalSetupError("An expected connector tool is missing or is no longer marked read-only.");
    }
    return [name, { enabled: true }] as const;
  });
  return {
    type: "mcp_toolset",
    mcp_server_name: connectorServerName,
    default_config: { enabled: false },
    configs: Object.fromEntries(entries),
  };
}

export async function verifyWidgetResources(
  cases: readonly EvalCase[],
  tools: ReadonlyMap<string, Tool>,
  readResource: (id: number, uri: string) => Promise<unknown>
): Promise<number> {
  const uris = new Set<string>();
  for (const { expectedCalls } of cases) {
    for (const { tool: name, widget } of expectedCalls) {
      const tool = tools.get(name);
      if (!tool || tool.annotations?.readOnlyHint !== true) {
        throw new EvalSetupError("Expected read-only eval tool is missing: " + name);
      }
      const current = tool._meta?.ui?.resourceUri;
      const legacy = tool._meta?.["ui/resourceUri"];
      if ((current ?? legacy ?? null) !== widget ||
          (current !== undefined && legacy !== undefined && current !== legacy)) {
        throw new EvalSetupError("Unexpected MCP Apps widget link for " + name + ".");
      }
      if (widget) uris.add(widget);
    }
  }
  const resourcePage = z.object({
    id: z.number(),
    result: z.object({ contents: z.array(z.object({ uri: z.string(), mimeType: z.string(), text: z.string() })) }),
  });
  let id = 100;
  for (const uri of uris) {
    const result = resourcePage.safeParse(await readResource(id, uri));
    if (!result.success || result.data.id !== id || !result.data.result.contents.some((item) =>
      item.uri === uri && item.mimeType === "text/html;profile=mcp-app" && item.text.trim().length > 0
    )) {
      throw new EvalSetupError("MCP Apps resource is missing or has the wrong media type: " + uri);
    }
    id += 1;
  }
  return uris.size;
}

export function matchesArguments(expected: Record<string, unknown>, actual: unknown, schema: Record<string, unknown>) {
  const parsed = object.safeParse(actual);
  if (!parsed.success) return false;
  const properties = object.safeParse(schema.properties);
  const normalized = { ...parsed.data };
  for (const [name, value] of Object.entries(normalized)) {
    if (Object.hasOwn(expected, name)) continue;
    const property = object.safeParse(properties.success ? properties.data[name] : undefined);
    if (property.success && Object.hasOwn(property.data, "default") &&
        isDeepStrictEqual(property.data.default, value)) {
      delete normalized[name];
    }
  }
  const withDefaults = { ...expected };
  for (const [name, value] of Object.entries(expected)) {
    if (Object.hasOwn(normalized, name)) continue;
    const property = object.safeParse(properties.success ? properties.data[name] : undefined);
    if (property.success && Object.hasOwn(property.data, "default") &&
        isDeepStrictEqual(property.data.default, value)) {
      delete withDefaults[name];
    }
  }
  return isDeepStrictEqual(withDefaults, normalized);
}

async function ask(config: RunConfig, prompt: string, request: Record<string, unknown>,
  connector = false): Promise<ContentBlock[]> {
  const response = await post("https://api.anthropic.com/v1/messages", {
    "x-api-key": config.apiKey,
    "anthropic-version": "2023-06-01",
    ...(connector ? { "anthropic-beta": "mcp-client-2025-11-20" } : {}),
  }, {
    model: config.model,
    max_tokens: 900,
    system: "You are the Stockroom assistant. Use the read-only tools needed for every part of the request. Use supplied IDs and dates exactly. Do not invent missing values." +
      (connector ? "" : " Call all the independent tools needed in this turn."),
    messages: [{ role: "user", content: prompt }],
    ...request,
  });
  return modelMessage.parse(await response.json()).content;
}

function matchesCall(expected: EvalCase["expectedCalls"][number], block: ContentBlock, tools: ReadonlyMap<string, Tool>) {
  const tool = tools.get(expected.tool);
  if (block.name !== expected.tool || !tool) return false;
  const parsed = object.safeParse(block.input);
  if (!parsed.success) return false;
  const actual = { ...parsed.data };
  for (const [key, keyword] of Object.entries(expected.argumentContains ?? {})) {
    const value = actual[key];
    if (typeof value !== "string" || !value.toLowerCase().includes(keyword.toLowerCase())) return false;
    delete actual[key];
  }
  return matchesArguments(expected.args, actual, tool.inputSchema);
}

export function checkChoice(blocks: ContentBlock[], item: EvalCase, tools: ReadonlyMap<string, Tool>, connector: boolean): boolean {
  const calls = blocks.filter(({ type }) => type === "mcp_tool_use" || type === "tool_use");
  if (calls.length !== item.expectedCalls.length ||
      calls.some((call) => call.type !== (connector ? "mcp_tool_use" : "tool_use"))) return false;

  // The same tool can serve multiple views with different arguments. Match each call once.
  function matchRemaining(index: number, used: Set<number>): boolean {
    if (index === item.expectedCalls.length) return true;
    return calls.some((call, position) => !used.has(position) &&
      matchesCall(item.expectedCalls[index]!, call, tools) &&
      matchRemaining(index + 1, new Set([...used, position])));
  }
  if (!matchRemaining(0, new Set())) return false;
  if (!connector) return true;

  const results = blocks.filter(({ type }) => type === "mcp_tool_result");
  return results.length === calls.length && new Set(calls.map((call) => call.id)).size === calls.length &&
    calls.every((call) => call.id && call.server_name === connectorServerName &&
      results.filter((result) => result.tool_use_id === call.id && result.is_error === false).length === 1);
}

export function updateResults(template: string, choice: ReadonlyMap<number, Score>, connector: ReadonlyMap<number, Score>) {
  const processed = new Set<number>();
  const updated = template.replace(
    /^(\| (\d+) \| [^|\r\n]+ \| )[^|\r\n]+( \| )[^|\r\n]+( \|[^\r\n]*)$/gm,
    (_line, prefix: string, idText: string, separator: string, remainder: string) => {
      const id = Number(idText);
      if (processed.has(id) || !choice.has(id)) throw new EvalSetupError("Invalid case row in evals/results.md.");
      processed.add(id);
      return prefix + choice.get(id) + separator + (connector.get(id) ?? "—") + remainder;
    }
  );
  if (processed.size !== evalCaseCount) throw new EvalSetupError("evals/results.md needs all 20 case rows.");
  return updated;
}

async function scoreRun(phase: string, id: number, evaluate: () => Promise<boolean>): Promise<Score> {
  let score: Score;
  try {
    score = await evaluate() ? "Pass" : "Fail";
  } catch (error) {
    if (error instanceof ExpiredMcpTokenError) throw error;
    if (error instanceof EvalHttpError && error.status === 401) {
      throw new EvalSetupError("The Anthropic Messages API returned HTTP 401. Check ANTHROPIC_API_KEY.");
    }
    score = "Error";
  }
  console.log(phase + " case " + id + ": " + score);
  return score;
}

async function recordEvalMode(mode: "paid" | "fallback"): Promise<void> {
  if (process.env.GITHUB_OUTPUT) {
    const started = mode === "paid" ? "paid_started=true\n" : "";
    await appendFile(process.env.GITHUB_OUTPUT, "mode=" + mode + "\n" + started);
  }
}

async function main() {
  const stepDir = path.resolve(import.meta.dirname, "..");
  const evalDir = path.join(stepDir, "evals");
  const vars = {
    ...parseEnvFile(path.join(stepDir, ".dev.vars")),
    ...Object.fromEntries(Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined
    )),
  };
  const token = vars.EVAL_MCP_TOKEN?.trim();
  if (process.argv.includes("--smoke")) {
    const production = process.argv.includes("--production");
    const url = loadMcpUrl(vars, production);
    if (production) await publicHttpSmoke(url);
    else await runEndpointSmoke(url, token);
    return;
  }
  const cases = parseEvalCases(JSON.parse(await readFile(path.join(evalDir, "prompts.json"), "utf8")));
  const template = await readFile(path.join(evalDir, "results.md"), "utf8");
  const sampleScores = new Map(cases.map(({ id }) => [id, "Pass" as const]));
  updateResults(template, sampleScores, new Map());
  if (!process.argv.includes("--paid") && !process.argv.includes("--links")) {
    console.log("Validated 20 prompts and the results template. Use evals/results.md for the manual pass.");
    await recordEvalMode("fallback");
    return;
  }
  const mcp = mcpConfig(loadMcpUrl(vars, false), required(vars, "EVAL_MCP_TOKEN"));
  const toolMap = await discoverTools(mcp);
  const links = await verifyWidgetResources(cases, toolMap, (id, uri) => mcpRequest(mcp, id, "resources/read", { uri }));
  console.log("Verified " + links + " distinct MCP Apps resources and their tool links.");
  if (!process.argv.includes("--paid")) return;

  const config = { ...mcp, apiKey: required(vars, "ANTHROPIC_API_KEY"), model: required(vars, "EVAL_MODEL") };
  const names = new Set(cases.flatMap(({ expectedCalls }) => expectedCalls.map((call) => call.tool)));
  const toolset = connectorToolset(toolMap, names);
  const choice = new Map<number, Score>();
  const connector = new Map<number, Score>();
  await recordEvalMode("paid");
  const definitions = [...toolMap.values()].filter((tool) => tool.annotations?.readOnlyHint === true).map((tool) => ({
    name: tool.name, description: tool.description, input_schema: tool.inputSchema,
  }));
  // Use the short-lived bearer token first. Choice-only cases do not send it.
  for (const item of cases) {
    connector.set(item.id, await scoreRun("Connector", item.id, async () => {
      assertFresh(config.expiresAt);
      const blocks = await ask(config, item.prompt, {
        mcp_servers: [{
          type: "url",
          name: connectorServerName,
          url: config.url.href,
          authorization_token: config.token,
        }],
        tools: [toolset],
      }, true);
      const passed = checkChoice(blocks, item, toolMap, true);
      if (!passed) assertFresh(config.expiresAt);
      return passed;
    }));
  }
  for (const item of cases) {
    choice.set(item.id, await scoreRun("Choice", item.id, async () =>
      checkChoice(await ask(config, item.prompt, { tools: definitions }), item, toolMap, false)
    ));
  }
  const resultsDir = path.join(stepDir, ".cloudflare");
  await mkdir(resultsDir, { recursive: true });
  await writeFile(path.join(resultsDir, "step20-eval-results.md"), updateResults(template, choice, connector));
  const passed = (scores: ReadonlyMap<number, Score>) => [...scores.values()].filter((score) => score === "Pass").length;
  console.log(`Choice ${passed(choice)}/${cases.length}; connector ${passed(connector)}/${cases.length}. See .cloudflare/step20-eval-results.md.`);
  if (passed(choice) !== cases.length || passed(connector) !== cases.length) process.exitCode = 1;
}

if (import.meta.main) {
  main().catch(async (error: unknown) => {
    if (error instanceof ExpiredMcpTokenError) {
      console.log(error.message + " Evaluation stopped. Use evals/results.md for the manual pass.");
      if (process.argv.includes("--links") || process.argv.includes("--paid")) process.exitCode = 1;
      await recordEvalMode("fallback");
      return;
    }
    console.error(error instanceof EvalSetupError ? error.message : "Evaluation failed. Check the local inventory and configured endpoint.");
    process.exitCode = 1;
  });
}
