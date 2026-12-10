/**
 * Step 17 structured audit logging: who called which tool, for which company,
 * with what outcome — and nothing else. Records never carry tool arguments,
 * secrets, tokens, or personal data, so a log line is safe to keep and show a
 * client security team. Tool names arrive from the client, so they are
 * allowlist-shaped before they are logged; background reasons are reason
 * codes, never free text copied from a database row.
 */

export type ToolCallOutcome = "ok" | "error" | "input_required";

export interface ToolCallAuditFields {
  orgId: string;
  userId: string;
  tool: string;
  outcome: ToolCallOutcome;
  requestId: string;
}

export interface BackgroundAuditFields {
  orgId: string;
  /** The person behind the work, or the service identity when there is none. */
  userId?: string;
  service?: string;
  action: string;
  outcome: "ok" | "refused";
  /** Machine-readable reason code only (for example `not_member`), never free text. */
  reason?: string;
  requestId?: string;
}

const SAFE_TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const SAFE_CODE = /^[a-z][a-z0-9_.-]{0,63}$/;

function safeToolName(tool: string): string {
  return SAFE_TOOL_NAME.test(tool) ? tool : "unknown_tool";
}

function safeCode(value: string | undefined, fallback: string): string {
  return value !== undefined && SAFE_CODE.test(value) ? value : fallback;
}

/** Emit one `tool_call` audit record. Never log arguments or result payloads. */
export function logToolCallAudit(fields: ToolCallAuditFields): void {
  console.log(
    JSON.stringify({
      event: "tool_call",
      ts: new Date().toISOString(),
      orgId: fields.orgId,
      userId: fields.userId,
      tool: safeToolName(fields.tool),
      outcome: fields.outcome,
      requestId: fields.requestId,
    })
  );
}

/**
 * Emit one `background` audit record for queue/Workflow/task/event work,
 * including refusals (the acting user lost membership or role mid-run) and
 * no-person service actions (Durable Object alarms, outbox publishing).
 */
export function logBackgroundAudit(fields: BackgroundAuditFields): void {
  console.log(
    JSON.stringify({
      event: "background",
      ts: new Date().toISOString(),
      orgId: fields.orgId,
      ...(fields.userId ? { userId: fields.userId } : {}),
      ...(fields.service ? { service: safeCode(fields.service, "service") } : {}),
      action: safeCode(fields.action, "background_work"),
      outcome: fields.outcome,
      ...(fields.reason ? { reason: safeCode(fields.reason, "refused") } : {}),
      ...(fields.requestId ? { requestId: fields.requestId } : {}),
    })
  );
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Pure extraction of the auditable facts from one JSON-RPC `tools/call`
 * round-trip: the tool name (from the request) and a coarse outcome (from the
 * response). Arguments and payloads are deliberately never read here.
 */
export function parseToolCallAudit(
  requestJson: unknown,
  responseJson: unknown
): { tool: string; outcome: ToolCallOutcome } | undefined {
  const request = asRecord(requestJson);
  if (!request || request.method !== "tools/call") {
    return undefined;
  }
  const params = asRecord(request.params);
  const tool =
    typeof params?.name === "string" ? safeToolName(params.name) : "unknown_tool";

  const response = asRecord(responseJson);
  if (!response || response.error !== undefined) {
    return { tool, outcome: "error" };
  }
  const result = asRecord(response.result);
  if (!result) {
    return { tool, outcome: "error" };
  }
  if (result.resultType === "input_required") {
    return { tool, outcome: "input_required" };
  }
  if (result.isError === true) {
    return { tool, outcome: "error" };
  }
  const structured = asRecord(result.structuredContent);
  if (structured?.confirmationRequired === true) {
    return { tool, outcome: "input_required" };
  }
  return { tool, outcome: "ok" };
}

/**
 * L3/L5: same extraction for streamed (`text/event-stream`) `tools/call`
 * responses, which carry the JSON-RPC result as one or more `data:` frames
 * among notifications. Only the frame answering this request (matching id
 * when both sides carry one) with a `result`/`error` member is audited.
 */
export function parseToolCallAuditFromSse(
  requestJson: unknown,
  sseText: string
): { tool: string; outcome: ToolCallOutcome } | undefined {
  const request = asRecord(requestJson);
  if (!request || request.method !== "tools/call") {
    return undefined;
  }
  for (const line of sseText.split(/\r?\n/)) {
    if (!line.startsWith("data:")) {
      continue;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(line.slice("data:".length).trim());
    } catch {
      continue;
    }
    const record = asRecord(payload);
    if (!record || (!("result" in record) && !("error" in record))) {
      continue;
    }
    if (
      record.id !== undefined &&
      request.id !== undefined &&
      record.id !== request.id
    ) {
      continue;
    }
    const parsed = parseToolCallAudit(requestJson, payload);
    if (parsed) {
      return parsed;
    }
  }
  return undefined;
}
