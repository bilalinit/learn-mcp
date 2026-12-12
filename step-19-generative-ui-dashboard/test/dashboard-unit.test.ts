import type { Client } from "pg";
import { describe, expect, it, vi } from "vitest";
import type { TenantContext } from "../src/auth/tenant";
import { readSalesInsights, projectFromHistory, validateInsightsWindow } from "../src/db/sales-insights";
import { dashboardPayload } from "../widgets/src/dashboard/payload";

describe("Step 19 sales insights and dashboard contracts", () => {
  it("selects the draft view for populated and empty view_draft results", () => {
    const draft = {
      customerId: "fixture_customer", status: "pending", expiresAt: "2026-12-12T00:00:00Z",
      items: [{ productId: "prod_sku_101", quantity: 2 }],
    };
    const data = { hasDraft: true, itemCount: 1, totalQuantity: 2, draft };
    expect(dashboardPayload.parse({
      ...data, companyId: "example", userId: "user", companyName: "Example", summary: "Draft",
      draft: { ...draft, draftId: "draft_1", version: 1, updatedAt: "2026-12-11T00:00:00Z" },
    })).toEqual({ view: "draft", data });
    const empty = { hasDraft: false, itemCount: 0, totalQuantity: 0 };
    expect(dashboardPayload.parse(empty)).toEqual({ view: "draft", data: empty });
    expect(dashboardPayload.safeParse({ ...data, draft: { ...draft, items: [{ quantity: -1 }] } }).success).toBe(false);
  });

  it("returns a quarter forecast only from three consecutive, populated pre-cutoff periods", () => {
    const history = [
      { month: "2025-10", revenue: 90, orders: 3 }, { month: "2025-11", revenue: 180, orders: 3 },
      { month: "2025-12", revenue: 360, orders: 3 }, { month: "2026-01", revenue: 9_000, orders: 100 },
    ];
    expect(projectFromHistory("2026-01", 3, history)).toEqual([
      { month: "2026-01", revenue: 210 }, { month: "2026-02", revenue: 210 }, { month: "2026-03", revenue: 210 },
    ]);
    expect(projectFromHistory("2026-01", 3, history.filter((row) => row.month !== "2025-12"))).toEqual([]);
    expect(projectFromHistory("2026-01", 3, history.map((row) => ({ ...row, orders: 2 })))).toEqual([]);
  });

  it("requires completed, ordered comparison windows and rejects irrelevant parameters", () => {
    expect(validateInsightsWindow({ kind: "comparison", month: "2026-04" }, "2026-05")).toBeUndefined();
    expect(validateInsightsWindow({ kind: "comparison", month: "2026-05" }, "2026-05")).toBeTruthy();
    expect(validateInsightsWindow({ kind: "comparison", month: "2026-04", baselineMonth: "2026-04" }, "2026-05")).toBeTruthy();
    expect(validateInsightsWindow({ kind: "forecast", month: "2026-04", baselineMonth: "2026-03" }, "2026-05")).toBeTruthy();
  });

  it("uses the verified tenant and bounds order dates and insertion times before the forecast cutoff", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const tenant = { orgId: "test_sales_scope" } as TenantContext;
    const result = await readSalesInsights({ query } as unknown as Client, tenant, { kind: "forecast", month: "2026-10", months: 3 });
    expect(query.mock.calls[1]?.[1]).toEqual(["test_sales_scope", "2026-07-01", "2026-10-01"]);
    expect(query.mock.calls[1]?.[0]).toContain("o.created_at <");
    expect(query.mock.calls[1]?.[0]).toContain("o.status <> 'cancelled'");
    expect(result.projections).toEqual([]);
    expect(result.summary).toContain("Insufficient history");
    expect(dashboardPayload.safeParse(result).success).toBe(true);
  });

  it("rejects malformed nested results and keeps policy passages as plain data", () => {
    const passage = { documentId: "returns", documentTitle: "Returns", line: 3, content: "<b>Plain-text policy example</b>" };
    const result = dashboardPayload.parse({ abstained: false, message: "Policy match", passages: [passage] });
    expect(result).toEqual({ view: "policy", data: { abstained: false, message: "Policy match", passages: [passage] } });
    expect(dashboardPayload.safeParse({ abstained: false, message: "Policy match", passages: [{ ...passage, line: {} }] }).success).toBe(false);
    expect(dashboardPayload.safeParse({ events: [{ eventId: "1", timestamp: "2026-01-01", name: "order.created", data: {} }], hasMore: false, summary: "" }).success).toBe(false);
  });

  it("uses full-period totals and ranks the largest comparable contributions without inferring cause", async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [
        { dimension: "total", previous: "123.50", current: "45.80", previous_orders: 7, current_orders: 4 },
        { dimension: "product", label: "Coffee", previous: "60", current: "55", delta: "-5" },
        { dimension: "customer", label: "Market", previous: "50", current: "10", delta: "-40" },
      ] });
    const result = await readSalesInsights({ query } as unknown as Client, { orgId: "test_sales_scope" } as TenantContext,
      { kind: "comparison", month: "2026-04" });
    expect(result.periods).toEqual([
      { month: "2026-03", revenue: 123.5, orders: 7 }, { month: "2026-04", revenue: 45.8, orders: 4 },
    ]);
    expect(result.contributions.map((row) => row.delta)).toEqual([-40, -5]);
    expect(result.summary).toContain("do not establish causes");
    expect(query.mock.calls[1]?.[1]).toEqual(["test_sales_scope", "2026-03-01", "2026-04-01", "2026-04-01", "2026-05-01"]);
  });
});
