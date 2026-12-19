import { z } from "zod";

export type Operation = {
  name: string;
  args: Record<string, unknown>;
  orderId?: string;
  action: string;
};

export function operation(
  name: string,
  args: Record<string, unknown>,
  viewKey: string,
  orderId?: string,
): Operation {
  const action =
    name === "record_receipt"
      ? "receive"
      : name === "decide_price_revision"
        ? "revision"
        : args.action === "cancel"
          ? "cancel"
          : args.action === "approve" || args.action === "reject"
            ? "review"
            : "create";
  const idempotencyKey = Array.from(crypto.getRandomValues(new Uint8Array(16)), (v) =>
    v.toString(16).padStart(2, "0"),
  ).join("");
  // Snapshot before the first send. Confirmation material exists only in the individual call.
  const { confirmationToken, confirmText, ...business } = args;
  return {
    name,
    action,
    orderId,
    args: JSON.parse(JSON.stringify({ ...business, viewKey, idempotencyKey })),
  };
}

export function handoff(op: Operation) {
  const { viewKey, ...args } = op.args;
  return JSON.stringify({ name: op.name, arguments: args }, null, 2);
}

const receipt = z.object({
  status: z.string(),
  purchaseOrderId: z.string().trim().min(1).optional(),
  revisionId: z.string().optional(),
  receiptId: z.string().min(1).optional(),
});

// A successful transport response alone cannot resolve a mutation.
export function confirmedOrder(op: Operation, value: unknown) {
  const saved = receipt.parse(value);
  if (op.name === "decide_price_revision") {
    if (
      !op.orderId ||
      !saved.revisionId ||
      saved.revisionId !== op.args.revisionId ||
      saved.status !== op.args.decision
    )
      throw Error();
    return op.orderId;
  }
  const id = saved.purchaseOrderId;
  if (!id || (op.args.purchaseOrderId !== undefined && id !== op.args.purchaseOrderId)) throw Error();
  if (op.name === "record_receipt") {
    if (!saved.receiptId || !["received", "partially_received"].includes(saved.status)) throw Error();
  } else if (op.name === "decide_purchase_order") {
    const allowed: Record<string, string[]> = {
      place: ["placed", "pending_approval"],
      approve: ["placed"],
      reject: ["rejected"],
      cancel: ["cancelled", "partially_received_cancelled"],
    };
    if (!allowed[String(op.args.action)]?.includes(saved.status)) throw Error();
  } else if (saved.status !== "draft") throw Error();
  return id;
}
