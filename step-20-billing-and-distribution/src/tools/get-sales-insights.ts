import { registerBilledTool } from "../billing/register";
import { type McpServer, requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../auth/tenant";
import type { TenantDatabaseBindings } from "../db/router";
import { readSalesInsights, validateInsightsWindow } from "../db/sales-insights";
import { insightsInput, salesInsightsSchema } from "../widgets/dashboard-schema";
import { DASHBOARD_RESOURCE_URI } from "../widgets/resources";
import { executeForLiveTenantInPostgres, toolError, withUntrustedDataNote } from "./errors";

export function registerSalesInsightsTool(server: McpServer, db: D1Database, bindings: TenantDatabaseBindings, tenant: TenantContext): void {
  const tool = registerBilledTool(server, "get_sales_insights", "call", {
    title: "Compare or Forecast Sales",
    description: "Compare two completed months and show the largest recorded product and customer revenue contributions, or project one to three months using only sales dated before the first projected month. Use comparison for a revenue change and forecast for a simple historical or current-month forecast. The forecast abstains when the three preceding months lack enough observed orders.",
    inputSchema: z.strictObject(insightsInput.shape),
    outputSchema: z.object(salesInsightsSchema.shape),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: { ui: { resourceUri: DASHBOARD_RESOURCE_URI } },
  }, async (input) => {
    const invalid = validateInsightsWindow(input, new Date().toISOString().slice(0, 7));
    if (invalid) return toolError(invalid);
    const outcome = await executeForLiveTenantInPostgres(db, bindings, tenant, "reading sales insights",
      (client, live) => readSalesInsights(client, live, input));
    if (!outcome.ok) return outcome.result;
    const data = outcome.data;
    const rows = data.contributions.map((row) =>
      `${row.dimension} ${row.label}: ${data.currency} ${row.previous.toFixed(2)} → ${row.current.toFixed(2)} (change ${row.delta.toFixed(2)})`);
    return {
      content: [{ type: "text", text: withUntrustedDataNote([data.summary, ...rows].join("\n")) }],
      structuredContent: data,
    };
  }, true
  );
  tool.update({ scopeChallenge: requireScopes("tools:read") });
}
