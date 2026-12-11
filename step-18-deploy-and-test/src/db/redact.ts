import { currentCorrelation, requestIdPattern } from "../observability/trace.ts";

/**
 * Strip accidental database URIs, HTTP credentials, bearer/DPoP tokens,
 * and Postgres row detail/key payloads before logging errors.
 */
export function redactConnectionStrings(value: unknown): string {
  const text =
    typeof value === "string"
      ? value
      : value instanceof Error
        ? value.stack ?? `${value.name}: ${value.message}`
        : String(value);
  return text
    .replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, "postgresql://[REDACTED]")
    .replace(/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1[REDACTED]:[REDACTED]@")
    .replace(/\b(Bearer|DPoP)\s+[A-Za-z0-9\-._~+/]+=*/gi, "$1 [REDACTED]")
    .replace(/\bDETAIL:\s*[^\r\n]*/gi, "DETAIL: [REDACTED]")
    .replace(/\bKey\s*\([^)]*\)\s*=\s*\([^)]*\)/gi, "Key ([REDACTED])=([REDACTED])");
}

export interface TenantLogFields {
  orgId: string;
  userId?: string;
  requestId: string;
  tier?: string;
}

const diagnosticScope = /^[\w :.-]{1,64}$(?![\s\S])/;
const sqlState = /^[0-9A-Z]{5}$(?![\s\S])/;
const namedErrors = new Set([
  "Error", "TypeError", "RangeError", "SyntaxError", "AbortError", "TimeoutError",
  "DatabaseConfigurationError", "ClientSafeDatabaseError", "DatabaseError",
  "EmbeddingError", "ProtocolError", "SalesReportFailure", "NonRetryableError",
]);

function classifyError(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const { code, name } = error as { code?: unknown; name?: unknown };
    if (typeof code === "string" && sqlState.test(code)) return code;
    if (typeof name === "string" && namedErrors.has(name)) return name;
  }
  return "UnknownError";
}

/** Log only a code-owned scope label, bounded classification, and request ID. */
export function logOperationError(scope: string, error: unknown, requestId = currentCorrelation()?.requestId): void {
  console.error({
    event: "operation_error",
    requestId: requestId && requestIdPattern.test(requestId) ? requestId : null,
    scope: diagnosticScope.test(scope) ? scope : "operation",
    errorClass: classifyError(error),
  });
}

export function logTenantError(scope: string, tenant: TenantLogFields, error: unknown): void {
  logOperationError(scope, error, tenant.requestId);
}
