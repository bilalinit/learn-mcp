import { z } from "zod";
import { DatabaseConfigurationError } from "../db/client";
import { traceOriginSchema } from "../observability/trace";

export const MAX_QUEUE_MESSAGE_BYTES = 128_000;
export const MAX_QUEUE_SEND_BATCH_BYTES = 256_000;
export const MAX_QUEUE_SEND_BATCH_MESSAGES = 100;

export const tenantEnvelopeSchema = z.strictObject({
  orgId: z.string().min(1).max(128),
  userId: z.string().min(1).max(128),
  requestId: z.string().min(1).max(128),
  traceOrigin: traceOriginSchema.optional(),
});

export type QueueErrorKind = "retryable" | "permanent";

/**
 * Classify queue consumer errors so transient Postgres/Hyperdrive/network
 * failures trigger `msg.retry()` while deterministic configuration or payload
 * errors acknowledge and log without burning retries.
 */
export function classifyQueueError(error: unknown): QueueErrorKind {
  if (error instanceof DatabaseConfigurationError) {
    return "permanent";
  }
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    if (
      code === "22P02" ||
      code === "23502" ||
      code === "23503" ||
      code === "23514" ||
      code === "42501"
    ) {
      return "permanent";
    }
  }
  return "retryable";
}
