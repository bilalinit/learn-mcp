import { describe, expect, it } from "vitest";
import {
  type SalesPagePartial,
  type SalesReportSummary,
  addReportDays,
  buildLargeReportInputRequest,
  buildNextAction,
  buildSalesPagePartial,
  confirmationMatchesRun,
  isLongReportWindow,
  mergeSalesPageSummaries,
  parseApprovalEventPayload,
  parseConfirmationEventPayload,
  parseReportDate,
  parseSalesReportParams,
  resolveSalesReportWindow,
  salesReportProgressPercent,
  salesReportWindow,
  shapeReportStatus,
  shapeSummaryForStatus,
  windowSpanDays,
} from "../src/workflows/report";

const TENANT = {
  orgId: "org_demo_stockroom",
  userId: "user_demo_admin",
  requestId: "req_demo_1",
  role: "admin" as const,
  tier: "shared" as const,
  dbBindingName: "HYPERDRIVE" as const,
};

const VALID_PARAMS = {
  tenant: TENANT,
  runId: "rpt_abc123",
  reportYear: 2026,
};

function pageFixture(): SalesPagePartial {
  return buildSalesPagePartial({
    orders: [
      { order_id: "ord_1", order_date: "2026-01-15", customer_id: "cust_a" },
      { order_id: "ord_2", order_date: "2026-01-20", customer_id: "cust_b" },
      { order_id: "ord_3", order_date: "2026-02-03", customer_id: "cust_a" },
    ],
    items: [
      {
        order_id: "ord_1",
        product_id: "prod_1",
        sku: "SKU-1",
        product_name: "Widget",
        quantity: 2,
        unit_price: "10.00",
      },
      {
        order_id: "ord_2",
        product_id: "prod_1",
        sku: "SKU-1",
        product_name: "Widget",
        quantity: 1,
        unit_price: "10.00",
      },
      {
        order_id: "ord_3",
        product_id: "prod_2",
        sku: "SKU-2",
        product_name: "Gadget",
        quantity: 3,
        unit_price: "5.50",
      },
    ],
    customers: [
      { customer_id: "cust_a", name: "Alpha" },
      { customer_id: "cust_b", name: "Beta" },
    ],
  });
}

