import { describe, expect, it } from "vitest";
import { formatOpenOrderFormText } from "../src/tools/open-order-form";
import { describeSalesSummary, formatSalesSummaryText } from "../src/tools/get-sales-summary";
import type { SalesSummaryResult } from "../src/db/questions";
import {
  DASHBOARD_HTML,
  ORDER_FORM_HTML,
  ORDERS_TABLE_HTML,
  SALES_CHART_HTML,
  TASK_STATUS_HTML,
  BILLING_HTML,
} from "../src/widgets/bundles.generated";
import {
  DASHBOARD_RESOURCE_URI,
  ORDER_FORM_RESOURCE_URI,
  ORDERS_TABLE_RESOURCE_URI,
  SALES_CHART_RESOURCE_URI,
  TASK_STATUS_RESOURCE_URI,
  BILLING_RESOURCE_URI,
  WIDGET_RESOURCE_META,
} from "../src/widgets/resources";
import {
  extractToolResultData,
  isListOrdersPayload,
  isOrderFormOptionsPayload,
  isSalesSummaryPayload,
  isTaskStatusPayload,
} from "../widgets/src/shared/payload";

const widgetSourceFiles = import.meta.glob("../widgets/**/*.{ts,tsx,html}", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const ALLOWED_LITERAL_URL_HOSTS = new Set([
  "react.dev",
  "reactjs.org",
  "www.w3.org",
  "json-schema.org",
  "w3.org",
  "github.com",
]);

describe("Step 20 MCP Apps widget bundle, CSP, XSS-safety, and fallback unit tests", () => {
  it("preserves inclusive dates and cancellation scope in the non-USD text fallback", () => {
    const result: SalesSummaryResult = {
      companyId: "demo_company", companyName: "Synthetic company",
      groupBy: "month", includeCancelled: false, limit: 10, seeded: true, rowCount: 1,
      totalGroupCount: 1, truncated: false, fullPeriodRevenue: 220, fullPeriodUnitsSold: 2,
      startDate: "2026-05-01", endDate: "2026-05-31",
      rows: [], summary: "Original summary",
    };
    const summary = describeSalesSummary(result, "PKR");
    expect(formatSalesSummaryText({ ...result, summary }, "PKR")).toContain(
      "From 2026-05-01 through 2026-05-31 (inclusive). Cancelled orders excluded. Total revenue PKR 220.00"
    );
    expect(describeSalesSummary({ ...result, startDate: undefined, includeCancelled: true }, "EUR"))
      .toContain("Through 2026-05-31 (inclusive). Cancelled orders included.");
  });
  it("builds self-contained single-file HTML/JS bundles under size budget with strict URL-host allowlist", () => {
    const bundles: Array<[string, string, string]> = [
      ["dashboard", DASHBOARD_RESOURCE_URI, DASHBOARD_HTML],
      ["orders-table", ORDERS_TABLE_RESOURCE_URI, ORDERS_TABLE_HTML],
      ["sales-chart", SALES_CHART_RESOURCE_URI, SALES_CHART_HTML],
      ["order-form", ORDER_FORM_RESOURCE_URI, ORDER_FORM_HTML],
      ["billing", BILLING_RESOURCE_URI, BILLING_HTML],
      ["task-status", TASK_STATUS_RESOURCE_URI, TASK_STATUS_HTML],
    ];

    for (const [name, uri, html] of bundles) {
      expect(uri.startsWith("ui://stockroom/")).toBe(true);
      expect(html.toLowerCase()).toContain("<!doctype html>");
      expect(html).toContain("<script");
      expect(html).toContain("<style");
      expect(html.length).toBeGreaterThan(20_000);
      expect(new TextEncoder().encode(html).length).toBeLessThanOrEqual(750 * 1024);
      expect(html, `${name} must not call window.openai`).not.toContain("window.openai");
      expect(html, `${name} must not have external script src`).not.toMatch(/<script[^>]+src=/i);
      expect(html, `${name} must not have external stylesheet href`).not.toMatch(
        /<link[^>]+href=["']https?:/i
      );

      for (const match of html.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)) {
        const host = match[1]!.toLowerCase();
        expect(
          ALLOWED_LITERAL_URL_HOSTS.has(host),
          `${name} contains disallowed literal URL host "${host}"`
        ).toBe(true);
      }

      expect(html, `${name} must not bake tenant or DB data into templates`).not.toMatch(
        /org_demo_stockroom|stockroom_connector|postgresql:\/\//i
      );
    }
  });

  it("renders saved Task progress without polling a metered tool", () => {
    const source = widgetSourceFiles["../widgets/src/task-status/TaskStatusApp.tsx"];
    expect(source).toContain("onClick={refresh}");
    expect(source).not.toMatch(/setInterval|setTimeout|void refresh\(/);
  });

  it("enforces XSS-safe React text rendering, ErrorBoundary coverage, and portable ext-apps APIs across all widget sources", () => {
    const entries = Object.entries(widgetSourceFiles);
    expect(entries.length).toBeGreaterThanOrEqual(10);

    for (const [filePath, content] of entries) {
      expect(content, filePath).not.toContain("dangerouslySetInnerHTML");
      expect(content, filePath).not.toMatch(/\.innerHTML\s*=/);
      expect(content, filePath).not.toContain("window.openai");
      expect(content, filePath).not.toMatch(/\bwindow\.open\s*\(/);
      expect(content, filePath).not.toMatch(/\beval\s*\(/);
      expect(content, filePath).not.toContain("useHostFonts");
      expect(content, filePath).not.toMatch(/sendMessage[\s\S]{0,200}customerName/);
      expect(content, filePath).not.toMatch(/updateModelContext[\s\S]{0,200}customerName/);
    }
  });

  it("defines restrictive CSP metadata, validates structuredContent, and distinguishes noticeText from errorText", () => {
    expect(WIDGET_RESOURCE_META).toEqual({
      prefersBorder: true,
      csp: {
        connectDomains: [],
        resourceDomains: [],
        baseUriDomains: [],
      },
    });

    const parsedStructured = extractToolResultData(
      {
        content: [{ type: "text", text: "Orders summary" }],
        structuredContent: {
          companyId: "org_a",
          companyName: "Company A",
          seeded: true,
          returned: 0,
          hasMore: false,
          orders: [],
          summary: "0 orders",
        },
      },
      isListOrdersPayload
    );
    expect(parsedStructured.errorText).toBeNull();
    expect(parsedStructured.noticeText).toBeNull();
    expect(parsedStructured.data?.companyId).toBe("org_a");

    const invalidShape = extractToolResultData(
      {
        content: [{ type: "text", text: "Bad shape" }],
        structuredContent: { unexpected: true },
      },
      isSalesSummaryPayload
    );
    expect(invalidShape).toEqual({
      data: null,
      errorText: "Received an unexpected structured payload from the server.",
      noticeText: null,
    });

    const parsedError = extractToolResultData<{ orderId: string }>({
      isError: true,
      content: [{ type: "text", text: "Forbidden (403)" }],
    });
    expect(parsedError).toEqual({
      data: null,
      errorText: "Forbidden (403)",
      noticeText: null,
    });

    const parsedPlainFallback = extractToolResultData<{ orderId: string }>({
      content: [{ type: "text", text: "Plain text summary without structuredContent" }],
    });
    expect(parsedPlainFallback).toEqual({
      data: null,
      errorText: null,
      noticeText: "Plain text summary without structuredContent",
    });

    expect(
      isOrderFormOptionsPayload({
        companyId: "org_a",
        companyName: "Company A",
        seeded: true,
        defaultOrderDate: "2026-12-06",
        defaultStatus: "pending",
        customers: [],
        products: [],
        summary: "ok",
      })
    ).toBe(true);

    const text = formatOpenOrderFormText({
      companyId: "org_a",
      companyName: "Company A",
      seeded: true,
      defaultOrderDate: "2026-12-06",
      defaultStatus: "pending",
      customers: [{ customerId: "cust_1", name: "Lahore Mart", city: "Lahore" }],
      products: [
        {
          productId: "prod_1",
          sku: "SKU-101",
          name: "Basmati Rice 25kg",
          catalogPrice: 38,
        },
      ],
      customersTruncated: true,
      productsTruncated: false,
      summary: "[Company A] Order form ready.",
    });
    expect(text).toContain("Customers (1, truncated): Lahore Mart [cust_1], ...");
    expect(text).toContain("SKU-101 Basmati Rice 25kg [prod_1] ($38.00)");
  });

  it("accepts both task handles (taskId) and fallback start/status payloads (runId) in isTaskStatusPayload", () => {
    const taskHandleResult = extractToolResultData(
      {
        content: [{ type: "text", text: "Started report" }],
        structuredContent: {
          taskId: "rpt_task_123",
          status: "working",
          statusMessage: "queued",
          createdAt: "2026-12-09T00:00:00.000Z",
          lastUpdatedAt: "2026-12-09T00:00:00.000Z",
          ttlMs: 86_400_000,
          pollIntervalMs: 2_000,
        },
      },
      isTaskStatusPayload
    );
    expect(taskHandleResult.errorText).toBeNull();
    expect(taskHandleResult.data?.taskId).toBe("rpt_task_123");

    const fallbackStartResult = extractToolResultData(
      {
        content: [{ type: "text", text: "[Company A] Started the 2026 sales report." }],
        structuredContent: {
          companyId: "org_a",
          companyName: "Company A",
          runId: "rpt_fallback_456",
          reportYear: 2026,
          status: "queued",
          currentStep: "queued",
          summary: "[Company A] Started the 2026 sales report as run rpt_fallback_456.",
          nextAction: 'Call get_report_status with runId "rpt_fallback_456" to check progress.',
        },
      },
      isTaskStatusPayload
    );
    expect(fallbackStartResult.errorText).toBeNull();
    expect(fallbackStartResult.data?.runId).toBe("rpt_fallback_456");

    const fallbackReportStatusResult = extractToolResultData(
      {
        content: [{ type: "text", text: "Report status" }],
        structuredContent: {
          runId: "rpt_status_789",
          status: "running",
          currentStep: "compute_summary",
          progress: 65,
          windowStart: "2026-01-01",
          windowEnd: "2027-01-01",
          reportYear: 2026,
        },
      },
      isTaskStatusPayload
    );
    expect(fallbackReportStatusResult.errorText).toBeNull();
    expect(fallbackReportStatusResult.data?.runId).toBe("rpt_status_789");

    expect(isTaskStatusPayload({ taskId: "" })).toBe(false);
    expect(isTaskStatusPayload({ runId: "" })).toBe(false);
    expect(isTaskStatusPayload({ unexpected: true })).toBe(false);
    expect(isTaskStatusPayload(null)).toBe(false);
  });
});

describe("embedded billing panel", () => {
  it.each(["free","pro","business","scheduled","cancelled","pending"])(
    "renders accessible meters and appropriate cycle details for %s", async status => {
      const {createElement}=await import("react");
      const {renderToStaticMarkup}=await import("react-dom/server");
      const modulePath="../widgets/src/billing/UsagePanel.tsx";
      const {UsagePanel}=await import(modulePath);
      const reset="2028-02-29T14:37:02.000Z";
      const html=renderToStaticMarkup(createElement(UsagePanel,{value:{
        status, reset, asOf:"2028-02-27T14:37:02.000Z",periodStart:"2028-01-31T14:37:02.000Z",
        renewal:status==="pro"?reset:null,cancellation:status==="scheduled"?reset:null,
        meters:[
          {label:"Tool calls",used:0,total:100,remaining:100,reserved:0},
          {label:"Reports",used:1,total:2,remaining:0,reserved:1},
          {label:"CSV imports",used:1,total:1,remaining:0,reserved:0},
        ],
      }}));
      const over = renderToStaticMarkup(createElement(UsagePanel,{value:{
        reset,meters:[{label:"Tool calls",used:140,total:100,remaining:0,reserved:2}],
      }}));
      expect(over).toContain("Over limit");
      expect(over).toContain('aria-valuenow="100" aria-valuetext="140 used, 2 reserved, 0 remaining of 100"');
      expect(over).toContain("width:100%");
      expect(over).not.toContain("width:140%");
      expect(html.match(/role="progressbar"/g)).toHaveLength(3);
      expect(html).toContain('aria-label="Sales reports used"');
      expect(html).toContain('aria-valuenow="0"');
      expect(html).toContain("width:0%");
      expect(html).toContain("1 reserved");
        expect(html).toContain('aria-valuenow="2" aria-valuetext="1 used, 1 reserved, 0 remaining of 2"');
      expect(html).toContain("Limit reached");
      expect(html).toContain("29 Feb 2028, 14:37:02");
      expect(html).toContain("2 days left");
      expect(html.includes("Payment verification")).toBe(status==="pending");
      expect(html.includes("Cancellation")).toBe(status==="scheduled");
      expect(html.includes("Subscription ended")).toBe(status==="cancelled");
      expect(html.includes("Renewal")).toBe(status==="pro");
      expect(html).not.toMatch(/<form|<progress|<input/);
    },
  );
});
