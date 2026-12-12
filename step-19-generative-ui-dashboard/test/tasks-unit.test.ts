import { describe, expect, it } from "vitest";
import { reportStartMessage } from "../src/tools/sales-report";
import { clientSupportsTasks, resolveGenerateReportRequest } from "../src/tasks/generate-sales-report";
import {
  buildGetTaskResult,
  mapTaskStatus,
  taskNotFoundMessage,
  taskProgressPercent,
  taskStatusMessage,
} from "../src/tasks/mapping";
import {
  createTaskResultSchema,
  decisionFromElicitResult,
  getTaskParamsSchema,
  getTaskResultSchema,
} from "../src/tasks/protocol";
import { type SalesReportRowShape } from "../src/workflows/report";

function row(overrides: Partial<SalesReportRowShape> = {}): SalesReportRowShape {
  return {
    runId: "rpt_abc123",
    status: "running",
    currentStep: "queued",
    reportYear: 2026,
    windowStart: "2026-01-01",
    windowEnd: "2027-01-01",
    starterUserId: "user_starter",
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
    ...overrides,
  };
}

describe("Step 19 Tasks protocol shapes", () => {
  it("parses a flat CreateTaskResult and a detailed tasks/get result", () => {
    const created = createTaskResultSchema.parse({
      resultType: "task",
      taskId: "rpt_abc123",
      status: "working",
      createdAt: "2026-12-08T10:00:00.000Z",
      lastUpdatedAt: "2026-12-08T10:00:00.000Z",
      ttlMs: 86_400_000,
      pollIntervalMs: 2_000,
    });
    expect(created.taskId).toBe("rpt_abc123");

    const detail = getTaskResultSchema.parse({
      resultType: "complete",
      taskId: "rpt_abc123",
      status: "completed",
      createdAt: "2026-12-08T10:00:00.000Z",
      lastUpdatedAt: "2026-12-08T10:05:00.000Z",
      ttlMs: 86_400_000,
      result: { content: [] },
    });
    expect(detail.status).toBe("completed");
  });

  it("rejects malformed task IDs and unknown task statuses", () => {
    expect(getTaskParamsSchema.safeParse({ taskId: "../etc/passwd" }).success).toBe(false);
    expect(getTaskParamsSchema.safeParse({ taskId: "" }).success).toBe(false);
    expect(
      createTaskResultSchema.safeParse({
        resultType: "task",
        taskId: "rpt_abc123",
        status: "sleeping",
        createdAt: "x",
        lastUpdatedAt: "x",
        ttlMs: null,
      }).success
    ).toBe(false);
  });

  it("maps an elicitation answer to confirm, decline or cancel", () => {
    expect(decisionFromElicitResult({ action: "accept", content: { confirm: true } })).toBe("confirm");
    expect(decisionFromElicitResult({ action: "accept", content: { confirm: false } })).toBe("decline");
    expect(decisionFromElicitResult({ action: "accept" })).toBe("decline");
    expect(decisionFromElicitResult({ action: "decline" })).toBe("decline");
    expect(decisionFromElicitResult({ action: "cancel" })).toBe("cancel");
  });
});

