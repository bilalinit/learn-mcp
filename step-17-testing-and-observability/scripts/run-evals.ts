import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { decodeJwt } from "jose";
import { z } from "zod";
import { parseEnvFile } from "./env.ts";

const protocolVersion = "2026-07-28";
const connectorServerName = "stockroom-staging";
export const connectorCases = new Map([
  [1, "list_orders"], [6, "get_sales_summary"], [18, "describe_schema"],
  [24, "list_recent_events"], [30, "get_report_status"],
]);
const readScopes = new Set(["openid", "mcp:tools", "tools:read"]);
const fixtureVariables = {
  customerId: "EVAL_CUSTOMER_ID", productId: "EVAL_PRODUCT_ID",
  cursor: "EVAL_ORDER_CURSOR", importId: "EVAL_IMPORT_ID", runId: "EVAL_REPORT_RUN_ID",
} as const;
const fixtureKey = z.enum(["customerId", "productId", "cursor", "importId", "runId"]);
const object = z.record(z.string(), z.unknown());
const evalCase = z.strictObject({
  id: z.number().int().min(1).max(30),
  prompt: z.string().min(1),
  tool: z.string().regex(/^[a-z][a-z_]+$/),
  args: object,
  widget: z.string().startsWith("ui://stockroom/").nullable(),
  manualCheck: z.string().optional(),
});
const toolSchema = z.object({
  name: z.string(),
  description: z.string().min(1),
  inputSchema: object,
  annotations: z.object({ readOnlyHint: z.boolean().optional() }).optional(),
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
type RunConfig = { apiKey: string; model: string; url: URL; token: string };

class EvalSetupError extends Error {}

function required(vars: Record<string, string>, key: string): string {
  const value = vars[key]?.trim();
  if (!value) throw new EvalSetupError("Set " + key + " in .dev.vars.");
  return value;
}

export function validateReadOnlyToken(token: string, url: URL): void {
  let claims: ReturnType<typeof decodeJwt>;
  try {
    claims = decodeJwt(token);
  } catch {
    throw new EvalSetupError("EVAL_MCP_TOKEN must be a staging OAuth bearer JWT.");
  }
  const scopes = typeof claims.scope === "string" ? claims.scope.split(/\s+/).filter(Boolean) : [];
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!scopes.includes("tools:read") || scopes.some((scope) => !readScopes.has(scope)) ||
      !audiences.includes(url.href) || claims.cnf !== undefined) {
    throw new EvalSetupError("Use a staging bearer token scoped to tools:read and this /mcp audience.");
  }
  // The signature, expiry and tenant are verified by the staging server on tools/list.
}

function loadConfig(vars: Record<string, string>, apiKey: string): RunConfig {
  let url: URL;
  try {
    url = new URL(required(vars, "EVAL_MCP_URL"));
  } catch {
    throw new EvalSetupError("Set EVAL_MCP_URL to a dedicated HTTPS staging /mcp endpoint.");
  }
  if (url.protocol !== "https:" || url.pathname !== "/mcp" ||
      url.username || url.password || url.search || url.hash) {
    throw new EvalSetupError("EVAL_MCP_URL must be an HTTPS /mcp URL without credentials or parameters.");
  }
  const token = required(vars, "EVAL_MCP_TOKEN");
  validateReadOnlyToken(token, url);
  return { apiKey, model: required(vars, "EVAL_MODEL"), url, token };
}

function resolveFixtures(value: unknown, vars: Record<string, string>): unknown {
  if (typeof value === "string") {
    return value.replace(/\{\{([A-Za-z]+)\}\}/g, (_match, key: string) => {
      const parsed = fixtureKey.safeParse(key);
      if (!parsed.success) throw new EvalSetupError("The eval inventory contains an unknown fixture key.");
      return required(vars, fixtureVariables[parsed.data]);
    });
  }
  if (Array.isArray(value)) return value.map((entry) => resolveFixtures(entry, vars));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(
      ([key, entry]) => [key, resolveFixtures(entry, vars)]
    ));
  }
  return value;
}

async function readCases(dir: string, vars: Record<string, string>): Promise<EvalCase[]> {
  const raw: unknown = JSON.parse(await readFile(path.join(dir, "prompts.json"), "utf8"));
  const cases = z.array(evalCase).length(30).parse(resolveFixtures(raw, vars));
  if (cases.some(({ id, tool }, index) => id !== index + 1 ||
      (connectorCases.has(id) && connectorCases.get(id) !== tool))) {
    throw new EvalSetupError("Eval cases must contain IDs 1–30 and the five pinned connector tools.");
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
    throw new EvalSetupError("Evaluation endpoint returned HTTP " + response.status + ".");
  }
  return response;
}

