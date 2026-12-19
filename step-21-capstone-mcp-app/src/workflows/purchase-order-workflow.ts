import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { AuthEnv } from "../auth/auth";
import { forSharedTenant } from "../db/router";
import {
  poWorkflowInstanceId,
  reconcilePoWorkflowStep,
  type PoLifecycleSnapshot,
  type PurchaseOrderWorkflowParams,
} from "./po-reconciler";

export { poWorkflowInstanceId, reconcilePoWorkflowStep, type PoLifecycleSnapshot, type PurchaseOrderWorkflowParams };

/**
 * Durable Cloudflare Workflow coordinating a purchase order's lifecycle.
 * PostgreSQL remains the authoritative business state; this Workflow never
 * bypasses service-layer authorization, confirmation, or budget validation.
 */
export class PurchaseOrderWorkflow extends WorkflowEntrypoint<AuthEnv, PurchaseOrderWorkflowParams> {
  async run(
    event: WorkflowEvent<PurchaseOrderWorkflowParams>,
    step: WorkflowStep
  ): Promise<{ finalStatus: string }> {
    const { orgId, purchaseOrderId } = event.payload;
    const tenantScope = { orgId, dbBindingName: "HYPERDRIVE" as const };
    const bindings = { HYPERDRIVE: this.env.HYPERDRIVE };

    for (let cycle = 0; cycle < 12; cycle += 1) {
      const check = await step.do(
        `reconcile-po-${cycle}`,
        { retries: { limit: 3, delay: "30 seconds", backoff: "exponential" } },
        async () =>
          forSharedTenant(bindings, tenantScope, (client) =>
            reconcilePoWorkflowStep(client, orgId, purchaseOrderId)
          )
      );

      if (check.action === "terminal" || !check.snapshot) {
        return { finalStatus: check.snapshot?.status ?? "missing" };
      }

      if (check.action === "await_approval") {
        await step
          .waitForEvent(`wait-po-decision-${cycle}`, {
            type: "po-changed",
            timeout: "7 days",
          })
          .catch(() => null);
        continue;
      }

      await step
        .waitForEvent(`wait-po-receipt-${cycle}`, {
          type: "po-changed",
          timeout: "3 days",
        })
        .catch(() => null);
    }

    return { finalStatus: "deferred_to_scheduled_reconciler" };
  }
}
