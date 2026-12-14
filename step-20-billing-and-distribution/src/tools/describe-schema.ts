import { registerBilledTool } from "../billing/register";
import { McpServer, requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../auth/tenant";
import type { TenantDatabaseBindings } from "../db/router";
import {
  DESCRIBABLE_TABLES,
  type SchemaTableInfo,
  inspectSalesSchema,
  schemaTableSchema,
} from "../db/schema";
import { executeForLiveTenantInPostgres, toolError } from "./errors";

/**
 * Format inspected Postgres table metadata into concise, readable Markdown text.
 */
export function formatSchemaDescriptionText(
  companyName: string,
  tables: SchemaTableInfo[]
): string {
  const header = `Live PostgreSQL schema for Stockroom sales database (caller company: ${companyName}; ${tables.length} table(s)):`;
  const sections = tables.map((tbl) => {
    const colLines = tbl.columns.map(
      (col) =>
        `  - ${col.name}: ${col.dataType}${col.nullable ? " (nullable)" : " NOT NULL"}${col.defaultValue ? ` DEFAULT ${col.defaultValue}` : ""}`
    );
    const constraintLines = tbl.constraints.map(
      (con) => `  - [${con.type}] ${con.name}: ${con.definition}`
    );
    return [
      `### ${tbl.fullName}`,
      `Role: ${tbl.normalFormRole}`,
      `Design notes: ${tbl.designNotes}`,
      `Columns (${tbl.columns.length}):`,
      ...colLines,
      `Constraints (${tbl.constraints.length}):`,
      ...(constraintLines.length > 0 ? constraintLines : ["  - (none)"]),
    ].join("\n");
  });

  return `${header}\n\n${sections.join("\n\n")}`;
}

/**
 * Register the read-only `describe_schema` tool backed by live `pg_catalog` metadata.
 */
export function registerDescribeSchemaTool(
  server: McpServer,
  db: D1Database,
  bindings: TenantDatabaseBindings,
  tenant: TenantContext
): void {
  registerBilledTool(server, "describe_schema", "call",
    {
      title: "Describe Sales Schema",
      description:
        "Inspect live PostgreSQL columns, types, nullability, defaults, keys, and normalization notes (1NF, 2NF, 3NF) for Stockroom's whitelisted sales tables (categories, customers, products, orders, order_items, plus optional staging.flat_sales when includeStaging is true). Does not accept raw SQL, company IDs, or sales rows; use answer_business_question to run sales metrics or compare_designs to contrast flat vs. 3NF results.",
      inputSchema: z.strictObject({
        tableName: z
          .enum(DESCRIBABLE_TABLES)
          .optional()
          .describe(
            "Optional whitelisted table filter (categories, customers, products, orders, order_items, or staging.flat_sales). Omit to describe all normalized 3NF tables."
          ),
        includeStaging: z
          .boolean()
          .default(false)
          .describe(
            "Set true to include the unnormalized pre-1NF staging.flat_sales table alongside the normalized 3NF schema. Defaults to false."
          ),
      }),
      outputSchema: z.object({
        companyId: z.string(),
        companyName: z.string(),
        includeStaging: z.boolean(),
        tableCount: z.number().int().min(0),
        tables: z.array(schemaTableSchema),
      }),
      scopeChallenge: requireScopes("tools:read"),
      annotations: {
        title: "Describe Sales Schema",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ tableName, includeStaging }) => {
      const outcome = await executeForLiveTenantInPostgres(
        db,
        bindings,
        tenant,
        "inspecting sales schema metadata",
        (client) => inspectSalesSchema(client, { tableName, includeStaging })
      );
      if (!outcome.ok) {
        return outcome.result;
      }

      if (!outcome.data.ok) {
        return toolError(outcome.data.message);
      }

      const live = outcome.tenant;
      const output = {
        companyId: live.orgId,
        companyName: live.companyName,
        includeStaging: outcome.data.includeStaging,
        tableCount: outcome.data.tables.length,
        tables: outcome.data.tables,
      };

      return {
        content: [
          {
            type: "text",
            text: formatSchemaDescriptionText(live.companyName, output.tables),
          },
        ],
        structuredContent: output,
      };
    }
  );
}