describe("Step 19 task mapping from the durable sales report row", () => {
  it("reports real progress from the saved Workflow step", () => {
    expect(taskProgressPercent("queued")).toBe(0);
    expect(taskProgressPercent("read_sales_page_1")).toBe(15);
    expect(taskProgressPercent("read_sales_page_6")).toBe(40);
    expect(taskProgressPercent("read_sales_page_50")).toBe(60);
    expect(taskProgressPercent("compute_summary")).toBe(65);
    expect(taskProgressPercent("awaiting_confirmation")).toBe(10);
    expect(taskProgressPercent("waiting_for_approval")).toBe(75);
    expect(taskProgressPercent("approval_received")).toBe(80);
    expect(taskProgressPercent("publishing")).toBe(90);
    expect(taskProgressPercent("published")).toBe(100);
    expect(taskProgressPercent("something_else")).toBe(5);
  });

  it("maps Workflow states to task states", () => {
    expect(mapTaskStatus({ row: row(), workflowStatus: "running" })).toBe("working");
    expect(mapTaskStatus({ row: row(), workflowStatus: "waiting" })).toBe("working");
    expect(mapTaskStatus({ row: row(), workflowStatus: "errored" })).toBe("failed");
    expect(mapTaskStatus({ row: row(), workflowStatus: "terminated" })).toBe("failed");
    expect(
      mapTaskStatus({
        row: row({ status: "cancelled", cancelReason: "Cancelled by the user." }),
        workflowStatus: "terminated",
      })
    ).toBe("cancelled");
    expect(
      mapTaskStatus({
        row: row({
          currentStep: "awaiting_confirmation",
          inputRequestKey: "confirm_large_report",
          inputRequest: { method: "elicitation/create" },
        }),
        workflowStatus: "waiting",
      })
    ).toBe("input_required");
    expect(
      mapTaskStatus({
        row: row({
          currentStep: "awaiting_confirmation",
          inputRequestKey: "confirm_large_report",
          inputRequest: { method: "elicitation/create" },
          inputResponse: { action: "accept", content: { confirm: true } },
        }),
        workflowStatus: "running",
      })
    ).toBe("working");
    expect(
      mapTaskStatus({ row: row({ status: "published" }), workflowStatus: "complete" })
    ).toBe("completed");
    expect(mapTaskStatus({ row: row({ status: "cancelled", cancelReason: "bye" }) })).toBe("cancelled");
    expect(mapTaskStatus({ row: row({ status: "failed", errorMessage: "boom" }) })).toBe("failed");
  });

  it("returns input_required with the exact outstanding request", () => {
    const request = {
      method: "elicitation/create",
      params: { message: "Confirm?", requestedSchema: { type: "object", properties: {} } },
    };
    const result = buildGetTaskResult(
      row({
        currentStep: "awaiting_confirmation",
        inputRequestKey: "confirm_large_report",
        inputRequest: request,
      }),
      "waiting"
    );
    expect(result.status).toBe("input_required");
    expect(result.inputRequests).toEqual({ confirm_large_report: request });
    expect(result.result).toBeUndefined();
    expect(result.statusMessage).toMatch(/548 days|366 days|365 days/);
  });

  it("returns the compact report as a completed task's result", () => {
    const result = buildGetTaskResult(
      row({ status: "published", currentStep: "published" }),
      "complete"
    );
    expect(result.status).toBe("completed");
    const toolResult = result.result as { content: Array<{ text: string }> };
    expect(toolResult.content[0]?.text).toMatch(/published/);
    expect(JSON.stringify(result)).not.toMatch(/customer_id|unit_price|order_items/);
  });

  it("returns a failed task with a plain error, never a stack trace", () => {
    const result = buildGetTaskResult(
      row({ status: "failed", errorMessage: "The report stopped because of an internal error." }),
      "errored"
    );
    expect(result.status).toBe("failed");
    expect(result.error?.message).toBe(
      "The report stopped because of an internal error."
    );
    expect(JSON.stringify(result)).not.toMatch(/at .*\.ts:\d+/);
  });

  it("uses one identical not-found message for foreign and missing task IDs", () => {
    expect(taskNotFoundMessage("rpt_other")).toBe('Task "rpt_other" was not found.');
    expect(taskNotFoundMessage("rpt_other")).toBe(taskNotFoundMessage("rpt_other"));
  });

  it("never jumps progress backwards after a confirmation", () => {
    const message = taskStatusMessage({
      row: row({
        currentStep: "awaiting_confirmation",
        inputRequestKey: "confirm_large_report",
        inputRequest: { method: "elicitation/create" },
        inputResponse: { action: "accept", content: { confirm: true } },
      }),
      status: "working",
    });
    expect(message).toContain("(10%)");
    expect(message).not.toContain("70%");
  });

  it("gives cancelled runs their reason", () => {
    expect(
      taskStatusMessage({
        row: row({ status: "cancelled", cancelReason: "Cancelled by the user." }),
        status: "cancelled",
      })
    ).toBe("Cancelled by the user.");
  });
});

