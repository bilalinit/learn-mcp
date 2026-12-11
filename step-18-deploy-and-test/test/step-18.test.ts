/// <reference types="@cloudflare/vitest-plugin/types" />
import { SELF, applyD1Migrations, env, type D1Migration } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { forTenantOnClient, resolveDatabaseUrl, withPgClient } from "../src/db/client";
import { AUDITED_TOOLS } from "../src/security/audit";
import type { SpanProvider, TraceOrigin } from "../src/observability/trace";
import { buildOrderIdForImportRow, ORDER_IMPORT_QUEUE_NAME, type OrderImportBatchMessage } from "../src/queues/types";
import {
  authorizeAndExchangeToken, clearAuthDb, createDeterministicOrgToken,
  DEFAULT_CLAUDE_REDIRECT_URI, postMcp, registerDcrClient, signUpUser,
  type CallToolResult, type DiscoverResult, type ListToolsResult, type TokenBundle,
} from "./helpers/mcp-oauth";
import { expectedTools, requiredInputs } from "./fixtures/step-18-contract";
import { MCP_POST_BODY_LIMIT } from "../src/security/mcp-body";

const runtime = env as typeof env & { TEST_MIGRATIONS: D1Migration[]; TEST_DATABASE_URL: string };
const suffix = crypto.randomUUID().slice(0, 8);
const company = "org_step18_a_" + suffix;
const otherCompany = "org_step18_b_" + suffix;
const customer = "customer_step18_" + suffix;
const product = "product_step18_" + suffix;
const markers = ["orgId", "org_id", "userId", "user_id", "companyId", "company_id"];
const origin: TraceOrigin = { traceId: "f".repeat(32), spanId: "a".repeat(16), traceFlags: 1 };
const consumeContext: TraceOrigin = { traceId: "b".repeat(32), spanId: "c".repeat(16), traceFlags: 1 };

interface RecordedSpan {
  name: string;
  attributes: Record<string, unknown>;
  links: TracingSpanLink[];
}

function traceRecorder(context: TraceOrigin, records: RecordedSpan[]) {
  const provider: SpanProvider = {
    getActiveSpan: () => ({ isTraced: true, spanContext: () => context }),
    async enterSpan(name, callback) {
      const record: RecordedSpan = { name, attributes: {}, links: [] };
      records.push(record);
      const span = {
        isTraced: true,
        spanContext: () => context,
        setAttribute(key: string, value: unknown) { record.attributes[key] = value; return this; },
        setStatus() { return this; },
        addLink(link: TracingSpanLink) { record.links.push(link); return this; },
      } as unknown as Span;
      return callback(span);
    },
  };
  return { tracing: provider, waitUntil: (task: Promise<unknown>) => { void task; } } as ExecutionContext;
}

function assertNoTenantFields(schema: unknown): void {
  if (typeof schema !== "object" || schema === null) return;
  if (Array.isArray(schema)) {
    schema.forEach(assertNoTenantFields);
    return;
  }
  for (const [key, value] of Object.entries(schema)) {
    if (key === "properties" && typeof value === "object" && value !== null) {
      expect(Object.keys(value).filter((name) => markers.includes(name))).toEqual([]);
    }
    assertNoTenantFields(value);
  }
}

async function addMember(name: string, scopes: string): Promise<TokenBundle> {
  const fetcher = (request: Request) => SELF.fetch(request);
  const { userId, jar } = await signUpUser(fetcher, {
    name, email: name.toLowerCase() + "." + suffix + "@example.test", password: "SyntheticPassword!2026",
  });
  await runtime.DB.prepare(
    'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)'
  ).bind(crypto.randomUUID(), company, userId, "member", new Date().toISOString()).run();
  const clientId = await registerDcrClient(fetcher, DEFAULT_CLAUDE_REDIRECT_URI, name);
  return authorizeAndExchangeToken(fetcher, jar, {
    clientId, redirectUri: DEFAULT_CLAUDE_REDIRECT_URI, scopes, selectOrganizationId: company,
  });
}

function queuedMessage(body: OrderImportBatchMessage, attempts: number) {
  const ack = vi.fn();
  const retry = vi.fn();
  const batch: MessageBatch<unknown> = {
    queue: ORDER_IMPORT_QUEUE_NAME,
    messages: [{
      id: "synthetic-step-18-message", timestamp: new Date(), body, attempts, ack, retry,
    }],
    metadata: { metrics: { backlogCount: 1, backlogBytes: 0 } },
    ackAll: ack,
    retryAll: retry,
  };
  return { batch, ack, retry };
}

