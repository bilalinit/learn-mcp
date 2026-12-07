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

/**
 * Emit a structured error log carrying tenant correlation fields (`orgId`, `requestId`)
 * with credentials and connection strings redacted.
 */
export function logTenantError(
  scope: string,
  tenant: TenantLogFields,
  error: unknown
): void {
  console.error(
    scope,
    JSON.stringify({
      orgId: tenant.orgId,
      ...(tenant.userId ? { userId: tenant.userId } : {}),
      requestId: tenant.requestId,
      ...(tenant.tier ? { tier: tenant.tier } : {}),
      error: redactConnectionStrings(error),
    })
  );
}
