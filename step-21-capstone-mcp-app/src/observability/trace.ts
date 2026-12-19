import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";

export const requestIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$(?![\s\S])/;
export const traceOriginSchema = z.strictObject({
  traceId: z.string().length(32).regex(/^(?!0{32}$)[0-9a-f]{32}$/),
  spanId: z.string().length(16).regex(/^(?!0{16}$)[0-9a-f]{16}$/),
  traceFlags: z.number().int().min(0).max(255),
});
export type TraceOrigin = z.infer<typeof traceOriginSchema>;
export type Correlation = { requestId: string; traceOrigin?: TraceOrigin };

type Attributes = { attempt?: number; step?: string };
type SpanRecorder = Pick<Span, "isTraced" | "spanContext" | "setAttribute" | "setStatus" | "addLink">;
export type SpanProvider = {
  enterSpan<T>(name: string, callback: (span: SpanRecorder) => Promise<T>): Promise<T>;
  getActiveSpan(): Pick<Span, "isTraced" | "spanContext"> | undefined;
};

const invocation = new AsyncLocalStorage<{ provider?: SpanProvider; correlation?: Correlation }>();

export function withTracing<T>(provider: SpanProvider | undefined, operation: () => T): T {
  return invocation.run({ provider }, operation);
}

export function currentCorrelation(): Correlation | undefined {
  return invocation.getStore()?.correlation;
}

export function captureTraceOrigin(): TraceOrigin | undefined {
  const saved = traceOriginSchema.safeParse(currentCorrelation()?.traceOrigin);
  if (saved.success) return saved.data;
  const span = invocation.getStore()?.provider?.getActiveSpan();
  if (!span?.isTraced) return undefined;
  const parsed = traceOriginSchema.safeParse(span.spanContext());
  return parsed.success ? parsed.data : undefined;
}

export function inSpan<T>(
  name: string,
  correlation: Correlation | undefined,
  operation: (span?: SpanRecorder) => Promise<T>,
  attributes: Attributes = {},
  linkOrigin = false
): Promise<T> {
  const context = invocation.getStore();
  const resolved = correlation ?? context?.correlation;
  const provider = context?.provider;
  return invocation.run({ provider, correlation: resolved }, () => {
    if (!provider) return operation();
    return provider.enterSpan(name, async (span) => {
      if (resolved && requestIdPattern.test(resolved.requestId)) {
        span.setAttribute("stockroom.request_id", resolved.requestId);
      }
      const origin = traceOriginSchema.safeParse(resolved?.traceOrigin);
      if (origin.success) {
        span.setAttribute("stockroom.origin_trace_id", origin.data.traceId);
        if (linkOrigin) span.addLink({ context: origin.data });
      }
      if (attributes.attempt !== undefined && Number.isSafeInteger(attributes.attempt) && attributes.attempt >= 1) {
        span.setAttribute("stockroom.attempt", attributes.attempt);
      }
      if (attributes.step !== undefined) {
        span.setAttribute("stockroom.workflow_step", attributes.step);
      }
      try {
        return await operation(span);
      } catch (error) {
        span.setStatus({ code: "error" });
        throw error;
      }
    });
  });
}

export function inHttpSpan(
  name: string,
  correlation: Correlation,
  operation: () => Promise<Response>
): Promise<Response> {
  return inSpan(name, correlation, async (span) => {
    const response = await operation();
    if (response.status >= 500) span?.setStatus({ code: "error" });
    return response;
  });
}

type QueueSettlement = Pick<Message<unknown>, "ack" | "retry">;

export function inQueueSpan(
  name: string,
  correlation: Correlation,
  message: QueueSettlement & { attempts: number },
  operation: (settlement: QueueSettlement) => Promise<void>
): Promise<void> {
  return inSpan(name, correlation, async (span) => {
    let outcome: "ack" | "retry" | "failed" = "failed";
    try {
      await operation({
        ack() {
          message.ack();
          outcome = "ack";
        },
        retry(options) {
          message.retry(options);
          outcome = "retry";
        },
      });
    } finally {
      span?.setAttribute("stockroom.outcome", outcome);
    }
  }, { attempt: message.attempts }, true);
}
