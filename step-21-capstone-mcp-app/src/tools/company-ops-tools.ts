import { DomainValidationError } from "../services/authz";
import { mapDomainErrorToToolResult } from "./runtime";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { appendBusinessAuditLog } from "../db/governance";
import {
  clearCachedCompanySettings,
  upsertCompanySettingsForTenant,
} from "../db/settings";
import {
  confirmTextInputField,
  confirmationTokenInputField,
} from "../security/confirmations";
import {
  importOpeningInventoryCsv,
  parseOpeningInventoryCsv,
} from "../services/opening-import-service";
import {
  exportCompanyData,
  listAuditAndEvents,
} from "../services/read-service";
import type { BusinessToolDeps } from "./inventory-tools";
import { runTenantReadTool, runTenantWriteTool } from "./runtime";

export function registerCompanyOpsTools(
  server: McpServer,
  deps: BusinessToolDeps,
  kv?: KVNamespace
): void {
  // #30 manage_purchasing_policy
  server.registerTool(
    "manage_purchasing_policy",
    {
      title: "Manage Purchasing Policy & Monthly Budget",
      description:
        "Owner-only tool to configure the company's routine purchase limit, monthly purchasing budget (in paisa), and business timezone. Requires confirmation.",
      inputSchema: z.strictObject({
        routinePoLimitPaisa: z.number().int().min(0).optional().describe("Routine PO limit in integer paisa (default 10,000,000 = PKR 100,000)."),
        monthlyBudgetPaisa: z.number().int().min(0).optional().describe("Monthly purchasing budget in integer paisa (default 300,000,000 = PKR 3,000,000)."),
        timezone: z.string().min(1).max(64).optional().describe("Business IANA timezone (default Asia/Karachi)."),
        idempotencyKey: z.string().trim().min(1).max(128).describe("Stable operation reference. Reuse through confirmation and retry and choose a new reference for a new operation."),
        confirmationToken: confirmationTokenInputField,
        confirmText: confirmTextInputField,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) =>
      runTenantWriteTool({
        db: deps.db,
        bindings: deps.bindings,
        userStateNamespace: deps.userStateNamespace,
        tenant: deps.tenant,
        tokenScopes: deps.tokenScopes,
        requiredScopes: ["tools:write", "tools:admin"],
        capability: "purchasing_policy:write",
        action: "updating purchasing policy",
        toolName: "manage_purchasing_policy",
        confirmationGate: deps.confirmationGate,
        ctx,
        confirmation: {
          semanticArgs: {
            routinePoLimitPaisa: args.routinePoLimitPaisa ?? null,
            monthlyBudgetPaisa: args.monthlyBudgetPaisa ?? null,
            timezone: args.timezone ?? null,
          },
          confirmationToken: args.confirmationToken,
          confirmText: args.confirmText,
          review: async (client,live) => {
            if (args.timezone !== undefined) {
              try { new Intl.DateTimeFormat("en",{timeZone:args.timezone}); }
              catch { throw new DomainValidationError("Provide a valid IANA timezone, for example Asia/Karachi."); }
            }
            await client.query("SELECT pg_advisory_xact_lock(hashtext($1),hashtext('policy'))",[live.orgId]);
            const {rows} = await client.query(`SELECT routine_po_limit_paisa,monthly_budget_paisa,timezone,updated_at
              FROM public.company_settings WHERE org_id=$1 FOR UPDATE`,[live.orgId]);
            return "Current settings " + JSON.stringify(rows[0] ?? "defaults");
          },
          expectedWord: "CONFIRM",
          summary: `Company "${deps.tenant.companyName}": update purchasing policy (routineLimit=${args.routinePoLimitPaisa ?? "unchanged"} paisa, monthlyBudget=${args.monthlyBudgetPaisa ?? "unchanged"} paisa, timezone=${args.timezone ?? "unchanged"}).`,
        },
        operationArgs: args,
        idempotencyKey: args.idempotencyKey,
        fn: async (client, live) => {
          const updated = await upsertCompanySettingsForTenant(client, live, {
            routinePoLimitPaisa: args.routinePoLimitPaisa,
            monthlyBudgetPaisa: args.monthlyBudgetPaisa,
            timezone: args.timezone,
          });
          await appendBusinessAuditLog(client, live, {
            action: "purchasing_policy_updated",
            entityType: "company_settings",
            entityId: live.orgId,
            after: updated,
          });
          if (kv) {
            await clearCachedCompanySettings(kv, live);
          }
          return {
            text: `Updated purchasing policy for "${live.companyName}": routineLimit=${updated.routinePoLimitPaisa} paisa, monthlyBudget=${updated.monthlyBudgetPaisa} paisa, timezone=${updated.timezone}.`,
            structuredContent: { policy: updated },
          };
        },
      })
  );

  // #31 import_opening_inventory
  server.registerTool(
    "import_opening_inventory",
    {
      title: "Import Opening Inventory CSV",
      description:
        "Bulk import opening inventory from CSV (max 100 rows / 64 KiB). Valid rows succeed while invalid or conflicting rows report row-level diagnostics. Conflicting quantities against previously applied opening records are rejected (use stock adjustments instead). Requires confirmation.",
      inputSchema: z.strictObject({
        csvText: z.string().min(1).max(64 * 1024).describe("CSV text with header: sku,pack_name,quantity,supplier_name,supplier_batch_no,expiry_date,storage_area,reason"),
        idempotencyKey: z.string().trim().min(1).max(128).describe("Stable operation reference. Reuse through confirmation and retry and choose a new reference for a new operation."),
        confirmationToken: confirmationTokenInputField,
        confirmText: confirmTextInputField,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      let rowCount = 0;
      try {
        const parsed = await parseOpeningInventoryCsv(args.csvText);
        rowCount = parsed.totalRows;
      } catch (error) {
        return mapDomainErrorToToolResult(error, "validate opening CSV");
      }
      return runTenantWriteTool({
        db: deps.db,
        bindings: deps.bindings,
        userStateNamespace: deps.userStateNamespace,
        tenant: deps.tenant,
        tokenScopes: deps.tokenScopes,
        requiredScopes: ["tools:write"],
        capability: "imports:opening_inventory",
        action: "importing opening inventory CSV",
        toolName: "import_opening_inventory",
        confirmationGate: deps.confirmationGate,
        ctx,
        confirmation: {
          semanticArgs: { csvText: args.csvText },
          confirmationToken: args.confirmationToken,
          confirmText: args.confirmText,
          expectedWord: "IMPORT",
          rowCount,
          summary: `Company "${deps.tenant.companyName}": import ${rowCount} opening inventory CSV row(s). Valid new rows will create opening stock lots; duplicate or conflicting rows will be reported safely.`,
        },
        operationArgs: args,
        idempotencyKey: args.idempotencyKey,
        fn: async (client, live) => {
          const summary = await importOpeningInventoryCsv(client, live, args.csvText);
          return {
            text: `Opening import ${summary.batchId}: total=${summary.totalRows}, applied=${summary.succeededRows}, duplicate_skipped=${summary.duplicateSkippedRows}, conflicts=${summary.conflictRows}, failed=${summary.failedRows}.`,
            structuredContent: { ...summary },
          };
        },
      });
    }
  );

  // #32 list_audit_and_events (replaces list_recent_events)
  server.registerTool(
    "list_audit_and_events",
    {
      title: "List Audit History, Approvals, and Events",
      description:
        "Retrieve role-filtered business audit logs, approval decisions, and semantic outbox events. Serves as the standard fallback for clients without native MCP Events.",
      inputSchema: z.strictObject({
        source: z.enum(["all", "audit", "approvals", "events"]).optional().describe("Filter by record source (default all)."),
        eventType: z.string().max(120).optional().describe("Filter by action or event type."),
        cursor: z.string().max(60).optional(),
        limit: z.number().int().min(1).max(50).optional().describe("Maximum records (1-50, default 25)."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) =>
      runTenantReadTool({
        db: deps.db,
        bindings: deps.bindings,
        tenant: deps.tenant,
        tokenScopes: deps.tokenScopes,
        requiredScopes: ["tools:read"],
        capability: "audit_events:read",
        action: "listing audit and events",
        fn: async (client, live) => {
          const data = await listAuditAndEvents(client, live, args);
          const lines = data.items.map(
            (i) => {
              const quantities = ["availableBaseQty","reservedBaseQty","shortageBaseQty","damagedBaseQty",
                "expiredBaseQty","shortfallBaseQty","outstandingBaseQty","deltaBaseQty"]
                .filter(key=>Number.isSafeInteger(i.summary[key]))
                .map(key=>key+"="+i.summary[key]).join(" ");
              return `- [${i.createdAt}] (${i.source}) ${i.eventType} ${i.entityType}:${i.entityId} ${quantities}`.trimEnd();
            }
          );
          return {
            text: `Audit & Events (${data.items.length}):\n${lines.join("\n") || "No records found."}${data.nextCursor ? `\nMore results: cursor="${data.nextCursor}".` : ""}`,
            structuredContent: data,
          };
        },
      })
  );

  // #33 export_company_data
  server.registerTool(
    "export_company_data",
    {
      title: "Export Company Data (JSON or Formula-Safe CSV)",
      description:
        "Export bounded, tenant-scoped company data in JSON or formula-injection-safe CSV format, redacted according to the caller's business role.",
      inputSchema: z.strictObject({
        entity: z
          .enum(["stock", "reservations", "purchase_orders", "suppliers", "customers", "audit_log"])
          .describe("Dataset to export."),
        format: z.enum(["json", "csv"]).default("csv").describe("Output format (json or csv)."),
        cursor: z.string().max(60).optional(),
        limit: z.number().int().min(1).max(500).optional().describe("Maximum rows (1-500)."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) =>
      runTenantReadTool({
        db: deps.db,
        bindings: deps.bindings,
        tenant: deps.tenant,
        tokenScopes: deps.tokenScopes,
        requiredScopes: ["tools:read"],
        capability: "company_data:export",
        action: "exporting company data",
        fn: async (client, live) => {
          const data = await exportCompanyData(client, live, args);
          const continuation = !data.truncated ? "" : data.nextCursor
            ? ` (truncated, repeat with cursor="${data.nextCursor}")`
            : " (row exceeds size limit)";
          const summary = `Exported ${data.rowCount} ${data.entity} row(s)`;
          return {
            text: data.format === "csv"
              ? `${summary} as CSV${continuation}:\n\n${data.csv}`
              : `${summary} as JSON${continuation}. Use format=csv for readable rows.`,
            structuredContent: data,
          };
        },
      })
  );
}