describe("Step 18 authenticated MCP contracts and background lifecycle", () => {
  let dbUrl = "";
  let admin: TokenBundle;
  let member: TokenBundle;
  let noToolScopes: TokenBundle;
  let outsider: TokenBundle;
  const fullScopes = "openid mcp:tools tools:read tools:write tools:admin tools:destructive";

  beforeAll(async () => {
    await applyD1Migrations(runtime.DB, runtime.TEST_MIGRATIONS);
    await clearAuthDb(runtime.DB);
    dbUrl = resolveDatabaseUrl({ DATABASE_URL: runtime.TEST_DATABASE_URL });
    admin = await createDeterministicOrgToken(runtime.DB, {
      name: "Lifecycle Admin", email: "lifecycle.admin." + suffix + "@example.test",
      orgId: company, companyName: "Lifecycle fixtures",
    });
    outsider = await createDeterministicOrgToken(runtime.DB, {
      name: "Lifecycle Outsider", email: "lifecycle.outside." + suffix + "@example.test",
      orgId: otherCompany, companyName: "Other lifecycle fixtures",
    });
    member = await addMember("Member", fullScopes);
    noToolScopes = await addMember("Scopeprobe", "openid mcp:tools");

    await withPgClient(dbUrl, (client) => forTenantOnClient(client, company, async () => {
      await client.query("INSERT INTO public.categories (org_id, category_id, name, tax_rate) VALUES ($1, $2, $3, 0)",
        [company, "category", "Lifecycle"]);
      await client.query("INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, $2, $3, $4, $5)",
        [company, customer, "Synthetic Customer", "customer@example.test", "Karachi"]);
      await client.query("INSERT INTO public.products (org_id, product_id, sku, name, catalog_price, category_id) VALUES ($1, $2, $3, $4, 10, $5)",
        [company, product, "SKU-LIFECYCLE", "Synthetic Product", "category"]);
    }));
  });

  afterAll(async () => {
    try {
      if (!dbUrl) return;
      await withPgClient(dbUrl, (client) => forTenantOnClient(client, company, async () => {
        for (const table of ["event_outbox", "order_import_rows", "order_imports", "order_items", "orders", "products", "customers", "categories"]) {
          await client.query("DELETE FROM public." + table + " WHERE org_id = $1", [company]);
        }
      }));
    } finally {
      await clearAuthDb(runtime.DB);
    }
  });

  it("advertises the expected tools, tight input/output contracts and no prompts, and challenges each tool's exact OAuth scopes", async () => {
    const unauthenticated = await postMcp(1, "tools/list", {});
    expect(unauthenticated.status).toBe(401);
    const discovery = await postMcp<DiscoverResult>(2, "server/discover", {}, admin.accessToken);
    expect(discovery.status).toBe(200);
    expect(discovery.body.result?.capabilities).toHaveProperty("tools");
    expect(discovery.body.result?.capabilities).not.toHaveProperty("prompts");

    const listed = await postMcp<ListToolsResult>(3, "tools/list", {}, admin.accessToken);
    expect(listed.status).toBe(200);
    const tools = listed.body.result?.tools ?? [];
    expect(tools.map(({ name }) => name).sort()).toEqual(Object.keys(expectedTools).sort());
    expect([...AUDITED_TOOLS].sort()).toEqual(Object.keys(expectedTools).sort());

    for (const [index, tool] of tools.entries()) {
      const expected = expectedTools[tool.name as keyof typeof expectedTools];
      expect(tool.description, tool.name).toBeTruthy();
      expect(tool.inputSchema, tool.name).toMatchObject({ type: "object", additionalProperties: false });
      expect(Object.keys(tool.inputSchema?.properties ?? {}).sort(), tool.name)
        .toEqual([...expected.properties].sort());
      const actualRequired = (tool.inputSchema as { required?: string[] })?.required ?? [];
      expect([...actualRequired].sort(), tool.name)
        .toEqual([...(requiredInputs[tool.name as keyof typeof expectedTools] ?? [])].sort());
      expect(tool.outputSchema, tool.name).toMatchObject({ type: "object" });
      expect(tool.annotations, tool.name).toMatchObject(expected.annotations);
      assertNoTenantFields(tool.inputSchema);

      const refused = await postMcp<CallToolResult>(10 + index, "tools/call",
        { name: tool.name, arguments: {} }, noToolScopes.accessToken, tool.name);
      expect(refused.status, tool.name).toBe(403);
      const required = /(?:^|,\s*)scope="([^"]+)"/.exec(refused.headers.get("www-authenticate") ?? "")?.[1];
      expect(required?.split(" ").sort(), tool.name).toEqual([...expected.scopes].sort());
    }
  });

  it("returns HTTP 413 for an oversized authenticated POST with no declared length", async () => {
    const response = await postMcp<CallToolResult>(49, "tools/call", {
      name: "list_orders", arguments: { marker: "x".repeat(MCP_POST_BODY_LIMIT) },
    }, admin.accessToken, "list_orders");
    expect(response.status).toBe(413);
    expect(response.body.error?.message).toBe("MCP POST bodies are limited to 256 KiB.");
  });

  it("respects same-company roles and rejects malformed and client-supplied tenant input", async () => {
    const allowed = await postMcp<CallToolResult>(50, "tools/call",
      { name: "list_company_members", arguments: {} }, admin.accessToken, "list_company_members");
    expect(allowed.body.result?.isError).not.toBe(true);
    expect(allowed.body.result?.structuredContent?.members).toEqual(expect.arrayContaining([
      expect.objectContaining({ userId: member.userId, role: "member" }),
    ]));
    const denied = await postMcp<CallToolResult>(51, "tools/call",
      { name: "list_company_members", arguments: {} }, member.accessToken, "list_company_members");
    expect(denied.body.result?.isError).toBe(true);
    expect(denied.body.result?.structuredContent).toEqual({ errorType: "forbidden" });
    const foreign = await postMcp<CallToolResult>(52, "tools/call",
      { name: "list_company_members", arguments: {} }, outsider.accessToken, "list_company_members");
    expect(JSON.stringify(foreign.body.result)).not.toContain(member.userId);

    for (const [index, args] of [{ limit: "five" }, { orgId: otherCompany }, { userId: admin.userId }].entries()) {
      const invalid = await postMcp<CallToolResult>(53 + index, "tools/call",
        { name: "list_orders", arguments: args }, admin.accessToken, "list_orders");
      expect(invalid.body.error ?? invalid.body.result?.isError).toBeTruthy();
      expect(invalid.body.result?.structuredContent).toBeUndefined();
    }
  });

  it("correlates the authenticated import with queue retry, commits one event, and blocks a revoked caller's retry", async () => {
    const records: RecordedSpan[] = [];
    const sent: OrderImportBatchMessage[] = [];
    const send = vi.spyOn(runtime.ORDER_IMPORTS_QUEUE, "sendBatch").mockImplementation(async (entries) => {
      for (const item of entries) sent.push(structuredClone(item.body as OrderImportBatchMessage));
      return { metadata: { metrics: { backlogCount: sent.length, backlogBytes: 0 } } };
    });
    const eventSend = vi.spyOn(runtime.EVENTS_QUEUE, "send").mockResolvedValue({
      metadata: { metrics: { backlogCount: 1, backlogBytes: 0 } },
    });
    const auditLines = vi.spyOn(console, "log").mockImplementation(() => {});
    const errorLines = vi.spyOn(console, "error").mockImplementation(() => {});
    const producer = traceRecorder(origin, records);
    const consumer = traceRecorder(consumeContext, records);
    const fetcher = (request: Request) => worker.fetch(request, runtime, producer);
    const args = { csv: "customer_id,product_id,quantity\n" + customer + "," + product + ",2" };

    async function enqueue(id: number): Promise<OrderImportBatchMessage> {
      const response = await postMcp<CallToolResult>(id, "tools/call",
        { name: "bulk_import_orders", arguments: args }, admin.accessToken, "bulk_import_orders", fetcher);
      expect(response.body.result?.structuredContent?.status).toBe("queued");
      const envelope = sent[sent.length - 1];
      expect(response.body.result?.structuredContent?.importId).toBe(envelope.importId);
      expect(envelope.tenantEnvelope).toMatchObject({ orgId: company, userId: admin.userId, traceOrigin: origin });
      return envelope;
    }

    async function attempt(payload: OrderImportBatchMessage, number: number, transient = false) {
      const message = queuedMessage(payload, number);
      const injected = transient
        ? vi.spyOn(runtime.DB, "prepare").mockImplementationOnce(() => {
            throw new Error("SQL transient synthetic-private@example.test");
          })
        : undefined;
      try {
        await worker.queue(message.batch, runtime, consumer);
      } finally {
        injected?.mockRestore();
      }
      return message;
    }

    try {
      const first = await enqueue(70);
      expect((await attempt(first, 1, true)).retry).toHaveBeenCalledOnce();
      const second = await attempt(first, 2);
      expect(second.ack).toHaveBeenCalledOnce();
      expect(second.retry).not.toHaveBeenCalled();
      expect((await attempt(first, 3)).ack).toHaveBeenCalledOnce();

      const status = await postMcp<CallToolResult>(71, "tools/call",
        { name: "get_import_status", arguments: { importId: first.importId } },
        admin.accessToken, "get_import_status");
      expect(status.body.result?.structuredContent).toMatchObject({ status: "completed", rowsDone: 1 });
      const foreign = await postMcp<CallToolResult>(72, "tools/call",
        { name: "get_import_status", arguments: { importId: first.importId } },
        outsider.accessToken, "get_import_status");
      expect(foreign.body.result?.isError).toBe(true);
      expect(foreign.body.result?.structuredContent).toEqual({ errorType: "not_found" });
      const orderId = buildOrderIdForImportRow(first.importId, 1);
      const events = await postMcp<CallToolResult>(73, "tools/call",
        { name: "list_recent_events", arguments: { eventName: "order.created" } },
        admin.accessToken, "list_recent_events");
      expect(events.body.result?.structuredContent?.events).toEqual([
        expect.objectContaining({ data: expect.objectContaining({ orderId }) }),
      ]);

      const revoked = await enqueue(74);
      expect((await attempt(revoked, 1, true)).retry).toHaveBeenCalledOnce();
      await runtime.DB.prepare('DELETE FROM "member" WHERE organizationId = ? AND userId = ?')
        .bind(company, admin.userId).run();
      expect((await attempt(revoked, 2)).ack).toHaveBeenCalledOnce();
      await withPgClient(dbUrl, (client) => forTenantOnClient(client, company, async () => {
        const row = await client.query("SELECT status FROM public.order_imports WHERE org_id = $1 AND import_id = $2", [company, revoked.importId]);
        expect(row.rows).toEqual([{ status: "refused" }]);
        const orders = await client.query("SELECT order_id FROM public.orders WHERE org_id = $1", [company]);
        expect(orders.rows).toEqual([{ order_id: orderId }]);
      }));

      for (const [payload, attempts] of [[first, [1, 2, 3]], [revoked, [1, 2]]] as const) {
        const correlationId = payload.tenantEnvelope.requestId;
        const consume = records.filter(({ name, attributes }) => name === "queue.order_import.consume" &&
          attributes["stockroom.request_id"] === correlationId);
        expect(consume.map(({ attributes }) => attributes["stockroom.attempt"])).toEqual(attempts);
        expect(consume.map(({ attributes }) => attributes["stockroom.outcome"]))
          .toEqual(attempts.map((attempt) => attempt === 1 ? "retry" : "ack"));
        for (const traced of consume) expect(traced.links).toEqual([{ context: origin }]);
        expect(records).toEqual(expect.arrayContaining([
          expect.objectContaining({ name: "queue.order_import.send",
            attributes: expect.objectContaining({ "stockroom.request_id": correlationId }) }),
        ]));
      }
      expect(records).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: "db.tenant_transaction",
          attributes: expect.objectContaining({ "stockroom.request_id": first.tenantEnvelope.requestId }) }),
        expect.objectContaining({ name: "queue.events.send",
          attributes: expect.objectContaining({ "stockroom.origin_trace_id": origin.traceId }) }),
      ]));
      const logs = JSON.stringify(auditLines.mock.calls);
      expect(logs).toContain('"reason":"not_member"');
      expect(logs).toContain(revoked.tenantEnvelope.requestId);
      expect(logs).not.toContain(admin.userId);
      expect(JSON.stringify(errorLines.mock.calls)).not.toContain("synthetic-private@example.test");
      expect(eventSend).toHaveBeenCalledOnce();
    } finally {
      send.mockRestore();
      eventSend.mockRestore();
      auditLines.mockRestore();
      errorLines.mockRestore();
    }
  });
});
