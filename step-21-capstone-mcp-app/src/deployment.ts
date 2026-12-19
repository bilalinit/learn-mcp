export const PRODUCTION_WORKER_NAME = "learn-mcp-step-21";
export const STAGING_WORKER_NAME = "learn-mcp-step-21-staging";
export const DEVELOPMENT_WORKER_NAME = "learn-mcp-step-21-dev";

/**
 * Queue names follow `<workerName>-events` and `<workerName>-events-dlq` so
 * staging and production environments never share queues.
 */
export function queueNames(workerName = PRODUCTION_WORKER_NAME) {
  const prefix = workerName.trim() || PRODUCTION_WORKER_NAME;
  return {
    events: `${prefix}-events`,
    eventsDlq: `${prefix}-events-dlq`,
  };
}
