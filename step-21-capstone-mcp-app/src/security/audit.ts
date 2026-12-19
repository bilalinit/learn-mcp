import { requestIdPattern } from "../observability/trace";
import { isToolErrorType, type ToolErrorType } from "./tool-errors";

export const AUDITED_TOOLS = [
  "who_am_i",
  "list_my_companies",
  "list_company_members",
  "invite_member",
  "update_member_role",
  "remove_member",
  "get_dashboard_summary",
  "list_stock",
  "list_customers",
  "manage_customer",
  "list_suppliers",
  "manage_product_or_pack",
  "manage_supplier",
  "list_reservations",
  "reserve_stock",
  "cancel_reservation",
  "record_dispatch",
  "quarantine_or_dispose_stock",
  "open_purchasing_workspace",
  "list_or_get_purchase_orders",
  "create_purchase_order",
  "edit_purchase_order",
  "decide_purchase_order",
  "record_receipt",
  "propose_price_revision",
  "decide_price_revision",
  "list_stock_adjustments",
  "request_stock_adjustment",
  "decide_stock_adjustment",
  "manage_purchasing_policy",
  "import_opening_inventory",
  "list_audit_and_events",
  "export_company_data",
] as const;

const auditedTools = new Set<string>(AUDITED_TOOLS);
const auditBodyLimit = 1024 * 1024;
const auditBodyTimeoutMs = 25_000;
type Actor = { orgId: string; userId: string };
type ErrorType = ToolErrorType
  | "unauthenticated"
  | "payload_too_large"
  | "protocol_error"
  | "response_unavailable";
export type McpRequestAudit = {
  setActor(actor: Actor): void;
  inspectBody(body: Uint8Array): void;
};
type ToolResult =
  | { result: "ok" | "input_required"; errorType: null }
  | { result: "refused" | "error"; errorType: ErrorType };

type ToolCall = { tool: string; id: unknown };

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseToolCall(value: unknown): ToolCall | undefined {
  const request = asRecord(value);
  if (request?.method !== "tools/call") return undefined;
  const name = asRecord(request.params)?.name;
  return {
    tool: typeof name === "string" && auditedTools.has(name) ? name : "unknown_tool",
    id: request.id,
  };
}

function classifyRpc(value: unknown): ToolResult | undefined {
  const response = asRecord(value);
  if (!response) return undefined;
  if (response.error !== undefined) {
    const code = asRecord(response.error)?.code;
    if (code === -32603) return { result: "error", errorType: "internal" };
    if (code === -32600 || code === -32602 || code === -32700) {
      return { result: "refused", errorType: "invalid_request" };
    }
    return { result: "error", errorType: "protocol_error" };
  }
  const result = asRecord(response.result);
  if (!result) return undefined;
  if (result.resultType === "input_required" ||
      asRecord(result.structuredContent)?.confirmationRequired === true) {
    return { result: "input_required", errorType: null };
  }
  if (result.isError === true) {
    const candidate = asRecord(result.structuredContent)?.errorType;
    const errorType = isToolErrorType(candidate) ? candidate : "tool_error";
    const refused = errorType === "forbidden" || errorType === "rate_limited" ||
      errorType === "invalid_request" || errorType === "not_found";
    return { result: refused ? "refused" : "error", errorType };
  }
  return { result: "ok", errorType: null };
}

export function parseToolCallAudit(requestJson: unknown, responseJson: unknown) {
  const call = parseToolCall(requestJson);
  const result = classifyRpc(responseJson);
  return call && result ? { tool: call.tool, ...result } : undefined;
}

function classifySse(call: ToolCall, event: string): ToolResult | undefined {
  const lines = event.split(/\r?\n/).filter((line) => line.startsWith("data:"));
  if (lines.length === 0) return undefined;
  try {
    const payload = asRecord(JSON.parse(lines.map((line) => line.slice(5).replace(/^ /, "")).join("\n")));
    return payload && payload.id === call.id ? classifyRpc(payload) : undefined;
  } catch {
    return undefined;
  }
}

export function parseToolCallAuditFromSse(requestJson: unknown, text: string) {
  const call = parseToolCall(requestJson);
  if (!call) return undefined;
  for (const event of text.split(/\r?\n\r?\n/)) {
    const result = classifySse(call, event);
    if (result) return { tool: call.tool, ...result };
  }
  return undefined;
}

async function readBody<T>(
  source: { body: ReadableStream<Uint8Array> | null },
  inspect: (chunk: string, end: boolean) => T | undefined
): Promise<T | undefined> {
  const reader = source.body?.getReader();
  if (!reader) return undefined;
  const decoder = new TextDecoder();
  let bytes = 0;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void reader.cancel().catch(() => {});
  }, auditBodyTimeoutMs);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (timedOut) return undefined;
      if (done) return inspect(decoder.decode(), true);
      bytes += value.byteLength;
      if (bytes > auditBodyLimit) return undefined;
      const result = inspect(decoder.decode(value, { stream: true }), false);
      if (result !== undefined) return result;
    }
  } finally {
    clearTimeout(timer);
    // Awaiting cancellation of one tee branch can block on the other branch.
    void reader.cancel().catch(() => {});
  }
}

async function readJson(source: { body: ReadableStream<Uint8Array> | null }): Promise<unknown> {
  let text = "";
  return readBody(source, (chunk, end) => {
    text += chunk;
    return end ? JSON.parse(text) as unknown : undefined;
  });
}

