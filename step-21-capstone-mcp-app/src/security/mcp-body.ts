export const MCP_POST_BODY_LIMIT = 256 * 1024;

export function declaredMcpBodyTooLarge(request: Pick<Request, "method" | "headers">): boolean {
  const length = request.headers.get("content-length");
  return request.method === "POST" && length !== null && /^\d+$/.test(length) &&
    Number(length) > MCP_POST_BODY_LIMIT;
}

export function mcpBodyTooLargeResponse(): Response {
  return Response.json({
    jsonrpc: "2.0",
    id: null,
    error: { code: -32600, message: "MCP POST bodies are limited to 256 KiB." },
  }, { status: 413 });
}

/** Read at most 256 KiB, and only after the caller has cleared the auth gate. */
export async function withBoundedMcpBody(
  request: Request,
  inspect: (body: Uint8Array) => void,
  dispatch: (request: Request) => Promise<Response>
): Promise<Response> {
  if (request.method !== "POST") return dispatch(request);
  if (declaredMcpBodyTooLarge(request)) return mcpBodyTooLargeResponse();

  const reader = request.body?.getReader();
  if (!reader) return dispatch(request);

  let body = new Uint8Array(0);
  let size = 0;
  let complete = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        complete = true;
        break;
      }
      const nextSize = size + value.byteLength;
      if (nextSize > MCP_POST_BODY_LIMIT) return mcpBodyTooLargeResponse();
      if (nextSize > body.length) {
        const grown = new Uint8Array(Math.max(nextSize, Math.min(MCP_POST_BODY_LIMIT, body.length * 2 || 1024)));
        grown.set(body.subarray(0, size));
        body = grown;
      }
      body.set(value, size);
      size = nextSize;
    }
  } finally {
    // Cancellation is best effort. A slow or infinite producer must not delay a 413.
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const bytes = body.subarray(0, size);
  inspect(bytes);
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  return dispatch(new Request(request.url, {
    method: request.method,
    headers,
    body: bytes,
    signal: request.signal,
  }));
}
