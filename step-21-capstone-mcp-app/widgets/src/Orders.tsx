import { useState } from "react";
import type { View } from "../../src/widgets/contracts";
import { Pager, money, Icon, type Nav, type Order, type Write } from "./ui";
const open = ["placed", "partially_received"];
const editable = ["draft", "pending_approval", "approved"];
export function Orders({
  d,
  go,
  write,
  edit,
}: {
  d: View<"orders">;
  go: Nav;
  write: Write;
  edit: (o: Order) => void;
}) {
  const [action, set] = useState("");
  const [revision, select] = useState("");
  const can = (a: string) => d.meta.actions.includes(a);
  const overdue = (o: Order) =>
    open.includes(o.status) && o.expectedDeliveryDate && o.expectedDeliveryDate < d.businessDate;
  const o = d.items[0];
  if (!o?.lines)
    return (
      <>
        <label>
          Order status
          <select
            value={String(d.meta.filters.status || "")}
            onChange={(e) => go("orders", { status: e.target.value || undefined })}
          >
            <option value="">All statuses</option>
            {[
              ...editable,
              ...open,
              "received",
              "rejected",
              "cancelled",
              "partially_received_cancelled",
            ].map((s) => (
              <option key={s} value={s}>
                {s.replaceAll("_", " ")}
              </option>
            ))}
          </select>
        </label>
        <button
          aria-pressed={!!d.meta.filters.overdueOnly}
          onClick={() => go("orders", { overdueOnly: !d.meta.filters.overdueOnly })}
        >
          Overdue only
        </button>
        <section>
          {d.items.map((p) => (
            <button
              key={p.purchaseOrderId}
              className="row"
              onClick={() => go("orders", { purchaseOrderId: p.purchaseOrderId })}
            >
              <span>
                {p.supplierName}
                <small>
                  {p.purchaseOrderId} · v{p.version} · {p.expectedDeliveryDate || "No date"}
                </small>
              </span>
              <em className={overdue(p) ? "bad" : ""}>
                {overdue(p) ? "Overdue · " : ""}
                {p.status.replaceAll("_", " ")}
              </em>
              {p.totalPaisa !== undefined && money(p.totalPaisa)}
            </button>
          ))}
          {!o && <p>No matching purchase orders.</p>}
        </section>
        <Pager d={d} go={go} />
      </>
    );
  const review = { purchaseOrderId: o.purchaseOrderId, expectedVersion: o.version };
  const cancel = can(
    o.requiresOwnerApproval || o.status === "partially_received" ? "cancelException" : "cancel",
  );
  return (
    <>
      <section>
        <header>
          <b>{o.supplierName}</b>
          <em className={overdue(o) ? "bad" : ""}>{o.status.replaceAll("_", " ")}</em>
        </header>
        <p>
          {o.purchaseOrderId} · v{o.version} · {overdue(o) ? "Overdue" : "Expected"}{" "}
          {o.expectedDeliveryDate || "unspecified"}
        </p>
        {o.totalPaisa !== undefined && (
          <>
            <div className="figures">
              <span>Order total<b>{money(o.totalPaisa)}</b></span>
              <span>Committed<b>{money(o.committedPaisa!)}</b></span>
              <span>Spent<b>{money(o.spentPaisa!)}</b></span>
              <span>Cancelled<b>{money(o.cancelledPaisa!)}</b></span>
            </div>
            {o.approvalReason && <p>{o.approvalReason}</p>}
            {o.status === "pending_approval" && <p>Submitted for approval. No funds committed yet.</p>}
            {o.status === "draft" && <p>No funds committed yet. Placement checks budget and approval limits.</p>}
          </>
        )}
        {o.lines.map((l) => (
          <div key={l.poLineId} className="pad line">
            <header>
              <b>{l.productName}</b>
              {l.lineTotalPaisa !== undefined && money(l.lineTotalPaisa)}
            </header>
            <small>
              {l.sku} · {l.orderedPackQty} {l.packName} × {l.packMultiplier} {l.baseUnit}{" "}
              {l.unitPackCostPaisa !== undefined && " · " + money(l.unitPackCostPaisa) + " per pack"}
            </small>
            <div className="bar" aria-hidden="true">
              {[l.receivedAcceptedBaseQty, l.receivedDamagedBaseQty, l.cancelledBaseQty].map((n, j) => (
                <i key={j} style={{ width: (n * 100) / Math.max(1,l.orderedBaseQty) + "%" }} />
              ))}
            </div>
            <footer>
              <b>{l.orderedBaseQty} ordered</b>
              <span>{l.receivedAcceptedBaseQty} accepted</span>
              <span>{l.receivedDamagedBaseQty} damaged</span>
              <span>{l.cancelledBaseQty} cancelled</span>
              <strong>{l.outstandingBaseQty} outstanding</strong>
            </footer>
            {open.includes(o.status) && can("receive") && l.outstandingBaseQty > 0 && (
              <details>
                <summary>Record receipt</summary>
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const f = new FormData(e.currentTarget),
                      a = Number(f.get("accepted")),
                      b = Number(f.get("damaged"));
                    if (!(a + b) || (a + b) * l.packMultiplier > l.outstandingBaseQty) {
                      set("Check quantities against outstanding packs.");
                      return;
                    }
                    write("record_receipt", {
                      ...review,
                      lines: [
                        {
                          poLineId: l.poLineId,
                          acceptedPackQty: a,
                          damagedPackQty: b,
                          supplierBatchNo: f.get("batch"),
                          expiryDate: f.get("expiry") || undefined,
                          storageAreaId: f.get("area") || undefined,
                        },
                      ],
                    });
                  }}
                >
                  <div className="flex">
                    {["accepted", "damaged"].map((n) => (
                      <label key={n}>
                        {n} packs
                        <input type="number" min="0" name={n} defaultValue="0" required />
                      </label>
                    ))}
                    <label>
                      Batch
                      <input required name="batch" maxLength={120} />
                    </label>
                    <label>
                      Expiry
                      <input name="expiry" type="date" />
                    </label>
                    <label>
                      Storage area ID
                      <input name="area" maxLength={80} />
                    </label>
                  </div>
                  <button className="primary">Save receipt</button>
                </form>
              </details>
            )}
          </div>
        ))}
      </section>
      <div className="flex">
        {can("create") && editable.includes(o.status) && (
          <button onClick={() => edit(o)}>Edit draft</button>
        )}
        {[
          can("create") && o.status === "draft" && "place",
          ...(can("review") && o.status === "pending_approval" ? ["approve", "reject"] : []),
          cancel && [...editable, ...open].includes(o.status) && "cancel",
        ].map(
          (a) =>
            a && (
              <button
                key={a}
                className={a === "cancel" || a === "reject" ? "danger" : "primary"}
                aria-pressed={action === a && !revision}
                onClick={() => {
                  select("");
                  set(a);
                }}
              >
                {a[0].toUpperCase() + a.slice(1)}
              </button>
            ),
        )}
      </div>
      <section>
        <h2>Order history</h2>
        <details><summary><Icon name="truck"/> Receipts ({o.receipts?.length ?? "—"})</summary>
        {!o.receipts ? <p>Receipt history unavailable.</p> : !o.receipts.length && <p>{d.meta.filters.historyCursor?"No receipts on this page.":"No receipts yet."}</p>}
        {o.receipts?.map((r) => (
          <p key={r.receiptId}>
            {r.receivedAt} · {r.receiptId} {r.notes}
            {r.batches?.map(b => <small key={b.receiptLineId}>{b.batch} · {b.poLineId} · {b.receiptLineId}</small>)}
          </p>
        ))}
        </details><details><summary>Approval decisions</summary>
        {!o.approvals?.length && <p>{o.approvals?"No decisions on this page.":"History unavailable."}</p>}
        {o.approvals?.map((a, j) => (
          <p key={j}>
            {a.createdAt} · {a.decision} {a.selfApproved && " · Self-approved"} {a.reason}
          </p>
        ))}
        </details>
        {o.priceRevisions && <details open={o.priceRevisions.some(r=>r.status==="pending")}><summary>Price revisions</summary>
        {!o.priceRevisions.length && <p>No revisions on this page.</p>}
        {o.priceRevisions?.map((r) => (
          <div className="pad" key={r.revisionId}>
            <b>Price revision · {r.status}</b>
            <p>
              {o.lines?.find((l) => l.poLineId === r.poLineId)?.productName} · {r.scope} {r.receiptLineId} ·{" "}
              {money(r.originalUnitPackCostPaisa)} → {money(r.proposedUnitPackCostPaisa)} ·{" "}
              {r.deltaPaisa < 0 ? "−" : "+"}
              {money(r.deltaPaisa)} · {r.reason}
            </p>
            {can("revision") &&
              r.status === "pending" &&
              ["approve", "reject"].map((a) => (
                <button
                  key={a}
                  onClick={() => {
                    select(r.revisionId);
                    set(a);
                  }}
                >
                  {a} revision
                </button>
              ))}
          </div>
        ))}
        </details>}
        {!!d.meta.filters.historyCursor && <button onClick={()=>go("orders",{purchaseOrderId:o.purchaseOrderId})}>Latest history</button>}
        {o.nextHistoryCursor && <button onClick={()=>go("orders",{purchaseOrderId:o.purchaseOrderId,historyCursor:o.nextHistoryCursor!})}>Older history</button>}
      </section>
      {action.startsWith("Check") ? (
        <p role="alert">{action}</p>
      ) : (
        action && (
          <form
            className="pad"
            key={action + revision}
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              write(revision ? "decide_price_revision" : "decide_purchase_order", {
                ...(revision
                  ? { revisionId: revision, decision: action === "approve" ? "approved" : "rejected" }
                  : { ...review, action }),
                reason: f.get("reason") || undefined,
                ...(f.get("over")
                  ? { approveOverBudget: true, approvedOverrunPaisa: Number(f.get("over")) }
                  : {}),
              });
            }}
          >
            <b>
              Review {action} · {revision || o.purchaseOrderId} · v{o.version}
            </b>
            <label>
              Reason
              <input name="reason" required={action !== "place"} maxLength={400} />
            </label>
            {action === "approve" && (
              <label>
                Explicitly authorize overrun in paisa (leave blank to refuse)
                <input name="over" type="number" min="1" />
              </label>
            )}
            <button className="primary">Request confirmation</button>{" "}
            <button type="button" onClick={() => set("")}>
              Discard
            </button>
          </form>
        )
      )}
    </>
  );
}