async function discoverTools(config: RunConfig): Promise<Map<string, Tool>> {
  const tools = new Map<string, Tool>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let id = 1; id <= 20; id += 1) {
    const result = await post(config.url, {
      authorization: "Bearer " + config.token,
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": protocolVersion,
      "mcp-method": "tools/list",
    }, { jsonrpc: "2.0", id, method: "tools/list", params: cursor ? { cursor } : {} });
    const page = toolsPage.parse(await result.json());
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
  throw new EvalSetupError("The staging tools/list pagination did not terminate.");
}

export function connectorToolset(tools: ReadonlyMap<string, Tool>) {
  const entries = [...connectorCases.values()].map((name) => {
    if (tools.get(name)?.annotations?.readOnlyHint !== true) {
      throw new EvalSetupError("A pinned connector tool is missing or no longer marked read-only.");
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
    system: "You are the Stockroom assistant. Use the best matching tool when it applies. Use supplied IDs and fields exactly. Do not invent missing values.",
    messages: [{ role: "user", content: prompt }],
    ...request,
  });
  return modelMessage.parse(await response.json()).content;
}

export function checkChoice(blocks: ContentBlock[], item: EvalCase, tool: Tool, connector: boolean): boolean {
  const calls = blocks.filter(({ type }) => type === "mcp_tool_use" || type === "tool_use");
  const [call] = calls;
  if (calls.length !== 1 || !call || call.type !== (connector ? "mcp_tool_use" : "tool_use") ||
      call.name !== item.tool ||
      !matchesArguments(item.args, call.input, tool.inputSchema)) return false;
  if (!connector) return true;
  const results = blocks.filter(({ type }) => type === "mcp_tool_result");
  return call.server_name === connectorServerName && Boolean(call.id) &&
    results.length === 1 && results[0].tool_use_id === call.id && results[0].is_error === false;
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
  if (processed.size !== 30) throw new EvalSetupError("evals/results.md needs all 30 case rows.");
  return updated;
}

async function scoreRun(phase: string, id: number, evaluate: () => Promise<boolean>): Promise<Score> {
  let score: Score;
  try {
    score = await evaluate() ? "Pass" : "Fail";
  } catch {
    score = "Error";
  }
  console.log(phase + " case " + id + ": " + score);
  return score;
}

async function main() {
  const stepDir = path.resolve(import.meta.dirname, "..");
  const evalDir = path.join(stepDir, "evals");
  const vars = parseEnvFile(path.join(stepDir, ".dev.vars"));
  const apiKey = vars.ANTHROPIC_API_KEY?.trim();
  if (!apiKey) {
    console.log("Automated evals skipped: ANTHROPIC_API_KEY is absent from .dev.vars. Use evals/results.md for the 30-case manual pass.");
    return;
  }
  const config = loadConfig(vars, apiKey);
  const cases = await readCases(evalDir, vars);
  const resultsPath = path.join(evalDir, "results.md");
  const template = await readFile(resultsPath, "utf8");
  const toolMap = await discoverTools(config);
  const toolset = connectorToolset(toolMap);
  if (cases.some((item) => !toolMap.has(item.tool))) {
    throw new EvalSetupError("At least one expected eval tool is missing from authenticated tools/list.");
  }
  const choice = new Map<number, Score>();
  const connector = new Map<number, Score>();
  // Check the results template before spending on the model API.
  updateResults(template, new Map(cases.map(({ id }) => [id, "Pass"])), connector);
  const definitions = [...toolMap.values()].map((tool) => ({
    name: tool.name, description: tool.description, input_schema: tool.inputSchema,
  }));
  for (const item of cases) {
    const tool = toolMap.get(item.tool)!;
    choice.set(item.id, await scoreRun("Choice", item.id, async () =>
      checkChoice(await ask(config, item.prompt, { tools: definitions }), item, tool, false)
    ));
  }
  for (const item of cases.filter(({ id }) => connectorCases.has(id))) {
    const tool = toolMap.get(item.tool)!;
    connector.set(item.id, await scoreRun("Connector", item.id, async () =>
      checkChoice(await ask(config, item.prompt, {
        mcp_servers: [{
          type: "url",
          name: connectorServerName,
          url: config.url.href,
          authorization_token: config.token,
        }],
        tools: [toolset],
      }, true), item, tool, true)
    ));
  }
  // Re-read the table so edits made in the manual columns during the run are preserved.
  await writeFile(resultsPath, updateResults(await readFile(resultsPath, "utf8"), choice, connector));
  const passed = (scores: ReadonlyMap<number, Score>) => [...scores.values()].filter((score) => score === "Pass").length;
  console.log("Choice " + passed(choice) + "/30; connector " + passed(connector) + "/5. Updated evals/results.md.");
  if (passed(choice) !== 30 || passed(connector) !== 5) process.exitCode = 1;
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof EvalSetupError ? error.message : "Evaluation failed. Check the local fixture files and staging connection.");
    process.exitCode = 1;
  });
}
