/**
 * Strip any accidental database or HTTP credential URIs before logging errors.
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
    .replace(/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1[REDACTED]:[REDACTED]@");
}
