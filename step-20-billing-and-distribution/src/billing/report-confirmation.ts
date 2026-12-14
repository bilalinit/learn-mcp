import { env } from "cloudflare:workers";
import { forRoutedTenant, type TenantDatabaseBindings } from "../db/router";
import { cancelSalesReport } from "../db/tasks";
import { reportOperation, verifyJobEntitlement } from "../db/billing-jobs";
import { usageStub } from "../do/company-usage-helpers";
import type { SalesReportTenant } from "../workflows/report";

// Long-window Tasks are provisional until the answer. A late cancellation
// must never reverse the charge if confirmation already won the race.
export async function settleReportConfirmation(
  bindings: TenantDatabaseBindings,
  tenant: SalesReportTenant,
  id: string,
  confirm: boolean,
) {
  const result = await forRoutedTenant(bindings, tenant, async (client) => {
    const allowed = confirm && (await verifyJobEntitlement(client, tenant, "report", id));
    const receipt = await reportOperation(client, tenant, id);
    if (!receipt) {
      await cancelSalesReport(client, tenant, {
        runId: id,
        reason: "Missing billing authorization. Start a new report.",
      });
      return null;
    }
    if (confirm && !allowed && receipt.state === "stopped") {
      await cancelSalesReport(client, tenant, {
        runId: id,
        reason: "Report access ended before confirmation.",
      });
    }
    return receipt;
  });
  if (!result) return false;
  const { state, ...receipt } = result;
  const stub = usageStub(env, tenant);
  const op = { ...receipt, scope: stub.id.toString() };
  if (state === "stopped") {
    await stub.reconcile(op, "abandoned");
    return false;
  }
  if (!confirm || state !== "running") throw Error("Unexpected report confirmation state");
  await stub.commit(op);
  return true;
}
