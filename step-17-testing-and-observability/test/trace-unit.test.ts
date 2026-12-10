import { describe, expect, it, vi } from "vitest";
import {
  captureTraceOrigin, currentCorrelation, inHttpSpan, inQueueSpan, inSpan,
  traceOriginSchema, withTracing, type SpanProvider,
} from "../src/observability/trace";

const requestId = "5dadf9c8-b8bb-47c5-9dc8-f13308421493";
const traceOrigin = { traceId: "a".repeat(32), spanId: "b".repeat(16), traceFlags: 1 };

function recorder(active = traceOrigin) {
  const records: Array<{ name: string; span: {
    setAttribute: ReturnType<typeof vi.fn>;
    setStatus: ReturnType<typeof vi.fn>;
    addLink: ReturnType<typeof vi.fn>;
  } }> = [];
  const provider: SpanProvider = {
    getActiveSpan: () => ({ isTraced: true, spanContext: () => active }),
    async enterSpan(name, callback) {
      const span = { setAttribute: vi.fn(), setStatus: vi.fn(), addLink: vi.fn() };
      records.push({ name, span });
      return callback(span as unknown as Span);
    },
  };
  return { provider, records };
}

describe("Step 17 trace guardrails", () => {
  it("keeps request correlation scoped to an invocation and validates the origin before linking", async () => {
    const { provider, records } = recorder();
    await withTracing(provider, () => inSpan("queue.consume", { requestId, traceOrigin }, async () => {
      expect(currentCorrelation()?.requestId).toBe(requestId);
      expect(captureTraceOrigin()).toEqual(traceOrigin);
    }, { attempt: 2 }, true));
    expect(currentCorrelation()).toBeUndefined();
    expect(captureTraceOrigin()).toBeUndefined();
    const span = records[0].span;
    expect(span.setAttribute).toHaveBeenCalledWith("stockroom.request_id", requestId);
    expect(span.setAttribute).toHaveBeenCalledWith("stockroom.attempt", 2);
    expect(span.addLink).toHaveBeenCalledExactlyOnceWith({ context: traceOrigin });
  });

  it("omits invalid correlation IDs and does not turn them into links or attributes", async () => {
    const invalid = { ...traceOrigin, spanId: "0".repeat(16) };
    const { provider, records } = recorder(invalid);
    expect(traceOriginSchema.safeParse(invalid).success).toBe(false);
    expect(traceOriginSchema.safeParse({ ...traceOrigin, traceId: traceOrigin.traceId + "\n" }).success).toBe(false);
    await withTracing(provider, () => inSpan("queue.consume", {
      requestId: "request@example.test", traceOrigin: invalid,
    }, async () => { expect(captureTraceOrigin()).toBeUndefined(); }, { attempt: -1 }, true));
    expect(records[0].span.setAttribute).not.toHaveBeenCalled();
    expect(records[0].span.addLink).not.toHaveBeenCalled();
  });

  it("marks returned HTTP 5xx and thrown failures without adding an error message", async () => {
    const { provider, records } = recorder();
    const correlation = { requestId };
    const sentinel = new Error("secret@example.test");
    await withTracing(provider, async () => {
      await inHttpSpan("mcp.request", correlation, async () => new Response(null, { status: 503 }));
      await inHttpSpan("auth.request", correlation, async () => new Response(null, { status: 401 }));
      await expect(inSpan("db.transaction", correlation, async () => { throw sentinel; })).rejects.toBe(sentinel);
    });
    expect(records[0].span.setStatus).toHaveBeenCalledExactlyOnceWith({ code: "error" });
    expect(records[1].span.setStatus).not.toHaveBeenCalled();
    expect(records[2].span.setStatus).toHaveBeenCalledExactlyOnceWith({ code: "error" });
  });

  it("records only bounded acknowledgement, retry, and failure outcomes", async () => {
    const { provider, records } = recorder();
    const message = { attempts: 1, ack: vi.fn(), retry: vi.fn() };
    await withTracing(provider, async () => {
      await inQueueSpan("queue.consume", { requestId }, message, async ({ ack }) => { ack(); });
      await inQueueSpan("queue.consume", { requestId }, message, async ({ retry }) => { retry({ delaySeconds: 3 }); });
      await expect(inQueueSpan("queue.consume", { requestId }, message, async () => {
        throw new Error("private data");
      })).rejects.toThrow("private data");
    });
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 3 });
    for (const [i, outcome] of ["ack", "retry", "failed"].entries()) {
      expect(records[i].span.setAttribute).toHaveBeenCalledWith("stockroom.outcome", outcome);
    }
    expect(records[2].span.setStatus).toHaveBeenCalledExactlyOnceWith({ code: "error" });
  });
});
