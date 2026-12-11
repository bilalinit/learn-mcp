export const DEVELOPMENT_WORKER_NAME = "learn-mcp-step-18-dev";

export function queueNames(workerName = DEVELOPMENT_WORKER_NAME) {
  const orderImports = `${workerName}-order-imports`;
  const events = `${workerName}-events`;
  return {
    orderImports,
    orderImportsDlq: `${orderImports}-dlq`,
    events,
    eventsDlq: `${events}-dlq`,
  };
}