async function responseOutcome(call: ToolCall, response: Response): Promise<ToolResult> {
  switch (response.status) {
    case 400: return { result: "refused", errorType: "invalid_request" };
    case 401: return { result: "refused", errorType: "unauthenticated" };
    case 403: return { result: "refused", errorType: "forbidden" };
    case 413: return { result: "refused", errorType: "payload_too_large" };
    case 429: return { result: "refused", errorType: "rate_limited" };
  }
  if (response.status >= 500) return { result: "error", errorType: "internal" };
  try {
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      const result = classifyRpc(await readJson(response));
      if (result) return result;
    }
    if (contentType.includes("text/event-stream")) {
      let buffer = "";
      const result = await readBody(response, (chunk, end) => {
        buffer += chunk;
        for (;;) {
          const separator = /\r?\n\r?\n/.exec(buffer);
          if (!separator) return end ? classifySse(call, buffer) : undefined;
          const event = buffer.slice(0, separator.index);
          buffer = buffer.slice(separator.index + separator[0].length);
          const outcome = classifySse(call, event);
          if (outcome) return outcome;
        }
      });
      if (result) return result;
    }
  } catch {
    // Malformed payloads are never copied to telemetry.
  }
  return { result: "error", errorType: "response_unavailable" };
}

async function pseudonyms(actor: Actor, secret: string): Promise<{ orgId: string; userId: string }> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  async function sign(parts: string[]): Promise<string> {
    const digest = await crypto.subtle.sign("HMAC", key, encoder.encode(JSON.stringify(parts)));
    return Array.from(new Uint8Array(digest).subarray(0, 16),
      (byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  const [orgId, userId] = await Promise.all([
    sign(["stockroom/tool-audit/org/v1", actor.orgId]),
    sign(["stockroom/tool-audit/v1", actor.orgId, actor.userId]),
  ]);
  return { orgId, userId };
}

/**
 * One terminal audit line for each tools/call handled at the HTTP boundary.
 * Deferring SSE observation lets the client receive progress while we look for
 * its terminal frame. Tests and non-Worker callers may await it directly.
 */
export async function observeToolRequest(
  request: Request,
  requestId: string,
  resolveSecret: () => string,
  dispatch: (audit: McpRequestAudit) => Promise<Response>,
  defer?: (task: Promise<void>) => void
): Promise<Response> {
  const started = performance.now();
  const unknownCall: ToolCall = { tool: "unknown_tool", id: undefined };
  let call = request.method === "POST" ? unknownCall : undefined;
  let actor: Actor | undefined;
  const audit: McpRequestAudit = {
    setActor(verified) { actor = verified; },
    inspectBody(bytes) {
      try {
        const body = asRecord(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
        if (typeof body?.method === "string" && body.method.length > 0) {
          call = parseToolCall(body);
        }
      } catch {
        // The protocol handler owns malformed-request handling. Audit stays unknown.
      }
    },
  };

  async function finish(call: ToolCall, response?: Response): Promise<void> {
    const outcome = response
      ? await responseOutcome(call, response).finally(() => {
          if (response.body && !response.body.locked) void response.body.cancel().catch(() => {});
        })
      : { result: "error", errorType: "internal" } as const;
    const durationMs = Math.max(0, Math.round(performance.now() - started));
    let identity: { orgId: string | null; userId: string | null } = { orgId: null, userId: null };
    if (actor) {
      try {
        identity = await pseudonyms(actor, resolveSecret());
      } catch {
        // A crypto or configuration failure must not log the raw identity.
      }
    }
    console.log({
      event: "tool_call",
      tool: call.tool,
      ...identity,
      durationMs,
      result: outcome.result,
      errorType: outcome.errorType,
      requestId: requestIdPattern.test(requestId) ? requestId : null,
    });
  }

  let response: Response;
  try {
    response = await dispatch(audit);
  } catch (error) {
    if (call) await finish(call).catch(() => {});
    throw error;
  }

  if (!call) return response;
  // Clone before returning the response, while its original stream is unlocked.
  let auditResponse: Response | undefined;
  try {
    auditResponse = response.clone();
  } catch {
    // A locked response must still be returned to the caller.
  }
  const task = finish(call, auditResponse).catch(() => {});
  if (defer && response.headers.get("content-type")?.includes("text/event-stream")) {
    defer(task);
  } else {
    await task;
  }
  return response;
}

export interface BackgroundAuditFields {
  orgId: string;
  userId?: string;
  service?: string;
  action: string;
  outcome: "ok" | "refused";
  reason?: string;
  requestId?: string;
}

const backgroundActions = new Set([
  "webhook_delivery",
  "event_subscription",
  "state_cleanup",
  "event_publish",
  "initial_owner_recovery",
  "po_workflow_approval",
  "po_workflow_expiry",
  "scheduled_reconciliation",
]);
const backgroundReasons = new Set([
  "not_member", "role_demoted", "dead_lettered_tenant_not_found", "dead_lettered",
  "timeout", "publish_authority_refused", "not_starter_or_admin", "subscriber_removed",
]);

export function logBackgroundAudit(fields: BackgroundAuditFields): void {
  console.log({
    event: "background",
    actor: fields.service ? "service" : "user",
    ...(fields.service === "outbox_publisher" ||
    fields.service === "user_state_alarm" ||
    fields.service === "auth_recovery"
      ? { service: fields.service }
      : {}),
    action: backgroundActions.has(fields.action) ? fields.action : "background_work",
    outcome: fields.outcome === "ok" ? "ok" : "refused",
    ...(fields.reason ? { reason: backgroundReasons.has(fields.reason) ? fields.reason : "refused" } : {}),
    requestId: fields.requestId && requestIdPattern.test(fields.requestId) ? fields.requestId : null,
  });
}