describe("sales report Workflow params", () => {
  it("accepts a verified tenant envelope, runId and reportYear", () => {
    expect(parseSalesReportParams(VALID_PARAMS)).toEqual(VALID_PARAMS);
  });

  it("keeps sampled origin correlation in retry payloads and rejects malformed span IDs", () => {
    const traceOrigin = { traceId: "a".repeat(32), spanId: "b".repeat(16), traceFlags: 1 };
    const params = { ...VALID_PARAMS, tenant: { ...TENANT, traceOrigin } };
    expect(parseSalesReportParams(structuredClone(params))).toEqual(params);
    expect(() => parseSalesReportParams({
      ...params,
      tenant: { ...TENANT, traceOrigin: { ...traceOrigin, spanId: "secret@example.test" } },
    })).toThrow("Invalid sales report Workflow params");
  });

  it("rejects forged org ids, bad years and extra fields without echoing the payload", () => {
    const badPayloads: unknown[] = [
      { ...VALID_PARAMS, tenant: { ...TENANT, orgId: "org_a:org_b" } },
      { ...VALID_PARAMS, tenant: { ...TENANT, orgId: "../etc" } },
      { ...VALID_PARAMS, tenant: { ...TENANT, role: "owner" } },
      { ...VALID_PARAMS, tenant: { ...TENANT, tier: "gold" } },
      { ...VALID_PARAMS, tenant: { ...TENANT, dbBindingName: "OTHER" } },
      { ...VALID_PARAMS, reportYear: 1999 },
      { ...VALID_PARAMS, reportYear: 2101 },
      { ...VALID_PARAMS, reportYear: 2026.5 },
      { ...VALID_PARAMS, runId: "" },
      { ...VALID_PARAMS, runId: "rpt/../other" },
      { ...VALID_PARAMS, extra: "SECRET_SHOULD_NOT_ECHO" },
    ];

    for (const payload of badPayloads) {
      let message = "";
      try {
        parseSalesReportParams(payload);
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toMatch(/Invalid sales report Workflow params/);
      expect(message).not.toContain("SECRET_SHOULD_NOT_ECHO");
      expect(message).not.toContain("org_a:org_b");
    }
  });

  it("validates the approval event payload", () => {
    expect(
      parseApprovalEventPayload({
        approverUserId: "user_admin",
        approvedAt: "2026-12-08T10:00:00.000Z",
        tenantEnvelope: {
          orgId: "org_demo_stockroom",
          userId: "user_admin",
          requestId: "req_1",
        },
      })
    ).toEqual({
      approverUserId: "user_admin",
      approvedAt: "2026-12-08T10:00:00.000Z",
      tenantEnvelope: {
        orgId: "org_demo_stockroom",
        userId: "user_admin",
        requestId: "req_1",
      },
    });
    expect(() => parseApprovalEventPayload({ approverUserId: "user_admin" })).toThrow(
      /Invalid approval event payload/
    );
    expect(() =>
      parseApprovalEventPayload({ approverUserId: "bad:id", approvedAt: "now" })
    ).toThrow(/Invalid approval event payload/);
  });

  it("builds an inclusive/exclusive year window", () => {
    expect(salesReportWindow(2026)).toEqual({
      startDate: "2026-01-01",
      endDate: "2027-01-01",
    });
    expect(() => salesReportWindow(1999)).toThrow(RangeError);
  });
});

describe("sales report page aggregation", () => {
  it("folds orders, line items and customers into cents-exact totals", () => {
    const page = pageFixture();
    expect(page.orderCount).toBe(3);
    expect(page.lineItemCount).toBe(3);
    expect(page.months).toEqual({
      "2026-01": { orders: 2, revenueCents: 3000 },
      "2026-02": { orders: 1, revenueCents: 1650 },
    });
    expect(page.products["prod_1"]).toEqual({
      sku: "SKU-1",
      name: "Widget",
      quantity: 3,
      revenueCents: 3000,
    });
    expect(page.customers["cust_a"]).toEqual({
      customerId: "cust_a",
      name: "Alpha",
      orders: 2,
      revenueCents: 3650,
    });
    expect(page.lastOrderDate).toBe("2026-02-03");
    expect(page.lastOrderId).toBe("ord_3");
  });

  it("counts an order with no line items but adds no revenue", () => {
    const page = buildSalesPagePartial({
      orders: [{ order_id: "ord_empty", order_date: "2026-03-01", customer_id: "cust_x" }],
      items: [],
      customers: [{ customer_id: "cust_x", name: "Empty Co" }],
    });
    expect(page.orderCount).toBe(1);
    expect(page.months["2026-03"]).toEqual({ orders: 1, revenueCents: 0 });
    expect(page.customers["cust_x"]?.revenueCents).toBe(0);
  });

  it("merges pages deterministically regardless of page order", () => {
    const all = pageFixture();
    const first = buildSalesPagePartial({
      orders: [
        { order_id: "ord_1", order_date: "2026-01-15", customer_id: "cust_a" },
        { order_id: "ord_2", order_date: "2026-01-20", customer_id: "cust_b" },
      ],
      items: [
        {
          order_id: "ord_1",
          product_id: "prod_1",
          sku: "SKU-1",
          product_name: "Widget",
          quantity: 2,
          unit_price: "10.00",
        },
        {
          order_id: "ord_2",
          product_id: "prod_1",
          sku: "SKU-1",
          product_name: "Widget",
          quantity: 1,
          unit_price: "10.00",
        },
      ],
      customers: [
        { customer_id: "cust_a", name: "Alpha" },
        { customer_id: "cust_b", name: "Beta" },
      ],
    });
    const second = buildSalesPagePartial({
      orders: [{ order_id: "ord_3", order_date: "2026-02-03", customer_id: "cust_a" }],
      items: [
        {
          order_id: "ord_3",
          product_id: "prod_2",
          sku: "SKU-2",
          product_name: "Gadget",
          quantity: 3,
          unit_price: "5.50",
        },
      ],
      customers: [{ customer_id: "cust_a", name: "Alpha" }],
    });

    const forward = mergeSalesPageSummaries([first, second], 2026);
    const reversed = mergeSalesPageSummaries([second, first], 2026);
    expect(reversed).toEqual(forward);
    expect(forward).toEqual(mergeSalesPageSummaries([all], 2026));
  });

  it("sorts months, products and customers and converts cents to dollars", () => {
    const summary = mergeSalesPageSummaries([pageFixture()], 2026);
    expect(summary.reportYear).toBe(2026);
    expect(summary.totals).toEqual({
      orders: 3,
      lineItems: 3,
      revenue: 46.5,
      customers: 2,
      products: 2,
    });
    expect(summary.byMonth.map((m) => m.month)).toEqual(["2026-01", "2026-02"]);
    expect(summary.byProduct.map((p) => p.sku)).toEqual(["SKU-1", "SKU-2"]);
    expect(summary.byCustomer.map((c) => c.customerId)).toEqual(["cust_a", "cust_b"]);
  });

  it("shapes a compact status summary capped at the top movers", () => {
    const summary: SalesReportSummary = {
      reportYear: 2026,
      totals: { orders: 10, lineItems: 20, revenue: 500, customers: 7, products: 7 },
      byMonth: [{ month: "2026-01", orders: 10, revenue: 500 }],
      byProduct: Array.from({ length: 7 }, (_, i) => ({
        sku: `SKU-${i}`,
        name: `Product ${i}`,
        quantity: i + 1,
        revenue: 100 - i,
      })),
      byCustomer: Array.from({ length: 7 }, (_, i) => ({
        customerId: `cust_${i}`,
        name: `Customer ${i}`,
        orders: 1,
        revenue: 100 - i,
      })),
    };
    const compact = shapeSummaryForStatus(summary);
    expect(compact.topProducts).toHaveLength(5);
    expect(compact.topCustomers).toHaveLength(5);
    expect(compact.productCount).toBe(7);
    expect(compact.customerCount).toBe(7);
    expect(compact.byMonth).toEqual(summary.byMonth);
  });
});

describe("sales report status shaping", () => {
  const baseRow = {
    runId: "rpt_abc123",
    status: "running" as const,
    currentStep: "read_sales_data",
    reportYear: 2026,
    windowStart: "2026-01-01",
    windowEnd: "2027-01-01",
    starterUserId: "user_demo_member",
    summary: null,
    approvedByUserId: null,
    approvedAt: null,
    publishedAt: null,
    errorMessage: null,
    refusalReason: null,
    cancelReason: null,
    inputRequestKey: null,
    inputRequest: null,
    inputResponse: null,
    createdAt: "2026-12-08T10:00:00.000Z",
    updatedAt: "2026-12-08T10:01:00.000Z",
  };

  it("explains what to do next for each status", () => {
    expect(buildNextAction(baseRow)).toMatch(/still running/);
    expect(
      buildNextAction({ ...baseRow, status: "waiting_for_approval" })
    ).toMatch(/approve_report/);
    expect(buildNextAction({ ...baseRow, status: "published" })).toMatch(
      /No further action/
    );
    expect(
      buildNextAction({
        ...baseRow,
        status: "refused",
        refusalReason: "approver lost admin",
      })
    ).toMatch(/refused: approver lost admin.*Start a new report/);
    expect(
      buildNextAction({ ...baseRow, status: "failed", errorMessage: "Neon timeout" })
    ).toMatch(/failed: Neon timeout.*Start a new report/);
    expect(buildNextAction({ ...baseRow, status: "timed_out" })).toMatch(
      /timed out.*Start a new report/
    );
  });

  it("returns state, reason and next action without raw sales rows", () => {
    const view = shapeReportStatus({
      row: {
        ...baseRow,
        status: "refused",
        refusalReason: "approver is no longer an admin",
      },
      workflowStatus: "errored",
    });
    expect(view.workflowStatus).toBe("errored");
    expect(view.refusalReason).toBe("approver is no longer an admin");
    expect(view.nextAction).toContain("approver is no longer an admin");
    expect(view).not.toHaveProperty("summary");
    expect(JSON.stringify(view)).not.toMatch(/customer_id|order_items|unit_price/);
  });

  it("includes the compact summary only once it is ready", () => {
    const summary = mergeSalesPageSummaries([pageFixture()], 2026);
    const view = shapeReportStatus({
      row: { ...baseRow, status: "waiting_for_approval", summary },
    });
    expect(view.summary?.totals.revenue).toBe(46.5);
    expect(view.summary?.byMonth).toHaveLength(2);
    expect(view.summary?.topProducts).toHaveLength(2);
  });

  it("hides the summary for refused or failed runs but keeps it for published runs", () => {
    const summary = mergeSalesPageSummaries([pageFixture()], 2026);
    expect(
      shapeReportStatus({
        row: { ...baseRow, status: "refused", summary, refusalReason: "lost admin" },
      }).summary
    ).toBeUndefined();
    expect(
      shapeReportStatus({
        row: { ...baseRow, status: "failed", summary, errorMessage: "Neon timeout" },
      }).summary
    ).toBeUndefined();
    expect(
      shapeReportStatus({ row: { ...baseRow, status: "published", summary } }).summary
    ).toBeDefined();
  });
});

describe("sales report windows and large-report confirmation", () => {
  it("parses real YYYY-MM-DD dates and adds days across month and year boundaries", () => {
    expect(parseReportDate("2026-12-31")?.toISOString()).toBe("2026-12-31T00:00:00.000Z");
    expect(parseReportDate("2026-02-31")).toBeNull();
    expect(parseReportDate("31-12-2026")).toBeNull();
    expect(addReportDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addReportDays("2026-02-28", 1)).toBe("2026-03-01");
  });

  it("resolves a year window or a custom [start, end) window and rejects bad ranges", () => {
    expect(resolveSalesReportWindow({ reportYear: 2026 })).toEqual({
      startDate: "2026-01-01",
      endDate: "2027-01-01",
    });
    expect(
      resolveSalesReportWindow({
        reportYear: 2027,
        windowStart: "2026-01-01",
        windowEnd: "2027-07-01",
      })
    ).toEqual({ startDate: "2026-01-01", endDate: "2027-07-01" });
    expect(() => resolveSalesReportWindow({ reportYear: 2026, windowStart: "2026-01-01" })).toThrow();
    expect(() =>
      resolveSalesReportWindow({
        reportYear: 2026,
        windowStart: "2026-06-01",
        windowEnd: "2026-06-01",
      })
    ).toThrow();
    expect(() =>
      resolveSalesReportWindow({
        reportYear: 2026,
        windowStart: "2026-06-01",
        windowEnd: "2026-05-01",
      })
    ).toThrow();
  });

  it("counts a leap year as a year and 18 months as long", () => {
    expect(windowSpanDays("2024-01-01", "2025-01-01")).toBe(366);
    expect(windowSpanDays("2026-01-01", "2027-01-01")).toBe(365);
    expect(isLongReportWindow("2024-01-01", "2025-01-01")).toBe(false);
    expect(isLongReportWindow("2026-01-01", "2027-01-01")).toBe(false);
    expect(isLongReportWindow("2026-01-01", "2027-07-01")).toBe(true);
  });

  it("builds one elicitation that states the window and asks to confirm", () => {
    const input = buildLargeReportInputRequest({
      windowStart: "2026-01-01",
      windowEnd: "2027-07-01",
    });
    expect(input.key).toBe("confirm_large_report");
    expect(input.request.method).toBe("elicitation/create");
    expect(input.request.params.message).toContain("546 days");
    expect(input.request.params.message).toContain("2026-01-01");
    expect(input.request.params.requestedSchema.required).toEqual(["confirm"]);
  });

  it("accepts only a confirmation from the same company and the same user", () => {
    const payload = parseConfirmationEventPayload({
      decision: "confirm",
      userId: TENANT.userId,
      respondedAt: "2026-12-08T10:00:00.000Z",
      tenantEnvelope: {
        orgId: TENANT.orgId,
        userId: TENANT.userId,
        requestId: TENANT.requestId,
      },
    });
    expect(confirmationMatchesRun(payload, TENANT)).toBe(true);
    expect(
      confirmationMatchesRun(payload, { ...TENANT, orgId: "org_other" })
    ).toBe(false);
    expect(
      confirmationMatchesRun(payload, { ...TENANT, userId: "user_other" })
    ).toBe(false);
    expect(() =>
      parseConfirmationEventPayload({ decision: "maybe" })
    ).toThrow();
  });

  it("reports progress from real saved steps", () => {
    expect(salesReportProgressPercent("queued")).toBe(0);
    expect(salesReportProgressPercent("read_sales_page_2")).toBe(20);
    expect(salesReportProgressPercent("awaiting_confirmation")).toBe(10);
    expect(salesReportProgressPercent("waiting_for_approval")).toBe(75);
    expect(salesReportProgressPercent("approval_received")).toBe(80);
    expect(salesReportProgressPercent("publishing")).toBe(90);
    expect(salesReportProgressPercent("published")).toBe(100);
  });
});
