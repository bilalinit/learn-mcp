export const TOOL_ERROR_TYPES = [
  "tool_error", "forbidden", "rate_limited", "invalid_request", "not_found", "internal",
] as const;

export type ToolErrorType = (typeof TOOL_ERROR_TYPES)[number];

export function isToolErrorType(value: unknown): value is ToolErrorType {
  return TOOL_ERROR_TYPES.some((type) => type === value);
}
