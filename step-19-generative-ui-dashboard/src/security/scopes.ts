import { ProtocolError } from "@modelcontextprotocol/server";

/**
 * Step 19 (M2): manual token-scope enforcement for MCP extension methods.
 *
 * Tools, widget resources and prompts get OAuth scopes through the SDK's
 * `scopeChallenge` seam, but custom extension methods (Tasks, Events,
 * Skills) are generic request handlers outside that seam — each handler
 * must check `authInfo.scopes` itself. `server.ts` captures the verified
 * token's scopes per request and passes them into these handlers.
 *
 * `granted === undefined` means "no auth context was captured" (direct
 * in-process handler invocation in unit tests) and is skipped; an empty
 * array is a real scope-less token and is refused. Production always
 * captures scopes, so the skip path never runs there.
 */
export function assertTokenScopes(
  granted: readonly string[] | undefined,
  required: readonly string[],
  method: string
): void {
  if (granted === undefined) {
    return;
  }
  const missing = required.filter((scope) => !granted.includes(scope));
  if (missing.length > 0) {
    throw new ProtocolError(
      -32000,
      `Insufficient scope: "${method}" requires token scope(s) ${required.join(", ")} (missing: ${missing.join(", ")}).`
    );
  }
}
