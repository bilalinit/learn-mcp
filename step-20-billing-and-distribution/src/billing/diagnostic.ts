import { logOperationError } from "../db/redact";
// Only fixed literals cross the logging boundary, including on RPC failures.
export function billingFailure(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  if (/usage history|attribution|conservation/i.test(message))
    logOperationError("billing.historical_attribution", null);
  else if (/stale|expired entitlement/i.test(message))
    logOperationError("billing.stale_entitlement", null);
  else if (/unconfigured|sandbox only|missing configuration|missing ledger key/i.test(message))
    logOperationError("billing.configuration_missing", null);
  else if (/provider rejected/i.test(message)) logOperationError("billing.provider_rejected", null);
  else if (/provider unavailable/i.test(message))
    logOperationError("billing.provider_unavailable", null);
  else if (/database|connection|postgres|ECONN|timeout/i.test(message))
    logOperationError("billing.database_unavailable", null);
  else if (
    /entitlement|authority|signature|invoice|paid period|resource mismatch|historical coverage|invalid company subscription|evidence/i.test(
      message,
    )
  )
    logOperationError("billing.invalid_evidence", null);
  else if (/unresolved/i.test(message)) logOperationError("billing.operation_unresolved", null);
  else logOperationError("billing.unclassified", null);
}