describe("report start messages", () => {
  const base = { companyName: "Example", runId: "rpt_example", reportYear: 2026 };

  it("preserves annual wording for both the year tool and the resolved task window", () => {
    const expected = "[Example] Started the 2026 sales report as run rpt_example. It runs in the background.";
    expect(reportStartMessage(base)).toBe(expected);
    const result = resolveGenerateReportRequest({ reportYear: 2026 });
    if (!result.ok) throw new Error("Annual range rejected");
    expect(reportStartMessage({ ...base, ...result.request, requestedByYear: true })).toBe(expected);
  });

  it.each([
    ["2026-01-01", "2026-12-31", "2026-01-01 through 2026-12-31"],
    ["2026-05-01", "2026-05-31", "2026-05-01 through 2026-05-31"],
    ["2024-02-01", "2024-02-29", "2024-02-01 through 2024-02-29"],
    ["2025-12-19", "2026-01-04", "2025-12-19 through 2026-01-04"],
    ["2026-12-31", "2026-12-31", "2026-12-31"],
  ])("shows inclusive dates for %s to %s", (startDate, endDate, dates) => {
    const result = resolveGenerateReportRequest({ startDate, endDate });
    if (!result.ok) throw new Error("Custom range rejected");
    expect(reportStartMessage({ ...base, ...result.request })).toBe(
      `[Example] Started the sales report for ${dates} as run rpt_example. It runs in the background.`
    );
  });
});

describe("Step 19 generate_sales_report input handling", () => {
  it("accepts a plain year", () => {
    const resolved = resolveGenerateReportRequest({ reportYear: 2026 });
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.request.windowStart).toBe("2026-01-01");
      expect(resolved.request.windowEnd).toBe("2027-01-01");
    }
  });

  it("accepts an inclusive date range and stores an exclusive end", () => {
    const resolved = resolveGenerateReportRequest({
      startDate: "2026-01-01",
      endDate: "2027-06-30",
    });
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.request.windowStart).toBe("2026-01-01");
      expect(resolved.request.windowEnd).toBe("2027-07-01");
      expect(resolved.request.days).toBe(546);
      expect(resolved.request.reportYear).toBe(2027);
    }
  });

  it("rejects both forms, neither form, half a range, impossible dates and reversed ranges", () => {
    expect(resolveGenerateReportRequest({ reportYear: 2026, startDate: "2026-01-01", endDate: "2026-02-01" }).ok).toBe(false);
    expect(resolveGenerateReportRequest({}).ok).toBe(false);
    expect(resolveGenerateReportRequest({ startDate: "2026-01-01" }).ok).toBe(false);
    expect(resolveGenerateReportRequest({ endDate: "2026-01-01" }).ok).toBe(false);
    expect(resolveGenerateReportRequest({ startDate: "2026-02-31", endDate: "2026-03-01" }).ok).toBe(false);
    expect(resolveGenerateReportRequest({ startDate: "2026-03-01", endDate: "2026-02-01" }).ok).toBe(false);
  });

  it("rejects a custom range whose year is outside the report bounds", () => {
    expect(
      resolveGenerateReportRequest({ startDate: "1999-01-01", endDate: "1999-06-01" }).ok
    ).toBe(false);
    expect(
      resolveGenerateReportRequest({ startDate: "2101-01-01", endDate: "2101-06-01" }).ok
    ).toBe(false);
  });

  it("refuses a report longer than a year for a client without Tasks support", () => {
    const args = { startDate: "2026-01-01", endDate: "2027-06-30" };
    expect(resolveGenerateReportRequest(args, { supportsTasks: true }).ok).toBe(true);
    const refused = resolveGenerateReportRequest(args, { supportsTasks: false });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.message).toMatch(/one year or less/i);
      expect(refused.message).toMatch(/Tasks extension/);
    }
    // A window of exactly one year still works without Tasks.
    expect(
      resolveGenerateReportRequest(
        { reportYear: 2026 },
        { supportsTasks: false }
      ).ok
    ).toBe(true);
  });

  it("detects the Tasks extension only when the client declares it", () => {
    const withTasks = {
      mcpReq: {
        envelope: {
          "io.modelcontextprotocol/clientCapabilities": {
            extensions: { "io.modelcontextprotocol/tasks": {} },
          },
        },
      },
    };
    expect(clientSupportsTasks(withTasks)).toBe(true);
    expect(clientSupportsTasks({ mcpReq: { envelope: {} } })).toBe(false);
    expect(
      clientSupportsTasks({
        mcpReq: {
          _meta: {
            "io.modelcontextprotocol/clientCapabilities": {
              extensions: { "io.modelcontextprotocol/apps": {} },
            },
          },
        },
      })
    ).toBe(false);
    expect(clientSupportsTasks({})).toBe(false);
  });
});
